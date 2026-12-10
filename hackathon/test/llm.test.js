import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createLlm, extractJsonObject, LlmError, llmFailureReason,
} from '../packages/workflow-runtime/src/llm.js';

const BASE = { LLM_API_KEY: 'k', LLM_MODEL: 'model-x' };
const PHOTO = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };

/** Fake endpoint: `reply(body, call)` returns [status, json]; records every request. */
function fakeEndpoint(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const [status, json] = reply(body, calls.length);
    return new Response(typeof json === 'string' ? json : JSON.stringify(json), { status });
  };
  return { calls, fetchImpl };
}

const chat = (content) => ({ choices: [{ message: { content } }] });

test('reads the JSON object out of reasoning blocks, code fences and prose', () => {
  assert.deepEqual(extractJsonObject('{"a": 1}'), { a: 1 });
  assert.deepEqual(extractJsonObject('<reasoning>Try {x} first.</reasoning>\n```json\n{"a": {"b": "} {"}}\n```'), { a: { b: '} {' } });
  assert.deepEqual(extractJsonObject('<thinking>…</thinking>Sure! {not json} Here: {"ok": true} Done.'), { ok: true });
  assert.equal(extractJsonObject('no object here'), null);
  // never a fragment of a broken or unfinished object
  assert.equal(extractJsonObject('{"name": "x", "trigger": {"type": "form"}, "steps": [{"id": "a"}, {"id": "b'), null);
  assert.equal(extractJsonObject('{"summary": "ok", "details": {"x": 1},}'), null);
  assert.deepEqual(extractJsonObject('{"summary": "ok",} then {"fixed": true}'), { fixed: true });
  assert.equal(extractJsonObject('[1, 2]'), null);
});

test('openai-chat: retries once without response_format when it is rejected, and remembers', async () => {
  const { calls, fetchImpl } = fakeEndpoint((body) => (body.response_format
    ? [400, { error: { message: 'Unsupported parameter: response_format' } }]
    : [200, chat('<reasoning>Thinking…</reasoning>{"ok": true}')]));
  const llm = createLlm({ ...BASE, LLM_BASE_URL: 'https://llm.test/openai/v1' }, { fetchImpl });
  assert.equal(llm.label, 'LLM: model-x via llm.test (openai-chat)');
  assert.deepEqual(await llm.completeJson({ system: 's', user: 'u' }), { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://llm.test/openai/v1/chat/completions');
  assert.equal(calls[0].headers.authorization, 'Bearer k');
  assert.deepEqual(calls[1].body.response_format, undefined);
  assert.equal(calls[1].body.temperature, 0, 'only the parameter the error names is dropped');
  assert.equal(llm.jsonMode, false);
  assert.deepEqual(await llm.completeJson({ system: 's', user: 'u' }), { ok: true });
  assert.equal(calls.length, 3, 'not sent again in this process');
  assert.equal(calls[2].body.response_format, undefined);
});

test('a 400 that is not about optional parameters fails with its status and is not remembered', async () => {
  const { calls, fetchImpl } = fakeEndpoint(() => [400, { message: 'model not found' }]);
  const llm = createLlm({ ...BASE, LLM_BASE_URL: 'https://llm.test/v1' }, { fetchImpl });
  const error = await llm.completeJson({ system: 's', user: 'u' }).catch((e) => e);
  assert.ok(error instanceof LlmError);
  assert.deepEqual([error.reason, error.status], ['HTTP 400', 400]);
  assert.match(error.message, /HTTP 400: \{"message":"model not found"\}/);
  assert.equal(calls.length, 2);
  assert.deepEqual([calls[1].body.temperature, calls[1].body.response_format], [undefined, undefined]);
  assert.deepEqual(llm.optionalParams, ['temperature', 'response_format']);
  assert.equal(llmFailureReason(error), 'HTTP 400');
  assert.equal(llmFailureReason(new Error('x')), 'error');
});

test('anthropic-messages: request shape, images, temperature retry and text blocks', async () => {
  const { calls, fetchImpl } = fakeEndpoint((body) => (body.temperature !== undefined
    ? [400, { type: 'error', error: { type: 'invalid_request_error', message: '`temperature` is deprecated for this model.' } }]
    : [200, { content: [{ type: 'thinking', thinking: '{"no": 1}' }, { type: 'text', text: 'Here it is:\n{"estimate": 1200}' }], stop_reason: 'end_turn' }]));
  const llm = createLlm({
    ...BASE, LLM_API: 'anthropic-messages', LLM_BASE_URL: 'https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/', LLM_VISION: 'true',
  }, { fetchImpl });
  assert.equal(llm.label, 'LLM: model-x via bedrock-mantle.us-east-1.api.aws (anthropic-messages)');
  const result = await llm.completeJson({ system: 'Be careful.', user: [{ type: 'text', text: 'Estimate.' }, PHOTO] });
  assert.deepEqual(result, { estimate: 1200 });
  const [first, second] = calls;
  assert.equal(first.url, 'https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages');
  assert.deepEqual([first.headers.authorization, first.headers['anthropic-version']], ['Bearer k', '2023-06-01']);
  assert.deepEqual(first.body, {
    model: 'model-x',
    max_tokens: 8192,
    temperature: 0,
    system: 'Be careful.',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Estimate.' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
    }],
  });
  assert.equal(second.body.temperature, undefined);
  await llm.completeJson({ system: 's', user: 'u' });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.temperature, undefined, 'remembered');
});

