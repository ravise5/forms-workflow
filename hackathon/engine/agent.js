/*
 * Agent step runtime: the configured LLM in a tool-use loop over MCP tools. Tool calls go through
 * the gateway (deps.callTool), which adds the connection's credential, so the engine never sees
 * it. The agent ends by calling `submit_result` with an agent task response:
 *   {decision, confidence, summary, nextAction: continue|needs_human|request_more_info|reject, fields}
 * Agent steps need an LLM: without one, or when a call fails, they fail with an AgentError and the
 * interpreter applies the step's onError (no rule-based imitation of the agent).
 */
import { extractJsonObject, LlmError, llmFailureReason } from '../lib/llm.js';
import { AGENT_DEFAULTS, NEXT_ACTIONS } from '../workflow/definition.js';
import { imageParts } from './steps.js';

export const SUBMIT_TOOL = 'submit_result';
const MAX_EXTRA_TURNS = 3;
const MAX_TOOL_TEXT = 12000;

export class AgentError extends Error {
  constructor(message, { reason, toolCalls = [], llm } = {}) {
    super(message);
    this.reason = reason;
    this.toolCalls = toolCalls;
    this.llm = llm;
  }
}

/** A tool name the LLM APIs accept ([a-zA-Z0-9_-]{1,64}), unique in `taken`. */
function toolName(connection, tool, taken) {
  const base = `${connection}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base.slice(0, 57)}_${n}`;
  taken.add(name);
  return name;
}

function toolAllowed(filter, name) {
  const names = Array.isArray(filter?.names) ? filter.names : [];
  if (filter?.mode === 'selected') return names.includes(name);
  if (filter?.mode === 'except') return !names.includes(name);
  return true;
}

function resultSchema(fields = {}) {
  const required = Object.keys(fields);
  return {
    type: 'object',
    properties: {
      decision: { type: 'string', description: 'Short outcome, e.g. low_risk, approve, estimated, contact_created' },
      confidence: {
        type: 'number', minimum: 0, maximum: 1, description: 'How sure you are, from 0 to 1',
      },
      summary: { type: 'string', description: 'One or two sentences a reviewer can read' },
      nextAction: {
        type: 'string',
        enum: NEXT_ACTIONS,
        description: 'continue: the workflow carries on; needs_human: a person must decide; request_more_info: the customer must add information; reject: the request should be refused',
      },
      fields: {
        type: 'object',
        description: 'Structured results',
        properties: Object.fromEntries(Object.entries(fields).map(([name, spec]) => [name, {
          type: spec.type, ...(spec.description && { description: spec.description }),
        }])),
        required,
      },
    },
    required: ['decision', 'confidence', 'summary', 'nextAction', 'fields'],
  };
}

const TYPE_CHECKS = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
};

/** Normalizes a submitted result; returns {output} or {problems}. */
export function readResult(value, fields = {}) {
  const problems = [];
  if (!value || typeof value !== 'object') return { problems: ['the result must be an object'] };
  const output = { ...value, fields: value.fields && typeof value.fields === 'object' && !Array.isArray(value.fields) ? { ...value.fields } : {} };
  if (typeof output.confidence === 'string' && output.confidence.trim() !== '') output.confidence = Number(output.confidence);
  if (typeof output.decision !== 'string' || !output.decision.trim()) problems.push('decision is required');
  if (typeof output.confidence !== 'number' || !(output.confidence >= 0 && output.confidence <= 1)) problems.push('confidence must be a number from 0 to 1');
  if (typeof output.summary !== 'string' || !output.summary.trim()) problems.push('summary is required');
  if (!NEXT_ACTIONS.includes(output.nextAction)) problems.push(`nextAction must be one of ${NEXT_ACTIONS.join(', ')}`);
  Object.entries(fields).forEach(([name, spec]) => {
    let field = output.fields[name];
    if (['number', 'integer'].includes(spec.type) && typeof field === 'string' && field.trim() !== '' && Number.isFinite(Number(field))) {
      field = Number(field);
      output.fields[name] = field;
    }
    if (field === undefined || field === null) problems.push(`fields.${name} is required`);
    else if (!TYPE_CHECKS[spec.type]?.(field)) problems.push(`fields.${name} must be a ${spec.type}`);
  });
  return problems.length ? { problems } : { output };
}

const SYSTEM = `You are an agent step inside a business workflow that runs after an AEM form is submitted.
Follow the instructions. Use the tools you are given when they help; never invent tool results.
When you are done, call the tool "${SUBMIT_TOOL}" exactly once with your result:
- decision: a short outcome label
- confidence: from 0 to 1
- summary: one or two sentences a reviewer can read
- nextAction: "continue" when the workflow can carry on, "needs_human" when a person must decide,
  "request_more_info" when the customer must add information, "reject" when the request should be refused
- fields: the structured results the instructions ask for
If a tool fails or you lack information, say so in the summary and use nextAction "needs_human".`;

