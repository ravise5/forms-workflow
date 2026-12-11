/*
 * The demo's mock apps as a Lambda function (Function URL): the Slack, Email and Salesforce APIs
 * the REST presets call, the Slack, Email, Salesforce and HubSpot MCP servers, the Acme Policy
 * Admin REST API and the inbox page (see mocks/apps.js). Its Function URL is DEMO_MOCKS_URL in AWS.
 * Mock data and mock credentials only.
 * Settings: MOCK_SLACK_WEBHOOK_TOKEN, MOCK_EMAIL_API_KEY, MOCK_SALESFORCE_TOKEN,
 * MOCK_HUBSPOT_TOKEN, MOCK_POLICY_ADMIN_KEY (from the DEMO_SECRET_ID secret).
 * The inbox is kept in the function instance's memory: run it with reserved concurrency 1.
 */
import { readFileSync } from 'node:fs';
import { createMockApps } from '../../../mocks/apps.js';
import { functionUrlHandler, jsonLog, loadSettings } from './function-url.js';

export const MOCK_SETTINGS = ['MOCK_SLACK_WEBHOOK_TOKEN', 'MOCK_EMAIL_API_KEY', 'MOCK_SALESFORCE_TOKEN', 'MOCK_HUBSPOT_TOKEN', 'MOCK_POLICY_ADMIN_KEY'];

/** The mock apps' fetch handler. */
export function createMocksHandle(env) {
  const missing = MOCK_SETTINGS.filter((name) => !env[name]);
  if (missing.length) throw new Error(`Missing settings: ${missing.join(', ')}`);
  const { rows: policies } = JSON.parse(readFileSync(new URL('../../../demo/data/policies.json', import.meta.url), 'utf8'));
  return createMockApps({ env, log: jsonLog('mocks'), policies }).handle;
}

export const handler = functionUrlHandler(async () => createMocksHandle(await loadSettings()));