test('bedrock-converse: request shape and reply', async () => {
  const { calls, fetchImpl } = fakeEndpoint(() => [200, {
    output: { message: { role: 'assistant', content: [{ reasoningContent: { reasoningText: { text: '{' } } }, { text: '```json\n{"a": 1}\n```' }] } },
    stopReason: 'end_turn',
  }]);
  const llm = createLlm({
    ...BASE, LLM_API: 'bedrock-converse', LLM_BASE_URL: 'https://bedrock-runtime.us-east-1.amazonaws.com', LLM_MODEL: 'us.anthropic.model:0',
  }, { fetchImpl });
  assert.deepEqual(await llm.completeJson({ system: 'sys', user: ['ignored', PHOTO].map((p) => (typeof p === 'string' ? { type: 'text', text: p } : p)) }), { a: 1 });
  assert.equal(calls[0].url, 'https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.model%3A0/converse');
  assert.deepEqual(calls[0].body, {
    system: [{ text: 'sys' }],
    messages: [{ role: 'user', content: [{ text: 'ignored' }, { image: { format: 'png', source: { bytes: 'iVBORw0KGgo=' } } }] }],
    inferenceConfig: { maxTokens: 8192, temperature: 0 },
  });
  assert.throws(() => createLlm({ ...BASE, LLM_BASE_URL: 'https://x.test', LLM_API: 'telepathy' }), /LLM_API must be one of/);
});

test('failures carry a short reason: timeout, invalid JSON, output limit, network', async () => {
  // AbortSignal.timeout() doesn't keep the event loop alive; this timer does
  const hang = async (url, init) => new Promise((resolve, reject) => {
    const alive = setTimeout(() => {}, 5000);
    init.signal.addEventListener('abort', () => {
      clearTimeout(alive);
      reject(init.signal.reason);
    });
  });
  const timeout = createLlm({ ...BASE, LLM_BASE_URL: 'https://llm.test/v1', LLM_TIMEOUT_MS: '20' }, { fetchImpl: hang });
  assert.equal((await timeout.completeJson({ system: 's', user: 'u' }).catch((e) => e)).reason, 'timeout');

  const prose = createLlm({ ...BASE, LLM_BASE_URL: 'https://llm.test/v1' }, { fetchImpl: fakeEndpoint(() => [200, chat('I cannot do that.')]).fetchImpl });
  assert.equal((await prose.completeJson({ system: 's', user: 'u' }).catch((e) => e)).reason, 'invalid JSON');

  const cut = createLlm({ ...BASE, LLM_API: 'anthropic-messages', LLM_BASE_URL: 'https://llm.test/v1' }, {
    fetchImpl: fakeEndpoint(() => [200, { content: [{ type: 'text', text: '{"steps": [{"id": "a"}, {"id": "b' }], stop_reason: 'max_tokens' }]).fetchImpl,
  });
  const tooLong = await cut.completeJson({ system: 's', user: 'u' }).catch((e) => e);
  assert.deepEqual([tooLong.reason, /LLM_MAX_TOKENS/.test(tooLong.message)], ['output too long', true]);

  const controller = new AbortController();
  const cancelling = timeout.completeJson({
    system: 's', user: 'u', signal: controller.signal, timeoutMs: 5000,
  }).catch((e) => e);
  controller.abort();
  assert.equal((await cancelling).reason, 'cancelled', 'the caller\'s signal stops the request');

  const down = createLlm({ ...BASE, LLM_BASE_URL: 'https://llm.test/v1' }, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal((await down.completeJson({ system: 's', user: 'u' }).catch((e) => e)).reason, 'network error');
});

test('optional parameters rejected one at a time are all dropped and remembered', async () => {
  const { calls, fetchImpl } = fakeEndpoint((body) => {
    if (body.temperature !== undefined) return [400, { message: '`temperature` is deprecated' }];
    if (body.response_format) return [400, { message: 'Unsupported parameter: response_format' }];
    return [200, chat('{"ok": true}')];
  });
  const llm = createLlm({ ...BASE, LLM_BASE_URL: 'https://llm.test/v1' }, { fetchImpl });
  assert.deepEqual(await llm.completeJson({ system: 's', user: 'u' }), { ok: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(llm.optionalParams, []);
  await llm.completeJson({ system: 's', user: 'u' });
  assert.equal(calls.length, 4, 'one request from now on');
});

const TOOLS = [{ name: 'acme__get_policy', description: 'Looks up a policy', inputSchema: { type: 'object', properties: { policyNumber: { type: 'string' } } } }];
const HISTORY = [
  { role: 'user', content: 'Check P-1.' },
  { role: 'assistant', text: 'Looking it up.', toolCalls: [{ id: 'call_1', name: 'acme__get_policy', arguments: { policyNumber: 'P-1' } }] },
  { role: 'tool', results: [{ id: 'call_1', content: '{"status":"active"}' }], text: 'Now submit the result.' },
];

test('chat: openai-chat native tool calling', async () => {
  const { calls, fetchImpl } = fakeEndpoint(() => [200, {
    choices: [{ message: { content: null, tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'submit_result', arguments: '{"decision":"ok"}' } }] }, finish_reason: 'tool_calls' }],
  }]);
  const llm = createLlm({ ...BASE, LLM_BASE_URL: 'https://llm.test/v1' }, { fetchImpl });
  const turn = await llm.chat({ system: 'sys', messages: HISTORY, tools: TOOLS });
  assert.deepEqual(turn, {
    text: '', toolCalls: [{ id: 'call_2', name: 'submit_result', arguments: { decision: 'ok' } }], stop: 'tool_calls',
  });
  const { body } = calls[0];
  assert.equal(body.response_format, undefined, 'no JSON mode with tools');
  assert.deepEqual(body.tools, [{ type: 'function', function: { name: 'acme__get_policy', description: 'Looks up a policy', parameters: TOOLS[0].inputSchema } }]);
  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user']);
  assert.deepEqual(body.messages[2].tool_calls[0].function, { name: 'acme__get_policy', arguments: '{"policyNumber":"P-1"}' });
  assert.deepEqual(body.messages[3], { role: 'tool', tool_call_id: 'call_1', content: '{"status":"active"}' });
});

