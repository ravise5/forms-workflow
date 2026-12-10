import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAwsStores } from '../src/aws/index.js';
import { createRuntimeEngineAdapter } from '../src/engine-adapter.js';
import { readAction, readRestConfig } from '../src/rest.js';
import {
  boundRun, createWorkflowRuntime, MAX_RUN_BYTES, SubmissionRejected,
} from '../src/runtime.js';
import { permissionsOf, toolScope } from '../src/tools.js';
import { fakeDynamo, fakeS3, fakeSecretsManager } from './fake-aws.js';

// a review workflow: acknowledge, ask a person (link posted to a chat API), then record the decision
const DEFINITION = {
  schema: 'forms-workflow/v1',
  name: 'Expense approval',
  trigger: { type: 'form_submission' },
  inputs: { amount: { field: 'amount', type: 'number' }, email: { field: 'email' } },
  steps: [
    {
      id: 'received', type: 'update_status', name: 'Received', status: 'PROCESSING', publicMessage: 'We got your request.',
    },
    {
      id: 'review',
      type: 'human_review',
      name: 'Manager review',
      assignee: 'Manager',
      form: 'https://forms.example.com/forms/approve',
      prefill: { amount: '{{ input.amount }}' },
      publicMessage: 'A manager is reviewing your request.',
      notify: { connection: 'chat', action: 'post_message', input: { text: 'Please review: {{ link.url }}' } },
      decisionField: 'decision',
      on: {
        approve: [{
          id: 'approved', type: 'update_status', name: 'Approved', status: 'COMPLETED', publicMessage: 'Approved: {{ review.data.note }}',
        }],
      },
      otherwise: [{
        id: 'rejected', type: 'update_status', name: 'Rejected', status: 'REJECTED', publicMessage: 'Not approved.',
      }],
    },
  ],
};

/** The store, failing once on the first call of `method` for a key starting with `prefix`. */
function flaky(kv, method, prefix) {
  let armed = false;
  const wrapped = Object.create(kv);
  wrapped[method] = (key, ...rest) => {
    if (armed && String(key).startsWith(prefix)) {
      armed = false;
      return Promise.reject(Object.assign(new Error('ProvisionedThroughputExceededException'), { name: 'ProvisionedThroughputExceededException' }));
    }
    return kv[method](key, ...rest);
  };
  return { kv: wrapped, arm: () => { armed = true; } };
}

async function setup({ now, fail } = {}) {
  const clients = { dynamodb: fakeDynamo(), s3: fakeS3(), secretsManager: fakeSecretsManager() };
  const stores = createAwsStores({ ATTACHMENTS_BUCKET: 'attachments', WORKFLOW_SITE: 'ravise5/forms-workflow' }, { clients });
  const posted = [];
  const fetchImpl = async (url, init) => {
    posted.push({ url, headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body) });
    return Response.json({ ok: true, ts: '1' });
  };
  const credential = await stores.secrets.create({
    name: 'Chat: token', kind: 'token', owner: { type: 'connection', id: 'chat' }, value: 'chat-token-0123456789',
  });
  await stores.kv.put('connection:chat', {
    id: 'chat',
    type: 'rest',
    name: 'Chat',
    ...readRestConfig({ baseUrl: 'https://chat.example.com/api', auth: { type: 'bearer' } }),
    credentialId: credential.id,
    actions: [readAction({
      name: 'post_message', method: 'POST', path: '/messages', body: { text: '{{text}}' }, params: [{ name: 'text', type: 'string', required: true }],
    })],
  });
  const faulty = fail ? flaky(stores.kv, ...fail) : null;
  const runtime = createWorkflowRuntime({
    kv: faulty?.kv || stores.kv, secrets: stores.secrets, fetchImpl, ...(now && { now }),
  });
  await runtime.definitions.put('auto_expenses', { definition: DEFINITION });
  await runtime.definitions.setActive('auto_expenses', true);
  return {
    runtime, stores, clients, posted, arm: faulty?.arm,
  };
}

const tokenOf = (posted) => /\?resume=([\w-]+)/.exec(posted.at(-1).body.text)[1];

test('concurrent deliveries of one submission start one run', async () => {
  const { runtime, posted } = await setup();
  const input = { submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 120, email: 'a@example.com' } };
  const outcomes = await Promise.all([runtime.submit(input), runtime.submit(input), runtime.submit(input)]);
  assert.deepEqual(outcomes.map((o) => o.outcome).sort(), ['duplicate', 'duplicate', 'started']);
  assert.equal((await runtime.listRuns()).length, 1);
  assert.equal(posted.length, 1, 'the reviewer was asked once');
  assert.equal(posted[0].headers.authorization, 'Bearer chat-token-0123456789', 'the credential comes from Secrets Manager');
  assert.equal((await runtime.getStatus('msg-1')).status, 'IN_REVIEW');
});

