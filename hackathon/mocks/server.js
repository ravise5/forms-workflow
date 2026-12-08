// Runs the mock Slack, email, Salesforce and HubSpot MCP servers on Node.
import {
  createLogger, loadEnv, requireEnv, serveHandler,
} from '../lib/node.js';
import { createMockApps } from './apps.js';

loadEnv();
const log = createLogger('mocks');
const port = Number(process.env.MOCKS_PORT || 8792);
['MOCK_SLACK_WEBHOOK_TOKEN', 'MOCK_EMAIL_API_KEY', 'MOCK_SALESFORCE_TOKEN', 'MOCK_HUBSPOT_TOKEN'].forEach(requireEnv);

const { handle } = createMockApps({ env: process.env, log });
serveHandler(handle, {
  port, log, onListen: () => log(`inbox http://localhost:${port}/, MCP servers /slack/mcp, /email/mcp, /salesforce/mcp, /hubspot/mcp`),
});
