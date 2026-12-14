/*
 * npm run smoke:cloud: the full flow in a browser against the cloud deployment in the Forms dev
 * account (ap-south-1), nothing on the laptop but the test browser:
 *   checks  the event source mapping is on, the queue and its dead-letter queue are empty,
 *           auto_claims_fnol is active, the demo's mock connections are on the cloud mocks, the
 *           workflow API asks for sign-in and answers CORS for the app in Experience Workspace
 *           (preview.da.live), and the collector answers CORS for aem.page
 *   Raj:    the app on aem.page calls the cloud workflow API and asks for sign-in (its admin
 *           calls need IMS: nothing else is tried)
 *   Maya:   the DA claim form on aem.page, with no switch, a photo → the collector's Function URL
 *           → SNS → the workflow queue → the workflow Lambda → her tracker shows "In review"
 *   Ana:    the review link from the cloud mock Slack → the DA review form, prefilled from the
 *           workflow API → approve → the same path → Maya's tracker shows "Approved"; the mock
 *           email and Salesforce got theirs
 *   then:   the run in the runs table (read directly: the API's Runs need IMS), CloudWatch errors
 *           since the start in the five functions' log groups, the dead-letter queue again
 * Then deletes the test's submissions, runs, review links and photos (--keep keeps them). The
 * mock inbox is in the mocks Lambda's memory; the FSS form cache entries stay (the collector
 * rewrites them on each submit).
 *
 * Uses the automation's mock connections only: no real Slack, email or Resend. The workflow
 * Lambda calls the LLM for the damage assessment.
 * --local-code serves blocks/form/ and tools/form-automations/ from this checkout (before they're
 * pushed). --checks runs only the checks, with no submission. --headed shows the browser. AWS credentials: KLAM (the aws CLI and the SDK).
 */
/* global document */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
// eslint-disable-next-line import/no-extraneous-dependencies
import { chromium } from '@playwright/test';
import {
  createLogger, HACKATHON_DIR, loadEnv, REPO_ROOT,
} from '../lib/node.js';
import { WORKFLOW_CLOUD } from '../../blocks/form/constant.js';
import { CLOUD_MOCKS } from './aws-connections.js';
import { readDefinition } from './da-seed.js';

loadEnv();
const log = createLogger('smoke:cloud');
const argv = process.argv.slice(2);
const REGION = 'ap-south-1';
const site = process.env.LOCAL_AWS_SITE || process.env.EW_SITE || 'ravise5/forms-workflow';
const [org, siteName] = site.split('/');
const host = `${process.env.LOCAL_AWS_PAGES_REF || 'agentic-forms'}--${siteName}--${org}.aem.page`;
const { collector, api } = WORKFLOW_CLOUD;
const AUTOMATION = 'auto_claims_fnol';
const QUEUE = 'form-submission-workflow.fifo';
const LOG_GROUPS = ['vega--forms-workflow-collector', 'vega--forms-workflow-service', 'vega--forms-workflow-api',
  'forms-workflow-demo-mocks', 'forms-workflow-demo-acme-fraud'].map((f) => `/aws/lambda/${f}`);
const LONG = { timeout: 300000 };
const mask = (text) => String(text).replace(/\d{12}/g, '<account>');

/** The aws CLI's JSON answer (KLAM credentials). */
function aws(args) {
  return JSON.parse(execFileSync('aws', [...args, '--region', REGION, '--output', 'json'], { encoding: 'utf8' }) || 'null');
}

function queueDepth(name) {
  const { QueueUrl } = aws(['sqs', 'get-queue-url', '--queue-name', name]);
  const { Attributes: a } = aws([
    'sqs', 'get-queue-attributes', '--queue-url', QueueUrl, '--attribute-names',
    'ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed',
  ]);
  return Number(a.ApproximateNumberOfMessages) + Number(a.ApproximateNumberOfMessagesNotVisible)
    + Number(a.ApproximateNumberOfMessagesDelayed);
}

