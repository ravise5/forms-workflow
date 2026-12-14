// The workflow runtime on the laptop demo's file stores: the claims workflow from submission to
// approval with no engine server and no webhooks, as the AWS workflow Lambda will run it.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { server as acme } from '../agents/acme-fraud-check/mcp.js';
import { createGateway } from '../gateway/handler.js';
import { createMockApps } from '../mocks/apps.js';
import { createRuntimeEngineAdapter, createWorkflowRuntime, SubmissionRejected } from '../packages/workflow-runtime/src/index.js';
import { createLookup } from '../packages/workflow-runtime/src/steps.js';
import { createLocalStores } from '../packages/workflow-runtime/src/stores.js';
import { generateKey } from '../packages/workflow-runtime/src/crypto-box.js';
import { HACKATHON_DIR } from '../lib/node.js';
import { createScriptedLlm } from '../scripts/scripted-llm.js';
import { demoConnections } from '../scripts/seed.js';

const MOCK_ENV = {
  MOCK_SLACK_WEBHOOK_TOKEN: 'slack-token-0123456789',
  MOCK_EMAIL_API_KEY: 'email-key-0123456789',
  MOCK_SALESFORCE_TOKEN: 'sf-token-0123456789',
  ACME_FRAUD_API_KEY: 'acme-key-0123456789',
};
const REVIEW_FORM = 'https://forms.example.com/forms/review';
const CLAIM = {
  fullName: 'Maya Lopez',
  email: 'maya@example.com',
  policyNumber: 'P-88231',
  incidentDate: '2026-12-01',
  description: 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.',
};

