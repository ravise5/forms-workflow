/*
 * Mock Acme Fraud Check MCP server (Streamable HTTP, JSON responses).
 *   POST /mcp  MCP; requires `Authorization: Bearer <ACME_FRAUD_API_KEY>` when the key is set
 */
import {
  createLogger, loadEnv, serveHandler,
} from '../../lib/node.js';
import { createAcmeFraudHandler } from './handler.js';

loadEnv();
const log = createLogger('acme-fraud');
const port = Number(process.env.ACME_FRAUD_PORT || 8791);
const apiKey = process.env.ACME_FRAUD_API_KEY;

serveHandler(createAcmeFraudHandler({ apiKey, log }), {
  port,
  log,
  onListen: () => {
    log(`MCP endpoint http://localhost:${port}/mcp (tools: check_claim_fraud, get_claim_history, get_policy)`);
    if (!apiKey) log('warning: ACME_FRAUD_API_KEY is not set, the server accepts unauthenticated calls');
  },
});
