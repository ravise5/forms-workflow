import assert from 'node:assert/strict';
import { test } from 'node:test';
import { server as acme } from '../agents/acme-fraud-check/mcp.js';
import { createGateway } from '../gateway/handler.js';
import MemoryStore from '../packages/workflow-runtime/src/store.js';
import { createSecretStore } from '../packages/workflow-runtime/src/secrets.js';
import { DEMO_FORM, DEMO_PROMPT } from '../gateway/generator/demo.js';
import { generateKey } from '../packages/workflow-runtime/src/crypto-box.js';
import { LlmError } from '../packages/workflow-runtime/src/llm.js';
import { createMockApps } from '../mocks/apps.js';

const ENV = {
  GATEWAY_SIGNING_SECRET: 'sign',
  GATEWAY_PUBLIC_URL: 'https://gw.test',
  SECRETS_MASTER_KEY: generateKey(),
  ADMIN_DEV_TOKEN: 'dev-token',
  ADMIN_DEV_USER_NAME: 'Acme admin',
};
const CONFIG = { automations: {} };
const ACME_KEY = 'acme-key-1234567890';
const POLICY_ADMIN_KEY = 'policy-admin-key-0987654321';
const mocks = createMockApps({
  env: { MOCK_POLICY_ADMIN_KEY: POLICY_ADMIN_KEY },
  policies: [{
    policyNumber: 'P-88231', holder: 'Maya Lopez', status: 'active', deductible: 500, vehicle: '2022 Honda Civic',
  }],
});

function fakeFetch(log) {
  return async (url, init = {}) => {
    log.push({ url, init });
    if (url.startsWith('https://mocks.test/')) return mocks.handle(new Request(url, init));
    if (url === 'https://acme.test/mcp') {
      if (init.headers.authorization !== `Bearer ${ACME_KEY}`) return new Response('', { status: 401 });
      const reply = await acme.handleRpc(JSON.parse(init.body));
      return reply ? Response.json(reply) : new Response(null, { status: 202 });
    }
    if (url === 'https://crm.test/mcp') {
      if (init.headers['x-api-key'] !== 'crm-key-1' || init.headers['x-tenant'] !== 'acme') return new Response('', { status: 401 });
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      const message = JSON.parse(init.body);
      if (message.method === 'initialize') {
        return Response.json(
          { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'crm' }, capabilities: {} } },
          { headers: { 'mcp-session-id': 'crm-session-1' } },
        );
      }
      if (message.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'create_contact', inputSchema: { type: 'object' } }] } });
      return new Response(null, { status: 202 });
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
    deleteWorkflow: async (id) => {
      calls.push(['delete', id]);
      return { deleted: true };
    },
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