function fakeFetch(mocks) {
  return async (url, init = {}) => {
    if (url.startsWith('https://mocks.test/')) return mocks.handle(new Request(url.replace('https://mocks.test', 'http://mocks.local'), init));
    if (url === 'https://acme.test/mcp') {
      const headers = new Headers(init.headers);
      if (headers.get('authorization') !== `Bearer ${MOCK_ENV.ACME_FRAUD_API_KEY}`) return new Response('', { status: 401 });
      const reply = await acme.handleRpc(JSON.parse(init.body));
      return reply ? Response.json(reply) : new Response(null, { status: 202 });
    }
    return new Response('not found', { status: 404 });
  };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-'));
  const masterKey = generateKey();
  const mocks = createMockApps({ env: MOCK_ENV });
  const fetchImpl = fakeFetch(mocks);
  const stores = await createLocalStores({ dir, masterKey });
  const runtime = createWorkflowRuntime({
    ...stores,
    llm: createScriptedLlm(),
    lookup: createLookup(join(HACKATHON_DIR, 'demo/data')),
    fetchImpl,
  });
  // the workflow API: the gateway's admin API on the same stores, with the runtime as its engine
  const gateway = await createGateway({
    config: { automations: {} },
    store: stores.kv,
    env: {
      GATEWAY_SIGNING_SECRET: 'sign', GATEWAY_PUBLIC_URL: 'https://gw.test', SECRETS_MASTER_KEY: masterKey, ADMIN_DEV_TOKEN: 'dev',
    },
    fetchImpl,
    engine: createRuntimeEngineAdapter(runtime),
    llm: null,
  });
  const admin = async (method, path, body) => {
    const response = await gateway.handle(new Request(`https://gw.test/adobe/forms/af/admin/${path}`, {
      method, headers: { authorization: 'Bearer dev', 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }));
    const result = await response.json();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
    return result;
  };
  const connections = demoConnections({ ...MOCK_ENV, MOCKS_URL: 'https://mocks.test', ACME_FRAUD_MCP_URL: 'https://acme.test/mcp' });
  await Promise.all(connections.map((c) => admin('POST', 'connections', c)));
  await admin('POST', 'connections/acme-fraud-check/discover');
  const definition = JSON.parse(readFileSync(join(HACKATHON_DIR, 'workflows/claims-triage.json'), 'utf8'));
  definition.steps.find((s) => s.type === 'decision').else.find((s) => s.type === 'human_review').form = REVIEW_FORM;
  await runtime.definitions.put('auto_claims', { definition });
  await runtime.definitions.setActive('auto_claims', true);
  return {
    runtime, mocks, stores, gateway, cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('the runtime runs the claims workflow from submission to approval, idempotently', async () => {
  const {
    runtime, mocks, stores, cleanup,
  } = await setup();
  try {
    const started = await runtime.submit({
      submissionId: 'msg-claim-1', automationId: 'auto_claims', formPath: '/forms/claim', data: CLAIM,
    });
    assert.deepEqual([started.outcome, started.status], ['started', 'waiting']);
    const claim = await runtime.getStatus('msg-claim-1');
    assert.equal(claim.status, 'IN_REVIEW');
    assert.deepEqual(claim.history.map((h) => h.status), ['QUEUED', 'PROCESSING', 'IN_REVIEW']);

    const run = await runtime.getRun(started.runId);
    const fraud = run.steps.find((s) => s.stepId === 'acme_fraud_check');
    assert.deepEqual(fraud.toolCalls.map((c) => c.tool), ['check_claim_fraud', 'get_claim_history']);
    assert.equal(run.waitingFor.stepId, 'review');
    assert.equal(run.definition.steps.length > 3, true, 'the run shows the definition it executed');
    assert.equal(run.vars, undefined, 'run variables (form data) stay out of the run view');
    const { audit } = await stores.kv.get('submission:msg-claim-1');
    assert.ok(audit.some((a) => a.type === 'tool' && a.connectionId === 'acme-fraud-check' && a.ok));
    assert.ok(audit.some((a) => a.type === 'action' && a.connectionId === 'slack' && a.http.status === 200));

    // the adjuster's link, from the mock Slack
    const link = /https:\/\/forms\.example\.com\/forms\/review\?resume=([\w-]+)/.exec(JSON.stringify(mocks.inbox.slack[0]));
    assert.ok(link, 'the review link was sent to Slack');
    const token = link[1];
    assert.ok(!JSON.stringify(run.steps).includes(token), 'the resume token stays out of the run trace');
    assert.ok(!readFileSync(join(stores.kv.file), 'utf8').includes(token), 'the token is stored hashed only');
    const prefill = await runtime.getResume(token);
    assert.equal(prefill.submissionId, 'msg-claim-1');
    assert.equal(prefill.data.policyNumber, 'P-88231');

    // a redelivered claim runs nothing again
    assert.equal((await runtime.submit({ submissionId: 'msg-claim-1', automationId: 'auto_claims', data: CLAIM })).outcome, 'duplicate');
    assert.equal((await runtime.listRuns({ automationId: 'auto_claims' })).length, 1);

    // Ana's review form, submitted through the queue with the token in a hidden field
    const review = {
      resumeToken: token, decision: 'approve', approvedAmount: 3150, adjusterNotes: 'Photos match the description.',
    };
    const resumed = await runtime.submit({ submissionId: 'msg-review-1', formPath: '/forms/review', data: review });
    assert.deepEqual([resumed.outcome, resumed.status, resumed.runId, resumed.resumeOf], ['resumed', 'succeeded', started.runId, 'msg-claim-1']);
    assert.equal((await runtime.getStatus('msg-claim-1')).status, 'COMPLETED');
    assert.match((await runtime.getStatus('msg-claim-1')).publicMessage, /\$3,150 repair estimate/);
    assert.equal((await runtime.getStatus('msg-review-1')).status, 'COMPLETED');
    const stored = await stores.kv.get('submission:msg-review-1');
    assert.equal(stored.data.resumeToken, undefined, 'the token is never stored with the submission');
    assert.equal(stored.resumeOf, 'msg-claim-1');

    // redelivery of the review: nothing runs twice; another submission with the same link: refused
    assert.equal((await runtime.submit({ submissionId: 'msg-review-1', data: review })).outcome, 'duplicate');
    await assert.rejects(runtime.submit({ submissionId: 'msg-review-2', data: review }), (e) => e instanceof SubmissionRejected && e.status === 410);
    await assert.rejects(runtime.getResume(token), (e) => e.status === 410);
    assert.equal(mocks.inbox.email.length, 1, 'Maya got one approval email');
  } finally {
    cleanup();
  }
});

test('deleting a paused automation removes its workflow and every version; runs and review links stay, with its name', async () => {
  const {
    runtime, stores, gateway, cleanup,
  } = await setup();
  const remove = async () => {
    const response = await gateway.handle(new Request('https://gw.test/adobe/forms/af/admin/automations/auto_claims', {
      method: 'DELETE', headers: { authorization: 'Bearer dev' },
    }));
    return { status: response.status, body: await response.json() };
  };
  try {
    const started = await runtime.submit({
      submissionId: 'msg-claim-del', automationId: 'auto_claims', formPath: '/forms/claim', data: CLAIM,
    });
    assert.equal(started.status, 'waiting');
    const { definition } = await stores.kv.get('workflow:auto_claims');
    await runtime.definitions.put('auto_claims', { definition });
    const links = (await stores.kv.list('resume:')).length;
    assert.ok(links > 0, 'the run waits for a review link');
    await stores.kv.put('automation:auto_claims', {
      id: 'auto_claims', source: 'app', name: 'Claims', status: 'active', enabled: true, form: { path: '/forms/claim.json' }, definition, engine: { type: 'runtime', workflowId: 'auto_claims' },
    });

    const refused = await remove();
    assert.deepEqual([refused.status, refused.body.error], [409, 'automation_active']);
    assert.ok(await stores.kv.get('workflow:auto_claims'), 'nothing is deleted');

    await stores.kv.update('automation:auto_claims', (r) => ({ ...r, status: 'paused', enabled: false }));
    const deleted = await remove();
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(deleted.body.removed, {
      automation: true, versions: 2, secrets: 0, generation: false,
    });
    assert.equal(deleted.body.runs, 1);
    assert.equal(await stores.kv.get('automation:auto_claims'), null);
    assert.equal(await stores.kv.get('workflow:auto_claims'), null);
    assert.equal(await stores.kv.get('workflow-version:auto_claims/1'), null);
    assert.equal(await stores.kv.get('workflow-version:auto_claims/2'), null);
    // runs and review links stay until they expire
    assert.equal((await stores.kv.get('submission:msg-claim-del')).automationName, 'Claims');
    assert.ok(await runtime.getRun(started.runId));
    assert.equal((await stores.kv.list('resume:')).length, links);
    assert.equal((await remove()).status, 404);
  } finally {
    cleanup();
  }
});

test('the runtime refuses submissions it must not process, permanently', async () => {
  const { runtime, cleanup } = await setup();
  try {
    const rejected = (status) => (e) => e instanceof SubmissionRejected && e.permanent && e.status === status;
    await assert.rejects(runtime.submit({ submissionId: 'a', automationId: 'nope', data: {} }), rejected(404));
    await assert.rejects(runtime.submit({ submissionId: 'b', data: { resumeToken: 'made-up' } }), rejected(404));
    await runtime.definitions.setActive('auto_claims', false);
    await assert.rejects(runtime.submit({ submissionId: 'c', automationId: 'auto_claims', data: CLAIM }), rejected(409));
    // test runs work while the automation isn't active
    const testRun = await runtime.submit({
      submissionId: 'd', automationId: 'auto_claims', data: CLAIM, test: true,
    });
    assert.equal(testRun.outcome, 'started');
    assert.equal((await runtime.getRun(testRun.runId)).test, true);
  } finally {
    cleanup();
  }
});
