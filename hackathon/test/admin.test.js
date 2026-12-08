import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleRpc } from '../agents/acme-fraud-check/mcp.js';
import { createGateway } from '../gateway/handler.js';
import MemoryStore from '../gateway/store.js';
import { DEMO_FORM, DEMO_PROMPT } from '../gateway/generator/demo.js';
import { generateKey } from '../lib/crypto-box.js';
import { LlmError } from '../lib/llm.js';

const ENV = {
  GATEWAY_SIGNING_SECRET: 'sign',
  GATEWAY_PUBLIC_URL: 'https://gw.test',
  SECRETS_MASTER_KEY: generateKey(),
  ADMIN_DEV_TOKEN: 'dev-token',
  ADMIN_DEV_USER_NAME: 'Acme admin',
};
const CONFIG = { automations: {} };
const ACME_KEY = 'acme-key-1234567890';

function fakeFetch(log) {
  return async (url, init = {}) => {
    log.push({ url, init });
    if (url === 'https://acme.test/mcp') {
      if (init.headers.authorization !== `Bearer ${ACME_KEY}`) return new Response('', { status: 401 });
      const reply = handleRpc(JSON.parse(init.body));
      return reply ? Response.json(reply) : new Response(null, { status: 202 });
    }
    if (url.startsWith('https://hooks.test/') || url.startsWith('https://mail.test/') || url.startsWith('https://sf.test/')) {
      return Response.json({ id: 'x', success: true });
    }
    return new Response('not found', { status: 404 });
  };
}

function fakeEngine() {
  const calls = [];
  return {
    calls,
    info: { type: 'fake', label: 'Fake engine' },
    createWorkflow: async (spec) => {
      calls.push(['create', spec]);
      return { workflowId: `wf_${spec.automationId}`, webhookUrl: 'https://engine.test/hook', version: 1 };
    },
    updateWorkflow: async (id, spec) => {
      calls.push(['update', spec]);
      return { workflowId: id, webhookUrl: 'https://engine.test/hook', version: 2 };
    },
    activate: async (id) => calls.push(['activate', id]),
    deactivate: async (id) => calls.push(['deactivate', id]),
    testRun: async (id, event) => {
      calls.push(['test', id, event]);
      return { runId: 'run_1' };
    },
    getRun: async (id) => ({ id, status: 'waiting', steps: [] }),
    listRuns: async () => [],
  };
}

async function setup() {
  const fetchLog = [];
  const store = new MemoryStore();
  const engine = fakeEngine();
  const gateway = await createGateway({
    config: CONFIG, store, env: ENV, fetchImpl: fakeFetch(fetchLog), engine, llm: null,
  });
  const call = async (method, path, body, { token = 'dev-token', form } = {}) => {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    if (body) headers['content-type'] = 'application/json';
    const response = await gateway.handle(new Request(`https://gw.test/adobe/forms/af/admin/${path}`, {
      method, headers, body: form || (body && JSON.stringify(body)),
    }));
    return { status: response.status, body: await response.json() };
  };
  return {
    call, store, engine, fetchLog, gateway,
  };
}

async function connect(call) {
  await call('POST', 'connections', {
    id: 'slack', type: 'slack', name: 'Slack', config: {}, credential: 'https://hooks.test/services/T/B/secret-slack-token',
  });
  await call('POST', 'connections', {
    id: 'email', type: 'email', name: 'Email', config: { apiUrl: 'https://mail.test/send', from: 'a@b.test' }, credential: 'mail-key-0123456789',
  });
  await call('POST', 'connections', {
    id: 'salesforce', type: 'salesforce', name: 'Salesforce', config: { instanceUrl: 'https://sf.test' }, credential: 'sf-token-0123456789',
  });
}

test('the admin API requires an admin token', async () => {
  const { call } = await setup();
  assert.equal((await call('GET', 'session', null, { token: null })).status, 401);
  const ims = await call('GET', 'session', null, { token: 'eyJhbGciOi.some.ims-token' });
  assert.equal(ims.status, 401);
  assert.match(ims.body.message, /IMS sign-in is not enabled/);
  const { body } = await call('GET', 'session');
  assert.equal(body.user.name, 'Acme admin');
  assert.equal(body.llm.configured, false);
  assert.equal(body.generator.default, 'template');
  assert.deepEqual(body.engines.map((e) => [e.type, e.available]), [['local', false], ['fusion', false]]);
});

test('IMS sign-in requires an admin allowlist', async () => {
  await assert.rejects(createGateway({
    config: CONFIG, store: new MemoryStore(), env: { ...ENV, IMS_CLIENT_ID: 'client' }, engine: fakeEngine(), llm: null,
  }), /ADMIN_ALLOWED_EMAIL_DOMAINS/);
});