const stringify = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}… (truncated)` : text;
};

/**
 * @param {Object} options
 * @param {Object|null} options.llm - Provider from createLlm(), or null
 * @param {Function} [options.fetchImpl] - For attachment images (LLM_VISION)
 * @param {Function} [options.now]
 */
export function createAgentRunner({ llm, fetchImpl = (...args) => fetch(...args), now = () => Date.now() }) {
  /**
   * Runs an agent step.
   * @param {Object} request
   * @param {Object} request.step - The agent step (tools, output, maxToolCalls, timeoutSeconds)
   * @param {string} request.instructions - Rendered instructions
   * @param {Object} request.input - Rendered input data
   * @param {Array} [request.attachments] - [{name, url, contentType}]
   * @param {Function} request.listTools - (connectionId) → [{name, description, inputSchema}]
   * @param {Function} request.callTool - (connectionId, tool, args) → {isError, result, durationMs}
   * @param {Function} [request.onProgress] - Called with the tool calls so far, after each one
   * @returns {Promise<{output, toolCalls, llm}>}
   */
  return async function runAgent({
    step, instructions, input, attachments = [], listTools, callTool, onProgress = () => {},
  }) {
    const started = now();
    const toolCalls = [];
    const llmInfo = llm && {
      model: llm.model, host: llm.host, api: llm.api, turns: 0,
    };
    const fail = (message, reason) => new AgentError(message, {
      reason, toolCalls, llm: llmInfo && { ...llmInfo, durationMs: now() - started },
    });
    if (!llm) throw fail('No LLM is configured; agent steps need one', 'no LLM');
    const maxToolCalls = step.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls;
    const deadline = started + (step.timeoutSeconds ?? AGENT_DEFAULTS.timeoutSeconds) * 1000;
    const fields = step.output?.fields || {};

    // the tools the step may use, named for the LLM as <connection>__<tool>
    const exposed = [];
    const targets = new Map();
    const taken = new Set([SUBMIT_TOOL]);
    // eslint-disable-next-line no-restricted-syntax
    for (const filter of step.tools || []) {
      let available;
      try {
        // eslint-disable-next-line no-await-in-loop
        available = await listTools(filter.connection);
      } catch (e) {
        throw fail(`Couldn't list the tools of "${filter.connection}": ${e.message}`, 'tools unavailable');
      }
      available.filter((t) => toolAllowed(filter, t.name)).forEach((t) => {
        const name = toolName(filter.connection, t.name, taken);
        targets.set(name, { connection: filter.connection, tool: t.name });
        exposed.push({
          name, description: `[${filter.connection}] ${t.description || t.name}`.slice(0, 1000), inputSchema: t.inputSchema || { type: 'object', properties: {} },
        });
      });
    }
    exposed.push({ name: SUBMIT_TOOL, description: 'Submit your final result. Call it once, at the end.', inputSchema: resultSchema(fields) });

    const images = llm.vision ? await imageParts(attachments, fetchImpl) : [];
    const messages = [{
      role: 'user',
      content: [
        {
          type: 'text',
          text: `Instructions:\n${instructions}\n\nInput:\n${JSON.stringify(input, null, 2)}${
            Object.keys(fields).length ? `\n\nReturn these fields: ${Object.entries(fields).map(([n, f]) => `${n} (${f.type}${f.description ? `: ${f.description}` : ''})`).join('; ')}` : ''}`,
        },
        ...images,
      ],
    }];

    const turnLimit = maxToolCalls + MAX_EXTRA_TURNS + 1;
    for (let turn = 0; turn < turnLimit; turn += 1) {
      const remaining = deadline - now();
      if (remaining <= 0) throw fail(`The agent didn't finish within ${step.timeoutSeconds ?? AGENT_DEFAULTS.timeoutSeconds} s`, 'timeout');
      let reply;
      try {
        // eslint-disable-next-line no-await-in-loop
        reply = await llm.chat({
          system: SYSTEM, messages, tools: exposed, timeoutMs: remaining,
        });
      } catch (e) {
        throw fail(e.message, e instanceof LlmError ? llmFailureReason(e) : 'error');
      }
      llmInfo.turns += 1;
      if (!reply.toolCalls.length) {
        // some models answer with the JSON instead of calling submit_result
        const read = readResult(extractJsonObject(reply.text), fields);
        if (read.output) return { output: read.output, toolCalls, llm: { ...llmInfo, durationMs: now() - started } };
        messages.push({ role: 'assistant', text: reply.text || '(no answer)', toolCalls: [] });
        messages.push({ role: 'user', content: `Call ${SUBMIT_TOOL} with your result.` });
      } else {
        messages.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls });
        const results = [];
        let done = null;
        // eslint-disable-next-line no-restricted-syntax
        for (const call of reply.toolCalls) {
          if (call.name === SUBMIT_TOOL) {
            const read = readResult(call.arguments, fields);
            if (read.output) done = read.output;
            results.push({ id: call.id, content: read.output ? 'Result accepted.' : `Result rejected: ${read.problems.join('; ')}. Call ${SUBMIT_TOOL} again.`, isError: !read.output });
          } else if (!targets.has(call.name)) {
            results.push({ id: call.id, content: `Unknown tool "${call.name}"`, isError: true });
          } else if (toolCalls.length >= maxToolCalls) {
            results.push({ id: call.id, content: `Tool call limit (${maxToolCalls}) reached: call ${SUBMIT_TOOL} now.`, isError: true });
          } else {
            const { connection, tool } = targets.get(call.name);
            const record = {
              id: call.id, connection, tool, arguments: call.arguments, at: new Date(now()).toISOString(), status: 'running',
            };
            toolCalls.push(record);
            onProgress(toolCalls);
            const callStarted = now();
            try {
              // eslint-disable-next-line no-await-in-loop
              const outcome = await callTool(connection, tool, call.arguments);
              Object.assign(record, { status: outcome.isError ? 'error' : 'ok', result: outcome.result, durationMs: outcome.durationMs ?? now() - callStarted });
            } catch (e) {
              Object.assign(record, { status: 'error', result: e.message, durationMs: now() - callStarted });
            }
            onProgress(toolCalls);
            results.push({ id: call.id, content: stringify(record.result), isError: record.status === 'error' });
          }
        }
        messages.push({ role: 'tool', results });
        if (done) return { output: done, toolCalls, llm: { ...llmInfo, durationMs: now() - started } };
      }
    }
    throw fail(`The agent didn't submit a valid result in ${turnLimit} turns`, 'no result');
  };
}
