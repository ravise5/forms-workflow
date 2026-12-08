import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkClaimFraud, getClaimHistory, getPolicy } from '../agents/acme-fraud-check/assess.js';
import { server } from '../agents/acme-fraud-check/mcp.js';

const now = Date.parse('2026-12-07T10:00:00Z');
const demoClaim = {
  policyNumber: 'P-88231', incidentDate: '2026-12-05', amount: 3400, photoCount: 2,
};

test('rates the demo claim as low risk with confidence 0.91', () => {
  const result = checkClaimFraud(demoClaim, { now });
  assert.deepEqual([result.decision, result.confidence, result.nextAction, result.riskScore], ['low_risk', 0.91, 'continue', 12]);
});

test('routes risky claims to a human instead of rejecting them', () => {
  const result = checkClaimFraud({ ...demoClaim, policyNumber: 'P-66666', photoCount: 0 }, { now });
  assert.equal(result.decision, 'high_risk');
  assert.equal(result.nextAction, 'needs_human');
  assert.equal(result.findings.length, 3);
  assert.equal(getClaimHistory({ policyNumber: 'p-66666' }, { now }).claimsLast12Months, 2);
  assert.deepEqual([getPolicy({ policyNumber: 'P-30017' }).status, getPolicy({ policyNumber: 'X' }).found], ['lapsed', false]);
});

test('serves the tools over MCP', async () => {
  const init = await server.handleRpc({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(await server.handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const { tools } = (await server.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result;
  assert.deepEqual(tools.map((t) => t.name), ['check_claim_fraud', 'get_claim_history', 'get_policy']);
  assert.ok(tools.every((t) => !t.handler && t.inputSchema.type === 'object'));
  const call = await server.handleRpc({
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_policy', arguments: { policyNumber: 'P-88231' } },
  });
  assert.deepEqual([call.result.isError, call.result.structuredContent.deductible], [false, 500]);
  const invalid = await server.handleRpc({
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'check_claim_fraud', arguments: {} },
  });
  assert.deepEqual([invalid.result.isError, invalid.result.content[0].text], [true, 'Missing required arguments: policyNumber']);
  assert.equal((await server.handleRpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).error.code, -32601);
});
