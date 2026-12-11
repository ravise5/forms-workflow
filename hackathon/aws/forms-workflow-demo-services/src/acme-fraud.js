/*
 * The customer-owned Acme Fraud Check MCP server as a Lambda function (Function URL): POST /mcp
 * with `Authorization: Bearer <ACME_FRAUD_API_KEY>`, GET /health. Its Function URL + /mcp is
 * the acme-fraud-check connection's URL in AWS. Deterministic, mock data, no AI (agents/acme-fraud-check).
 * Settings: ACME_FRAUD_API_KEY (from the DEMO_SECRET_ID secret); required, since the URL is public.
 */
import { createAcmeFraudHandler } from '../../../agents/acme-fraud-check/handler.js';
import { functionUrlHandler, jsonLog, loadSettings } from './function-url.js';

/** The fraud check's fetch handler. */
export function createFraudHandle(env) {
  if (!env.ACME_FRAUD_API_KEY) throw new Error('Missing settings: ACME_FRAUD_API_KEY');
  return createAcmeFraudHandler({ apiKey: env.ACME_FRAUD_API_KEY, log: jsonLog('acme-fraud') });
}

export const handler = functionUrlHandler(async () => createFraudHandle(await loadSettings()));