test('connection credentials are write-only and encrypted', async () => {
  const { call, store } = await setup();
  await connect(call);
  const { body } = await call('GET', 'connections');
  const slack = body.connections.find((c) => c.id === 'slack');
  assert.equal(slack.connected, true);
  assert.equal(slack.connectedBy, 'Acme admin');
  assert.equal(slack.credential.masked, 'https://hooks.test/••••oken');
  const everything = JSON.stringify([body, (await call('GET', 'secrets')).body, store.toJSON()]);
  ['secret-slack-token', 'mail-key-0123456789', 'sf-token-0123456789'].forEach((value) => assert.ok(!everything.includes(value)));
});

test('registers an MCP agent, discovers its tools and test-calls it', async () => {
  const { call } = await setup();
  const { body: agent } = await call('POST', 'agents', {
    name: 'Acme Fraud Check', protocol: 'mcp', url: 'https://acme.test/mcp', auth: { type: 'bearer' }, credential: ACME_KEY,
  });
  assert.ok(!JSON.stringify(agent).includes(ACME_KEY));
  assert.equal((await call('POST', 'agents', { name: 'acme fraud check', protocol: 'mcp', url: 'https://acme.test/mcp' })).status, 409);
  const { body: discovered } = await call('POST', `agents/${agent.id}/discover`);
  assert.equal(discovered.tool, 'check_claim_fraud');
  assert.equal(discovered.server.name, 'acme-fraud-check');
  const { body: result } = await call('POST', `agents/${agent.id}/test`, {
    request: { task: 'check_claim_fraud', submission: { data: { incidentDate: new Date().toISOString().slice(0, 10) }, attachments: [{ url: 'u' }] } },
  });
  assert.equal(result.response.decision, 'low_risk');
  assert.deepEqual(result.warnings, []);
  assert.equal(result.agent.lastTest.ok, true);
});

