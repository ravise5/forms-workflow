/*
 * npm run smoke:local-aws: the full flow in a browser against `npm run local:aws -- --seed`
 * (running in another terminal), on the Forms dev account:
 *   Raj: the app (local mode, admin dev token) on the local workflow API: the seeded automation
 *        is active, the connections are there, the gateway is the local API. Over the API, as the
 *        app does: generate a claims workflow (the rule-based template: no LLM call), save it,
 *        test it (the workflow service runs it from the dev tables) and activate it.
 *   Maya: the real DA claim form on aem.page in FSS mode, with a photo → local edge → collector
 *        → dev SNS → workflow queue → the workflow service → her tracker shows "In review".
 *   Ana: the review link from the mock Slack inbox → the DA review form, prefilled from the API
 *        → approve → FSS path again → Maya's tracker shows "Approved".
 *   Raj: the run in the Runs view.
 * Then deletes what it made: submissions (and their runs, review links and files), the
 * automation and its generation draft. The DA claim form keeps auto_claims_fnol.
 *
 * The test browser is switched to the local stack the way a tester's is: Maya's first page is
 * opened with ?workflow-env=local, and later pages (Ana's review link) keep it. The DA forms
 * are what npm run da:seed makes: documents with the form JSON inline at /forms/claim and
 * /forms/review.
 * --local-code serves blocks/form/*.js from this checkout (before they're pushed).
 * Chrome's local network access prompt is turned off for the test browser.
 */
/* global document */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
// eslint-disable-next-line import/no-extraneous-dependencies
import { chromium } from '@playwright/test';
import {
  createLogger, HACKATHON_DIR, loadEnv, REPO_ROOT,
} from '../lib/node.js';
import { DEMO_PROMPT } from '../gateway/generator/demo.js';
import { PORTS } from './local-aws.js';
import { demoPhotos, MAYA, submission } from './smoke.js';

loadEnv();
const log = createLogger('smoke:local-aws');
const argv = process.argv.slice(2);
const site = process.env.LOCAL_AWS_SITE || process.env.EW_SITE || 'ravise5/forms-workflow';
const [org, siteName] = site.split('/');
const host = `${process.env.LOCAL_AWS_PAGES_REF || 'agentic-forms'}--${siteName}--${org}.aem.page`;
const api = `http://localhost:${PORTS.api}/adobe/forms/af/`;
const mocks = `http://localhost:${PORTS.mocks}`;
const token = process.env.ADMIN_DEV_TOKEN;
const LONG = { timeout: 240000 };

async function adminGet(path) {
  const response = await fetch(`${api}admin/${path}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200, `GET admin/${path}: HTTP ${response.status}`);
  return response.json();
}

async function admin(method, path, body) {
  const response = await fetch(`${api}admin/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  assert.ok([200, 201].includes(response.status), `${method} admin/${path}: HTTP ${response.status} ${await response.clone().text()}`);
  return response.json();
}

/** The DA claim form as the app's wizard lists it. */
function claimForm() {
  const form = JSON.parse(readFileSync(join(HACKATHON_DIR, 'demo/forms/claim.json'), 'utf8'));
  const fields = form.items.filter((i) => !['plain-text', 'button'].includes(i.fieldType))
    .map((i) => ({ name: i.name, label: i.label?.value, fieldType: i.fieldType }));
  return { path: '/forms/claim', title: form.title, fields };
}

async function waitForStatus(url, statuses) {
  const deadline = Date.now() + LONG.timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const status = await (await fetch(url)).json().catch(() => ({}));
    if (statuses.includes(status.status)) return status;
    if (Date.now() > deadline) throw new Error(`${url}: still ${status.status || 'unknown'}`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 2000); });
  }
}

