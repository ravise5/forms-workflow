/*
 * Pluggable LLM provider, configured by env. Off by default. When it's off, or a call fails,
 * callers fall back to rule-based logic and say so; nothing in this project presents rule-based
 * output as AI.
 *
 *   LLM_API             openai-chat (default): OpenAI-compatible Chat Completions
 *                       anthropic-messages: Anthropic Messages API (Anthropic, or Amazon Bedrock
 *                         at https://bedrock-mantle.{region}.api.aws/anthropic/v1)
 *                       bedrock-converse: Amazon Bedrock Converse API
 *                         (https://bedrock-runtime.{region}.amazonaws.com, model as an inference
 *                         profile such as us.anthropic.…)
 *   LLM_BASE_URL        e.g. https://api.openai.com/v1,
 *                       https://bedrock-runtime.{region}.amazonaws.com/openai/v1 (Bedrock),
 *                       https://{resource}.openai.azure.com/openai/deployments/{deployment} (Azure)
 *   LLM_API_KEY         API key
 *   LLM_MODEL           model name or id (Azure ignores it)
 *   LLM_API_KEY_HEADER  "authorization" (default, Bearer), "api-key" (Azure), "x-api-key" (Anthropic)
 *   LLM_QUERY           extra query string, e.g. "api-version=2024-10-21" for Azure
 *   LLM_VISION          "true" to send image attachments (png, jpeg, webp, gif) to the model
 *   LLM_TIMEOUT_MS      request timeout, default 120000
 *   LLM_MAX_TOKENS      output limit for anthropic-messages and bedrock-converse, default 8192
 *   LLM_ANTHROPIC_VERSION  anthropic-version header, default 2023-06-01
 *
 * Optional parameters: `temperature: 0` (every API) and, for openai-chat, JSON mode
 * (`response_format: {type: "json_object"}`). Some models reject them with HTTP 400 (Claude Opus
 * 5.5 on Bedrock: "`temperature` is deprecated"; some Bedrock models: response_format). Then the
 * request is retried once without the ones the error names (all of them if it names none), and
 * when that works they're left out for the rest of the process.
 * Every prompt asks for JSON; the reply is read by extractJsonObject(), which skips reasoning
 * blocks, code fences and prose around the object.
 *
 * Two calls:
 *   completeJson({system, user, signal?})  one turn, returns the JSON object in the reply
 *                                          (an aborted signal fails it with reason "cancelled")
 *   chat({system, messages, tools})        one turn of a tool-using conversation (native tool
 *                                          calling of each API), returns {text, toolCalls, stop}
 * chat() takes messages in one format for every API:
 *   {role: 'user', content: string | [{type: 'text', text} | {type: 'image_url', image_url: {url: 'data:…'}}]}
 *   {role: 'assistant', text, toolCalls: [{id, name, arguments}]}
 *   {role: 'tool', results: [{id, content: string, isError}], text?}   tool results (and an optional note)
 *
 * Failures are LlmErrors with a short `reason` ("HTTP 400", "timeout", "invalid JSON", …) that
 * callers show in labels such as "LLM failed (HTTP 400)".
 */
export const LLM_APIS = ['openai-chat', 'anthropic-messages', 'bedrock-converse'];

export class LlmError extends Error {
  constructor(message, { reason = 'error', status } = {}) {
    super(message);
    this.reason = reason;
    if (status !== undefined) this.status = status;
  }
}

/** Short reason for a failed LLM call, for labels such as "LLM failed (HTTP 400)". */
export function llmFailureReason(error) {
  return error instanceof LlmError ? error.reason : 'error';
}

// the start of a provider's error body, for logs and fallback details (never for labels)
const snippet = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);

/** End index of the balanced {...} starting at `start`, or -1 if it never closes. */
function balancedEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '{') {
      depth += 1;
    } else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * First top-level balanced {...} in the text that parses as a JSON object, or null. Never returns
 * an object nested in a broken or unfinished one.
 */
