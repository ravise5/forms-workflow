/*
 * End-to-end smoke test of the runtime path, over HTTP, against freshly started services on
 * separate ports (so it doesn't clash with `npm start`):
 *   1. claim needing review: submit with photos → AI steps + Acme Fraud Check (MCP) → IN_REVIEW
 *      → review link → prefill → resumed submit → original claim COMPLETED
 *   2. small claim: auto-approved without review
 * Usage: npm run smoke [-- --verbose]
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HACKATHON_DIR, loadEnv } from '../lib/node.js';
import ensureEnv from './init-env.js';
import { startServices, stopServices, waitForServices } from './dev.js';

const PORT_OFFSET = 10000;
const CLAIM_FORM = '/hackathon/demo/forms/claim.json';
const REVIEW_FORM = '/hackathon/demo/forms/review.json';

export function testEnvironment(dataDir) {
  ensureEnv();
  loadEnv();
  const port = (name, fallback) => Number(process.env[name] || fallback) + PORT_OFFSET;
  const ports = {
    DEMO_WEB_PORT: port('DEMO_WEB_PORT', 3001),
    GATEWAY_PORT: port('GATEWAY_PORT', 8787),
    SIM_PORT: port('SIM_PORT', 8790),
    ACME_FRAUD_PORT: port('ACME_FRAUD_PORT', 8791),
  };
  return {
    ...process.env,
    ...Object.fromEntries(Object.entries(ports).map(([k, v]) => [k, String(v)])),
    GATEWAY_PUBLIC_URL: `http://localhost:${ports.GATEWAY_PORT}`,
    GATEWAY_DATA_DIR: dataDir,
    AUTO_CLAIMS_FNOL_WEBHOOK_URL: `http://localhost:${ports.SIM_PORT}/webhook`,
    ACME_FRAUD_MCP_URL: `http://localhost:${ports.ACME_FRAUD_PORT}/mcp`,
    REVIEW_FORM_URL: `http://localhost:${ports.DEMO_WEB_PORT}/hackathon/demo/review.html`,
    SIM_STEP_DELAY_MS: '50',
    DELIVERY_RETRY_BASE_MS: '100',
  };
}

async function waitForStatus(statusUrl, expected, timeoutMs = 15000) {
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

export async function runSmoke(env, log = () => {}) {
  const api = `${env.GATEWAY_PUBLIC_URL}/adobe/forms/af`;
  const origin = `http://localhost:${env.DEMO_WEB_PORT}`;
  const photos = ['bumper-1.svg', 'bumper-2.svg'].map((name) => ({
    name, type: 'image/svg+xml', bytes: readFileSync(join(HACKATHON_DIR, 'demo/photos', name)),
  }));

  // 1. claim that needs an adjuster
  let response = await fetch(`${api}/submit/${btoa(CLAIM_FORM)}?automationId=auto_claims_fnol`, {
    method: 'POST',
    headers: { origin },
    body: submission({
      fullName: 'Maya Lopez',
      email: 'maya@example.com',
      policyNumber: 'P-88231',
      incidentDate: new Date().toISOString().slice(0, 10),
      description: 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.',
    }, photos),
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const claim = await response.json();
  log(`claim submitted: ${claim.submissionId}`);

  const inReview = await waitForStatus(claim.statusUrl, 'IN_REVIEW');
  assert.ok(inReview.history.some((h) => h.status === 'PROCESSING'));
  log(`claim in review: "${inReview.publicMessage}"`);

  const { messages, executions } = await (await fetch(`http://localhost:${env.SIM_PORT}/api/inbox`)).json();
  const slack = messages.find((m) => m.channel === 'slack');
  assert.match(slack.subject, /needs review: \$3,400, low risk/);
  const fraudStep = executions[0].steps.find((s) => s.name.startsWith('Acme Fraud Check'));
  assert.match(fraudStep.detail, /^low_risk \(0\.91\)/);
  const reviewUrl = new URL(slack.link);
  assert.equal(reviewUrl.pathname, '/hackathon/demo/review.html');
  const token = reviewUrl.searchParams.get('resume');
  log(`review link: ${slack.link}`);

  const prefill = await (await fetch(`${api}/resume/${token}`)).json();
  assert.equal(prefill.submissionId, claim.submissionId);
  assert.equal(prefill.data.aiEstimate, 3400);
  const photoUrls = prefill.data.photoLinks.split('\n');
  assert.equal(photoUrls.length, 2);
  const photo = await fetch(photoUrls[0]);
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('content-type'), 'image/svg+xml');
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), photos[0].bytes);
  const tampered = new URL(photoUrls[0]);
  tampered.searchParams.set('expires', String(Number(tampered.searchParams.get('expires')) + 60));
  assert.equal((await fetch(tampered)).status, 403);

  response = await fetch(`${api}/submit/${btoa(REVIEW_FORM)}?resume=${token}`, {
    method: 'POST',
    headers: { origin },
    body: submission({
      ...prefill.data, decision: 'approve', approvedAmount: 3150, adjusterNotes: 'Body shop quote verified.',
    }),
  });
  assert.equal(response.status, 201);
  const resumed = await response.json();
  assert.equal(resumed.resumeOf, claim.submissionId);
  await waitForStatus(resumed.statusUrl, 'COMPLETED');
  log(`review submitted and recorded: ${resumed.submissionId} (resumes ${resumed.resumeOf})`);

  const approved = await waitForStatus(claim.statusUrl, 'COMPLETED');
  assert.match(approved.publicMessage, /\$3,150 repair estimate\. We'll pay \$2,650 after your \$500 deductible/);
  log(`claim approved: "${approved.publicMessage}"`);

  assert.equal((await fetch(`${api}/resume/${token}`)).status, 410, 'resume links are single use');
  const forged = new URL(claim.statusUrl);
  forged.searchParams.set('token', 'forged');
  assert.equal((await fetch(forged)).status, 404);
  const unauthorized = await fetch(`${api}/submissions/${claim.submissionId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'COMPLETED' }),
  });
  assert.equal(unauthorized.status, 401);

  // 2. small claim, auto-approved
  response = await fetch(`${api}/submit/${btoa(CLAIM_FORM)}?automationId=auto_claims_fnol`, {
    method: 'POST',
    body: submission({
      fullName: 'Sam Lee',
      email: 'sam@example.com',
      policyNumber: 'P-10442',
      incidentDate: new Date().toISOString().slice(0, 10),
      description: 'A stone chipped the windshield on the highway.',
    }, photos.slice(0, 1)),
  });
  const small = await response.json();
  const autoApproved = await waitForStatus(small.statusUrl, 'COMPLETED');
  assert.ok(!autoApproved.history.some((h) => h.status === 'IN_REVIEW'));
  assert.match(autoApproved.publicMessage, /we'll pay \$200 after your \$250 deductible/);
  log(`small claim auto-approved: "${autoApproved.publicMessage}"`);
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
