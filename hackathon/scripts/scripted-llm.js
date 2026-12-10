/*
 * Scripted test LLM: a deterministic stand-in for an LLM, for automated tests only (never used by
 * `npm start`). It is not AI and is labeled "scripted-test-llm".
 *   Agent steps (requests with tools): calls each available tool once, with arguments taken from
 *   the step's input by name, then calls submit_result with a result built from the tool results
 *   (a tool result with decision/confidence/nextAction, such as the fraud check's, is passed on).
 *   ai_assess "estimate_vehicle_damage" (no tools): the keyword estimate from packages/workflow-runtime/src/steps.js.
 *   Anything else (e.g. workflow generation): HTTP 400, so callers fall back to their rules.
 * In-process: createScriptedLlm(); over HTTP (OpenAI Chat Completions): startScriptedLlmServer().
 */
import { estimateDamageByRules } from '../packages/workflow-runtime/src/steps.js';
import { createLogger, serveHandler } from '../lib/node.js';

export const SCRIPTED_MODEL = 'scripted-test-llm';
const SUBMIT = 'submit_result';

const textOf = (content) => (typeof content === 'string' ? content : (content || []).map((p) => p.text || '').join('\n'));

function readInput(messages) {
  const first = textOf(messages.find((m) => m.role === 'user')?.content);
  const match = /Input:\n([\s\S]*?)(\n\nReturn these fields:|$)/.exec(first);
  try {
    return JSON.parse(match?.[1] || '{}');
  } catch (e) {
    return {};
  }
}

const ALIASES = {
  to: ['email'],
  query: ['email', 'fullName'],
  firstname: [(i) => String(i.fullName || '').split(' ')[0]],
  lastname: [(i) => String(i.fullName || '').split(' ').slice(1).join(' ')],
  amount: ['amount', 'estimate'],
  subject: [(i) => `Claim ${i.claim || ''} update`.replace(/\s+/g, ' ')],
  text: [(i) => `Scripted test message for ${i.fullName || i.customer || 'the customer'}.`],
  channel: [() => '#claims-review'],
  notes: [(i) => `Claim ${i.claim || ''}: ${i.outcome || ''}`],
};

/** Arguments for a tool from the step input, by property name (and a few aliases). */
function argumentsFor(tool, input) {
  const properties = tool.inputSchema?.properties || {};
  const args = {};
  Object.keys(properties).forEach((name) => {
    const sources = [name, ...(ALIASES[name] || [])];
    const value = sources.map((s) => (typeof s === 'function' ? s(input) : input[s])).find((v) => v !== undefined && v !== null && v !== '');
    if (value !== undefined) args[name] = value;
  });
  return args;
}

function findValue(results, key) {
  const search = (value) => {
    if (!value || typeof value !== 'object') return undefined;
    if (Object.hasOwn(value, key)) return value[key];
    return Object.values(value).map(search).find((v) => v !== undefined);
  };
  return results.map(search).find((v) => v !== undefined);
}

function scriptedResult(tools, messages) {
  const submit = tools.find((t) => t.name === SUBMIT);
  const fields = submit?.inputSchema?.properties?.fields?.properties || {};
  const results = messages.filter((m) => m.role === 'tool').flatMap((m) => m.results)
    .filter((r) => !r.isError).map((r) => {
      try {
        return JSON.parse(r.content);
      } catch (e) {
        return r.content;
      }
    });
  const verdict = results.find((r) => r && typeof r === 'object' && typeof r.decision === 'string' && r.nextAction);
  const called = messages.filter((m) => m.role === 'assistant').flatMap((m) => m.toolCalls || []).map((c) => c.name);
  const aliases = { contactId: 'id' };
  return {
    decision: verdict?.decision || 'done',
    confidence: verdict?.confidence ?? 0.9,
    summary: verdict?.summary || `Scripted test agent: called ${called.length ? called.join(', ') : 'no tools'}.`,
    nextAction: verdict?.nextAction || 'continue',
    fields: Object.fromEntries(Object.entries(fields).map(([name, spec]) => {
      let value = findValue(results, name) ?? findValue(results, aliases[name] || name);
      if (value === undefined) {
        value = {
          number: 0, integer: 0, boolean: true, array: [], object: {},
        }[spec.type] ?? '';
      }
      return [name, value];
    })),
  };
}

