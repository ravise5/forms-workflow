import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { server as acme } from '../agents/acme-fraud-check/mcp.js';
import { createAgentRunner } from '../packages/workflow-runtime/src/agent.js';
import { createEngine } from '../engine/engine.js';
import { createScriptedLlm } from '../scripts/scripted-llm.js';
import { createAssessor } from '../packages/workflow-runtime/src/steps.js';
import { generateKey } from '../packages/workflow-runtime/src/crypto-box.js';
import { generateSecret, signHeaders } from '../lib/webhooks.js';

const definition = JSON.parse(readFileSync(new URL('../workflows/claims-triage.json', import.meta.url), 'utf8'));
const ENV = { ENGINE_ADMIN_KEY: 'admin', ENGINE_MASTER_KEY: generateKey(), ENGINE_PUBLIC_URL: 'https://engine.test' };
const WEBHOOK_SECRET = generateSecret();

async function setup() {
  const gatewayCalls = [];
  const state = {};
  const engine = await createEngine({
    state,
    save: () => {},
    env: ENV,
    steps: {
      assess: createAssessor({ llm: null }),
      lookup: async () => ({ output: { found: true, status: 'active', deductible: 500 }, source: { type: 'table', label: 't' } }),
      runAgent: createAgentRunner({ llm: createScriptedLlm() }),
    },
    fetchImpl: async (url, init) => {
      gatewayCalls.push({ url, method: init.method, auth: init.headers.authorization });
      const tool = /\/connections\/acme-fraud-check\/tools\/(\w+)$/.exec(url);
      if (tool) {
        const reply = await acme.handleRpc({
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool[1], arguments: JSON.parse(init.body).arguments },
        });
        return Response.json({ isError: reply.result.isError, result: reply.result.structuredContent, durationMs: 2 });
      }
      if (url.includes('/connections/acme-fraud-check/tools?')) return Response.json({ tools: acme.tools });
      if (url.endsWith('/resume-links')) return Response.json({ url: 'https://site.test/review?resume=t' });
      // REST actions (emails, the review request, the case): the gateway's answer
      if (/\/connections\/[\w-]+\/actions\/\w+$/.test(url)) {
        return Response.json({
          ok: true, status: 200, output: { httpStatus: 200 }, request: { method: 'POST', url: 'https://api.test/x', headers: {} }, response: { status: 200 }, durationMs: 1,
        });
      }
      return Response.json({ ok: true });
    },
  });
  const admin = (method, path, body) => engine.handle(new Request(`https://engine.test/api/${path}`, {
    method, headers: { authorization: 'Bearer admin', 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  }));
  return {
    engine, admin, state, gatewayCalls,
  };
}

const event = {
  type: 'com.adobe.forms.submission.created',
  data: {
    submissionId: 'sub_1',
    data: {
      policyNumber: 'P-10442', incidentDate: new Date().toISOString().slice(0, 10), description: 'windshield chip', email: 'm@e.test', photos: [{ name: 'a.svg', url: 'https://gw.test/a' }],
    },
    attachments: [],
  },
};

async function webhook(engine, id, secret = WEBHOOK_SECRET) {
  const body = JSON.stringify(event);
  return engine.handle(new Request(`https://engine.test/webhooks/${id}`, {
    method: 'POST', headers: await signHeaders(secret, { id: 'evt_1', body }), body,
  }));
}

test('stores workflows with their secrets encrypted', async () => {
  const { admin, state } = await setup();
  assert.equal((await admin('PUT', 'workflows/wf_1', { definition })).status, 400, 'secrets are required for a new workflow');
  const response = await admin('PUT', 'workflows/wf_1', {
    definition, webhookSecret: WEBHOOK_SECRET, engineKey: 'engine-key-123', gatewayUrl: 'https://gw.test',
  });
  assert.equal((await response.json()).webhookUrl, 'https://engine.test/webhooks/wf_1');
  const raw = JSON.stringify(state);
  assert.ok(!raw.includes(WEBHOOK_SECRET) && !raw.includes('engine-key-123'));
  const bad = structuredClone(definition);
  bad.steps[3].agent = undefined;
  bad.steps[3].agentName = 'Ghost';
  assert.equal((await admin('PUT', 'workflows/wf_2', { definition: bad, webhookSecret: WEBHOOK_SECRET, engineKey: 'k' })).status, 400);
  const unauthorized = await new Request('https://engine.test/api/runs');
  assert.equal((await (await setup()).engine.handle(unauthorized)).status, 401);
});

test('runs only signed events for active workflows, and calls the gateway with the engine key', async () => {
  const { engine, admin, gatewayCalls } = await setup();
  await admin('PUT', 'workflows/wf_1', {
    definition, webhookSecret: WEBHOOK_SECRET, engineKey: 'engine-key-123', gatewayUrl: 'https://gw.test',
  });
  assert.equal((await webhook(engine, 'wf_1', generateSecret())).status, 401);
  assert.equal((await webhook(engine, 'wf_1')).status, 404, 'inactive');
  await admin('POST', 'workflows/wf_1/activate');
  const response = await webhook(engine, 'wf_1');
  assert.equal(response.status, 202);
  const { executionId } = await response.json();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const run = await (await admin('GET', `runs/${executionId}`)).json();
  assert.equal(run.status, 'succeeded');
  assert.ok(gatewayCalls.every((c) => c.auth === 'Bearer engine-key-123'));
  assert.ok(gatewayCalls.some((c) => c.url === 'https://gw.test/adobe/forms/af/connections/acme-fraud-check/tools?submissionId=sub_1'));
  assert.ok(gatewayCalls.some((c) => c.url === 'https://gw.test/adobe/forms/af/connections/acme-fraud-check/tools/check_claim_fraud' && c.method === 'POST'));
  assert.equal((await webhook(engine, 'wf_1')).status, 200, 'duplicate deliveries are acknowledged once');

  const resumed = await admin('POST', 'workflows/wf_1/test', {
    event: { type: 'com.adobe.forms.submission.resumed', data: { submissionId: 'sub_9', correlation: { resumeOf: 'sub_nope' } } },
  });
  assert.equal(resumed.status, 409);
});

test('runs show the definition version they executed, also for workflows stored before versions were kept', async () => {
  const { engine, admin, state } = await setup();
  const spec = {
    definition, webhookSecret: WEBHOOK_SECRET, engineKey: 'engine-key-123', gatewayUrl: 'https://gw.test',
  };
  await admin('PUT', 'workflows/wf_1', spec);
  delete state.workflows.wf_1.definitions; // as stored by an older engine
  await admin('POST', 'workflows/wf_1/activate');
  const { executionId } = await (await webhook(engine, 'wf_1')).json();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const changed = structuredClone(definition);
  changed.steps[0].name = 'Version 2';
  await admin('PUT', 'workflows/wf_1', { definition: changed });
  const run = await (await admin('GET', `runs/${executionId}`)).json();
  assert.equal(run.version, 1);
  assert.equal(run.definition.steps[0].name, 'Mark as processing');
  assert.equal(run.steps.find((s) => s.stepId === 'route').branch, 'then');
});
