/*
 * Pluggable LLM provider: any OpenAI-compatible Chat Completions endpoint, configured by env.
 * Off by default. When it's off, callers must fall back to rule-based logic and say so; nothing
 * in this project presents rule-based output as AI.
 *
 *   LLM_BASE_URL        e.g. https://api.openai.com/v1, or an Azure OpenAI deployment URL
 *                       (https://{resource}.openai.azure.com/openai/deployments/{deployment})
 *   LLM_API_KEY         API key
 *   LLM_MODEL           model name (sent as "model"; Azure ignores it)
 *   LLM_API_KEY_HEADER  "authorization" (default, Bearer) or "api-key" (Azure)
 *   LLM_QUERY           extra query string, e.g. "api-version=2024-10-21" for Azure
 *   LLM_VISION          "true" to send image attachments (png, jpeg, webp, gif) to the model
 *   LLM_TIMEOUT_MS      request timeout, default 60000
 */
export class LlmError extends Error {}

export function llmStatus(env) {
  const configured = Boolean(env.LLM_BASE_URL && env.LLM_API_KEY && env.LLM_MODEL);
  let host = null;
  try {
    host = env.LLM_BASE_URL ? new URL(env.LLM_BASE_URL).host : null;
  } catch (e) {
    host = null;
  }
  return {
    configured,
    model: configured ? env.LLM_MODEL : null,
    host,
    vision: configured && env.LLM_VISION === 'true',
    label: configured ? `LLM: ${env.LLM_MODEL} via ${host}` : 'No LLM provider configured',
  };
}

/**
 * @returns {Object|null} Provider, or null when not configured
 */
export function createLlm(env, { fetchImpl = (...args) => fetch(...args) } = {}) {
  const status = llmStatus(env);
  if (!status.configured) {
    return null;
  }
  const base = env.LLM_BASE_URL.replace(/\/$/, '');
  const url = `${base}/chat/completions${env.LLM_QUERY ? `?${env.LLM_QUERY}` : ''}`;
  const keyHeader = (env.LLM_API_KEY_HEADER || 'authorization').toLowerCase();
  const authHeaders = keyHeader === 'authorization'
    ? { authorization: `Bearer ${env.LLM_API_KEY}` }
    : { [keyHeader]: env.LLM_API_KEY };
  const timeoutMs = Number(env.LLM_TIMEOUT_MS || 60000);

  return {
    ...status,
    /**
     * Asks for a JSON object.
     * @param {Object} options
     * @param {string} options.system - System prompt
     * @param {Array|string} options.user - User content (string or OpenAI content parts)
     * @returns {Promise<Object>} Parsed JSON object
     */
    async completeJson({ system, user, temperature = 0 }) {
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'content-type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            model: env.LLM_MODEL,
            temperature,
            response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          }),
        });
      } catch (e) {
        throw new LlmError(`LLM request failed: ${e.message}`);
      }
      const text = await response.text();
      if (!response.ok) {
        throw new LlmError(`LLM request failed: HTTP ${response.status}`);
      }
      let content;
      try {
        content = JSON.parse(text).choices?.[0]?.message?.content;
        const parsed = JSON.parse(String(content).replace(/^```(?:json)?\s*|\s*```$/g, ''));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        return parsed;
      } catch (e) {
        throw new LlmError('LLM response was not a JSON object');
      }
    },
  };
}