/** Raj builds an automation of his own, as the app does: generate, save, test, activate. */
async function appFlow(created) {
  const form = claimForm();
  const generated = await admin('POST', 'automations/generate', {
    prompt: DEMO_PROMPT, form, reviewFormUrl: `https://${host}/forms/review`, generator: 'template',
  });
  created.generations.push(generated.generationId);
  let automation = await admin('POST', 'automations', {
    name: 'smoke:local-aws claim triage', form, definition: generated.definition, generationId: generated.generationId,
  });
  created.automations.push(automation.id);
  const response = await fetch(`${api}admin/automations/${automation.id}/test`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: submission({ ...MAYA, incidentDate: new Date().toISOString().slice(0, 10) }, demoPhotos().slice(0, 1)),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const { runId, statusUrl } = await response.json();
  created.submissions.push(runId);
  const tested = await waitForStatus(statusUrl, ['IN_REVIEW', 'COMPLETED', 'REJECTED', 'FAILED']);
  assert.notEqual(tested.status, 'FAILED', JSON.stringify(tested));
  automation = await admin('POST', `automations/${automation.id}/activate`);
  assert.equal(automation.status, 'active');
  await admin('POST', `automations/${automation.id}/deactivate`);
  log(`Raj: generated "${automation.name}" (${generated.definition.steps.length} steps), tested it in the workflow service (${tested.status}), activated it in the dev tables`);
}

async function localCode(context) {
  if (!argv.includes('--local-code')) return;
  await context.route(/\/blocks\/form\/[a-z-]+\.js(\?.*)?$/, (route) => {
    const file = new URL(route.request().url()).pathname.split('/').pop();
    route.fulfill({ contentType: 'text/javascript', body: readFileSync(join(REPO_ROOT, 'blocks', 'form', file), 'utf8') });
  });
}

async function main() {
  const session = await adminGet('session');
  assert.match(session.engine.label, /AWS workflow Lambda/);
  const { automations } = await adminGet('automations');
  assert.ok(automations.find((a) => a.id === 'auto_claims_fnol' && a.status === 'active'), 'run npm run local:aws -- --seed first');
  log(`the local API serves ${site} from the dev tables: auto_claims_fnol is active`);

  const browser = await chromium.launch({
    headless: !argv.includes('--headed'),
    // the test browser can't answer Chrome's "access other apps and services on this device" prompt
    args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'],
  });
  const context = await browser.newContext();
  await localCode(context);
  const errors = [];
  // The boilerplate's mappings.js loads a CSS file for every component; `file` has none, so the
  // rejected loadCSS surfaces as a bare `Event` on every form page, with or without this change.
  const pageError = (page, e) => {
    if (e.message !== 'Event' && e.message !== '') errors.push(`${page}: ${e.message}`);
  };
  const ids = [];
  const created = { automations: [], generations: [], submissions: ids };
  try {
    const raj = await context.newPage();
    await raj.goto(`http://localhost:${PORTS.web}/tools/form-automations.html#token=${token}`);
    await raj.waitForSelector('[data-table="automations"]');
    await raj.click('[data-panel="platform"]');
    assert.equal(await raj.textContent('.fa-popover [data-value="gateway"]'), api);
    await raj.click('a[href="#connections"]');
    await raj.waitForSelector('.fa-tile[data-connection="acme-fraud-check"]');
    log('Raj: the app runs on the local workflow API (Platform › Gateway), with the seeded connections');
    await appFlow(created);

    const maya = await context.newPage();
    maya.on('pageerror', (e) => pageError('claim page', e));
    await maya.goto(`https://${host}/forms/claim?workflow-env=local`);
    await maya.waitForSelector('form[data-submit-type="workflow"][data-workflow-submit="fss"][data-workflow-env="local"]');
    // the DA document with the form JSON inline (npm run da:seed)
    assert.equal(await maya.getAttribute('form', 'data-source'), 'aem', 'the form JSON inline, not a sheet');
    assert.equal(await maya.textContent('form h1'), 'Report a car claim');
    assert.match(await maya.getAttribute('form', 'data-action'), new RegExp(`^http://localhost:${PORTS.edge}/adobe/forms/af/submit/`));
    const field = (name) => `form [name="${name}"]`;
    await maya.fill(field('fullName'), 'Maya Lopez');
    await maya.fill(field('email'), 'maya@example.com');
    await maya.fill(field('policyNumber'), 'P-88231');
    await maya.focus(field('incidentDate'));
    await maya.fill(field('incidentDate'), new Date().toISOString().slice(0, 10));
    await maya.locator(field('incidentDate')).blur();
    // enough damage for the adjuster ($2,000 or more): small low-risk claims are approved at once
    await maya.fill(field('description'), 'Rear-ended at a traffic light. The rear bumper is crushed, the trunk lid is dented and no longer closes, and both tail lights are broken.');
    await maya.setInputFiles(field('photos'), [join(HACKATHON_DIR, 'demo/photos/bumper-1.svg')]);
    const submittedAt = Date.now() - 1000;
    const submitted = maya.waitForResponse((r) => r.url().startsWith(`http://localhost:${PORTS.edge}/`) && r.request().method() === 'POST');
    await maya.click('form button[type="submit"]');
    const answer = await submitted;
    assert.equal(answer.status(), 201, `the edge answered ${answer.status()} ${(await answer.allHeaders())['x-error'] || ''}`);
    const claimId = (await answer.allHeaders())['x-message-id'];
    ids.push(claimId);
    await maya.waitForSelector('.workflow-status');
    assert.equal(await maya.textContent('.workflow-status-reference'), `Reference: ${claimId}`);
    log(`Maya: submitted the DA form (/forms/claim, the form JSON inline) through the local edge and the collector; SNS message ${claimId}; her tracker polls the workflow API`);
    await maya.waitForSelector('.workflow-status[data-status="IN_REVIEW"]', LONG);
    // the claim form's fd:submit.workflow.statusLabels
    assert.deepEqual(await maya.$$eval('.workflow-status-label', (l) => l.map((x) => x.textContent)), ['Received', 'Automated review', 'In review', 'Approved']);
    log(`Maya: "${await maya.textContent('.workflow-status-message')}"`);

    const { slack } = await (await fetch(`${mocks}/api/messages`)).json();
    const message = slack.find((m) => Date.parse(m.at) >= submittedAt && m.link);
    assert.ok(message, 'the review link was posted to the mock Slack');
    log(`Ana: Slack: ${message.text.split('\n')[0]}`);
    const ana = await context.newPage();
    ana.on('pageerror', (e) => pageError('review page', e));
    // no query: this browser is still switched to the local stack
    await ana.goto(message.link);
    await ana.waitForSelector('form[data-submit-type="workflow"][data-workflow-submit="fss"][data-workflow-env="local"]');
    assert.equal(await ana.getAttribute('form', 'data-source'), 'aem', 'the review form JSON inline, not a sheet');
    await ana.waitForFunction(() => document.querySelector('form [name="claimantName"]')?.value === 'Maya Lopez');
    assert.match(await ana.inputValue(field('assessmentSource')), /^AI: /);
    assert.match(await ana.inputValue(field('photoLinks')), /^https:\/\/forms-workflow-attachments-.*\/uploads\//, 'the photo has a presigned S3 link');
    // what the sheet couldn't show: headings, the photo as a link, the estimate as currency
    assert.deepEqual(await ana.$$eval('form h2', (l) => l.map((h) => h.textContent)), ['The claim', 'Photos', 'Automated findings', 'Your decision']);
    assert.equal(await ana.getAttribute('form a[href^="https://forms-workflow-attachments-"]', 'target'), '_blank', 'the photo is a link');
    const estimate = await ana.inputValue(field('assessmentEstimate'));
    assert.match(estimate, /^\$[\d,]+\.\d{2}$/, 'the estimate shows as currency');
    await ana.check('form fieldset[name="decision"] input[value="approve"]');
    await ana.fill(field('adjusterNotes'), 'Body shop quote verified.');
    const reviewed = ana.waitForResponse((r) => r.url().startsWith(`http://localhost:${PORTS.edge}/`) && r.request().method() === 'POST');
    await ana.click('form button[type="submit"]');
    const reviewAnswer = await reviewed;
    assert.equal(reviewAnswer.status(), 201);
    ids.push((await reviewAnswer.allHeaders())['x-message-id']);
    await ana.waitForSelector('.workflow-status[data-status="COMPLETED"]', LONG);
    assert.equal(await ana.$eval('.workflow-status-step:last-child .workflow-status-label', (x) => x.textContent), 'Decision recorded');
    log(`Ana: the review form (JSON inline) was prefilled (estimate ${estimate}, the photo as a link) and her approval went through FSS: "${await ana.textContent('.workflow-status-message')}"`);

    await maya.waitForSelector('.workflow-status[data-status="COMPLETED"]', LONG);
    log(`Maya: "${await maya.textContent('.workflow-status-message')}"`);

    await raj.goto(`http://localhost:${PORTS.web}/tools/form-automations.html#runs`);
    await raj.waitForSelector('[data-table="runs"]');
    const { engineRun: run, related } = await adminGet(`runs/${claimId}`);
    assert.equal(run.status, 'succeeded');
    assert.equal(related.length, 1, 'the review submission is listed with the claim');
    log(`Raj: run #${run.number} ${run.status}: ${run.steps.map((s) => `${s.stepId}:${s.status}`).join(' → ')}`);
    assert.deepEqual(errors, []);
    log('Local + dev AWS smoke test passed.');
  } finally {
    await browser.close();
    if ((ids.length || created.automations.length) && !argv.includes('--keep')) {
      const local = await import(pathToFileURL(join(HACKATHON_DIR, 'aws', 'forms-workflow-api', 'scripts', 'local.js')).href);
      const { account } = await local.loadAwsSettings();
      const tools = local.createAwsTools({ AWS_REGION: 'ap-south-1', ATTACHMENTS_BUCKET: `forms-workflow-attachments-${account}-ap-south-1` }, site);
      const deleted = await tools.deleteSubmissions(ids)
        + await tools.deleteAutomations(created.automations, { generations: created.generations });
      log(`deleted ${deleted} item(s) of this test (--keep keeps them)`);
    }
  }
}

main().catch((e) => {
  process.stderr.write(`${e.stack || e.message}\n`);
  process.exit(1);
});