function firstJsonObject(text) {
  let start = text.indexOf('{');
  while (start !== -1) {
    const end = balancedEnd(text, start);
    if (end === -1) return null;
    try {
      const value = JSON.parse(text.slice(start, end + 1));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch (e) {
      // not JSON: look after it
    }
    start = text.indexOf('{', end + 1);
  }
  return null;
}

/**
 * Reads the JSON object out of a model's reply: drops <reasoning>/<thinking> blocks and code
 * fences, then takes the first balanced JSON object.
 * @returns {Object|null}
 */
export function extractJsonObject(text) {
  const cleaned = String(text ?? '')
    .replace(/<(reasoning|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/```(?:json)?/gi, '')
    .trim();
  try {
    const value = JSON.parse(cleaned);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch (e) {
    // look for an object inside
  }
  return firstJsonObject(cleaned);
}

export function llmStatus(env) {
  const configured = Boolean(env.LLM_BASE_URL && env.LLM_API_KEY && env.LLM_MODEL);
  const api = env.LLM_API || 'openai-chat';
  let host = null;
  try {
    host = env.LLM_BASE_URL ? new URL(env.LLM_BASE_URL).host : null;
  } catch (e) {
    host = null;
  }
  return {
    configured,
    api,
    model: configured ? env.LLM_MODEL : null,
    host,
    vision: configured && env.LLM_VISION === 'true',
    label: configured ? `LLM: ${env.LLM_MODEL} via ${host} (${api})` : 'No LLM provider configured',
  };
}

const IMAGE_FORMATS = {
  'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp',
};

/** Splits user content (a string or OpenAI-style parts) into text and base64 images. */
function readParts(user) {
  const parts = typeof user === 'string' ? [{ type: 'text', text: user }] : (user || []);
  return parts.map((part) => {
    if (part.type !== 'image_url') return { type: 'text', text: String(part.text ?? '') };
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(part.image_url?.url || '');
    return match && IMAGE_FORMATS[match[1]] ? { type: 'image', mediaType: match[1], data: match[2] } : null;
  }).filter(Boolean);
}

const parseArguments = (value) => {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
};

// Per API: where to send the request, the body (from the common message format) and the reply.
const APIS = {
  'openai-chat': {
    path: () => '/chat/completions',
    body: ({
      model, system, messages, tools, temperature, jsonMode,
    }) => ({
      model,
      ...(temperature !== undefined && { temperature }),
      ...(jsonMode && !tools?.length && { response_format: { type: 'json_object' } }),
      messages: [{ role: 'system', content: system }, ...messages.flatMap((m) => {
        if (m.role === 'assistant') {
          return [{
            role: 'assistant',
            content: m.text || null,
            ...(m.toolCalls?.length && {
              tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
            }),
          }];
        }
        if (m.role === 'tool') {
          return [
            ...m.results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.content })),
            ...(m.text ? [{ role: 'user', content: m.text }] : []),
          ];
        }
        return [{ role: 'user', content: m.content }];
      })],
      ...(tools?.length && {
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
      }),
    }),
    parse: (reply) => {
      const choice = reply.choices?.[0] || {};
      const { content } = choice.message || {};
      return {
        text: Array.isArray(content) ? content.map((c) => c.text || '').join('') : (content || ''),
        toolCalls: (choice.message?.tool_calls || []).map((c) => ({
          id: c.id, name: c.function?.name, arguments: parseArguments(c.function?.arguments),
        })),
        stop: choice.finish_reason,
      };
    },
  },
  'anthropic-messages': {
    path: () => '/messages',
    headers: (env) => ({ 'anthropic-version': env.LLM_ANTHROPIC_VERSION || '2023-06-01' }),
    body: ({
      model, system, messages, tools, temperature, maxTokens,
    }) => ({
      model,
      max_tokens: maxTokens,
      ...(temperature !== undefined && { temperature }),
      system,
      messages: messages.map((m) => {
        if (m.role === 'assistant') {
          return {
            role: 'assistant',
            content: [
              ...(m.text ? [{ type: 'text', text: m.text }] : []),
              ...(m.toolCalls || []).map((c) => ({
                type: 'tool_use', id: c.id, name: c.name, input: c.arguments,
              })),
            ],
          };
        }
        if (m.role === 'tool') {
          return {
            role: 'user',
            content: [
              ...m.results.map((r) => ({
                type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.isError && { is_error: true }),
              })),
              ...(m.text ? [{ type: 'text', text: m.text }] : []),
            ],
          };
        }
        return {
          role: 'user',
          content: readParts(m.content).map((p) => (p.type === 'text'
            ? { type: 'text', text: p.text }
            : { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } })),
        };
      }),
      ...(tools?.length && { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) }),
    }),
    parse: (reply) => {
      const blocks = Array.isArray(reply.content) ? reply.content : [];
      return {
        text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
        toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, arguments: parseArguments(b.input) })),
        stop: reply.stop_reason,
      };
    },
  },
  'bedrock-converse': {
    path: (model) => `/model/${encodeURIComponent(model)}/converse`,
    body: ({
      system, messages, tools, temperature, maxTokens,
    }) => ({
      system: [{ text: system }],
      messages: messages.map((m) => {
        if (m.role === 'assistant') {
          return {
            role: 'assistant',
            content: [
              ...(m.text ? [{ text: m.text }] : []),
              ...(m.toolCalls || []).map((c) => ({ toolUse: { toolUseId: c.id, name: c.name, input: c.arguments } })),
            ],
          };
        }
        if (m.role === 'tool') {
          return {
            role: 'user',
            content: [
              ...m.results.map((r) => ({
                toolResult: { toolUseId: r.id, content: [{ text: r.content }], ...(r.isError && { status: 'error' }) },
              })),
              ...(m.text ? [{ text: m.text }] : []),
            ],
          };
        }
        return {
          role: 'user',
          content: readParts(m.content).map((p) => (p.type === 'text'
            ? { text: p.text }
            : { image: { format: IMAGE_FORMATS[p.mediaType], source: { bytes: p.data } } })),
        };
      }),
      inferenceConfig: { maxTokens, ...(temperature !== undefined && { temperature }) },
      ...(tools?.length && {
        toolConfig: {
          tools: tools.map((t) => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.inputSchema } } })),
        },
      }),
    }),
    parse: (reply) => {
      const blocks = reply.output?.message?.content || [];
      return {
        text: blocks.filter((b) => typeof b.text === 'string').map((b) => b.text).join(''),
        toolCalls: blocks.filter((b) => b.toolUse).map((b) => ({
          id: b.toolUse.toolUseId, name: b.toolUse.name, arguments: parseArguments(b.toolUse.input),
        })),
        stop: reply.stopReason,
      };
    },
  },
};

const TRUNCATED = ['max_tokens', 'length'];

/**
 * @returns {Object|null} Provider, or null when not configured
 */
export function createLlm(env, { fetchImpl = (...args) => fetch(...args) } = {}) {
  const status = llmStatus(env);
  if (!status.configured) {
    return null;
  }
  const api = APIS[status.api];
  if (!api || !Object.hasOwn(APIS, status.api)) {
    throw new Error(`LLM_API must be one of ${LLM_APIS.join(', ')}`);
  }
  const base = env.LLM_BASE_URL.replace(/\/$/, '');
  const url = `${base}${api.path(env.LLM_MODEL)}${env.LLM_QUERY ? `?${env.LLM_QUERY}` : ''}`;
  const keyHeader = (env.LLM_API_KEY_HEADER || 'authorization').toLowerCase();
  const authHeaders = keyHeader === 'authorization'
    ? { authorization: `Bearer ${env.LLM_API_KEY}` }
    : { [keyHeader]: env.LLM_API_KEY };
  const defaultTimeoutMs = Number(env.LLM_TIMEOUT_MS || 120000);
  const maxTokens = Number(env.LLM_MAX_TOKENS || 8192);
  // optional parameters still sent; dropped for good once the provider rejected them
  const optional = new Set(status.api === 'openai-chat' ? ['temperature', 'response_format'] : ['temperature']);

  async function send(body, timeoutMs, signal) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        // the caller's signal (e.g. the user cancelled) stops the request too
        signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', ...authHeaders, ...api.headers?.(env) },
        body: JSON.stringify(body),
      });
      return { response, text: await response.text() };
    } catch (e) {
      if (signal?.aborted) throw new LlmError('LLM request cancelled', { reason: 'cancelled' });
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        throw new LlmError(`LLM request timed out after ${timeoutMs} ms`, { reason: 'timeout' });
      }
      throw new LlmError(`LLM request failed: ${e.message}`, { reason: 'network error' });
    }
  }

  /** Sends a request and returns the parsed turn: {text, toolCalls, stop}. */
  async function turn({
    system, messages, tools, temperature = 0, timeoutMs = defaultTimeoutMs, signal,
  }) {
    const request = (params) => send(api.body({
      model: env.LLM_MODEL,
      system,
      messages,
      tools,
      maxTokens,
      temperature: params.has('temperature') ? temperature : undefined,
      jsonMode: params.has('response_format'),
    }), timeoutMs, signal);
    // a 400 may be an unsupported optional parameter: retry without the ones the error names
    // (all if it names none), at most once per parameter, and remember what worked
    const params = new Set(optional);
    const dropped = [];
    let { response, text } = await request(params);
    while (response.status === 400 && params.size) {
      const body = text;
      const named = [...params].filter((name) => body.includes(name));
      (named.length ? named : [...params]).forEach((name) => {
        params.delete(name);
        dropped.push(name);
      });
      // eslint-disable-next-line no-await-in-loop
      ({ response, text } = await request(params));
    }
    if (response.ok) dropped.forEach((name) => optional.delete(name));
    if (!response.ok) {
      const detail = snippet(text);
      throw new LlmError(`LLM request failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`, {
        reason: `HTTP ${response.status}`, status: response.status,
      });
    }
    let reply;
    try {
      reply = JSON.parse(text);
    } catch (e) {
      throw new LlmError('LLM response was not JSON', { reason: 'invalid JSON' });
    }
    const parsed = api.parse(reply);
    if (TRUNCATED.includes(parsed.stop) && !parsed.toolCalls.length) {
      throw new LlmError('LLM reply was cut off at the output limit; raise LLM_MAX_TOKENS', { reason: 'output too long' });
    }
    return parsed;
  }

  return {
    ...status,
    /** openai-chat only: false once the provider rejected `response_format` (for this process). */
    get jsonMode() {
      return optional.has('response_format');
    },
    /** Optional parameters that are still sent. */
    get optionalParams() {
      return [...optional];
    },
    /**
     * Asks for a JSON object.
     * @param {Object} options
     * @param {string} options.system - System prompt
     * @param {Array|string} options.user - User content (string or OpenAI-style content parts)
     * @returns {Promise<Object>} Parsed JSON object
     */
    async completeJson({
      system, user, temperature = 0, timeoutMs, signal,
    }) {
      const { text } = await turn({
        system, messages: [{ role: 'user', content: user }], temperature, timeoutMs, signal,
      });
      const parsed = extractJsonObject(text);
      if (!parsed) throw new LlmError('LLM reply had no JSON object', { reason: 'invalid JSON' });
      return parsed;
    },
    /**
     * One turn of a tool-using conversation, with the API's native tool calling.
     * @param {Object} options
     * @param {string} options.system
     * @param {Array} options.messages - See the message format at the top of this file
     * @param {Array} options.tools - [{name, description, inputSchema}]; names: [a-zA-Z0-9_-]{1,64}
     * @param {number} [options.timeoutMs]
     * @returns {Promise<{text: string, toolCalls: Array<{id, name, arguments}>, stop: string}>}
     */
    chat({
      system, messages, tools = [], temperature = 0, timeoutMs, signal,
    }) {
      return turn({
        system, messages, tools, temperature, timeoutMs, signal,
      });
    },
  };
}