test('a review submission with the token resumes the run; the link works once', async () => {
  const { runtime, stores, posted } = await setup();
  const started = await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 120 } });
  assert.equal(started.status, 'waiting');
  const token = tokenOf(posted);
  assert.deepEqual((await runtime.getResume(token)).data, { amount: 120 });
  const resumed = await runtime.submit({ submissionId: 'msg-2', resumeToken: token, data: { decision: 'approve', note: 'fine' } });
  assert.deepEqual([resumed.outcome, resumed.status], ['resumed', 'succeeded']);
  const status = await runtime.getStatus('msg-1');
  assert.deepEqual([status.status, status.publicMessage], ['COMPLETED', 'Approved: fine']);
  assert.deepEqual(status.history.map((h) => h.status), ['QUEUED', 'PROCESSING', 'IN_REVIEW', 'COMPLETED']);
  await assert.rejects(runtime.submit({ submissionId: 'msg-3', data: { resumeToken: token, decision: 'approve' } }), (e) => e instanceof SubmissionRejected && e.status === 410);
  assert.equal((await runtime.submit({ submissionId: 'msg-2', resumeToken: token, data: {} })).outcome, 'duplicate');
  const run = await runtime.getRun(started.runId);
  assert.deepEqual(run.steps.map((s) => `${s.stepId}:${s.status}`), ['received:ok', 'review:waiting', 'review:ok', 'approved:ok']);
  assert.equal(JSON.stringify(await stores.kv.list('resume:')).includes(token), false, 'stored hashed');
});

test('an expired link is refused', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, posted } = await setup({ now: () => clock });
  await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 5 } });
  clock += 8 * 24 * 3600 * 1000;
  await assert.rejects(runtime.submit({ submissionId: 'msg-2', resumeToken: tokenOf(posted), data: {} }), (e) => e.status === 410 && e.code === 'resume_link_expired');
});

test('a redelivery after the function stopped mid-run fails the run instead of running steps twice', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, stores } = await setup({ now: () => clock });
  // as left by a function that stopped while running: claimed, run started, never finished
  await stores.kv.create('exec:msg-9', { state: 'executing', owner: 'claim_other' });
  await stores.kv.put('submission:msg-9', {
    id: 'msg-9', status: 'PROCESSING', executionRef: 'msg-9', history: [], audit: [],
  });
  await stores.kv.put('run:msg-9', {
    id: 'msg-9', number: 9, automationId: 'auto_expenses', status: 'running', leaseUntil: new Date(clock + 60000).toISOString(), steps: [],
  });
  const early = await runtime.submit({ submissionId: 'msg-9', automationId: 'auto_expenses', data: {} });
  assert.deepEqual([early.outcome, early.status, early.pending], ['duplicate', 'running', true], 'still within its lease: retry later');
  clock += 120000;
  const late = await runtime.submit({ submissionId: 'msg-9', automationId: 'auto_expenses', data: {} });
  assert.deepEqual([late.outcome, late.status, late.pending], ['duplicate', 'failed', false]);
  assert.equal((await runtime.getStatus('msg-9')).status, 'FAILED');
  // claimed by an invocation that stopped before any step ran: taken over once the claim's lease is over
  await stores.kv.create('exec:msg-10', { state: 'claimed', owner: 'claim_gone', leaseUntil: new Date(clock + 60000).toISOString() });
  assert.equal((await runtime.submit({ submissionId: 'msg-10', automationId: 'auto_expenses', data: {} })).pending, true);
  clock += 2 * 60000;
  assert.deepEqual((await runtime.submit({ submissionId: 'msg-10', automationId: 'auto_expenses', data: {} })).status, 'waiting');
});

test('a start that failed before any step ran is retried by the next delivery', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, posted, arm } = await setup({ now: () => clock, fail: ['put', 'run:'] });
  const input = { submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 9 } };
  arm();
  await assert.rejects(runtime.submit(input), /ProvisionedThroughput/);
  assert.equal(posted.length, 0, 'nothing ran');
  assert.equal((await runtime.submit(input)).pending, true, 'a delivery right away waits for the claim');
  clock += 16 * 60000; // past the claim's lease (the function's timeout)
  const retried = await runtime.submit(input);
  assert.deepEqual([retried.outcome, retried.status], ['started', 'waiting']);
  assert.equal(posted.length, 1);
  assert.ok((await runtime.getRun('msg-1')).number > 1041, 'a failed attempt may leave a gap in the numbers');
});

