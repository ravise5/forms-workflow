/*
 * Mock Acme Fraud Check agent server.
 *   POST /mcp    MCP over Streamable HTTP (JSON responses, no SSE stream)
 *   POST /agent  Same agent over plain HTTP: agent task request in, agent task response out
 * Requires `Authorization: Bearer <ACME_FRAUD_API_KEY>` (or `x-api-key`) when the key is set.
 */
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { checkClaimFraud } from './assess.js';
import { handleRpc } from './mcp.js';
import {
  bindHost, createLogger, loadEnv, readBody, sendJson,
} from '../../lib/node.js';

loadEnv();
const log = createLogger('acme-fraud');
const port = Number(process.env.ACME_FRAUD_PORT || 8791);
const apiKey = process.env.ACME_FRAUD_API_KEY;

function authorized(req) {
  if (!apiKey) return true;
  const header = req.headers.authorization || '';
  const provided = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-api-key'] || '');
  const expected = Buffer.from(apiKey);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readJson(req) {
  return JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
}

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (!authorized(req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  if (pathname === '/mcp') {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    let message;
    try {
      message = await readJson(req);
    } catch (e) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const response = handleRpc(message);
    if (message?.method === 'tools/call') {
      log('tools/call check_claim_fraud', response?.result?.structuredContent);
    }
    if (!response) {
      res.writeHead(202).end();
      return;
    }
    sendJson(res, 200, response);
    return;
  }
  if (pathname === '/agent' && req.method === 'POST') {
    try {
      const response = checkClaimFraud(await readJson(req));
      log('agent call', response);
      sendJson(res, 200, response);
    } catch (e) {
      sendJson(res, 400, { error: 'invalid_request', message: e.message });
    }
    return;
  }
  sendJson(res, 404, { error: 'not_found' });
}).listen(port, bindHost(), () => {
  log(`MCP endpoint http://localhost:${port}/mcp, HTTP endpoint http://localhost:${port}/agent`);
  if (!apiKey) log('warning: ACME_FRAUD_API_KEY is not set, the agent accepts unauthenticated calls');
});
