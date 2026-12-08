/*
 * Seeds the demo connections ("connected by Acme admin") through the admin API, so their
 * credentials go through the same write-only, encrypted path as anything entered in the app.
 * Idempotent: existing connections are left alone.
 */
import { pathToFileURL } from 'node:url';
import { createLogger, loadEnv, requireEnv } from '../lib/node.js';

export function demoConnections(env) {
  const mocks = (env.MOCKS_URL || `http://localhost:${env.MOCKS_PORT || 8792}`).replace(/\/$/, '');
  return [
    {
      id: 'slack',
      type: 'slack',
      name: 'Slack: #claims-review (mock workspace)',
      mock: true,
      config: { channel: '#claims-review' },
      credential: `${mocks}/slack/services/T0MOCK/B0MOCK/${env.MOCK_SLACK_WEBHOOK_TOKEN}`,
    },
    {
      id: 'email',
      type: 'email',
      name: 'Email (mock email service)',
      mock: true,
      config: { apiUrl: `${mocks}/email/v1/send`, from: 'claims@acme-insurance.example' },
      credential: env.MOCK_EMAIL_API_KEY,
    },
    {
      id: 'salesforce',
      type: 'salesforce',
      name: 'Salesforce (mock org)',
      mock: true,
      config: { instanceUrl: `${mocks}/salesforce`, apiVersion: '60.0' },
      credential: env.MOCK_SALESFORCE_TOKEN,
    },
  ];
}

export async function seedDemo(env, log = () => {}) {
  const api = `${env.GATEWAY_PUBLIC_URL.replace(/\/$/, '')}/adobe/forms/af/admin`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${env.ADMIN_DEV_TOKEN}` };
  const existing = await fetch(`${api}/connections`, { headers });
  if (!existing.ok) throw new Error(`Seeding failed: GET connections returned HTTP ${existing.status}`);
  const ids = new Set((await existing.json()).connections.map((c) => c.id));
  const created = [];
  await Promise.all(demoConnections(env).filter((c) => !ids.has(c.id)).map(async (connection) => {
    const response = await fetch(`${api}/connections`, { method: 'POST', headers, body: JSON.stringify(connection) });
    if (!response.ok) throw new Error(`Seeding ${connection.id} failed: HTTP ${response.status} ${await response.text()}`);
    created.push(connection.id);
  }));
  if (created.length) log(`seeded demo connections: ${created.join(', ')}`);
  return created;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnv();
  requireEnv('ADMIN_DEV_TOKEN');
  await seedDemo(process.env, createLogger('seed'));
}
