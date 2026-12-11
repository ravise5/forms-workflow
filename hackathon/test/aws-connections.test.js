import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOUD_MOCKS, planChanges, targetConnections } from '../scripts/aws-connections.js';

const CREDENTIALS = {
  MOCK_SLACK_WEBHOOK_TOKEN: 's', MOCK_EMAIL_API_KEY: 'e', MOCK_SALESFORCE_TOKEN: 'f', ACME_FRAUD_API_KEY: 'a',
};

test('moves only the mock connections between local:aws and the cloud mocks', () => {
  const current = [
    { id: 'slack', type: 'rest', baseUrl: 'https://slack.com/api' },
    { id: 'email', type: 'rest', baseUrl: 'http://localhost:3104/email/v1' },
    { id: 'salesforce', type: 'rest', baseUrl: `${CLOUD_MOCKS.mocks}/salesforce/services/data/v60.0` },
    { id: 'acme-fraud-check', type: 'mcp', url: 'http://localhost:3105/mcp' },
    { id: 'resend', type: 'rest', baseUrl: 'https://api.resend.com' },
  ];
  const plan = planChanges(current, targetConnections('cloud', CREDENTIALS));
  assert.deepEqual(plan.map((p) => [p.id, p.to, p.unchanged]), [
    ['email', `${CLOUD_MOCKS.mocks}/email/v1`, false],
    ['salesforce', `${CLOUD_MOCKS.mocks}/salesforce/services/data/v60.0`, true],
    ['acme-fraud-check', CLOUD_MOCKS.fraud, false],
  ]);
  const back = planChanges(current, targetConnections('local', CREDENTIALS));
  assert.deepEqual(back.map((p) => [p.id, p.to]), [
    ['email', 'http://localhost:3104/email/v1'],
    ['salesforce', 'http://localhost:3104/salesforce/services/data/v60.0'],
    ['acme-fraud-check', 'http://localhost:3105/mcp'],
  ]);
});