test('a review that failed before the run continued is retried, and keeps its link', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, posted, arm } = await setup({ now: () => clock, fail: ['update', 'run:'] });
  await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 9 } });
  const token = tokenOf(posted);
  const review = { submissionId: 'msg-2', resumeToken: token, data: { decision: 'approve', note: 'ok' } };
  arm();
  await assert.rejects(runtime.submit(review), /ProvisionedThroughput/);
  assert.equal((await runtime.getStatus('msg-1')).status, 'IN_REVIEW', 'the run still waits');
  await assert.rejects(runtime.submit({ ...review, submissionId: 'msg-3' }), (e) => e.status === 410, 'the link is this review\'s');
  clock += 16 * 60000; // past the claim's lease (the function's timeout)
  const resumed = await runtime.submit(review);
  assert.deepEqual([resumed.outcome, resumed.status], ['resumed', 'succeeded']);
  assert.equal((await runtime.getStatus('msg-1')).status, 'COMPLETED');
});

test('a slow first invocation is never overtaken by a redelivery while it may still run', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, stores } = await setup({ now: () => clock });
  await stores.kv.create('exec:msg-1', { state: 'claimed', owner: 'claim_slow', leaseUntil: new Date(clock + 900000).toISOString() });
  clock += 5 * 60000;
  const early = await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: {} });
  assert.deepEqual([early.outcome, early.pending], ['duplicate', true]);
});

test('an interrupted review fails the original submission, and the review if it isn\'t final', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, stores, posted } = await setup({ now: () => clock });
  await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 9 } });
  // as left by a review whose function stopped while the run continued
  await stores.kv.create('exec:msg-2', { state: 'executing', owner: 'claim_gone' });
  await stores.kv.put('submission:msg-2', {
    id: 'msg-2', type: 'resumed', status: 'PROCESSING', executionRef: 'msg-1', resumeOf: 'msg-1', history: [], audit: [],
  });
  await stores.kv.update('run:msg-1', (r) => ({
    ...r, status: 'running', resumedBy: 'msg-2', leaseUntil: new Date(clock + 60000).toISOString(),
  }));
  clock += 2 * 60000;
  const late = await runtime.submit({ submissionId: 'msg-2', resumeToken: tokenOf(posted), data: {} });
  assert.deepEqual([late.outcome, late.status, late.runId], ['duplicate', 'failed', 'msg-1']);
  assert.equal((await runtime.getStatus('msg-1')).status, 'FAILED', 'Maya\'s tracker shows the failure');
  assert.equal((await runtime.getStatus('msg-2')).status, 'FAILED');
});

test('a retry of a review is accepted after its link expired', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, posted, arm } = await setup({ now: () => clock, fail: ['update', 'run:'] });
  await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 9 } });
  const review = { submissionId: 'msg-2', resumeToken: tokenOf(posted), data: { decision: 'approve', note: 'late' } };
  arm();
  await assert.rejects(runtime.submit(review), /ProvisionedThroughput/);
  clock += 8 * 24 * 3600 * 1000;
  await assert.rejects(runtime.submit({ ...review, submissionId: 'msg-3' }), (e) => e.status === 410 && e.code === 'resume_link_expired');
  const retried = await runtime.submit(review);
  assert.deepEqual([retried.outcome, retried.runId, retried.status], ['resumed', 'msg-1', 'succeeded']);
  assert.equal((await runtime.getStatus('msg-1')).status, 'COMPLETED');
});

test('a submission accepted before its automation was paused still runs on retry', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const { runtime, arm } = await setup({ now: () => clock, fail: ['put', 'run:'] });
  const input = { submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 9 } };
  arm();
  await assert.rejects(runtime.submit(input), /ProvisionedThroughput/);
  await runtime.definitions.setActive('auto_expenses', false);
  clock += 16 * 60000;
  assert.equal((await runtime.submit(input)).outcome, 'started');
  await assert.rejects(runtime.submit({ ...input, submissionId: 'msg-5' }), (e) => e.status === 409 && e.code === 'automation_inactive');
});

test('a retried review that is refused gives back the run and the link', async () => {
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const {
    runtime, stores, posted, arm,
  } = await setup({ now: () => clock, fail: ['update', 'submission:msg-2'] });
  await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 9 } });
  const token = tokenOf(posted);
  arm();
  // fails after the review reserved the link and the run, before it continued the run
  await assert.rejects(runtime.submit({ submissionId: 'msg-2', resumeToken: token, data: { decision: 'approve' } }), /ProvisionedThroughput/);
  assert.equal((await runtime.getRun('msg-1')).resumedBy, 'msg-2');
  const saved = await stores.kv.get('workflow-version:auto_expenses/1');
  const current = await stores.kv.get('workflow:auto_expenses');
  await stores.kv.delete('workflow-version:auto_expenses/1');
  await stores.kv.delete('workflow:auto_expenses');
  clock += 16 * 60000;
  await assert.rejects(runtime.submit({ submissionId: 'msg-2', resumeToken: token, data: {} }), (e) => e.status === 404 && e.code === 'automation_not_found');
  assert.equal((await runtime.getStatus('msg-2')).status, 'REJECTED');
  assert.deepEqual([(await runtime.getRun('msg-1')).status, (await runtime.getRun('msg-1')).resumedBy], ['waiting', null]);
  // once the workflow is back, another review can continue the run with the same link
  await stores.kv.put('workflow-version:auto_expenses/1', saved);
  await stores.kv.put('workflow:auto_expenses', current);
  const resumed = await runtime.submit({ submissionId: 'msg-3', resumeToken: token, data: { decision: 'approve', note: 'ok' } });
  assert.deepEqual([resumed.outcome, resumed.status], ['resumed', 'succeeded']);
});

