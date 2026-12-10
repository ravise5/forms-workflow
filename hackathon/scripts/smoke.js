/*
 * End-to-end smoke test over HTTP, against freshly started services on separate ports (so it
 * doesn't clash with `npm start`). The LLM is the scripted test LLM (scripts/scripted-llm.js,
 * deterministic, not AI), so agent steps really run their tool-use loop over MCP:
 *   1. pre-configured automation: claim with photos → assessment, policy, Acme Fraud Check agent
 *      (MCP tools through the gateway broker) → IN_REVIEW → Slack review link → prefill →
 *      resumed submit → claim COMPLETED
 *   2. pre-configured automation: small claim, auto-approved; watchlist claim, the agent hands
 *      it to a person
 *   3. Form Automations app flow over the admin API: test the Acme MCP connection, generate a
 *      workflow naming HubSpot ("isn't connected"), add the HubSpot MCP connection, generate
 *      again, test run it, activate it, bind it to the form, run a real claim
 * Usage: npm run smoke [-- --verbose]
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HACKATHON_DIR, loadEnv } from '../lib/node.js';
import { DEMO_PROMPT } from '../gateway/generator/demo.js';
import ensureEnv from './init-env.js';
import { startServices, stopServices, waitForServices } from './dev.js';
import { SCRIPTED_MODEL, startScriptedLlmServer } from './scripted-llm.js';

const PORT_OFFSET = 10000;
const CLAIM_FORM = '/hackathon/demo/forms/claim.json';
const REVIEW_FORM = '/hackathon/demo/forms/review.json';

/**
 * Environment for services on test ports. The LLM is the scripted test LLM (start it with
 * startTestLlm), or none with {llm: false}; never the LLM configured in .env.
 */
export function testEnvironment(dataDir, { llm = true } = {}) {
  ensureEnv();
  loadEnv();
  const port = (name, fallback) => Number(process.env[name] || fallback) + PORT_OFFSET;
  const llmPort = 8793 + PORT_OFFSET;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LLM_')));
  const ports = {
    DEMO_WEB_PORT: port('DEMO_WEB_PORT', 3001),
    EW_APP_PORT: port('EW_APP_PORT', 3000),
    GATEWAY_PORT: port('GATEWAY_PORT', 8787),
    ENGINE_PORT: port('ENGINE_PORT', 8790),
    ACME_FRAUD_PORT: port('ACME_FRAUD_PORT', 8791),
    MOCKS_PORT: port('MOCKS_PORT', 8792),
  };
  const local = (p) => `http://localhost:${p}`;
  return {
    ...inherited,
    ...Object.fromEntries(Object.entries(ports).map(([k, v]) => [k, String(v)])),
    GATEWAY_PUBLIC_URL: local(ports.GATEWAY_PORT),
    GATEWAY_DATA_DIR: dataDir,
    ENGINE_URL: local(ports.ENGINE_PORT),
    ENGINE_PUBLIC_URL: local(ports.ENGINE_PORT),
    MOCKS_URL: local(ports.MOCKS_PORT),
    AUTO_CLAIMS_FNOL_WEBHOOK_URL: `${local(ports.ENGINE_PORT)}/webhook`,
    ACME_FRAUD_MCP_URL: `${local(ports.ACME_FRAUD_PORT)}/mcp`,
    REVIEW_FORM_URL: `${local(ports.DEMO_WEB_PORT)}/hackathon/demo/review.html`,
    DELIVERY_RETRY_BASE_MS: '100',
    SCRIPTED_LLM_PORT: String(llmPort),
    ...(llm ? {
      LLM_API: 'openai-chat',
      LLM_BASE_URL: `${local(llmPort)}/v1`,
      LLM_MODEL: SCRIPTED_MODEL,
      LLM_API_KEY: 'scripted-test-key',
    } : { LLM_BASE_URL: '' }),
  };
}

/** Starts the scripted test LLM for testEnvironment(); returns the server (close() it). */
export function startTestLlm(env) {
  return startScriptedLlmServer(Number(env.SCRIPTED_LLM_PORT));
}

