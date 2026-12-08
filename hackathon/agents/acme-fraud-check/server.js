/*
 * Mock Acme Fraud Check MCP server (Streamable HTTP, JSON responses).
 *   POST /mcp  MCP; requires `Authorization: Bearer <ACME_FRAUD_API_KEY>` when the key is set
 */
import { mcpHttpHandler } from '../../lib/mcp-server.js';
import {
  createLogger, loadEnv, serveHandler,
} from '../../lib/node.js';
import { server } from './mcp.js';

loadEnv();
const log = createLogger('acme-fraud');
const port = Number(process.env.ACME_FRAUD_PORT || 8791);
const apiKey = process.env.ACME_FRAUD_API_KEY;
const mcp = mcpHttpHandler({
  ...server,
  async handleRpc(message) {
    const reply = await server.handleRpc(message);
    if (message?.method === 'tools/call') log(`tools/call ${message.params?.name}`, reply?.result?.structuredContent ?? reply?.error);
    return reply;
  },
}, apiKey);

serveHandler(async (request) => {
  const { pathname } = new URL(request.url);
  if (pathname === '/health') return Response.json({ ok: true });
  if (pathname === '/mcp') return mcp(request);
  return Response.json({ error: 'not_found' }, { status: 404 });
}, {
  port,
  log,
  onListen: () => {
    log(`MCP endpoint http://localhost:${port}/mcp (tools: check_claim_fraud, get_claim_history, get_policy)`);
    if (!apiKey) log('warning: ACME_FRAUD_API_KEY is not set, the server accepts unauthenticated calls');
  },
});
