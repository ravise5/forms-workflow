// Minimal MCP client (Streamable HTTP) used by the engine simulator to call customer agents.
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
 * Initializes an MCP session and calls one tool.
 * @returns {Promise<Object>} The tool's structured result
 */
export default async function callMcpTool(url, {
  name, args, apiKey, clientName = 'engine-simulator',
}) {
  let sessionId;
  let protocolVersion;
  let nextId = 1;
  const send = async (method, params, { notification = false } = {}) => {
    const message = { jsonrpc: '2.0', method, ...(params && { params }) };
    if (!notification) {
      message.id = nextId;
      nextId += 1;
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(apiKey && { authorization: `Bearer ${apiKey}` }),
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
      return null;
    }
    const reply = await readReply(response, message.id);
    if (reply?.error) {
      throw new Error(`MCP ${method} error: ${reply.error.message}`);
    }
    return reply?.result;
  };

  ({ protocolVersion } = await send('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: clientName, version: '0.1.0' },
  }));
  await send('notifications/initialized', undefined, { notification: true });
  const result = await send('tools/call', { name, arguments: args });
  if (result?.isError) {
    throw new Error(`Tool ${name} failed: ${result.content?.[0]?.text}`);
  }
  return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || 'null');
}
