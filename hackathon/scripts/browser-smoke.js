/*
 * Browser smoke test of the form block's workflow submit path, using Playwright from the
 * repository root's devDependencies (run `npm install` in the repository root first).
 *   Maya submits the claim form with photos → status tracker shows "In review"
 *   Ana opens the review link → prefilled review form → approves → both trackers show "Approved"
 * Usage: npm run smoke:browser [-- --headed] [-- --screenshots=<dir>]
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// resolved from the repository root's devDependencies
// eslint-disable-next-line import/no-extraneous-dependencies
import { chromium } from '@playwright/test';
import { HACKATHON_DIR } from '../lib/node.js';
import { startServices, stopServices, waitForServices } from './dev.js';
import { testEnvironment } from './smoke.js';

const screenshotDir = process.argv.find((a) => a.startsWith('--screenshots='))?.split('=')[1];
const log = (message) => console.log(`  ✔ ${message}`); // eslint-disable-line no-console

async function capture(page, name) {
  if (!screenshotDir) return;
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, `${name}.png`), fullPage: true });
}

async function run(env) {
  const web = `http://localhost:${env.DEMO_WEB_PORT}`;
  const browser = await chromium.launch({ headless: !process.argv.includes('--headed') });
  const errors = [];
  try {
    const maya = await browser.newPage({ viewport: { width: 480, height: 1000 } });
    // ignore the rejected request for components/file/file.css, which doesn't exist
    maya.on('pageerror', (e) => e.message !== 'Event' && errors.push(`claim page: ${e.message}`));
    await maya.goto(`${web}/hackathon/demo/claim.html`);
    await maya.waitForSelector('form[data-submit-type="workflow"]:not(.loading)');
    await maya.fill('#fullName', 'Maya Lopez');
    await maya.fill('#email', 'maya@example.com');
    await maya.fill('#policyNumber', 'P-88231');
    await maya.focus('#incidentDate');
    await maya.fill('#incidentDate', new Date().toISOString().slice(0, 10));
    await maya.locator('#incidentDate').blur();
    await maya.fill('#description', 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.');
    await maya.setInputFiles('#photos', ['bumper-1.svg', 'bumper-2.svg'].map((f) => join(HACKATHON_DIR, 'demo/photos', f)));
    await capture(maya, '1-claim-form');
    await maya.click('#submit');

    await maya.waitForSelector('.workflow-status[data-status="IN_REVIEW"]', { timeout: 20000 });
    assert.equal(await maya.isVisible('form[data-workflow-state="submitted"]'), false, 'submitted form is hidden');
    const states = await maya.$$eval('.workflow-status-step', (steps) => steps.map((s) => s.dataset.state));
    assert.deepEqual(states, ['done', 'done', 'current', 'pending']);
    await capture(maya, '2-claim-in-review');
    log('claim form submitted, tracker shows "In review"');

    const { messages } = await (await fetch(`http://localhost:${env.SIM_PORT}/api/inbox`)).json();
    const reviewLink = messages.find((m) => m.channel === 'slack').link;
    const ana = await browser.newPage({ viewport: { width: 900, height: 1400 } });
    ana.on('pageerror', (e) => e.message !== 'Event' && errors.push(`review page: ${e.message}`));
    await ana.goto(reviewLink);
    await ana.waitForSelector('form[data-submit-type="workflow"]:not(.loading)');
    await ana.waitForFunction(() => document.querySelector('#aiEstimate')?.value === '3400');
    assert.match(await ana.inputValue('#claimReference'), /^#1042 /);
    assert.equal((await ana.inputValue('#photoLinks')).split('\n').length, 2);
    await ana.check('#decision input[value="approve"]');
    await ana.fill('#approvedAmount', '3150');
    await ana.fill('#adjusterNotes', 'Body shop quote verified.');
    await capture(ana, '3-review-form');
    await ana.click('#submit');
    await ana.waitForSelector('.workflow-status[data-status="COMPLETED"]', { timeout: 20000 });
    assert.equal(await ana.textContent('[data-step="completed"] .workflow-status-label'), 'Decision recorded');
    log('review form prefilled from the resume link and submitted');

    await maya.waitForSelector('.workflow-status[data-status="COMPLETED"]', { timeout: 20000 });
    const message = await maya.textContent('.workflow-status-message');
    assert.match(message, /We'll pay \$2,650/);
    assert.equal(await maya.textContent('[data-step="completed"] .workflow-status-label'), 'Approved');
    await capture(maya, '4-claim-approved');
    log(`claim tracker shows "Approved": ${message}`);

    const reused = await browser.newPage();
    await reused.goto(reviewLink);
    await reused.waitForSelector('form[data-workflow-state="unavailable"]');
    assert.match(await reused.textContent('.error-message'), /expired or has already been used/);
    await reused.goto(`${web}/hackathon/demo/review.html`);
    await reused.waitForSelector('form[data-workflow-state="unavailable"]');
    assert.match(await reused.textContent('.error-message'), /only be opened from a review link/);
    log('used and missing resume links are explained');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

const dataDir = mkdtempSync(join(tmpdir(), 'forms-workflow-browser-'));
const env = { ...testEnvironment(dataDir), SIM_STEP_DELAY_MS: '300' };
const children = startServices({ env, quiet: !process.argv.includes('--verbose') });
try {
  await waitForServices(env);
  await run(env);
  console.log('Browser smoke test passed.'); // eslint-disable-line no-console
} catch (e) {
  console.error('Browser smoke test failed:', e); // eslint-disable-line no-console
  process.exitCode = 1;
} finally {
  stopServices(children);
  rmSync(dataDir, { recursive: true, force: true });
}
