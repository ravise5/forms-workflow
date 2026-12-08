/*
 * End-to-end smoke test over HTTP, against freshly started services on separate ports (so it
 * doesn't clash with `npm start`):
 *   1. pre-configured automation: claim with photos → assessment, policy, Acme Fraud Check (MCP)
 *      → IN_REVIEW → Slack review link → prefill → resumed submit → claim COMPLETED
 *   2. pre-configured automation: small claim, auto-approved
 *   3. Form Automations app flow over the admin API: register and test the agent, generate a
 *      workflow from text, test run it, activate it, bind it to the form, run a real claim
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

const PORT_OFFSET = 10000;
const CLAIM_FORM = '/hackathon/demo/forms/claim.json';
const REVIEW_FORM = '/hackathon/demo/forms/review.json';
const RULES_LABEL = 'Rule-based estimator (no AI)';

export function testEnvironment(dataDir) {
  ensureEnv();
  loadEnv();
  const port = (name, fallback) => Number(process.env[name] || fallback) + PORT_OFFSET;
  const ports = {
    DEMO_WEB_PORT: port('DEMO_WEB_PORT', 3001),
    GATEWAY_PORT: port('GATEWAY_PORT', 8787),
    ENGINE_PORT: port('ENGINE_PORT', 8790),
    ACME_FRAUD_PORT: port('ACME_FRAUD_PORT', 8791),
    MOCKS_PORT: port('MOCKS_PORT', 8792),
  };
  const local = (p) => `http://localhost:${p}`;
  return {
    ...process.env,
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
    // the smoke tests check the rule-based fallbacks; never call a real LLM from them
    LLM_BASE_URL: '',
  };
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

function submission(data, files = []) {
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

const today = () => new Date().toISOString().slice(0, 10);
const MAYA = {
  fullName: 'Maya Lopez',
  email: 'maya@example.com',
  policyNumber: 'P-88231',
  description: 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.',
};

async function latestReviewLink(env, after = 0) {
  const { slack } = await (await fetch(`${env.MOCKS_URL}/api/messages`)).json();
  const message = slack.find((m) => Date.parse(m.at) >= after && !m.text.startsWith('[TEST]'));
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
  assert.equal(prefill.data.assessmentSource, RULES_LABEL);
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
}

async function appFlow(env, api, log) {
  const admin = async (method, path, body, { expect = [200, 201] } = {}) => {
    const response = await fetch(`${api}/admin/${path}`, {
      method,
      headers: { authorization: `Bearer ${env.ADMIN_DEV_TOKEN}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    assert.ok(expect.includes(response.status), `${method} ${path}: HTTP ${response.status} ${JSON.stringify(result)}`);
    return result;
  };
  assert.equal((await fetch(`${api}/admin/session`)).status, 401, 'admin API requires a token');
  const session = await admin('GET', 'session');
  assert.equal(session.llm.configured, false);
  assert.equal(session.generator.default, 'template');

  const { connections } = await admin('GET', 'connections');
  assert.deepEqual(connections.map((c) => [c.id, c.connected]).sort(), [['email', true], ['salesforce', true], ['slack', true]]);

  let agent = await admin('POST', 'agents', {
    name: 'Acme Fraud Check',
    protocol: 'mcp',
    url: env.ACME_FRAUD_MCP_URL,
    auth: { type: 'bearer' },
    credential: env.ACME_FRAUD_API_KEY,
  });
  assert.ok(!JSON.stringify(agent).includes(env.ACME_FRAUD_API_KEY), 'the API never returns the key');
  agent = await admin('POST', `agents/${agent.id}/discover`);
  assert.equal(agent.tool, 'check_claim_fraud');
  const test = await admin('POST', `agents/${agent.id}/test`, {
    request: {
      task: 'check_claim_fraud',
      submission: {
        id: 'sub_test', data: { policyNumber: 'P-88231', incidentDate: today(), amount: 3400 }, attachments: [{ name: 'a.jpg', url: 'https://example.com/a.jpg' }],
      },
      context: {},
    },
  });
  assert.equal(test.response.decision, 'low_risk');
  assert.equal(test.response.confidence, 0.91);
  log(`agent registered, ${agent.tools.length} tool discovered, test call: ${test.response.decision} (${test.response.confidence})`);

  const { automations: before } = await admin('GET', 'automations');
  const form = JSON.parse(readFileSync(join(HACKATHON_DIR, 'demo/forms/claim.json'), 'utf8'));
  const fields = form.items.filter((i) => !['plain-text', 'button'].includes(i.fieldType))
    .map((i) => ({ name: i.name, label: i.label?.value, fieldType: i.fieldType }));
  const generated = await admin('POST', 'automations/generate', {
    prompt: DEMO_PROMPT,
    form: { path: CLAIM_FORM, title: form.title, fields },
    reviewFormUrl: env.REVIEW_FORM_URL,
  });
  assert.equal(generated.generatedBy.type, 'template');
  assert.ok(generated.requirements.every((r) => r.ok), JSON.stringify(generated.requirements));
  assert.ok(generated.notes.some((n) => /PDF/.test(n)));
  let automation = await admin('POST', 'automations', {
    name: 'Report a car claim: triage', form: { path: CLAIM_FORM, title: form.title, fields }, definition: generated.definition, generationId: generated.generationId,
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
  const testDetail = await admin('GET', `runs/${(await (await fetch(testStatus)).json()).submissionId}`);
  assert.equal(testDetail.test, true);
  assert.equal(testDetail.engineRun.id, runId);
  assert.equal(testDetail.engineRun.status, 'waiting');
  assert.ok(testDetail.engineRun.steps.some((s) => s.source?.label === RULES_LABEL));
  log(`test run ${runId} reached the review step`);

  automation = await admin('POST', `automations/${automation.id}/activate`);
  assert.equal(automation.status, 'active');
  const { secrets } = await admin('GET', 'secrets');
  assert.ok(secrets.some((s) => s.owner.id === automation.id && s.kind === 'webhook-secret'));
  assert.ok(!JSON.stringify(secrets).includes(env.ACME_FRAUD_API_KEY));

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
    rmSync(dataDir, { recursive: true, force: true });
  }
  process.exitCode = failed ? 1 : 0;
}