/** Slack, Email and Salesforce: the REST presets, on test hosts. */
async function connect(call) {
  await call('POST', 'connections', {
    type: 'rest', preset: 'slack', name: 'Slack', baseUrl: 'https://hooks.test/api', credential: 'secret-slack-token',
  });
  await call('POST', 'connections', {
    type: 'rest', preset: 'email', name: 'Email', baseUrl: 'https://mail.test/v1', credential: 'mail-key-0123456789',
  });
  await call('POST', 'connections', {
    type: 'rest', preset: 'salesforce', name: 'Salesforce', baseUrl: 'https://sf.test/services/data/v60.0', credential: 'sf-token-0123456789',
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
  assert.deepEqual([slack.type, slack.preset, slack.credential.masked], ['rest', 'slack', '••••••••oken']);
  assert.deepEqual(slack.actions.map((a) => a.name), ['post_message']);
  const everything = JSON.stringify([body, (await call('GET', 'secrets')).body, store.toJSON()]);
  ['secret-slack-token', 'mail-key-0123456789', 'sf-token-0123456789'].forEach((value) => assert.ok(!everything.includes(value)));
});

async function connectAcme(call) {
  const response = await call('POST', 'connections', {
    type: 'mcp', id: 'acme-fraud-check', name: 'Acme Fraud Check', url: 'https://acme.test/mcp', auth: { type: 'bearer' }, credential: ACME_KEY,
  });
  await call('POST', 'connections/acme-fraud-check/discover');
  return response;
}

test('registers an MCP connection, discovers its tools and test-calls one; the credential is write-only', async () => {
  const { call, store, fetchLog } = await setup();
  const { status, body: created } = await connectAcme(call);
  assert.equal(status, 201);
  assert.deepEqual([created.type, created.connected, created.credential.masked], ['mcp', true, '••••••••7890']);
  assert.equal((await call('POST', 'connections', { type: 'mcp', name: 'Acme Fraud Check', url: 'https://acme.test/mcp' })).status, 409);
  const { body: discovered } = await call('GET', 'connections');
  const acmeConnection = discovered.connections.find((c) => c.id === 'acme-fraud-check');
  assert.deepEqual(acmeConnection.tools.map((t) => t.name), ['check_claim_fraud', 'get_claim_history', 'get_policy']);
  assert.equal(acmeConnection.server.name, 'acme-fraud-check');
  const { body: result } = await call('POST', 'connections/acme-fraud-check/test', { tool: 'get_policy', arguments: { policyNumber: 'P-88231' } });
  assert.deepEqual([result.isError, result.result.deductible, result.connection.lastTest.ok], [false, 500, true]);
  const { body: toolError } = await call('POST', 'connections/acme-fraud-check/test', { tool: 'check_claim_fraud', arguments: {} });
  assert.equal(toolError.isError, true, 'tool errors are answers, not failures');

  // custom headers: the values are stored as one secret, shown as header names
  const { body: crm } = await call('POST', 'connections', {
    type: 'mcp', name: 'CRM', url: 'https://crm.test/mcp', auth: { type: 'headers', headers: ['X-Api-Key', 'x-tenant'] }, credential: { 'x-api-key': 'crm-key-1', 'X-Tenant': 'acme' },
  });
  assert.deepEqual([crm.id, crm.credential.masked], ['crm', 'x-api-key: ••••, x-tenant: ••••']);
  assert.equal((await call('POST', 'connections/crm/discover')).body.tools[0].name, 'create_contact');
  const closed = fetchLog.filter((c) => c.init.method === 'DELETE');
  assert.deepEqual(closed.map((c) => [c.url, c.init.headers['mcp-session-id']]), [['https://crm.test/mcp', 'crm-session-1']], 'MCP sessions are ended');
  assert.equal((await call('POST', 'connections', {
    type: 'mcp', name: 'Bad', url: 'https://crm.test/mcp', auth: { type: 'headers', headers: ['content-type'] },
  })).status, 400);
  const everything = JSON.stringify([(await call('GET', 'connections')).body, (await call('GET', 'secrets')).body, store.toJSON()]);
  [ACME_KEY, 'crm-key-1'].forEach((value) => assert.ok(!everything.includes(value)));
});

test('moving an MCP connection to another server drops its credential', async () => {
  const { call, fetchLog } = await setup();
  await connectAcme(call);
  const { body: moved } = await call('PATCH', 'connections/acme-fraud-check', { url: 'https://other.test/mcp' });
  assert.deepEqual([moved.connected, moved.credential, moved.tools], [false, null, []]);
  assert.equal((await call('POST', 'connections/acme-fraud-check/discover')).status, 409);
  assert.ok(!fetchLog.some((c) => c.url.startsWith('https://other.test/')), 'the old token never reaches the new server');
  const { body: renamed } = await call('PATCH', 'connections/acme-fraud-check', { url: 'https://other.test/mcp', name: 'Acme', credential: 'new-key' });
  assert.equal(renamed.connected, true, 'a credential sent with the new URL is kept');
});

test('generating again updates the saved draft, with the new generation\'s labels', async () => {
  const { call } = await setup();
  await connect(call);
  await connectAcme(call);
  const generate = async (prompt) => (await call('POST', 'automations/generate', { prompt, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' })).body;
  const first = await generate(DEMO_PROMPT);
  const { body: draft } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: first.definition, generationId: first.generationId,
  });
  const second = await generate(`${DEMO_PROMPT} Auto-approve under $1,500.`);
  assert.equal((await call('PATCH', `automations/${draft.id}`, { generationId: second.generationId })).status, 400);
  const { body: updated } = await call('PATCH', `automations/${draft.id}`, { definition: second.definition, generationId: second.generationId });
  assert.deepEqual([updated.id, updated.prompt, updated.generation.id, updated.edited], [draft.id, `${DEMO_PROMPT} Auto-approve under $1,500.`, second.generationId, false]);
  assert.equal((await call('GET', 'automations')).body.automations.length, 1);
});

test('deletes drafts and paused automations, never active ones; runs stay with its name', async () => {
  const { call, engine, store } = await setup();
  await connect(call);
  await connectAcme(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const create = async (name) => (await call('POST', 'automations', {
    name, form: DEMO_FORM, definition: generated.definition, generationId: generated.generationId,
  })).body;
  const claims = await create('Claims');
  const copy = await create('Claims (copy)');
  const form = new FormData();
  form.append('data', JSON.stringify({ policyNumber: 'P-88231', description: 'bumper', email: 'm@e.test' }));
  assert.equal((await call('POST', `automations/${claims.id}/test`, null, { form })).status, 201);
  await store.put('submission:sub-1', {
    id: 'sub-1', type: 'created', automationId: claims.id, status: 'COMPLETED', createdAt: '2026-12-14T00:00:00Z', attachments: [],
  });
  await store.put('resume:abc', { submissionId: 'sub-1', automationId: claims.id });
  const owned = async (id) => (await call('GET', 'secrets')).body.secrets.filter((x) => x.owner?.id === id).length;
  assert.equal(await owned(claims.id), 3, 'webhook secret, engine key and webhook URL');

  await call('POST', `automations/${claims.id}/activate`);
  const refused = await call('DELETE', `automations/${claims.id}`);
  assert.deepEqual([refused.status, refused.body.error], [409, 'automation_active']);
  assert.match(refused.body.message, /pause it first/);
  assert.equal((await call('GET', `automations/${claims.id}`)).status, 200);
  assert.ok(!engine.calls.some(([kind]) => kind === 'delete'));

  await call('POST', `automations/${claims.id}/deactivate`);
  const { status, body: deleted } = await call('DELETE', `automations/${claims.id}`);
  assert.equal(status, 200, JSON.stringify(deleted));
  assert.deepEqual(deleted, {
    id: claims.id,
    name: 'Claims',
    form: claims.form,
    removed: {
      automation: true, versions: 1, secrets: 3, generation: false,
    },
    runs: 1,
  }, 'the generated draft stays: another automation came from it');
  assert.deepEqual(engine.calls.at(-1), ['delete', `wf_${claims.id}`]);
  assert.equal((await call('GET', `automations/${claims.id}`)).status, 404);
  assert.equal(await owned(claims.id), 0);
  assert.ok(await store.get('resume:abc'), 'review links stay until they expire');
  const { body: { runs } } = await call('GET', `runs?automationId=${claims.id}`);
  assert.deepEqual(runs.map((r) => [r.test, r.automationName, r.automationDeleted]), [[true, 'Claims', true], [false, 'Claims', true]], 'newest first');
  const one = await call('GET', 'runs/sub-1');
  assert.equal(one.body.automationDeleted, true, JSON.stringify(one));
  assert.equal((await call('GET', `runs?automationId=${copy.id}`)).body.runs.length, 0);

  // a draft that was never deployed; the last automation from the generation takes it along
  const draft = await call('DELETE', `automations/${copy.id}`);
  assert.deepEqual(draft.body.removed, {
    automation: true, versions: 0, secrets: 0, generation: true,
  });
  assert.equal(await store.get(`generation:${generated.generationId}`), null);
  assert.equal((await call('DELETE', `automations/${copy.id}`)).status, 404);
  assert.equal((await call('DELETE', 'automations/auto_unknown')).status, 404);
});

test('counts finished runs by outcome: a rejection is an outcome, not a failure', async () => {
  const { call, store } = await setup();
  const generated = (await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' })).body;
  const { body: draft } = await call('POST', 'automations', { name: 'Claims', form: DEMO_FORM, definition: generated.definition });
  const run = (id, status, extra = {}) => store.put(`submission:${id}`, {
    id, type: 'created', automationId: draft.id, status, createdAt: `2026-12-1${id.length}T00:00:00Z`, ...extra,
  });
  await run('a', 'COMPLETED', { outputs: { decision: { outcome: 'approved', by: 'adjuster' } } });
  await run('bb', 'REJECTED', { outputs: { decision: { outcome: 'rejected', by: 'adjuster' } } });
  await run('ccc', 'COMPLETED');
  await run('dddd', 'IN_REVIEW');
  await run('eeeee', 'FAILED');
  await run('ffffff', 'COMPLETED', { test: true });
  await store.put('submission:r', {
    id: 'r', type: 'resumed', automationId: draft.id, status: 'COMPLETED', resumeOf: 'bb', createdAt: '2026-12-13T00:00:00Z',
  });
  const { stats } = (await call('GET', 'automations')).body.automations.find((a) => a.id === draft.id);
  assert.deepEqual(stats, {
    total: 5,
    tests: 1,
    done: 2,
    rejected: 1,
    waiting: 1,
    failed: 1,
    running: 0,
    finished: 3,
    outcomes: { approved: 1, rejected: 1, completed: 1 },
    lastRunAt: '2026-12-15T00:00:00Z',
  });
});

test('generates, saves, tests and activates an automation', async () => {
  const { call, engine, gateway } = await setup();
  await connect(call);
  await connectAcme(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  assert.equal(generated.generatedBy.type, 'template');
  assert.deepEqual(generated.requirements.filter((r) => !r.ok).map((r) => [r.kind, r.blocking]), [['llm', false]], 'no LLM is a warning');
  assert.ok(generated.definition.steps.some((s) => s.type === 'agent' && s.tools[0].connection === 'acme-fraud-check'));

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
  assert.equal(broker.status, 403, brokerText);
  assert.ok(!brokerText.includes('secret-slack-token'));

  const { body: active } = await call('POST', `automations/${draft.id}/activate`);
  assert.equal(active.status, 'active');
  assert.deepEqual(engine.calls.at(-1), ['activate', `wf_${draft.id}`]);

  // an invalid change to a live automation is refused and not saved
  const unready = structuredClone(active.definition);
  unready.steps.find((s) => s.id === 'case').connection = 'teams';
  assert.equal((await call('PATCH', `automations/${draft.id}`, { definition: unready })).status, 409);
  const { body: unchanged } = await call('GET', `automations/${draft.id}`);
  assert.deepEqual(['type', 'connection', 'action'].map((k) => unchanged.definition.steps.find((s) => s.id === 'case')[k]), ['call_action', 'salesforce', 'create_record']);
  assert.equal(unchanged.version, active.version);
  const { body: runs } = await call('GET', `runs?automationId=${draft.id}`);
  assert.deepEqual(runs.runs.map((r) => r.test), [true]);
  const { body: paused } = await call('POST', `automations/${draft.id}/deactivate`);
  assert.equal(paused.status, 'paused');
});

test('activation is refused until requirements are met', async () => {
  const { call } = await setup();
  const { body: generated } = await call('POST', 'automations/generate', {
    prompt: `${DEMO_PROMPT} Add the customer to HubSpot.`, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review',
  });
  const missing = generated.requirements.filter((r) => !r.ok).map((r) => r.kind).sort();
  assert.deepEqual(missing, ['connection', 'connection', 'connection', 'placeholder', 'placeholder']);
  // services the description names that aren't connected: placeholder steps, and the wizard offers to connect them
  assert.deepEqual(generated.services.filter((s) => !s.connected).map((s) => s.name), ['Slack', 'Salesforce', 'HubSpot', 'Acme Fraud Check']);
  assert.deepEqual(generated.requirements.filter((r) => r.kind === 'placeholder').map((r) => [r.stepId, r.name]), [['acme_fraud_check', 'Acme Fraud Check'], ['hubspot', 'HubSpot']]);
  const { status: saved, body: draft } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: generated.definition, generationId: generated.generationId,
  });
  assert.equal(saved, 201, 'a draft with placeholders can be saved');
  const { status, body } = await call('POST', `automations/${draft.id}/activate`);
  assert.equal(status, 409);
  assert.match(body.message, /needs a connection to Acme Fraud Check/);
  const form = new FormData();
  form.append('data', JSON.stringify({ policyNumber: 'P-88231' }));
  assert.equal((await call('POST', `automations/${draft.id}/test`, null, { form })).status, 409, 'nor tested');
  // connected in place, once a connection exists (and has its credential)
  assert.equal((await call('POST', 'automations/bind', { definition: generated.definition, stepId: 'acme_fraud_check', connectionId: 'acme-fraud-check' })).status, 404);
  await call('POST', 'connections', {
    type: 'mcp', id: 'acme-fraud-check', name: 'Acme Fraud Check', url: 'https://acme.test/mcp', auth: { type: 'bearer' },
  });
  assert.equal((await call('POST', 'automations/bind', { definition: generated.definition, stepId: 'acme_fraud_check', connectionId: 'acme-fraud-check' })).status, 409, 'no credential yet');
  await call('PUT', 'connections/acme-fraud-check/credential', { value: ACME_KEY });
  await call('POST', 'connections/acme-fraud-check/discover');
  const { status: boundStatus, body: bound } = await call('POST', 'automations/bind', {
    definition: generated.definition, stepId: 'acme_fraud_check', connectionId: 'acme-fraud-check', form: DEMO_FORM,
  });
  assert.equal(boundStatus, 200);
  const check = bound.definition.steps.find((x) => x.id === 'acme_fraud_check');
  assert.deepEqual([check.type, check.needsConnection, check.tools[0].connection, check.onError], ['agent', undefined, 'acme-fraud-check', 'human_review']);
  assert.ok(bound.changes.steps.some((c) => c.stepId === 'acme_fraud_check'));
  assert.deepEqual(bound.requirements.filter((r) => r.kind === 'placeholder').map((r) => r.stepId), ['hubspot']);
});

test('engines reach MCP tools only through the gateway, scoped to what the workflow uses', async () => {
  const { call, gateway, engine } = await setup();
  await connect(call);
  await connectAcme(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const { body: draft } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: generated.definition, generationId: generated.generationId,
  });
  const form = new FormData();
  form.append('data', JSON.stringify({ policyNumber: 'P-88231' }));
  const { body: testRun } = await call('POST', `automations/${draft.id}/test`, null, { form });
  const [, spec] = engine.calls.find(([kind]) => kind === 'create');
  const broker = async (method, path, body, key = spec.engineKey) => {
    const response = await gateway.handle(new Request(`https://gw.test/adobe/forms/af/connections/${path}`, {
      method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  const { body: listed } = await broker('GET', `acme-fraud-check/tools?submissionId=${testRun.submissionId}`);
  assert.deepEqual(listed.tools.map((t) => t.name), ['check_claim_fraud', 'get_claim_history'], 'only the tools the agent step selected');
  const { status, body: called } = await broker('POST', 'acme-fraud-check/tools/check_claim_fraud', {
    submissionId: testRun.submissionId, stepId: 'acme_fraud_check', arguments: { policyNumber: 'P-88231', incidentDate: '2026-12-05', photoCount: 1 },
  });
  assert.deepEqual([status, called.isError, called.result.decision], [200, false, 'low_risk']);
  assert.equal((await broker('POST', 'acme-fraud-check/tools/get_policy', { submissionId: testRun.submissionId, arguments: {} })).status, 403);
  // the review request's Slack action is the only one of that connector the workflow may use
  assert.deepEqual((await broker('GET', `slack/tools?submissionId=${testRun.submissionId}`)).body.tools.map((t) => t.name), ['post_message']);
  assert.equal((await broker('GET', `hubspot/tools?submissionId=${testRun.submissionId}`)).status, 403);
  assert.equal((await broker('POST', 'acme-fraud-check/tools/check_claim_fraud', { submissionId: testRun.submissionId }, 'wrong-key')).status, 401);
  const { body: run } = await call('GET', `runs/${testRun.submissionId}`);
  assert.deepEqual(run.audit.filter((a) => a.type === 'tool').map((a) => [a.connectionName, a.tool, a.stepId, a.ok]), [['Acme Fraud Check', 'check_claim_fraud', 'acme_fraud_check', true]]);
});

async function connectPolicyAdmin(call) {
  const created = await call('POST', 'connections', {
    type: 'rest', name: 'Acme Policy Admin', baseUrl: 'https://mocks.test/policy-admin/v1', auth: { type: 'api_key', in: 'header', name: 'x-api-key' }, credential: POLICY_ADMIN_KEY,
  });
  const { body: draft } = await call('POST', 'connections/acme-policy-admin/import-curl', {
    command: `curl https://mocks.test/policy-admin/v1/policies/{policyNumber} -H 'x-api-key: ${POLICY_ADMIN_KEY}'`,
  });
  await call('POST', 'connections/acme-policy-admin/actions', { ...draft.action, successStatus: [200, 404] });
  await call('POST', 'connections/acme-policy-admin/actions', {
    name: 'create_note',
    method: 'POST',
    path: '/claims/{{claimId}}/notes',
    body: '{"text": "{{text}}", "author": "AEM Forms workflow"}',
    params: [{ name: 'claimId' }, { name: 'text' }],
  });
  return { created, draft };
}

test('a custom REST connector: actions from cURL, a masked test request, the credential never comes back', async () => {
  const { call, store } = await setup();
  const { created, draft } = await connectPolicyAdmin(call);
  assert.deepEqual([created.status, created.body.type, created.body.connected, created.body.credential.masked], [201, 'rest', true, '••••••••4321']);
  assert.deepEqual([draft.action.name, draft.action.path], ['get_policy', '/policies/{{policyNumber}}']);
  assert.ok(draft.notes.some((n) => /x-api-key header was left out/.test(n)) && !JSON.stringify(draft).includes(POLICY_ADMIN_KEY));
  const { body: tested } = await call('POST', 'connections/acme-policy-admin/test', { tool: 'get_policy', arguments: { policyNumber: 'P-88231' } });
  assert.deepEqual([tested.ok, tested.status, tested.output.status, tested.output.deductible], [true, 200, 'active', 500]);
  assert.deepEqual(tested.request, {
    method: 'GET', url: 'https://mocks.test/policy-admin/v1/policies/P-88231', headers: { accept: 'application/json', 'x-api-key': '••••', 'x-adobe-forms-test': 'true' },
  });
  assert.deepEqual([tested.connection.lastTest.ok, mocks.inbox.policyAdmin[0].test], [true, true]);
  const { body: missing } = await call('POST', 'connections/acme-policy-admin/test', { tool: 'get_policy', arguments: { policyNumber: 'P-00000' } });
  assert.deepEqual([missing.ok, missing.output.httpStatus, missing.output.status], [true, 404, undefined], 'a 404 is an answer here (success codes 200, 404)');
  assert.equal((await call('POST', 'connections/acme-policy-admin/test', { tool: 'get_policy', arguments: {} })).status, 400);
  const { body: listed } = await call('GET', 'connections');
  const connector = listed.connections.find((c) => c.id === 'acme-policy-admin');
  assert.deepEqual(connector.tools.map((t) => t.name), ['get_policy', 'create_note'], 'actions are also agent tools');
  assert.deepEqual(connector.tools[1].inputSchema.required, ['claimId', 'text']);
  const everything = JSON.stringify([listed, (await call('GET', 'secrets')).body, store.toJSON()]);
  assert.ok(!everything.includes(POLICY_ADMIN_KEY));
  const { body: moved } = await call('PATCH', 'connections/acme-policy-admin', { baseUrl: 'https://other.test/v1' });
  assert.deepEqual([moved.connected, moved.credential], [false, null], 'a new host never gets the old key');
  assert.equal((await call('POST', 'connections', {
    type: 'rest', name: 'Internal', baseUrl: 'https://10.1.2.3/api',
  })).status, 400);
});

test('a connector from cURL: the credential is stored only with consent, and never returned', async () => {
  const { call, store } = await setup();
  const command = `curl -X POST https://mocks.test/policy-admin/v1/claims/C-1/notes -H 'x-api-key: ${POLICY_ADMIN_KEY}' -H 'content-type: application/json' -d '{"text": "hello"}'`;
  const { status, body: draft } = await call('POST', 'connections/import-curl', { command });
  assert.equal(status, 200);
  assert.deepEqual([draft.connector.baseUrl, draft.connector.auth, draft.connector.id], ['https://mocks.test/policy-admin/v1', { type: 'api_key', in: 'header', name: 'x-api-key' }, 'mocks']);
  assert.deepEqual([draft.credential.found, draft.credential.masked], [true, '••••••••4321']);
  assert.ok(!JSON.stringify(draft).includes(POLICY_ADMIN_KEY));
  const create = (storeCredential, id) => call('POST', 'connections', {
    type: 'rest', id, name: 'Policy Admin', baseUrl: draft.connector.baseUrl, auth: draft.connector.auth, actions: [draft.action], curl: { command, storeCredential },
  });
  const { status: elsewhere, body: refused } = await call('POST', 'connections', {
    type: 'rest', id: 'elsewhere', name: 'Elsewhere', baseUrl: 'https://other.test/v1', auth: draft.connector.auth, actions: [], curl: { command, storeCredential: true },
  });
  assert.deepEqual([elsewhere, refused.error], [400, 'invalid_secret'], 'a credential only goes back to its own host');
  assert.ok(!(await call('GET', 'connections')).body.connections.some((c) => c.id === 'elsewhere'));
  const { body: without } = await create(false, 'without');
  assert.deepEqual([without.connected, without.credential], [false, null], 'no consent: not stored');
  const { status: created, body: withKey } = await create(true, 'with-key');
  assert.deepEqual([created, withKey.connected, withKey.actions[0].path], [201, true, '/claims/C-1/notes']);
  assert.deepEqual(draft.action.params.map((p) => [p.name, p.example]), [['text', 'hello']], 'the text is filled in per automation, the sample kept');
  const { body: tested } = await call('POST', 'connections/with-key/test', { tool: draft.action.name, arguments: { text: 'hello' } });
  assert.deepEqual([tested.ok, tested.status, tested.request.headers['x-api-key']], [true, 201, '••••']);
  const everything = JSON.stringify([withKey, tested, (await call('GET', 'connections')).body, store.toJSON()]);
  assert.ok(!everything.includes(POLICY_ADMIN_KEY));
});

test('engines run REST actions only through the gateway, scoped to the workflow\'s steps', async () => {
  const { call, gateway, engine } = await setup();
  await connect(call);
  await connectAcme(call);
  await connectPolicyAdmin(call);
  const { body: generated } = await call('POST', 'automations/generate', {
    prompt: `${DEMO_PROMPT} Add a note to the claim in Acme Policy Admin.`, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review',
  });
  const callSteps = generated.definition.steps.filter((x) => x.type === 'call_action')
    .map((x) => [x.id, x.name, x.connection, x.action]);
  assert.deepEqual(callSteps, [
    ['policy', 'Policy lookup in Acme Policy Admin', 'acme-policy-admin', 'get_policy'],
    ['case', 'Create Salesforce case', 'salesforce', 'create_record'],
    ['acme_policy_admin_create_note', 'Create note in Acme Policy Admin', 'acme-policy-admin', 'create_note'],
  ]);
  assert.equal(generated.services.find((x) => x.name === 'Acme Policy Admin').rest, true);
  assert.ok(generated.requirements.filter((r) => r.kind === 'tool').every((r) => r.ok), JSON.stringify(generated.requirements));
  const noted = structuredClone(generated.definition);
  noted.steps.find((x) => x.action === 'create_note').input.text = '';
  const { body: unmapped } = await call('POST', 'automations/validate', { definition: noted, form: DEMO_FORM });
  assert.deepEqual(unmapped.requirements.filter((r) => !r.ok && r.kind === 'tool').map((r) => r.message), ['Map the inputs of create_note: text']);

  // only the get_policy step: the note action isn't allowed
  const definition = structuredClone(generated.definition);
  definition.steps = definition.steps.filter((x) => x.action !== 'create_note');
  const { body: draft } = await call('POST', 'automations', { name: 'Claims', form: DEMO_FORM, definition });
  const form = new FormData();
  form.append('data', JSON.stringify({ policyNumber: 'P-88231' }));
  const { body: testRun } = await call('POST', `automations/${draft.id}/test`, null, { form });
  const [, spec] = engine.calls.find(([kind]) => kind === 'create');
  const broker = async (method, path, body, key = spec.engineKey) => {
    const response = await gateway.handle(new Request(`https://gw.test/adobe/forms/af/connections/${path}`, {
      method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  const { status, body: result } = await broker('POST', 'acme-policy-admin/actions/get_policy', { submissionId: testRun.submissionId, stepId: 'policy', input: { policyNumber: 'P-88231' } });
  assert.deepEqual([status, result.ok, result.output.vehicle, result.request.headers['x-api-key']], [200, true, '2022 Honda Civic', '••••']);
  assert.equal((await broker('POST', 'acme-policy-admin/actions/create_note', { submissionId: testRun.submissionId, input: { claimId: 'x', text: 'y' } })).status, 403);
  assert.equal((await broker('POST', 'acme-policy-admin/tools/create_note', { submissionId: testRun.submissionId, arguments: { claimId: 'x', text: 'y' } })).status, 403);
  assert.equal((await broker('POST', 'acme-policy-admin/actions/get_policy', { submissionId: testRun.submissionId, input: {} }, 'wrong-key')).status, 401);
  const { body: run } = await call('GET', `runs/${testRun.submissionId}`);
  assert.deepEqual(run.audit.filter((a) => a.type === 'action').map((a) => [a.connectionName, a.action, a.ok, a.http.status]), [['Acme Policy Admin', 'get_policy', true, 200]]);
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
        id: 'x', type: 'agent', instructions: 'Add a contact', tools: [{ connection: 'hubspot', mode: 'all' }],
      }],
    },
  };
  const fallback = await generate(base);
  assert.equal(fallback.generatedBy.type, 'template');
  assert.match(fallback.generatedBy.fallbackReason, /unknown connection "hubspot"/);
  assert.equal(fallback.generatedBy.label, 'LLM failed (invalid workflow) → Rule-based template "Claim triage" (no AI)');
  assert.match(fallback.notes[0], /so the rule-based template was used/);
});

test('validates edited workflows and reports problems by step', async () => {
  const { call } = await setup();
  await connect(call);
  await connectAcme(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const ok = await call('POST', 'automations/validate', { definition: generated.definition, form: DEMO_FORM });
  assert.deepEqual([ok.status, ok.body.valid, ok.body.errors, ok.body.ready], [200, true, [], true]);
  assert.deepEqual(ok.body.requirements.filter((r) => !r.ok).map((r) => r.message), [
    'Agent steps require an LLM, and none is configured: they will hand runs to a person (or follow their onError setting)',
  ]);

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
  await connectAcme(call);
  const { body: generated } = await call('POST', 'automations/generate', { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' });
  const { body: draft } = await call('POST', 'automations', {
    name: 'Claims', form: DEMO_FORM, definition: generated.definition, generationId: generated.generationId,
  });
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

test('generate and refine stream the phases that happen as NDJSON; closing the request cancels the LLM call', async () => {
  let respond;
  const llm = {
    model: 'model-x', host: 'llm.test', api: 'anthropic-messages', completeJson: async (request) => respond(request),
  };
  const gateway = await createGateway({
    config: CONFIG, store: new MemoryStore(), env: ENV, fetchImpl: fakeFetch([]), engine: fakeEngine(), llm,
  });
  const request = (path, body, { accept = 'application/x-ndjson', signal } = {}) => gateway.handle(new Request(`https://gw.test/adobe/forms/af/admin/${path}`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer dev-token', 'content-type': 'application/json', accept, origin: 'https://app.test',
    },
    body: JSON.stringify(body),
    signal,
  }));
  const lines = async (response) => (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
  const phases = (events) => events.filter((e) => e.phase).map((e) => e.phase.id);
  await connect(async (method, path, body) => (await request(path, body, { accept: 'application/json' })).json());
  const prompt = { prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' };

  // without the LLM: the rules, reported as such
  const rulesResponse = await request('automations/generate', { ...prompt, generator: 'template' });
  assert.equal(rulesResponse.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(rulesResponse.headers.get('access-control-allow-origin'), '*');
  const rules = await lines(rulesResponse);
  assert.deepEqual(phases(rules), ['form', 'connections', 'rules', 'checks']);
  assert.deepEqual(rules[0].phase, { id: 'form', label: 'Reading your form\'s fields', detail: '6 fields in Report a car claim' });
  assert.equal(rules[1].phase.detail, '0 MCP servers, 3 REST connectors');
  assert.equal(rules[2].phase.label, 'Reading your description with keyword rules (no AI)');
  const { definition } = rules.at(-1).result;
  assert.equal(rules.at(-1).result.generatedBy.type, 'template');

  // the LLM: its phase says which model, with the expected time (measured once it has run)
  respond = async () => ({ definition, notes: [] });
  const ai = await lines(await request('automations/generate', prompt));
  assert.deepEqual(phases(ai), ['form', 'connections', 'llm', 'validate', 'checks']);
  const llmPhase = ai.find((e) => e.phase?.id === 'llm').phase;
  assert.deepEqual([llmPhase.detail, llmPhase.ai, llmPhase.expectedMs], ['model-x is writing the workflow', true, 30000]);
  assert.equal(ai.at(-1).result.generatedBy.type, 'llm');
  const again = await lines(await request('automations/generate', prompt));
  assert.ok(again.find((e) => e.phase?.id === 'llm').phase.expectedMs < 30000, 'measured');

  // a failed LLM call: the fallback is a phase too
  respond = async () => { throw new LlmError('LLM request failed: HTTP 400', { reason: 'HTTP 400', status: 400 }); };
  const fallback = await lines(await request('automations/refine', { definition, instruction: 'Auto-approve under $1,500 instead.', form: DEMO_FORM }));
  assert.deepEqual(phases(fallback), ['current', 'connections', 'llm', 'fallback', 'rules', 'changes']);
  assert.equal(fallback.find((e) => e.phase?.id === 'fallback').phase.label, 'The LLM failed (HTTP 400): using the rule-based logic (no AI)');
  assert.equal(fallback.at(-1).result.refinedBy.type, 'rules');

  // errors arrive in the stream
  const bad = await lines(await request('automations/generate', { ...prompt, prompt: '' }));
  assert.deepEqual(bad.at(-1).error, { status: 400, error: 'invalid_body', message: 'Describe the workflow (at most 4000 characters)' });

  // cancelled: the LLM call is stopped and there's no fallback
  let aborted = false;
  let started;
  const calling = new Promise((resolve) => { started = resolve; });
  respond = ({ signal }) => new Promise((resolve, reject) => {
    started();
    signal.addEventListener('abort', () => {
      aborted = true;
      reject(new LlmError('LLM request cancelled', { reason: 'cancelled' }));
    });
  });
  const controller = new AbortController();
  const response = await request('automations/generate', prompt, { signal: controller.signal });
  await calling;
  controller.abort();
  const cancelled = await lines(response);
  assert.equal(aborted, true);
  assert.deepEqual(cancelled.at(-1).error, { status: 499, error: 'cancelled', message: 'Cancelled' });
  assert.ok(!phases(cancelled).includes('fallback'));
});

test('old Slack, Email and Salesforce app connections become REST presets when the gateway starts', async () => {
  const store = new MemoryStore();
  const secrets = await createSecretStore({ store, masterKey: ENV.SECRETS_MASTER_KEY });
  const legacy = async (record, kind, value) => {
    const secret = await secrets.create({
      name: `${record.name}: old`, kind, owner: { type: 'connection', id: record.id }, value,
    });
    await store.put(`connection:${record.id}`, {
      ...record, mock: true, credentialId: secret.id, connectedBy: 'Acme admin', connectedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z',
    });
    return secret.id;
  };
  const old = [
    await legacy({
      id: 'email', type: 'email', name: 'Email', config: { apiUrl: 'https://mail.test/v1/send', from: 'claims@x.test' },
    }, 'api-key', 'mail-key-0123456789'),
    await legacy({
      id: 'salesforce', type: 'salesforce', name: 'SF', config: { instanceUrl: 'https://sf.test', apiVersion: '59.0' },
    }, 'token', 'sf-token-0123456789'),
    // the local mock's webhook URL carries the mock token; a real Slack webhook can't become a bot token
    await legacy({
      id: 'slack', type: 'slack', name: 'Slack', config: { channel: '#claims-review' },
    }, 'webhook-url', 'https://mocks.test/slack/services/T0MOCK/B0MOCK/slack-mock-token-1'),
    await legacy({
      id: 'slack-real', type: 'slack', name: 'Slack (real)', config: {},
    }, 'webhook-url', 'https://hooks.slack.com/services/T1/B1/real-webhook-secret'),
    // any id, and an endpoint that isn't …/send; and a URL a REST connector refuses
    await legacy({
      id: 'mailer', type: 'email', name: 'Mailer', config: { apiUrl: 'https://api.mailer.test/email', from: 'a@x.test' },
    }, 'api-key', 'mailer-key-0123456789'),
    await legacy({
      id: 'sf-old', type: 'salesforce', name: 'SF old', config: { instanceUrl: 'https://user:pw@sf.test' },
    }, 'token', 'sf-old-token-0123456789'),
  ];
  await store.put('automation:auto_old', {
    id: 'auto_old',
    name: 'Old automation',
    status: 'draft',
    definition: {
      schema: 'forms-workflow/v1',
      name: 'Old',
      inputs: {},
      steps: [{
        id: 'review', type: 'human_review', form: 'https://site.test/review', notify: { connection: 'mailer', to: 'Adjusters', text: 'Review' }, on: {},
      }, {
        id: 'ping', type: 'notify', connection: 'slack', to: '@adjusters', text: 'Done',
      }],
    },
  });
  const logs = [];
  const gateway = await createGateway({
    config: CONFIG, store, env: ENV, fetchImpl: fakeFetch([]), engine: fakeEngine(), llm: null, log: (m) => logs.push(m),
  });
  const call = async (method, path, body) => {
    const response = await gateway.handle(new Request(`https://gw.test/adobe/forms/af/admin/${path}`, {
      method, headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  const { body } = await call('GET', 'connections');
  const byId = Object.fromEntries(body.connections.map((c) => [c.id, c]));
  assert.deepEqual(
    ['email', 'salesforce', 'slack', 'slack-real'].map((id) => [id, byId[id].type, byId[id].preset, byId[id].baseUrl, byId[id].connected]),
    [
      ['email', 'rest', 'email', 'https://mail.test/v1', true],
      ['salesforce', 'rest', 'salesforce', 'https://sf.test/services/data/v59.0', true],
      ['slack', 'rest', 'slack', 'https://mocks.test/slack/api', true],
      ['slack-real', 'rest', 'slack', 'https://slack.com/api', false],
    ],
  );
  assert.deepEqual(byId.email.actions[0].body.from, 'claims@x.test', 'the sender is kept');
  assert.equal(byId.slack.credential.masked, '••••••••en-1');
  assert.deepEqual([byId.mailer.baseUrl, byId.mailer.actions[0].path, byId.mailer.connected], ['https://api.mailer.test', '/email', true], 'the same endpoint');
  assert.deepEqual([byId['sf-old'].baseUrl.includes('user:pw'), byId['sf-old'].connected], [false, false], 'a URL the connector refuses isn\'t kept, nor its credential');
  assert.ok(logs.some((m) => /migrated connection sf-old to a REST preset: The old URL can't be a base URL/.test(m)));
  // the old connection's channel is the default of post_message, so old Slack steps still send
  assert.equal(byId.slack.actions[0].params.find((p) => p.name === 'channel').default, '#claims-review');
  // old steps use the action of the preset each connection is, whatever its id or recipient
  const { body: oldAutomation } = await call('GET', 'automations/auto_old');
  assert.deepEqual(oldAutomation.definition.steps[0].notify, { connection: 'mailer', action: 'send_email', input: { to: 'Adjusters', text: 'Review\n\nOpen: {{ link.url }}' } });
  assert.deepEqual([oldAutomation.definition.steps[1].action, oldAutomation.definition.steps[1].input], ['post_message', { text: 'Done' }]);
  assert.ok(logs.some((m) => /migrated connection slack-real to a REST preset: Slack incoming webhooks became the Slack Web API/.test(m)));
  // the old secrets are gone; the credentials live on as Bearer tokens
  assert.ok((await Promise.all(old.map((id) => secrets.get(id)))).every((x) => !x));
  const { body: all } = await call('GET', 'secrets');
  assert.ok(!JSON.stringify([all, store.toJSON()]).includes('real-webhook-secret'));
  // the old types can't be created any more
  const refused = await call('POST', 'connections', {
    id: 'teams', type: 'slack', name: 'Teams', config: {}, credential: 'x',
  });
  assert.deepEqual([refused.status, refused.body.message], [400, '"slack" connections are REST presets now: POST {"type": "rest", "preset": "slack", "credential": …}']);
});

test('with nothing connected, an LLM workflow that uses the presets and placeholders is a valid draft', async () => {
  const gateway = await createGateway({
    config: CONFIG,
    store: new MemoryStore(),
    env: ENV,
    fetchImpl: fakeFetch([]),
    engine: fakeEngine(),
    llm: {
      model: 'model-x',
      host: 'llm.test',
      api: 'anthropic-messages',
      completeJson: async ({ system }) => {
        assert.match(system, /Presets not connected yet: \[\{"id":"slack"/, 'the prompt lists the presets');
        return {
          definition: {
            schema: 'forms-workflow/v1',
            name: 'Claims',
            inputs: { email: { field: 'email', label: 'Email' } },
            steps: [
              {
                id: 'fraud', type: 'agent', name: 'Acme Fraud Check', instructions: 'Check it.', tools: [], needsConnection: { service: 'Acme Fraud Check' },
              },
              {
                id: 'review',
                type: 'human_review',
                name: 'Review',
                form: 'https://site.test/review',
                notify: { connection: 'slack', action: 'post_message', input: { channel: '#claims', text: 'Review <{{ link.url }}|Open>' } },
                on: {
                  approve: [{
                    id: 'mail', type: 'call_action', name: 'Email', connection: 'email', action: 'send_email', input: { to: '{{ input.email }}', subject: 'Approved' },
                  }],
                },
              },
            ],
          },
          notes: [],
        };
      },
    },
  });
  const response = await gateway.handle(new Request('https://gw.test/adobe/forms/af/admin/automations/generate', {
    method: 'POST',
    headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: DEMO_PROMPT, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review' }),
  }));
  const generated = await response.json();
  assert.equal(generated.generatedBy.type, 'llm', generated.generatedBy.fallbackReason);
  const unmet = generated.requirements.filter((r) => !r.ok && r.blocking !== false).map((r) => `${r.kind}:${r.name}`);
  assert.deepEqual(unmet.sort(), ['connection:email', 'connection:slack', 'placeholder:Acme Fraud Check'].sort());
});

test('the connections overview says what each connection is used by, how it is doing, and what automations wait for', async () => {
  const { call } = await setup();
  await connect(call);
  await connectAcme(call);
  // a server that refuses the credential: remembered as an error, with the status
  await call('POST', 'connections', {
    type: 'mcp', id: 'crm', name: 'CRM', url: 'https://crm.test/mcp', auth: { type: 'headers', headers: ['x-api-key'] }, credential: { 'x-api-key': 'wrong-key' },
  });
  assert.equal((await call('POST', 'connections/crm/discover')).status, 502);
  await call('POST', 'connections/acme-fraud-check/test', { tool: 'check_claim_fraud', arguments: { policyNumber: 'P-88231' } });
  const { body: generated } = await call('POST', 'automations/generate', {
    prompt: `${DEMO_PROMPT} Add the customer to HubSpot.`, form: DEMO_FORM, reviewFormUrl: 'https://site.test/review',
  });
  const { body: draft } = await call('POST', 'automations', { name: 'Claims', form: DEMO_FORM, definition: generated.definition });
  // a connection the draft names that doesn't exist (yet)
  const { body: other } = await call('POST', 'automations', {
    name: 'Leads',
    form: DEMO_FORM,
    definition: {
      schema: 'forms-workflow/v1',
      name: 'Leads',
      inputs: {},
      steps: [{
        id: 'lead', type: 'call_action', connection: 'zendesk', action: 'create_ticket', input: {},
      }],
    },
  });

  const { body } = await call('GET', 'connections');
  const byId = Object.fromEntries(body.connections.map((c) => [c.id, c]));
  assert.deepEqual(byId.slack.usedBy.map((a) => [a.id, a.steps]), [[draft.id, ['review']]]);
  assert.deepEqual(byId.salesforce.usedBy.map((a) => [a.name, a.steps]), [['Claims', ['case']]]);
  assert.deepEqual(byId.slack.health, { ok: true, label: 'Connected' });
  assert.deepEqual([byId.crm.health.ok, byId.crm.health.label], [false, 'Error · 401']);
  assert.match(byId.crm.health.reason, /^Tool discovery failed/);
  assert.deepEqual(body.needed.map((n) => [n.service, n.connectionId, n.automations.map((a) => [a.id, a.stepId])]), [
    ['HubSpot', null, [[draft.id, 'hubspot']]],
    ['zendesk', 'zendesk', [[other.id, 'lead']]],
  ]);

  // a placeholder named like a missing connection id is a separate need
  await call('POST', 'automations', {
    name: 'Support',
    form: DEMO_FORM,
    definition: {
      schema: 'forms-workflow/v1',
      name: 'Support',
      inputs: {},
      steps: [{
        id: 'ticket', type: 'agent', name: 'Open a ticket', instructions: 'Open a ticket.', tools: [], needsConnection: { service: 'Zendesk' },
      }],
    },
  });
  const { body: both } = await call('GET', 'connections');
  assert.deepEqual(both.needed.filter((n) => /zendesk/i.test(n.service)).map((n) => [n.service, n.connectionId]).sort(), [['Zendesk', null], ['zendesk', 'zendesk']]);

  // a new credential clears the error seen with the old one
  await call('PUT', 'connections/crm/credential', { value: { 'x-api-key': 'another-key' } });
  const { body: fixed } = await call('GET', 'connections');
  assert.deepEqual(fixed.connections.find((c) => c.id === 'crm').health, { ok: true, label: 'Connected' });

  const { body: activity } = await call('GET', 'connections/acme-fraud-check/activity');
  assert.ok(activity.events.some((e) => e.kind === 'info' && e.text === 'Added by Acme admin'));
  assert.ok(activity.events.some((e) => e.kind === 'info' && e.text === 'Credential stored by Acme admin'));
  assert.ok(activity.events.some((e) => e.kind === 'ok' && /^Test: check_claim_fraud/.test(e.text)));
  assert.ok(activity.events.some((e) => /3 tools discovered/.test(e.text)));
  assert.equal((await call('GET', 'connections/nope/activity')).status, 404);
});

test('in AWS, "Ready to connect" offers the customer\'s mock systems while the presets stay real', async () => {
  const sessionWith = async (env) => {
    const gateway = await createGateway({
      config: CONFIG, store: new MemoryStore(), env: { ...ENV, ...env }, fetchImpl: fakeFetch([]), engine: fakeEngine(), llm: null,
    });
    const response = await gateway.handle(new Request('https://gw.test/adobe/forms/af/admin/session', { headers: { authorization: 'Bearer dev-token' } }));
    return (await response.json()).suggestions.connections;
  };
  const cloud = await sessionWith({ DEMO_MOCKS_URL: 'https://mocks.test/', MOCK_CREDENTIALS_IN: 'the demo secret' });
  assert.deepEqual(cloud.map((c) => c.id), ['slack', 'email', 'salesforce', 'acme-policy-admin', 'hubspot']);
  assert.equal(cloud.find((c) => c.id === 'slack').baseUrl, 'https://slack.com/api');
  assert.equal(cloud.find((c) => c.id === 'hubspot').url, 'https://mocks.test/hubspot/mcp');
  assert.equal(cloud.find((c) => c.id === 'acme-policy-admin').credentialHint, 'MOCK_POLICY_ADMIN_KEY in the demo secret');

  const local = await sessionWith({ MOCKS_URL: 'https://mocks.test' });
  assert.equal(local.find((c) => c.id === 'slack').baseUrl, 'https://mocks.test/slack/api');
  assert.equal(local.find((c) => c.id === 'slack').credentialHint, 'MOCK_SLACK_WEBHOOK_TOKEN in hackathon/.env');
  assert.ok(local.some((c) => c.id === 'email-mcp'));
});
