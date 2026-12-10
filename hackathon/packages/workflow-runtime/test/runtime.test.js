import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAwsStores } from '../src/aws/index.js';
import { createRuntimeEngineAdapter } from '../src/engine-adapter.js';
import { readAction, readRestConfig } from '../src/rest.js';
import { createWorkflowRuntime, SubmissionRejected } from '../src/runtime.js';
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

async function setup({ now } = {}) {
  const clients = { dynamodb: fakeDynamo(), s3: fakeS3(), secretsManager: fakeSecretsManager() };
  const stores = createAwsStores({ WORKFLOW_TABLE: 'forms-workflow', ATTACHMENTS_BUCKET: 'attachments' }, clients);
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
  const runtime = createWorkflowRuntime({
    kv: stores.kv, secrets: stores.secrets, fetchImpl, ...(now && { now }),
  });
  await runtime.definitions.put('auto_expenses', { definition: DEFINITION });
  await runtime.definitions.setActive('auto_expenses', true);
  return {
    runtime, stores, clients, posted,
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
  await stores.kv.create('exec:msg-9', {});
  await stores.kv.put('submission:msg-9', {
    id: 'msg-9', status: 'PROCESSING', executionRef: 'run_9', history: [], audit: [],
  });
  await stores.kv.put('run:run_9', {
    id: 'run_9', number: 9, automationId: 'auto_expenses', status: 'running', leaseUntil: new Date(clock + 60000).toISOString(), steps: [],
  });
  const early = await runtime.submit({ submissionId: 'msg-9', automationId: 'auto_expenses', data: {} });
  assert.deepEqual([early.outcome, early.status], ['duplicate', 'running'], 'still within its lease: left alone');
  clock += 120000;
  const late = await runtime.submit({ submissionId: 'msg-9', automationId: 'auto_expenses', data: {} });
  assert.deepEqual([late.outcome, late.status], ['duplicate', 'failed']);
  assert.equal((await runtime.getStatus('msg-9')).status, 'FAILED');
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
  assert.match(runId, /^run_/);
  const run = await engine.getRun(runId);
  assert.equal(run.test, true);
  assert.equal(run.version, 2);
  await assert.rejects(runtime.submit({ submissionId: 'live-1', automationId: 'auto_new', data: {} }), (e) => e.code === 'automation_inactive');
  await engine.activate('auto_new');
  assert.equal((await runtime.submit({ submissionId: 'live-2', automationId: 'auto_new', data: {} })).outcome, 'started');
  assert.deepEqual((await engine.listRuns({ workflowId: 'auto_new' })).map((r) => r.submissionId).sort(), ['live-2', 'test-1']);
  await assert.rejects(engine.getRun('run_missing'), (e) => e.status === 404);
});
