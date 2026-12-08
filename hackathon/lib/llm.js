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
 * Failures are LlmErrors with a short `reason` ("HTTP 400", "timeout", "invalid JSON", …) that
 * callers show when they fall back to rule-based logic.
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

// Per API: where to send the request, the body, and where the reply's text is.
const APIS = {
  'openai-chat': {
    path: () => '/chat/completions',
    body: ({
      model, system, user, temperature, jsonMode,
    }) => ({
      model,
      ...(temperature !== undefined && { temperature }),
      ...(jsonMode && { response_format: { type: 'json_object' } }),
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
    text: (reply) => reply.choices?.[0]?.message?.content,
  },
  'anthropic-messages': {
    path: () => '/messages',
    headers: (env) => ({ 'anthropic-version': env.LLM_ANTHROPIC_VERSION || '2023-06-01' }),
    body: ({
      model, system, user, temperature, maxTokens,
    }) => ({
      model,
      max_tokens: maxTokens,
      ...(temperature !== undefined && { temperature }),
      system,
      messages: [{
        role: 'user',
        content: readParts(user).map((p) => (p.type === 'text'
          ? { type: 'text', text: p.text }
          : { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } })),
      }],
    }),
    text: (reply) => (Array.isArray(reply.content) ? reply.content : [])
      .filter((block) => block.type === 'text').map((block) => block.text).join(''),
  },
  'bedrock-converse': {
    path: (model) => `/model/${encodeURIComponent(model)}/converse`,
    body: ({
      system, user, temperature, maxTokens,
    }) => ({
      system: [{ text: system }],
      messages: [{
        role: 'user',
        content: readParts(user).map((p) => (p.type === 'text'
          ? { text: p.text }
          : { image: { format: IMAGE_FORMATS[p.mediaType], source: { bytes: p.data } } })),
      }],
      inferenceConfig: { maxTokens, ...(temperature !== undefined && { temperature }) },
    }),
    text: (reply) => (reply.output?.message?.content || [])
      .filter((block) => typeof block.text === 'string').map((block) => block.text).join(''),
  },
};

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
  const timeoutMs = Number(env.LLM_TIMEOUT_MS || 120000);
  const maxTokens = Number(env.LLM_MAX_TOKENS || 8192);
  // optional parameters still sent; dropped for good once the provider rejected them
  const optional = new Set(status.api === 'openai-chat' ? ['temperature', 'response_format'] : ['temperature']);

  async function send(body) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', ...authHeaders, ...api.headers?.(env) },
        body: JSON.stringify(body),
      });
      return { response, text: await response.text() };
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        throw new LlmError(`LLM request timed out after ${timeoutMs} ms`, { reason: 'timeout' });
      }
      throw new LlmError(`LLM request failed: ${e.message}`, { reason: 'network error' });
    }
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
    async completeJson({ system, user, temperature = 0 }) {
      const request = (params) => send(api.body({
        model: env.LLM_MODEL,
        system,
        user,
        maxTokens,
        temperature: params.has('temperature') ? temperature : undefined,
        jsonMode: params.has('response_format'),
      }));
      // a 400 may be an unsupported optional parameter: retry without the ones the error names
      // (all if it names none), at most once per parameter, and remember what worked
      const params = new Set(optional);
      const dropped = [];
      let { response, text } = await request(params);
      while (response.status === 400 && params.size) {
        const named = [...params].filter((name) => text.includes(name));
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
      const stop = reply.stop_reason || reply.stopReason || reply.choices?.[0]?.finish_reason;
      if (['max_tokens', 'length'].includes(stop)) {
        throw new LlmError('LLM reply was cut off at the output limit; raise LLM_MAX_TOKENS', { reason: 'output too long' });
      }
      const parsed = extractJsonObject(api.text(reply));
      if (!parsed) throw new LlmError('LLM reply had no JSON object', { reason: 'invalid JSON' });
      return parsed;
    },
  };
}
