/*
 * Seeds the demo connections ("connected by Acme admin") through the admin API, so their
 * credentials go through the same write-only, encrypted path as anything entered in the app:
 * Slack, Email and Salesforce (REST presets pointing at the local mocks) and Acme Fraud Check (an
 * MCP server, whose tools are discovered). Idempotent: existing connections are left alone (old
 * app connections were already migrated to the presets by the gateway). HubSpot and Acme Policy
 * Admin aren't seeded; adding them in the app is part of the demo.
 */
import { pathToFileURL } from 'node:url';
import { createLogger, loadEnv, requireEnv } from '../lib/node.js';

export function demoConnections(env) {
  const mocks = (env.MOCKS_URL || `http://localhost:${env.MOCKS_PORT || 8792}`).replace(/\/$/, '');
  // REST presets (gateway/presets.js fills in the base URL, auth and actions from MOCKS_URL)
  return [
    {
      id: 'slack', type: 'rest', preset: 'slack', mock: true, baseUrl: `${mocks}/slack/api`, credential: env.MOCK_SLACK_WEBHOOK_TOKEN,
    },
    {
      id: 'email', type: 'rest', preset: 'email', mock: true, baseUrl: `${mocks}/email/v1`, credential: env.MOCK_EMAIL_API_KEY,
    },
    {
      id: 'salesforce',
      type: 'rest',
      preset: 'salesforce',
      mock: true,
      baseUrl: `${mocks}/salesforce/services/data/v60.0`,
      credential: env.MOCK_SALESFORCE_TOKEN,
    },
    {
      id: 'acme-fraud-check',
      type: 'mcp',
      name: 'Acme Fraud Check',
      description: "Acme's own claims tools over MCP: fraud check, claim history, policy lookup. Local mock server, no AI.",
      mock: true,
      url: env.ACME_FRAUD_MCP_URL || `http://localhost:${env.ACME_FRAUD_PORT || 8791}/mcp`,
      auth: { type: 'bearer' },
      credential: env.ACME_FRAUD_API_KEY,
    },
  ];
}

export async function seedDemo(env, log = () => {}) {
  const api = `${env.GATEWAY_PUBLIC_URL.replace(/\/$/, '')}/adobe/forms/af/admin`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${env.ADMIN_DEV_TOKEN}` };
  const existing = await fetch(`${api}/connections`, { headers });
  if (!existing.ok) throw new Error(`Seeding failed: GET connections returned HTTP ${existing.status}`);
  const current = (await existing.json()).connections;
  const ids = new Set(current.map((c) => c.id));
  const created = [];
  await Promise.all(demoConnections(env).filter((c) => !ids.has(c.id)).map(async (connection) => {
    const response = await fetch(`${api}/connections`, { method: 'POST', headers, body: JSON.stringify(connection) });
    if (!response.ok) throw new Error(`Seeding ${connection.id} failed: HTTP ${response.status} ${await response.text()}`);
    created.push(connection.id);
  }));
  // MCP servers: discover their tools once
  const undiscovered = demoConnections(env).filter((c) => c.type === 'mcp'
    && (created.includes(c.id) || !current.find((x) => x.id === c.id)?.discoveredAt));
  await Promise.all(undiscovered.map(async ({ id }) => {
    const response = await fetch(`${api}/connections/${id}/discover`, { method: 'POST', headers });
    if (!response.ok) log(`couldn't discover the tools of ${id}: HTTP ${response.status}`);
  }));
  if (created.length) log(`seeded demo connections: ${created.join(', ')}`);
  return created;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnv();
  requireEnv('ADMIN_DEV_TOKEN');
  await seedDemo(process.env, createLogger('seed'));
}