test('a review refused after it was stored shows why on its tracker', async () => {
  const { runtime, stores, posted } = await setup();
  await runtime.submit({ submissionId: 'msg-1', automationId: 'auto_expenses', data: { amount: 9 } });
  const token = tokenOf(posted);
  // another review continued the run between this one's checks and its claim on the run
  const original = stores.kv.update.bind(stores.kv);
  let raced = false;
  stores.kv.update = async (key, fn) => {
    if (!raced && key === 'run:msg-1') {
      raced = true;
      await original(key, (r) => ({ ...r, status: 'running', resumedBy: 'msg-other' }));
    }
    return original(key, fn);
  };
  await assert.rejects(runtime.submit({ submissionId: 'msg-2', resumeToken: token, data: {} }), (e) => e.status === 409);
  const status = await runtime.getStatus('msg-2');
  assert.deepEqual([status.status, status.publicMessage], ['REJECTED', "The run isn't waiting for a review (it's running)"]);
});

test('runs too big for a DynamoDB item are stored trimmed', () => {
  const huge = 'x'.repeat(200 * 1024);
  const run = {
    id: 'r', steps: [{ stepId: 'a', toolCalls: [{ result: huge }, { result: huge }] }], vars: { steps: { a: { output: { note: 'kept' } } }, input: { name: 'Maya' } },
  };
  const stored = boundRun(run);
  assert.ok(new TextEncoder().encode(JSON.stringify(stored)).length <= MAX_RUN_BYTES);
  assert.equal(stored.trimmed, true);
  assert.match(stored.steps[0].toolCalls[0].result, /… \[trimmed\]$/);
  assert.deepEqual(stored.vars, run.vars, 'variables are kept when the traces are enough');
  assert.equal(run.steps[0].toolCalls[0].result.length, huge.length, 'the run being executed is untouched');
  assert.equal(boundRun({ id: 'small', steps: [] }).trimmed, undefined);
});

test('tool scope: a workflow may only call the tools its definition names', () => {
  const { toolPolicy } = permissionsOf({
    steps: [
      {
        id: 'a', type: 'call_action', connection: 'crm', action: 'create_contact',
      },
      {
        id: 'b', type: 'agent', tools: [{ connection: 'kb', mode: 'except', names: ['delete_all'] }], output: {},
      },
    ],
  });
  assert.equal(toolScope(toolPolicy, 'crm')('create_contact'), true);
  assert.equal(toolScope(toolPolicy, 'crm')('delete_contact'), false);
  assert.equal(toolScope(toolPolicy, 'kb')('search'), true);
  assert.equal(toolScope(toolPolicy, 'kb')('delete_all'), false);
  assert.throws(() => toolScope(toolPolicy, 'payments'), (e) => e.status === 403);
});

test('the engine adapter: activate writes the definition; test runs work before activation', async () => {
  const { runtime } = await setup();
  const engine = createRuntimeEngineAdapter(runtime);
  const created = await engine.createWorkflow({ automationId: 'auto_new', name: 'New', definition: DEFINITION });
  assert.deepEqual(created, { workflowId: 'auto_new', webhookUrl: null, version: 1 });
  assert.equal((await engine.updateWorkflow('auto_new', { name: 'New', definition: DEFINITION })).version, 2);
  const { runId } = await engine.testRun('auto_new', { data: { submissionId: 'test-1', data: { amount: 3 } } });
  assert.equal(runId, 'test-1', 'a run is named after the submission that started it');
  const run = await engine.getRun(runId);
  assert.equal(run.test, true);
  assert.equal(run.version, 2);
  await assert.rejects(runtime.submit({ submissionId: 'live-1', automationId: 'auto_new', data: {} }), (e) => e.code === 'automation_inactive');
  await engine.activate('auto_new');
  assert.equal((await runtime.submit({ submissionId: 'live-2', automationId: 'auto_new', data: {} })).outcome, 'started');
  assert.deepEqual((await engine.listRuns({ workflowId: 'auto_new' })).map((r) => r.submissionId).sort(), ['live-2', 'test-1']);
  await assert.rejects(engine.getRun('run_missing'), (e) => e.status === 404);
});