/** One scripted turn in the common message format of packages/workflow-runtime/src/llm.js. */
export function scriptedTurn({ messages, tools = [] }) {
  if (!tools.length) {
    const input = readInput(messages);
    if (input.description !== undefined) {
      const estimate = estimateDamageByRules(input);
      return { text: JSON.stringify(estimate), toolCalls: [], stop: 'stop' };
    }
    return null;
  }
  const calledNames = new Set(messages.filter((m) => m.role === 'assistant').flatMap((m) => m.toolCalls || []).map((c) => c.name));
  const input = readInput(messages);
  const pending = tools.filter((t) => t.name !== SUBMIT && !calledNames.has(t.name));
  const turn = messages.filter((m) => m.role === 'assistant').length;
  if (pending.length && turn === 0) {
    return {
      text: '',
      toolCalls: pending.map((t, i) => ({ id: `call_${turn}_${i}`, name: t.name, arguments: argumentsFor(t, input) })),
      stop: 'tool_calls',
    };
  }
  return {
    text: '', toolCalls: [{ id: `call_${turn}_submit`, name: SUBMIT, arguments: scriptedResult(tools, messages) }], stop: 'tool_calls',
  };
}

/** In-process provider with the packages/workflow-runtime/src/llm.js interface (chat, completeJson). */
export function createScriptedLlm({ host = 'scripted.test' } = {}) {
  return {
    configured: true,
    api: 'openai-chat',
    model: SCRIPTED_MODEL,
    host,
    vision: false,
    label: `LLM: ${SCRIPTED_MODEL} via ${host} (openai-chat)`,
    async chat({ messages, tools }) {
      const turn = scriptedTurn({ messages, tools });
      if (!turn) throw Object.assign(new Error('The scripted test LLM has no script for this request'), { reason: 'HTTP 400' });
      return turn;
    },
    async completeJson({ user }) {
      const turn = scriptedTurn({ messages: [{ role: 'user', content: user }], tools: [] });
      if (!turn) throw Object.assign(new Error('The scripted test LLM has no script for this request'), { reason: 'HTTP 400' });
      return JSON.parse(turn.text);
    },
  };
}

/** Converts OpenAI Chat Completions messages to the common format. */
function fromOpenAi(body) {
  const messages = [];
  (body.messages || []).forEach((m) => {
    if (m.role === 'system') return;
    if (m.role === 'assistant') {
      messages.push({
        role: 'assistant',
        text: m.content || '',
        toolCalls: (m.tool_calls || []).map((c) => ({
          id: c.id, name: c.function.name, arguments: JSON.parse(c.function.arguments || '{}'),
        })),
      });
    } else if (m.role === 'tool') {
      const last = messages[messages.length - 1];
      const result = { id: m.tool_call_id, content: m.content };
      if (last?.role === 'tool') last.results.push(result);
      else messages.push({ role: 'tool', results: [result] });
    } else {
      messages.push({ role: 'user', content: m.content });
    }
  });
  const tools = (body.tools || []).map((t) => ({
    name: t.function.name, description: t.function.description, inputSchema: t.function.parameters,
  }));
  return { messages, tools };
}

/** OpenAI-compatible Chat Completions endpoint at http://localhost:{port}/v1 (tests only). */
export function startScriptedLlmServer(port, { quiet = true } = {}) {
  const log = quiet ? () => {} : createLogger('scripted-llm');
  return serveHandler(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return Response.json({ ok: true });
    if (request.method !== 'POST' || pathname !== '/v1/chat/completions') return Response.json({ error: 'not_found' }, { status: 404 });
    const turn = scriptedTurn(fromOpenAi(await request.json()));
    if (!turn) return Response.json({ error: { message: 'The scripted test LLM has no script for this request' } }, { status: 400 });
    log(turn.toolCalls.length ? `tool calls: ${turn.toolCalls.map((c) => c.name).join(', ')}` : 'text reply');
    return Response.json({
      id: `chatcmpl-${Date.now()}`,
      model: SCRIPTED_MODEL,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: turn.text || null,
          ...(turn.toolCalls.length && {
            tool_calls: turn.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
          }),
        },
        finish_reason: turn.toolCalls.length ? 'tool_calls' : 'stop',
      }],
    });
  }, { port, log });
}
