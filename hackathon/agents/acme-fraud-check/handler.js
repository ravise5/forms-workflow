/*
 * The Acme Fraud Check MCP server as a fetch handler, for the Node server (server.js) and the
 * demo services Lambda (aws/forms-workflow-demo-services).
 *   GET  /health
 *   POST /mcp     MCP; requires `Authorization: Bearer <apiKey>` when apiKey is set
 */
import { mcpHttpHandler } from '../../lib/mcp-server.js';
import { server } from './mcp.js';

/**
 * @param {Object} [options]
 * @param {string} [options.apiKey] - Bearer token callers must send
 * @param {Function} [options.log] - log(message, details): tool calls and their results
 * @returns {(request: Request) => Promise<Response>}
 */
export function createAcmeFraudHandler({ apiKey, log = () => {} } = {}) {
  const mcp = mcpHttpHandler({
    ...server,
    async handleRpc(message) {
      const reply = await server.handleRpc(message);
      if (message?.method === 'tools/call') log(`tools/call ${message.params?.name}`, reply?.result?.structuredContent ?? reply?.error);
      return reply;
    },
  }, apiKey);
  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return Response.json({ ok: true });
    if (pathname === '/mcp') return mcp(request);
    return Response.json({ error: 'not_found' }, { status: 404 });
  };
}
