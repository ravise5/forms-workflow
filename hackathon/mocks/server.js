// Runs the mock Slack, email, Salesforce and HubSpot apps (APIs and MCP servers) and the Acme Policy Admin REST API on Node.
import { join } from 'node:path';
import {
  createLogger, HACKATHON_DIR, loadEnv, readJsonFile, requireEnv, serveHandler,
} from '../lib/node.js';
import { createMockApps } from './apps.js';

loadEnv();
const log = createLogger('mocks');
const port = Number(process.env.MOCKS_PORT || 8792);
['MOCK_SLACK_WEBHOOK_TOKEN', 'MOCK_EMAIL_API_KEY', 'MOCK_SALESFORCE_TOKEN', 'MOCK_HUBSPOT_TOKEN', 'MOCK_POLICY_ADMIN_KEY'].forEach(requireEnv);

const { rows: policies } = readJsonFile(join(HACKATHON_DIR, 'demo/data/policies.json'), { rows: [] });
const { handle } = createMockApps({ env: process.env, log, policies });
serveHandler(handle, {
  port, log, onListen: () => log(`inbox http://localhost:${port}/, MCP servers /slack/mcp, /email/mcp, /salesforce/mcp, /hubspot/mcp, REST API /policy-admin/v1`),
});