test('chat: anthropic-messages tool_use and tool_result blocks', async () => {
  const { calls, fetchImpl } = fakeEndpoint(() => [200, {
    content: [{ type: 'text', text: 'Done.' }, {
      type: 'tool_use', id: 'toolu_2', name: 'submit_result', input: { decision: 'ok' },
    }],
    stop_reason: 'tool_use',
  }]);
  const llm = createLlm({ ...BASE, LLM_API: 'anthropic-messages', LLM_BASE_URL: 'https://llm.test/anthropic/v1' }, { fetchImpl });
  const turn = await llm.chat({ system: 'sys', messages: HISTORY, tools: TOOLS });
  assert.deepEqual(turn, {
    text: 'Done.', toolCalls: [{ id: 'toolu_2', name: 'submit_result', arguments: { decision: 'ok' } }], stop: 'tool_use',
  });
  const { body } = calls[0];
  assert.deepEqual(body.tools, [{ name: 'acme__get_policy', description: 'Looks up a policy', input_schema: TOOLS[0].inputSchema }]);
  assert.deepEqual(body.messages[1].content, [{ type: 'text', text: 'Looking it up.' }, {
    type: 'tool_use', id: 'call_1', name: 'acme__get_policy', input: { policyNumber: 'P-1' },
  }]);
  assert.deepEqual(body.messages[2], {
    role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"status":"active"}' }, { type: 'text', text: 'Now submit the result.' }],
  });
});

test('chat: bedrock-converse toolUse and toolResult blocks', async () => {
  const { calls, fetchImpl } = fakeEndpoint(() => [200, {
    output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'tu_2', name: 'submit_result', input: { decision: 'ok' } } }] } },
    stopReason: 'tool_use',
  }]);
  const llm = createLlm({
    ...BASE, LLM_API: 'bedrock-converse', LLM_BASE_URL: 'https://bedrock-runtime.test', LLM_MODEL: 'us.model',
  }, { fetchImpl });
  const turn = await llm.chat({
    system: 'sys', messages: [...HISTORY.slice(0, 2), { role: 'tool', results: [{ id: 'call_1', content: 'boom', isError: true }] }], tools: TOOLS,
  });
  assert.deepEqual(turn.toolCalls, [{ id: 'tu_2', name: 'submit_result', arguments: { decision: 'ok' } }]);
  const { body } = calls[0];
  assert.deepEqual(body.toolConfig.tools[0].toolSpec, { name: 'acme__get_policy', description: 'Looks up a policy', inputSchema: { json: TOOLS[0].inputSchema } });
  assert.deepEqual(body.messages[1].content[1], { toolUse: { toolUseId: 'call_1', name: 'acme__get_policy', input: { policyNumber: 'P-1' } } });
  assert.deepEqual(body.messages[2].content, [{ toolResult: { toolUseId: 'call_1', content: [{ text: 'boom' }], status: 'error' } }]);
});