export async function waitForStatus(statusUrl, expected, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const state = await (await fetch(statusUrl)).json();
    if (state.status === expected) return state;
    if (['FAILED', 'DELIVERY_FAILED', 'REJECTED'].includes(state.status) || Date.now() > deadline) {
      throw new Error(`expected ${expected}, got ${state.status}: ${JSON.stringify(state)}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
}

export function demoPhotos() {
  return ['bumper-1.svg', 'bumper-2.svg'].map((name) => ({
    name, type: 'image/svg+xml', bytes: readFileSync(join(HACKATHON_DIR, 'demo/photos', name)),
  }));
}

export function submission(data, files = []) {
  // same shape af-core sends: data + submitMetadata JSON parts, one part per file
  const body = new FormData();
  body.append('data', JSON.stringify({
    ...data,
    ...(files.length && {
      photos: files.map((f) => ({
        name: f.name, size: f.bytes.length, mediaType: f.type, data: '[object File]',
      })),
    }),
  }));
  body.append('submitMetadata', JSON.stringify({ lang: 'en', captchaInfo: {} }));
  files.forEach((f) => body.append(`/photos/${f.name}`, new Blob([f.bytes], { type: f.type }), f.name));
  return body;
}

export const today = () => new Date().toISOString().slice(0, 10);
export const MAYA = {
  fullName: 'Maya Lopez',
  email: 'maya@example.com',
  policyNumber: 'P-88231',
  description: 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.',
};

function adminClient(env, api) {
  return async (method, path, body, { expect = [200, 201] } = {}) => {
    const response = await fetch(`${api}/admin/${path}`, {
      method,
      headers: { authorization: `Bearer ${env.ADMIN_DEV_TOKEN}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    assert.ok(expect.includes(response.status), `${method} ${path}: HTTP ${response.status} ${JSON.stringify(result)}`);
    return result;
  };
}

async function agentRun(admin, submissionId, stepId) {
  const detail = await admin('GET', `runs/${submissionId}`);
  return { detail, step: detail.engineRun.steps.find((s) => s.stepId === stepId && s.toolCalls) };
}

async function latestReviewLink(env, after = 0) {
  const { slack } = await (await fetch(`${env.MOCKS_URL}/api/messages`)).json();
  const message = slack.find((m) => Date.parse(m.at) >= after && !m.test);
  assert.ok(message, 'no Slack review message');
  return message;
}

async function reviewAndApprove(env, api, claim, log) {
  const message = await latestReviewLink(env, claim.submittedAt);
  assert.match(message.text, /needs review\*?: \$3,400, low risk/);
  const token = new URL(message.link).searchParams.get('resume');
  const prefill = await (await fetch(`${api}/resume/${token}`)).json();
  assert.equal(prefill.submissionId, claim.submissionId);
  assert.equal(prefill.data.assessmentEstimate, 3400);
  assert.match(prefill.data.assessmentSource, new RegExp(`^AI: ${SCRIPTED_MODEL}`));
  assert.match(prefill.data.fraudSummary, /^low_risk \(confidence 0\.91\)/);
  log(`review link prefilled (assessment by "${prefill.data.assessmentSource}")`);
  const response = await fetch(`${api}/submit/${btoa(REVIEW_FORM)}?resume=${token}`, {
    method: 'POST',
    body: submission({
      ...prefill.data, decision: 'approve', approvedAmount: 3150, adjusterNotes: 'Body shop quote verified.',
    }),
  });
  assert.equal(response.status, 201);
  const resumed = await response.json();
  assert.equal(resumed.resumeOf, claim.submissionId);
  await waitForStatus(resumed.statusUrl, 'COMPLETED');
  const approved = await waitForStatus(claim.statusUrl, 'COMPLETED');
  assert.match(approved.publicMessage, /\$3,150 repair estimate\. We'll pay \$2,650 after your \$500 deductible/);
  log(`claim approved: "${approved.publicMessage}"`);
  return { token };
}

async function submitClaim(api, automationId, data, files) {
  const submittedAt = Date.now() - 1000;
  const response = await fetch(`${api}/submit/${btoa(CLAIM_FORM)}?automationId=${automationId}`, {
    method: 'POST', headers: { origin: 'http://localhost' }, body: submission({ incidentDate: today(), ...data }, files),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return { ...await response.json(), submittedAt };
}

async function preconfiguredFlow(env, api, log) {
  const photos = demoPhotos();
  const claim = await submitClaim(api, 'auto_claims_fnol', MAYA, photos);
  log(`pre-configured automation: claim ${claim.submissionId} submitted`);
  await waitForStatus(claim.statusUrl, 'IN_REVIEW');

  const prefillLink = (await latestReviewLink(env, claim.submittedAt)).link;
  const prefill = await (await fetch(`${api}/resume/${new URL(prefillLink).searchParams.get('resume')}`)).json();
  const photoUrls = prefill.data.photoLinks.split('\n');
  assert.equal(photoUrls.length, 2);
  const photo = await fetch(photoUrls[0]);
  assert.equal(photo.status, 200);
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), photos[0].bytes);
  const tampered = new URL(photoUrls[0]);
  tampered.searchParams.set('expires', String(Number(tampered.searchParams.get('expires')) + 60));
  assert.equal((await fetch(tampered)).status, 403);

  const { token } = await reviewAndApprove(env, api, claim, log);
  assert.equal((await fetch(`${api}/resume/${token}`)).status, 410, 'resume links are single use');
  const { step: fraud } = await agentRun(adminClient(env, api), claim.submissionId, 'acme_fraud_check');
  assert.deepEqual(fraud.toolCalls.map((c) => c.tool), ['check_claim_fraud', 'get_claim_history']);
  const forged = new URL(claim.statusUrl);
  forged.searchParams.set('token', 'forged');
  assert.equal((await fetch(forged)).status, 404);
  const unauthorized = await fetch(`${api}/submissions/${claim.submissionId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'COMPLETED' }),
  });
  assert.equal(unauthorized.status, 401);

  const inbox = await (await fetch(`${env.MOCKS_URL}/api/messages`)).json();
  assert.ok(inbox.email.some((m) => m.to === 'maya@example.com' && /approved/.test(m.subject)), 'approval email');
  assert.ok(inbox.salesforce.some((r) => r.fields.Outcome__c === 'approve'), 'Salesforce case');

  const small = await submitClaim(api, 'auto_claims_fnol', {
    fullName: 'Sam Lee', email: 'sam@example.com', policyNumber: 'P-10442', description: 'A stone chipped the windshield on the highway.',
  }, photos.slice(0, 1));
  const autoApproved = await waitForStatus(small.statusUrl, 'COMPLETED');
  assert.ok(!autoApproved.history.some((h) => h.status === 'IN_REVIEW'));
  assert.match(autoApproved.publicMessage, /we'll pay \$200 after your \$250 deductible/);
  log(`small claim auto-approved: "${autoApproved.publicMessage}"`);

  // the fraud check flags the watchlist policy; the agent hands the claim to the adjuster
  const flagged = await submitClaim(api, 'auto_claims_fnol', {
    fullName: 'Alex Kim', email: 'alex@example.com', policyNumber: 'P-66666', description: 'A stone chipped the windshield.',
  }, photos.slice(0, 1));
  await waitForStatus(flagged.statusUrl, 'IN_REVIEW');
  const escalated = await latestReviewLink(env, flagged.submittedAt);
  assert.match(escalated.text, /needs review\*?: \$450, (medium|high) risk/);
  assert.match(escalated.text, /Why: /);
  log('watchlist claim: the Acme Fraud Check agent handed it to the adjuster');
}

function claimForm() {
  const form = JSON.parse(readFileSync(join(HACKATHON_DIR, 'demo/forms/claim.json'), 'utf8'));
  const fields = form.items.filter((i) => !['plain-text', 'button'].includes(i.fieldType))
    .map((i) => ({ name: i.name, label: i.label?.value, fieldType: i.fieldType }));
  return { path: CLAIM_FORM, title: form.title, fields };
}

async function appFlow(env, api, log) {
  const admin = adminClient(env, api);
  assert.equal((await fetch(`${api}/admin/session`)).status, 401, 'admin API requires a token');
  const session = await admin('GET', 'session');
  assert.equal(session.llm.configured, true);
  assert.equal(session.llm.model, SCRIPTED_MODEL);
  assert.equal(session.llm.tools, true);

  const { connections } = await admin('GET', 'connections');
  assert.deepEqual(
    connections.map((c) => [c.id, c.type, c.preset || null, c.connected]).sort(),
    [['acme-fraud-check', 'mcp', null, true], ['email', 'rest', 'email', true], ['salesforce', 'rest', 'salesforce', true], ['slack', 'rest', 'slack', true]],
  );
  const acme = connections.find((c) => c.id === 'acme-fraud-check');
  assert.deepEqual(acme.tools.map((t) => t.name).sort(), ['check_claim_fraud', 'get_claim_history', 'get_policy']);
  assert.ok(!JSON.stringify(connections).includes(env.ACME_FRAUD_API_KEY), 'the API never returns the key');
  const test = await admin('POST', 'connections/acme-fraud-check/test', {
    tool: 'check_claim_fraud',
    arguments: {
      policyNumber: 'P-88231', incidentDate: today(), amount: 3400, photoCount: 2,
    },
  });
  assert.equal(test.isError, false);
  assert.deepEqual([test.result.decision, test.result.confidence], ['low_risk', 0.91]);
  log(`Acme Fraud Check MCP: ${acme.tools.length} tools, test call: ${test.result.decision} (${test.result.confidence})`);

  // "Add the customer to HubSpot" before HubSpot is connected: the wizard says so
  const { automations: before } = await admin('GET', 'automations');
  const form = claimForm();
  const prompt = `${DEMO_PROMPT} Add the customer to HubSpot. Add a note to the claim in Acme Policy Admin.`;
  const generate = () => admin('POST', 'automations/generate', {
    prompt, form, reviewFormUrl: env.REVIEW_FORM_URL, generator: 'template',
  });
  let generated = await generate();
  assert.equal(generated.generatedBy.type, 'template');
  assert.deepEqual(generated.services.find((x) => x.name === 'HubSpot'), {
    name: 'HubSpot', connected: false, connectionIds: [], mcp: false, rest: false,
  });
  assert.equal(generated.services.find((x) => x.name === 'Acme Policy Admin').connected, false);
  assert.ok(generated.notes.some((n) => /HubSpot isn't connected/.test(n)), JSON.stringify(generated.notes));
  // not dropped: placeholder steps, which block testing until they're connected
  const first = generated;
  assert.deepEqual(first.definition.steps.filter((x) => x.needsConnection).map((x) => [x.id, x.needsConnection.service]), [['hubspot', 'HubSpot'], ['acme_policy_admin', 'Acme Policy Admin']]);
  assert.deepEqual(first.requirements.filter((r) => r.kind === 'placeholder').map((r) => r.stepId), ['hubspot', 'acme_policy_admin']);

  let hubspot = await admin('POST', 'connections', {
    type: 'mcp', name: 'HubSpot', url: `${env.MOCKS_URL}/hubspot/mcp`, auth: { type: 'bearer' }, credential: env.MOCK_HUBSPOT_TOKEN,
  });
  assert.ok(!JSON.stringify(hubspot).includes(env.MOCK_HUBSPOT_TOKEN));
  hubspot = await admin('POST', `connections/${hubspot.id}/discover`);
  assert.deepEqual(hubspot.tools.map((t) => t.name).sort(), ['create_contact', 'search_contacts']);
  const bound = await admin('POST', 'automations/bind', {
    definition: first.definition, stepId: 'hubspot', connectionId: hubspot.id, form,
  });
  assert.deepEqual([bound.type, bound.definition.steps.find((x) => x.id === 'hubspot').tools[0].connection], ['agent', hubspot.id]);
  assert.ok(bound.requirements.some((r) => r.kind === 'placeholder' && r.stepId === 'acme_policy_admin'), 'the other placeholder is still open');
  log(`placeholder "Add the customer to HubSpot" connected in place: ${bound.summary}`);

  // the core system has no MCP server: add it as a custom REST connector, actions from its cURL docs
  const suggestion = session.suggestions.connections.find((x) => x.id === 'acme-policy-admin');
  const policyAdmin = await admin('POST', 'connections', {
    type: 'rest', name: suggestion.name, baseUrl: suggestion.baseUrl, auth: suggestion.auth, credential: env.MOCK_POLICY_ADMIN_KEY,
  });
  assert.ok(!JSON.stringify(policyAdmin).includes(env.MOCK_POLICY_ADMIN_KEY));
  // eslint-disable-next-line no-restricted-syntax
  for (const command of suggestion.curl) {
    // eslint-disable-next-line no-await-in-loop
    const { action } = await admin('POST', `connections/${policyAdmin.id}/import-curl`, { command });
    // eslint-disable-next-line no-await-in-loop
    await admin('POST', `connections/${policyAdmin.id}/actions`, action);
  }
  const tested = await admin('POST', `connections/${policyAdmin.id}/test`, { tool: 'get_policy', arguments: { policyNumber: 'P-88231' } });
  assert.deepEqual([tested.ok, tested.status, tested.output.status, tested.request.headers['x-api-key']], [true, 200, 'active', '••••']);
  assert.deepEqual(tested.connection.actions.map((a) => `${a.method} ${a.path}`), ['GET /policies/{{policyNumber}}', 'POST /claims/{{claimId}}/notes']);
  log(`Acme Policy Admin added as a custom REST connector (${tested.connection.actions.map((a) => a.name).join(', ')} from cURL); test: HTTP ${tested.status}`);

  generated = await generate();
  const policyStep = generated.definition.steps.find((x) => x.id === 'policy');
  const noteStep = generated.definition.steps.find((x) => x.type === 'call_action' && x.action === 'create_note');
  assert.deepEqual([policyStep.type, policyStep.connection, policyStep.action], ['call_action', policyAdmin.id, 'get_policy']);
  assert.ok(noteStep, 'a call_action step for the note');
  assert.equal(generated.services.find((x) => x.name === 'HubSpot').mcp, true);
  const crm = generated.definition.steps.find((x) => x.type === 'agent' && x.tools?.some((t) => t.connection === hubspot.id));
  assert.ok(crm, 'a HubSpot agent step');
  assert.ok(generated.requirements.every((r) => r.ok), JSON.stringify(generated.requirements));
  assert.ok(generated.notes.some((n) => /PDF/.test(n)));
  log(`HubSpot MCP connected (${hubspot.tools.length} tools); generating again added "${crm.name}"`);

  let automation = await admin('POST', 'automations', {
    name: 'Report a car claim: triage', form, definition: generated.definition, generationId: generated.generationId,
  });
  assert.equal(automation.status, 'draft');
  assert.equal(automation.generatedBy.label, 'Rule-based template "Claim triage" (no AI)');
  log(`workflow generated by "${automation.generatedBy.label}" and saved as draft ${automation.id}`);

  const testRun = await fetch(`${api}/admin/automations/${automation.id}/test`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_DEV_TOKEN}` },
    body: submission({ ...MAYA, incidentDate: today() }, demoPhotos()),
  });
  assert.equal(testRun.status, 201, await testRun.clone().text());
  const { runId, statusUrl: testStatus } = await testRun.json();
  await waitForStatus(testStatus, 'IN_REVIEW');
  const testId = (await (await fetch(testStatus)).json()).submissionId;
  const { detail: testDetail, step: fraud } = await agentRun(admin, testId, 'acme_fraud_check');
  assert.equal(testDetail.test, true);
  assert.equal(testDetail.engineRun.id, runId);
  assert.equal(testDetail.engineRun.status, 'waiting');
  assert.deepEqual(fraud.toolCalls.map((c) => [c.connection, c.tool, c.status]), [
    ['acme-fraud-check', 'check_claim_fraud', 'ok'], ['acme-fraud-check', 'get_claim_history', 'ok'],
  ]);
  assert.equal(fraud.output.decision, 'low_risk');
  assert.equal(fraud.llm.model, SCRIPTED_MODEL);
  assert.ok(testDetail.audit.some((a) => a.type === 'tool' && a.tool === 'check_claim_fraud' && a.ok));
  const policyRun = testDetail.engineRun.steps.find((x) => x.stepId === 'policy');
  assert.deepEqual([policyRun.status, policyRun.http.status, policyRun.http.headers['x-api-key'], policyRun.output.vehicle], ['ok', 200, '••••', '2022 Honda Civic']);
  log(`test run ${runId}: the agent called ${fraud.toolCalls.map((c) => c.tool).join(', ')} and reached the review step`);

  automation = await admin('POST', `automations/${automation.id}/activate`);
  assert.equal(automation.status, 'active');
  const { secrets } = await admin('GET', 'secrets');
  assert.ok(secrets.some((x) => x.owner.id === automation.id && x.kind === 'webhook-secret'));
  [env.ACME_FRAUD_API_KEY, env.MOCK_HUBSPOT_TOKEN, env.MOCK_POLICY_ADMIN_KEY]
    .forEach((key) => assert.ok(!JSON.stringify(secrets).includes(key)));

  const content = `http://localhost:${env.DEMO_WEB_PORT}/dev-content/source${CLAIM_FORM}`;
  const headers = { authorization: `Bearer ${env.ADMIN_DEV_TOKEN}` };
  const definition = await (await fetch(content, { headers })).json();
  definition.properties['fd:submit'].workflow.automationId = automation.id;
  const body = new FormData();
  body.append('data', new Blob([JSON.stringify(definition)], { type: 'application/json' }));
  assert.equal((await fetch(content, { method: 'PUT', headers, body })).status, 201);
  const served = await (await fetch(`http://localhost:${env.DEMO_WEB_PORT}${CLAIM_FORM}`)).json();
  assert.equal(served.properties['fd:submit'].workflow.automationId, automation.id);
  log(`activated; the claim form now submits to ${automation.id}`);

  const claim = await submitClaim(api, automation.id, MAYA, demoPhotos());
  await waitForStatus(claim.statusUrl, 'IN_REVIEW');
  await reviewAndApprove(env, api, claim, log);
  const { step: crmRun } = await agentRun(admin, claim.submissionId, crm.id);
  assert.ok(crmRun?.toolCalls.some((c) => c.tool === 'create_contact' && c.status === 'ok'), JSON.stringify(crmRun));
  const inbox = await (await fetch(`${env.MOCKS_URL}/api/messages`)).json();
  assert.ok(inbox.hubspot.some((c) => c.email === 'maya@example.com' && !c.test), 'HubSpot contact');
  log(`after the review, the HubSpot agent called ${crmRun.toolCalls.map((c) => c.tool).join(', ')}`);
  const { detail: finished } = await agentRun(admin, claim.submissionId, crm.id);
  const noted = finished.engineRun.steps.find((x) => x.stepId === noteStep.id);
  assert.deepEqual([noted.status, noted.http.method, noted.http.status], ['ok', 'POST', 201]);
  assert.ok(inbox.policyAdmin.some((c) => c.tool.startsWith('POST /v1/claims/') && c.status === 201 && !c.test && /approve/.test(c.note)), JSON.stringify(inbox.policyAdmin));
  log(`and "${noteStep.name}" called ${noted.http.method} ${new URL(noted.http.url).pathname} → ${noted.http.status}`);
  const { automations: after } = await admin('GET', 'automations');
  assert.equal(after.length, before.length + 1);
  assert.equal(after.find((a) => a.id === automation.id).stats.done, 1);
  const { runs } = await admin('GET', `runs?automationId=${automation.id}`);
  assert.deepEqual(runs.map((r) => [r.type, r.test]).sort(), [['created', false], ['created', true], ['resumed', false]]);
}

export async function runSmoke(env, log = () => {}) {
  const api = `${env.GATEWAY_PUBLIC_URL}/adobe/forms/af`;
  await preconfiguredFlow(env, api, log);
  await appFlow(env, api, log);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataDir = mkdtempSync(join(tmpdir(), 'forms-workflow-smoke-'));
  const env = testEnvironment(dataDir);
  const llm = startTestLlm(env);
  const children = startServices({ env, quiet: !process.argv.includes('--verbose') });
  let failed = false;
  try {
    await waitForServices(env);
    // eslint-disable-next-line no-console
    await runSmoke(env, (message) => console.log(`  ✔ ${message}`));
    // eslint-disable-next-line no-console
    console.log('Smoke test passed.');
  } catch (e) {
    failed = true;
    // eslint-disable-next-line no-console
    console.error('Smoke test failed:', e);
  } finally {
    stopServices(children);
    llm.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
  process.exitCode = failed ? 1 : 0;
}
