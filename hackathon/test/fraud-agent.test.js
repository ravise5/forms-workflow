import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkClaimFraud } from '../agents/acme-fraud-check/assess.js';
import { handleRpc } from '../agents/acme-fraud-check/mcp.js';

const demoClaim = {
  task: 'check_claim_fraud',
  submission: {
    id: 'sub_1042',
    data: {
      policyNumber: 'P-88231', incidentDate: '2026-12-05', amount: 3400, description: 'Rear-ended at signal',
    },
    attachments: [{ name: 'bumper1.jpg', url: 'https://example.test/1' }],
  },
  context: { previousSteps: { damageAssessor: { estimate: 3400 } } },
};
const now = Date.parse('2026-12-07T10:00:00Z');

test('rates the demo claim as low risk with confidence 0.91', () => {
  const result = checkClaimFraud(demoClaim, { now });
  assert.equal(result.decision, 'low_risk');
  assert.equal(result.confidence, 0.91);
  assert.equal(result.nextAction, 'continue');
  assert.equal(result.fields.riskScore, 12);
  assert.equal(result.audit.agent, 'acme-fraud-check');
});

test('routes risky claims to a human instead of rejecting them', () => {
  const result = checkClaimFraud({
    ...demoClaim,
    submission: { ...demoClaim.submission, data: { ...demoClaim.submission.data, policyNumber: 'P-66666' }, attachments: [] },
  }, { now });
  assert.equal(result.decision, 'high_risk');
  assert.equal(result.nextAction, 'needs_human');
  assert.equal(result.fields.findings.length, 2);
});

test('serves the agent as an MCP tool', () => {
  const init = handleRpc({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const { tools } = handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).result;
  assert.deepEqual(tools.map((t) => t.name), ['check_claim_fraud']);

  const call = handleRpc({
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'check_claim_fraud', arguments: demoClaim },
  });
  assert.equal(call.result.isError, false);
  assert.equal(call.result.structuredContent.decision, 'low_risk');
  assert.deepEqual(JSON.parse(call.result.content[0].text).decision, 'low_risk');

  const invalid = handleRpc({
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'check_claim_fraud', arguments: {} },
  });
  assert.equal(invalid.result.isError, true);
  assert.equal(handleRpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' }).error.code, -32601);
});