async function preChecks(local, account) {
  assert.ok(collector && api, 'WORKFLOW_CLOUD in blocks/form/constant.js is empty');
  // the claim form must run the demo workflow: another automation on it (e.g. one that sends real
  // email) isn't what this test checks, and gets no test submissions
  const page = await fetch(`https://${host}/forms/claim`);
  assert.equal(page.status, 200, `https://${host}/forms/claim is served`);
  const formAutomation = readDefinition(await page.text())?.properties?.['fd:submit']?.workflow?.automationId;
  assert.equal(formAutomation, AUTOMATION, `/forms/claim submits to ${formAutomation || 'no automation'}, not ${AUTOMATION}: point it at ${AUTOMATION} (Activate in the app) before running this test`);
  const consumers = await local.queueConsumers(`arn:aws:sqs:${REGION}:${account}:${QUEUE}`, { region: REGION });
  assert.ok(consumers.some((c) => c.state === 'Enabled' && /:vega--forms-workflow-service:/.test(c.functionArn)), 'the workflow Lambda\'s event source mapping is on');
  assert.equal(queueDepth(QUEUE), 0, `${QUEUE} is empty`);
  assert.equal(queueDepth('form-submission-workflow-dlq.fifo'), 0, 'the dead-letter queue is empty');
  const active = aws([
    'dynamodb', 'get-item', '--table-name', 'forms-workflow-automations', '--key',
    JSON.stringify({ pk: { S: `AUTOMATION#${AUTOMATION}` }, sk: { S: 'ACTIVE' } }),
  ]).Item;
  assert.ok(active, `${AUTOMATION} is active`);
  const { version } = JSON.parse(active.json.S);
  const { Items } = aws([
    'dynamodb', 'query', '--table-name', 'forms-workflow-connections', '--key-condition-expression', 'pk = :pk AND begins_with(sk, :sk)',
    '--expression-attribute-values', JSON.stringify({ ':pk': { S: `SITE#${site}` }, ':sk': { S: 'CONNECTION#' } }),
  ]);
  const connections = Object.fromEntries(Items.map((i) => JSON.parse(i.json.S)).map((c) => [c.id, c.url || c.baseUrl]));
  const cloudOrigins = Object.values(CLOUD_MOCKS).map((u) => new URL(u).origin);
  ['slack', 'email', 'salesforce', 'acme-fraud-check'].forEach((id) => {
    assert.ok(connections[id] && cloudOrigins.includes(new URL(connections[id]).origin), `${id} is on the cloud mocks (npm run aws:connections -- cloud)`);
  });
  const session = await fetch(`${api}admin/session`);
  assert.equal(session.status, 401, 'the workflow API asks for sign-in');
  // the app in Experience Workspace runs in an iframe on {ref}--{site}--{org}.preview.da.live
  const frame = host.replace(/\.aem\.page$/, '.preview.da.live');
  const appPreflight = await fetch(`${api}admin/session`, {
    method: 'OPTIONS', headers: { origin: `https://${frame}`, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization, x-forms-site' },
  });
  assert.equal(appPreflight.headers.get('access-control-allow-origin'), `https://${frame}`, `the workflow API answers CORS for the app in Experience Workspace (${frame})`);
  const origin = `https://${host}`;
  const preflight = await fetch(`${collector}submit/x`, {
    method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  log(`checks: the event source mapping is on, the queues are empty, ${AUTOMATION} v${version} is active, its connections are on the cloud mocks, the API (CORS for aem.page and Experience Workspace's preview.da.live) and the collector answer`);
}

async function localCode(context) {
  if (!argv.includes('--local-code')) return;
  await context.route(/\/(blocks\/form|tools\/form-automations)\/[\w/.-]+\.js(\?.*)?$/, (route) => {
    const path = normalize(new URL(route.request().url()).pathname).replace(/^\/+/, '');
    if (!/^(blocks\/form|tools\/form-automations)\//.test(path)) return route.continue();
    return route.fulfill({ contentType: 'text/javascript', body: readFileSync(join(REPO_ROOT, path), 'utf8') });
  });
}

/**
 * Errors logged by the five functions since `since`: [{group, count, samples, deprecations}].
 * Node's deprecation warnings (DEP0005, DEP0040 from dependencies) go to stderr, which Lambda logs
 * as ERROR: counted apart, they don't fail the test.
 */
function logErrors(since) {
  return LOG_GROUPS.map((group) => {
    const { events = [] } = aws([
      'logs', 'filter-log-events', '--log-group-name', group, '--start-time', String(since),
      '--filter-pattern', '?ERROR ?"Task timed out" ?"\\"level\\":\\"error\\""',
    ]);
    const errors = events.filter((e) => !/DeprecationWarning/.test(e.message));
    return {
      group,
      count: errors.length,
      samples: errors.slice(0, 3).map((e) => mask(e.message).trim().slice(0, 300)),
      deprecations: [...new Set(events.filter((e) => !errors.includes(e)).map((e) => (e.message.match(/\[(DEP\d+)\]/) || [])[1] || 'warning'))],
    };
  });
}

async function main() {
  const startedAt = Date.now();
  const local = await import(pathToFileURL(join(HACKATHON_DIR, 'aws', 'forms-workflow-api', 'scripts', 'local.js')).href);
  process.env.AWS_REGION = REGION;
  const { account } = await local.loadAwsSettings({ region: REGION });
  const tools = local.createAwsTools({ AWS_REGION: REGION, ATTACHMENTS_BUCKET: `forms-workflow-attachments-${account}-${REGION}` }, site);
  await preChecks(local, account);
  if (argv.includes('--checks')) {
    log('--checks: no submission');
    return;
  }

  const browser = await chromium.launch({ headless: !argv.includes('--headed') });
  const context = await browser.newContext();
  await localCode(context);
  const errors = [];
  // The boilerplate's mappings.js loads a CSS file for every component; `file` has none, so the
  // rejected loadCSS surfaces as a bare `Event` on every form page.
  const pageError = (page, e) => {
    if (e.message !== 'Event' && e.message !== '') errors.push(`${page}: ${e.message}`);
  };
  const ids = [];
  try {
    const raj = await context.newPage();
    const asked = raj.waitForResponse((r) => r.url().startsWith(`${api}admin/session`));
    await raj.goto(`https://${host}/tools/form-automations.html`);
    assert.equal((await asked).status(), 401);
    await raj.waitForSelector('.fa-signin');
    log(`Raj: the app on aem.page calls the cloud workflow API (${new URL(api).host}) and asks for sign-in`);

    const maya = await context.newPage();
    maya.on('pageerror', (e) => pageError('claim page', e));
    await maya.goto(`https://${host}/forms/claim`);
    await maya.waitForSelector('form[data-submit-type="workflow"][data-workflow-submit="fss"]');
    // the DA document with the form JSON inline (npm run da:seed)
    assert.equal(await maya.getAttribute('form', 'data-source'), 'aem', 'the form JSON inline, not a sheet');
    assert.equal(await maya.textContent('form h1'), 'Report a car claim');
    assert.equal(await maya.getAttribute('form', 'data-action'), `${collector}submit/${btoa('/forms/claim')}`, 'the claim posts to the collector\'s Function URL, as /forms/claim');
    assert.equal(await maya.$('.workflow-env'), null, 'no test-mode note');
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
    const submitted = maya.waitForResponse((r) => r.url().startsWith(collector) && r.request().method() === 'POST');
    await maya.click('form button[type="submit"]');
    const answer = await submitted;
    assert.equal(answer.status(), 201, `the collector answered ${answer.status()} ${(await answer.allHeaders())['x-error'] || ''}`);
    const claimId = (await answer.allHeaders())['x-message-id'];
    assert.ok(claimId, 'x-message-id');
    ids.push(claimId);
    await maya.waitForSelector('.workflow-status');
    log(`Maya: submitted the DA form (/forms/claim, the form JSON inline) to the collector's Function URL; SNS message ${claimId}`);
    await maya.waitForSelector('.workflow-status[data-status="IN_REVIEW"]', LONG);
    // the claim form's fd:submit.workflow.statusLabels
    assert.deepEqual(await maya.$$eval('.workflow-status-label', (l) => l.map((x) => x.textContent)), ['Received', 'Automated review', 'In review', 'Approved']);
    log(`Maya: "${await maya.textContent('.workflow-status-message')}" (${Math.round((Date.now() - submittedAt) / 1000)} s)`);

    const { slack } = await (await fetch(`${CLOUD_MOCKS.mocks}/api/messages`)).json();
    const message = slack.find((m) => Date.parse(m.at) >= submittedAt && m.link);
    assert.ok(message, 'the review link was posted to the cloud mock Slack');
    log(`Ana: Slack: ${message.text.split('\n')[0]}`);
    const ana = await context.newPage();
    ana.on('pageerror', (e) => pageError('review page', e));
    await ana.goto(message.link);
    await ana.waitForSelector('form[data-submit-type="workflow"][data-workflow-submit="fss"]');
    assert.ok((await ana.getAttribute('form', 'data-action')).startsWith(`${collector}submit/`));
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
    const reviewed = ana.waitForResponse((r) => r.url().startsWith(collector) && r.request().method() === 'POST');
    await ana.click('form button[type="submit"]');
    const reviewAnswer = await reviewed;
    assert.equal(reviewAnswer.status(), 201);
    ids.push((await reviewAnswer.allHeaders())['x-message-id']);
    await ana.waitForSelector('.workflow-status[data-status="COMPLETED"]', LONG);
    assert.equal(await ana.$eval('.workflow-status-step:last-child .workflow-status-label', (x) => x.textContent), 'Decision recorded');
    log(`Ana: the review form (JSON inline) was prefilled (estimate ${estimate}, the photo as a link); her approval went through the collector: "${await ana.textContent('.workflow-status-message')}"`);
    await maya.waitForSelector('.workflow-status[data-status="COMPLETED"]', LONG);
    log(`Maya: "${await maya.textContent('.workflow-status-message')}"`);

    const inbox = await (await fetch(`${CLOUD_MOCKS.mocks}/api/messages`)).json();
    const since = (list) => list.filter((m) => Date.parse(m.at) >= submittedAt);
    assert.ok(since(inbox.email).some((m) => m.to === 'maya@example.com'), 'Maya got an email (mock)');
    assert.ok(since(inbox.salesforce).length, 'a Salesforce case (mock)');
    log(`mock services: ${since(inbox.slack).length} Slack, ${since(inbox.email).length} email (${since(inbox.email).map((m) => `"${m.subject}"`).join(', ')}), ${since(inbox.salesforce).length} Salesforce`);

    const runtime = tools.runtime();
    const summary = (await runtime.listRuns({ automationId: AUTOMATION, limit: 20 })).find((r) => r.submissionId === claimId);
    assert.ok(summary, 'the run is in the runs table');
    const run = await runtime.getRun(summary.id);
    assert.equal(run.status, 'succeeded');
    log(`run #${run.number} ${run.status}: ${(run.steps || []).map((s) => `${s.stepId}:${s.status}`).join(' → ')}`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    if (ids.length && !argv.includes('--keep')) {
      const deleted = await tools.deleteSubmissions(ids);
      log(`deleted ${deleted} item(s) of this test (--keep keeps them)`);
    }
  }

  // log lines can arrive a few seconds late
  await new Promise((resolve) => { setTimeout(resolve, 15000); });
  const logged = logErrors(startedAt);
  logged.forEach(({
    group, count, samples, deprecations,
  }) => log(`CloudWatch ${group}: ${count} error line(s)${deprecations.length ? ` (Node deprecation warnings: ${deprecations.join(', ')})` : ''}${samples.map((s) => `\n    ${s}`).join('')}`));
  assert.equal(queueDepth('form-submission-workflow-dlq.fifo'), 0, 'the dead-letter queue is still empty');
  assert.equal(logged.reduce((n, g) => n + g.count, 0), 0, 'no errors in CloudWatch');
  log('Cloud smoke test passed.');
}

main().catch((e) => {
  process.stderr.write(`${mask(e.stack || e.message)}\n`);
  process.exit(1);
});