test('generates, saves, tests and activates an automation', async () => {
  const { call, engine, gateway } = await setup();
  await connect(call);
  const { body: agent } = await call('POST', 'agents', {
    name: 'Acme Fraud Check', protocol: 'mcp', url: 'https://acme.test/mcp', auth: { type: 'bearer' }, credential: ACME_KEY,
  });
  await call('POST', `agents/${agent.id}/discover`);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  assert.equal(generated.generatedBy.type, 'template');
  assert.ok(generated.requirements.every((r) => r.ok));

  // the client can't claim a different generator: the label comes from the stored generation
  const { body: draft } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: generated.definition, generationId: generated.generationId, generatedBy: { type: 'llm', label: 'AI' },
  });
  assert.equal(draft.generatedBy.type, 'template');
  assert.equal(draft.edited, false);
  assert.equal(draft.status, 'draft');

  const edited = structuredClone(draft.definition);
  edited.inputs.incidentDate.field = null;
  const { body: patched } = await call('PATCH', `automations/${draft.id}`, { definition: edited });
  assert.equal(patched.edited, true);

  const form = new FormData();
  form.append('data', JSON.stringify({ policyNumber: 'P-88231', description: 'bumper', email: 'm@e.test' }));
  const { status, body: testRun } = await call('POST', `automations/${draft.id}/test`, null, { form });
  assert.equal(status, 201);
  assert.equal(testRun.runId, 'run_1');
  const [, spec] = engine.calls.find(([kind]) => kind === 'create');
  assert.match(spec.webhookSecret, /^whsec_/);
  assert.equal(spec.gatewayUrl, 'https://gw.test');
  const testEvent = engine.calls.find(([kind]) => kind === 'test')[2];
  assert.equal(testEvent.data.test, true);
  assert.equal(testEvent.data.automationId, draft.id);

  // the engine key can't reach a connection's credential through a prototype key
  const broker = await gateway.handle(new Request('https://gw.test/adobe/forms/af/connections/slack/actions/constructor', {
    method: 'POST',
    headers: { authorization: `Bearer ${spec.engineKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ submissionId: testRun.submissionId }),
  }));
  const brokerText = await broker.text();
  assert.equal(broker.status, 400, brokerText);
  assert.ok(!brokerText.includes('secret-slack-token'));

  const { body: active } = await call('POST', `automations/${draft.id}/activate`);
  assert.equal(active.status, 'active');
  assert.deepEqual(engine.calls.at(-1), ['activate', `wf_${draft.id}`]);

  // an invalid change to a live automation is refused and not saved
  const unready = structuredClone(active.definition);
  unready.steps.find((s) => s.type === 'create_record').connection = 'teams';
  assert.equal((await call('PATCH', `automations/${draft.id}`, { definition: unready })).status, 409);
  const { body: unchanged } = await call('GET', `automations/${draft.id}`);
  assert.equal(unchanged.definition.steps.find((s) => s.type === 'create_record').connection, 'salesforce');
  assert.equal(unchanged.version, active.version);
  const { body: runs } = await call('GET', `runs?automationId=${draft.id}`);
  assert.deepEqual(runs.runs.map((r) => r.test), [true]);
  const { body: paused } = await call('POST', `automations/${draft.id}/deactivate`);
  assert.equal(paused.status, 'paused');
});

test('activation is refused until requirements are met', async () => {
  const { call } = await setup();
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const missing = generated.requirements.filter((r) => !r.ok).map((r) => r.kind).sort();
  assert.deepEqual(missing, ['agent', 'connection', 'connection', 'connection']);
  const { body: draft } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: generated.definition, generationId: generated.generationId,
  });
  const { status, body } = await call('POST', `automations/${draft.id}/activate`);
  assert.equal(status, 409);
  assert.match(body.message, /isn't registered/);
});

test('the LLM generator is used when configured, and falls back honestly', async () => {
  let reply;
  const llm = {
    model: 'model-x', host: 'llm.test', completeJson: async () => reply,
  };
  const store = new MemoryStore();
  const gateway = await createGateway({
    config: CONFIG, store, env: ENV, fetchImpl: fakeFetch([]), engine: fakeEngine(), llm,
  });
  const generate = async (body) => (await gateway.handle(new Request('https://gw.test/adobe/forms/af/admin/automations/generate', {
    method: 'POST', headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))).json();
  const base = { prompt: 'Email the customer when the form is submitted.', form: DEMO_FORM };
  reply = {
    definition: {
      schema: 'forms-workflow/v1',
      name: 'Notify',
      inputs: { email: { field: 'email', label: 'Email', required: true } },
      steps: [{ id: 'mail', type: 'update_status', status: 'COMPLETED' }],
    },
    notes: ['No email connection exists yet.'],
  };
  const fromLlm = await generate(base);
  assert.equal(fromLlm.generatedBy.type, 'llm');
  assert.equal(fromLlm.generatedBy.label, 'AI: model-x via llm.test');
  assert.deepEqual(fromLlm.notes, ['From the LLM: No email connection exists yet.']);

  reply = {
    definition: {
      ...reply.definition,
      steps: [{
        id: 'x', type: 'agent', agent: 'agt_invented', task: 't',
      }],
    },
  };
  const fallback = await generate(base);
  assert.equal(fallback.generatedBy.type, 'template');
  assert.match(fallback.generatedBy.fallbackReason, /unknown agent "agt_invented"/);
  assert.match(fallback.notes[0], /so the rule-based template was used/);
});

test('validates edited workflows and reports problems by step', async () => {
  const { call } = await setup();
  await connect(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const ok = await call('POST', 'automations/validate', { definition: generated.definition, form: DEMO_FORM });
  assert.deepEqual([ok.status, ok.body.valid, ok.body.errors], [200, true, []]);
  assert.ok(ok.body.requirements.some((r) => r.kind === 'agent' && !r.ok), 'the fraud agent is not registered in this test');

  const moved = structuredClone(generated.definition);
  const [damage] = moved.steps.splice(1, 1);
  moved.steps.push(damage);
  const bad = await call('POST', 'automations/validate', { definition: moved, form: DEMO_FORM });
  assert.equal(bad.body.valid, false);
  assert.ok(bad.body.errors.some((e) => e.stepId === 'route' && /uses step "damage" before it runs/.test(e.message)));
  assert.deepEqual(bad.body.requirements, []);
  // saving runs the same check
  const { status, body } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: moved, generationId: generated.generationId,
  });
  assert.equal(status, 400);
  assert.match(body.message, /before it runs/);
});

test('refines a workflow, shows what changed and records who refined it', async () => {
  const { call } = await setup();
  await connect(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const { status, body: refined } = await call('POST', 'automations/refine', {
    definition: generated.definition, instruction: 'Auto-approve under $1,500 instead.', form: DEMO_FORM,
  });
  assert.equal(status, 200);
  assert.equal(refined.refinedBy.label, 'Rule-based refiner (no AI)');
  assert.deepEqual(refined.changes.steps.map((c) => [c.stepId, c.kinds, c.settings?.[0]]), [
    ['route', ['changed'], { path: 'when.all[0].value', before: '2000', after: '1500' }],
  ]);
  assert.match(refined.refinementId, /^ref_/);

  // the client can't relabel a refinement; the gateway records its own
  const { body: draft } = await call('POST', 'automations', {
    name: 'Claims',
    form: DEMO_FORM,
    definition: refined.definition,
    generationId: generated.generationId,
    refinementIds: [refined.refinementId],
    refinements: [{ refinedBy: { type: 'llm', label: 'AI' } }],
  });
  assert.equal(draft.edited, true);
  assert.deepEqual(draft.refinements.map((r) => [r.instruction, r.refinedBy.type, r.changed]), [['Auto-approve under $1,500 instead.', 'rules', 1]]);
  assert.equal((await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: refined.definition, refinementIds: ['ref_made_up'],
  })).status, 400);

  const invalid = structuredClone(generated.definition);
  invalid.steps[0].status = 'DONE';
  const rejected = await call('POST', 'automations/refine', { definition: invalid, instruction: 'Auto-approve under $1,500.' });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.message, /Fix the workflow before refining it/);
});

test('run details include the workflow definition for the diagram', async () => {
  const { call, gateway } = await setup();
  await connect(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const { body: draft } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: generated.definition, generationId: generated.generationId,
  });
  await call('POST', 'agents', {
    name: 'Acme Fraud Check', protocol: 'mcp', url: 'https://acme.test/mcp', auth: { type: 'bearer' }, credential: ACME_KEY,
  });
  await call('PATCH', `automations/${draft.id}`, { definition: draft.definition });
  const form = new FormData();
  form.append('data', JSON.stringify({ policyNumber: 'P-88231', description: 'bumper', email: 'm@e.test' }));
  const { body: testRun } = await call('POST', `automations/${draft.id}/test`, null, { form });
  assert.ok(gateway);
  const { body: run } = await call('GET', `runs/${testRun.submissionId}`);
  assert.equal(run.definition.steps.find((s) => s.id === 'route').type, 'decision');
  assert.equal(run.engineRun.status, 'waiting');
  assert.equal(run.engineRun.definition, undefined, 'sent once, at the top level');
});

test('generation and refinement fall back to rules when the LLM call fails, and say so', async () => {
  let respond;
  const llm = {
    model: 'model-x', host: 'llm.test', api: 'anthropic-messages', completeJson: async (request) => respond(request),
  };
  const gateway = await createGateway({
    config: CONFIG, store: new MemoryStore(), env: ENV, fetchImpl: fakeFetch([]), engine: fakeEngine(), llm,
  });
  const post = async (path, body) => (await gateway.handle(new Request(`https://gw.test/adobe/forms/af/admin/${path}`, {
    method: 'POST', headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))).json();

  await connect((method, path, body) => post(path, body));
  respond = async () => { throw new LlmError('LLM request failed: HTTP 400: model not available', { reason: 'HTTP 400', status: 400 }); };
  const generated = await post('automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  assert.equal(generated.generatedBy.type, 'template');
  assert.equal(generated.generatedBy.label, 'LLM failed (HTTP 400) → Rule-based template "Claim triage" (no AI)');
  assert.deepEqual(generated.generatedBy.fallback, {
    from: 'llm', model: 'model-x', host: 'llm.test', reason: 'HTTP 400',
  });
  assert.match(generated.generatedBy.fallbackReason, /model not available/);

  respond = async () => { throw new LlmError('LLM request timed out after 120000 ms', { reason: 'timeout' }); };
  const refinedByRules = await post('automations/refine', { definition: generated.definition, instruction: 'Auto-approve under $1,500 instead.', form: DEMO_FORM });
  assert.equal(refinedByRules.refinedBy.label, 'LLM failed (timeout) → Rule-based refiner (no AI)');
  assert.equal(refinedByRules.changes.steps[0].settings[0].after, '1500');

  // the LLM's own refinement, validated like a generated workflow
  respond = async ({ user }) => {
    assert.equal(user, 'Rename the first step.');
    const definition = structuredClone(generated.definition);
    definition.steps[0].name = 'Claim received';
    return { definition, notes: ['Renamed it.'] };
  };
  const refinedByLlm = await post('automations/refine', { definition: generated.definition, instruction: 'Rename the first step.', form: DEMO_FORM });
  assert.deepEqual([refinedByLlm.refinedBy.type, refinedByLlm.refinedBy.label], ['llm', 'AI: model-x via llm.test']);
  assert.deepEqual(refinedByLlm.changes.steps.map((c) => [c.stepId, c.settings[0].after]), [['start', 'Claim received']]);
  assert.deepEqual(refinedByLlm.notes, ['From the LLM: Renamed it.']);

  // an LLM refinement that breaks the workflow is rejected, and the rules are used instead
  respond = async () => ({ definition: { ...generated.definition, steps: [{ id: 'x', type: 'teleport' }] } });
  const invalid = await post('automations/refine', { definition: generated.definition, instruction: 'Auto-approve under $900.', form: DEMO_FORM });
  assert.equal(invalid.refinedBy.label, 'LLM failed (invalid workflow) → Rule-based refiner (no AI)');
});
