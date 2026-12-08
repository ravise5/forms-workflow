/*
 * Minimal MCP client (Streamable HTTP transport; JSON or SSE-framed responses): initialize, list
 * tools, call a tool, close the session. Used by the gateway for MCP connections.
 */
const PROTOCOL_VERSION = '2025-06-18';

async function readReply(response, id) {
  const text = await response.text();
  if ((response.headers.get('content-type') || '').includes('text/event-stream')) {
    return text.split(/\r?\n\r?\n/)
      .map((block) => block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n'))
      .filter(Boolean)
      .map((data) => JSON.parse(data))
      .find((message) => message.id === id);
  }
  return text ? JSON.parse(text) : null;
}

/**
 * Opens an MCP session.
 * @param {string} url - MCP endpoint
 * @param {Object} [options]
 * @param {Object} [options.headers] - Extra headers, e.g. authorization
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 */
export async function connectMcp(url, {
  headers = {}, fetchImpl = (...args) => fetch(...args), timeoutMs = 15000, clientName = 'aem-forms-gateway',
} = {}) {
  let sessionId;
  let protocolVersion;
  let nextId = 1;
  const send = async (method, params, { notification = false } = {}) => {
    const message = { jsonrpc: '2.0', method, ...(params && { params }) };
    if (!notification) {
      message.id = nextId;
      nextId += 1;
    }
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
        ...(sessionId && { 'mcp-session-id': sessionId }),
        ...(protocolVersion && { 'mcp-protocol-version': protocolVersion }),
      },
      body: JSON.stringify(message),
    });
    if (!response.ok) {
      throw new Error(`MCP ${method} failed: HTTP ${response.status}`);
    }
    sessionId = response.headers.get('mcp-session-id') || sessionId;
    if (notification) {
      await response.text();
      return null;
    }
    const reply = await readReply(response, message.id);
    if (reply?.error) {
      throw new Error(`MCP ${method} error: ${reply.error.message}`);
    }
    return reply?.result;
  };

  const init = await send('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: clientName, version: '0.2.0' },
  });
  protocolVersion = init?.protocolVersion;
  await send('notifications/initialized', undefined, { notification: true });

  return {
    serverInfo: init?.serverInfo || {},
    instructions: init?.instructions,
    async listTools() {
      const result = await send('tools/list', {});
      return result?.tools || [];
    },
    /**
     * Calls a tool. A tool error isn't thrown: it's returned with isError, so it can be shown to
     * the caller (or a model) as the tool's answer.
     * @returns {Promise<{isError: boolean, result: *, text: string}>}
     */
    async callTool(name, args, { meta } = {}) {
      const result = await send('tools/call', { name, arguments: args || {}, ...(meta && { _meta: meta }) });
      const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      let value = result?.structuredContent;
      if (value === undefined) {
        try {
          value = JSON.parse(text);
        } catch (e) {
          value = text;
        }
      }
      return { isError: Boolean(result?.isError), result: value, text };
    },
    /** Ends the session on the server, if it issued one (errors are ignored). */
    async close() {
      if (!sessionId) return;
      const id = sessionId;
      sessionId = undefined;
      try {
        const response = await fetchImpl(url, {
          method: 'DELETE',
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
          headers: {
            ...headers,
            'mcp-session-id': id,
            ...(protocolVersion && { 'mcp-protocol-version': protocolVersion }),
          },
        });
        await response.text();
      } catch (e) {
        // the server ends idle sessions itself
      }
    },
  };
}
