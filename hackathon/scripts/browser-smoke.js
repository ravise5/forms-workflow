/*
 * Browser smoke test of the whole demo (Act 1 → Act 3), with Playwright from the repository
 * root's devDependencies (run `npm install` in the repository root first). The LLM is the
 * scripted test LLM (deterministic, not AI), so agent steps run their MCP tool-use loop.
 *   Act 1  Raj, in the Form Automations app: checks connections, tests the Acme Fraud Check MCP
 *          tool; in the New automation wizard (Describe, Review, Test and activate), generates
 *          the workflow from the demo description plus HubSpot and Acme Policy Admin, connects
 *          both over the wizard (in place, no regeneration), reviews it as a diagram (field
 *          mapping, refine, edit validation, undo), tests it, activates it.
 *   Act 2  Maya submits the claim form with photos; her tracker shows "In review".
 *   Act 3  Ana opens the review link from the mock Slack, approves; Maya's tracker shows "Approved".
 *   Then   Runs (diagram, agent trace, REST call) and a new connector from a pasted
 *          Mailtrap-style cURL command (make parameters, store the credential, test).
 * Usage: npm run smoke:browser [-- --headed] [-- --screenshots=<dir>]
 */
/* global document */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// resolved from the repository root's devDependencies
// eslint-disable-next-line import/no-extraneous-dependencies
import { chromium } from '@playwright/test';
import { HACKATHON_DIR } from '../lib/node.js';
import { DEMO_PROMPT } from '../gateway/generator/demo.js';
import { startServices, stopServices, waitForServices } from './dev.js';
import { SCRIPTED_MODEL } from './scripted-llm.js';
import { startTestLlm, testEnvironment } from './smoke.js';

const screenshotDir = process.argv.find((a) => a.startsWith('--screenshots='))?.split('=')[1];
// Resend's sample from its docs, exactly (bash $'…' quoting); only read, never sent
const RESEND_DOCS = `curl -X POST 'https://api.resend.com/emails' \\
     -H 'Authorization: Bearer re_xxxxxxxxx' \\
     -H 'Content-Type: application/json' \\
     -d $'{
  "from": "Acme <onboarding@resend.dev>",
  "to": ["delivered@resend.dev"],
  "subject": "hello world",
  "html": "<p>it works!</p>"
}'`;
const log = (message) => console.log(`  ✔ ${message}`); // eslint-disable-line no-console

async function capture(page, name) {
  if (!screenshotDir) return;
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, `${name}.png`), fullPage: true, animations: 'disabled' });
}

function trackErrors(page, name, errors) {
  // the form block requests components/file/file.css, which doesn't exist (rejects with an Event)
  page.on('pageerror', (e) => e.message !== 'Event' && errors.push(`${name}: ${e.message}`));
}

async function assertNoSecrets(page, env) {
  const html = await page.content();
  ['ACME_FRAUD_API_KEY', 'MOCK_SLACK_WEBHOOK_TOKEN', 'MOCK_EMAIL_API_KEY', 'MOCK_SALESFORCE_TOKEN', 'MOCK_HUBSPOT_TOKEN', 'MOCK_POLICY_ADMIN_KEY', 'SECRETS_MASTER_KEY']
    .forEach((name) => assert.ok(!html.includes(env[name]), `${name} must never reach the browser`));
}

/** Holds requests to a gateway path for `ms` before sending them, so progress panels show. */
async function slowDown(page, path, ms) {
  await page.route(`**/adobe/forms/af/admin/${path}`, async (route) => {
    await new Promise((resolve) => { setTimeout(resolve, ms); });
    await route.continue().catch(() => {}); // cancelled by the page meanwhile
  });
}

async function actOne(browser, env, errors) {
  const web = `http://localhost:${env.DEMO_WEB_PORT}`;
  const raj = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  trackErrors(raj, 'app', errors);
  await raj.goto(`${web}/tools/form-automations.html#token=${env.ADMIN_DEV_TOKEN}`);
  await raj.waitForSelector('[data-table="automations"]');
  assert.equal(new URL(raj.url()).hash, '#automations', 'the token is removed from the URL');

  await raj.click('a[href="#connections"]');
  await raj.waitForSelector('.fa-tile[data-connection="acme-fraud-check"][data-type="mcp"]');
  // the catalog: Connected tiles for the MCP server and the Slack, Email and Salesforce REST presets
  const connected = await raj.$$eval('.fa-group[data-group="connected"] .fa-tile', (l) => l.map((t) => t.dataset.connection).sort());
  assert.deepEqual(connected, ['acme-fraud-check', 'email', 'salesforce', 'slack']);
  const tiles = await Promise.all(['slack', 'email', 'salesforce'].map((id) => raj.textContent(`.fa-tile[data-connection="${id}"][data-type="rest"]`)));
  tiles.forEach((text) => assert.match(text, /REST · \d actions? · Used by.*Connected.*Mock · no AI.*Preset/s));
  assert.match(await raj.textContent('.fa-tile[data-connection="acme-fraud-check"]'), /MCP · 3 tools.*Connected.*Mock · no AI/s);
  // HubSpot and Acme Policy Admin are Available, not yet connected
  assert.deepEqual(await raj.$$eval('.fa-group[data-group="available"] .fa-tile', (l) => l.map((t) => t.dataset.suggestion).filter((id) => ['hubspot', 'acme-policy-admin'].includes(id)).sort()), ['acme-policy-admin', 'hubspot']);
  // the LLM and the engine are in the header chip
  assert.match(await raj.textContent('[data-panel="platform"]'), new RegExp(`AI: ${SCRIPTED_MODEL}.*Local engine`, 's'));
  await raj.click('[data-panel="platform"]');
  await raj.waitForSelector('.fa-popover [data-panel="llm"]');
  assert.match(await raj.textContent('.fa-popover [data-panel="llm"]'), new RegExp(`Configured.*${SCRIPTED_MODEL}`, 's'));
  assert.match(await raj.textContent('.fa-popover [data-panel="engine"]'), /Local engine.*In use.*Workfront Fusion.*Not available/s);
  await raj.keyboard.press('Escape');
  // a preset's drawer: its actions and its credential, masked
  await raj.click('.fa-tile[data-connection="slack"] .fa-tile-link');
  await raj.waitForSelector('.fa-drawer[data-connection="slack"] [data-action="post_message"]');
  assert.match(await raj.textContent('.fa-drawer'), /POST.*post_message.*\/chat\.postMessage.*Credentials.*Bearer token.*••••.*Stored by Acme admin.*Used by \(1\)/s);
  await assertNoSecrets(raj, env);
  await capture(raj, '1a-connections');
  await raj.keyboard.press('Escape');
  log('Act 1: the Connections catalog shows the MCP server and the Slack, Email and Salesforce REST presets, connected by Acme admin, masked');

  await raj.click('.fa-tile[data-connection="acme-fraud-check"] .fa-tile-link');
  await raj.click('.fa-drawer button:text-is("▷ Test a tool")');
  await raj.selectOption('[data-panel="mcp-test"] select', 'check_claim_fraud');
  await raj.click('[data-panel="mcp-test"] >> text=Call tool');
  await raj.waitForSelector('[data-panel="mcp-test"] .fa-test-result .fa-badges');
  assert.match(await raj.textContent('[data-panel="mcp-test"] .fa-test-result'), /OK.*low_risk.*0\.91/s);
  await assertNoSecrets(raj, env);
  await capture(raj, '1b-mcp-test');
  log('Act 1: the Acme Fraud Check MCP tool was called through the gateway: low_risk (0.91)');
  await raj.keyboard.press('Escape');
  await raj.waitForSelector('.fa-drawer', { state: 'detached' });

  await raj.click('a[href="#automations"]');
  await raj.click('text=New automation');
  // Describe: one card, the form as a row, the description, Options closed; the bar says what's missing
  await raj.waitForSelector('.fa-stepper [data-step="describe"].current');
  assert.match(await raj.textContent('.fa-wz-bar'), /Pick a form and describe what should happen/);
  assert.equal(await raj.$$eval('.fa-wz-bar [data-primary]', (l) => l.length), 1, 'one primary action');
  await raj.click('.fa-form-row[data-form="/hackathon/demo/forms/claim.json"]');
  assert.match(await raj.textContent('.fa-form-row.is-selected'), /\/hackathon\/demo\/forms\/claim\.json · 6 fields.*Submits to .*Report a car claim: triage, fraud check, adjuster review \(pre-configured\).* today: activating this one replaces it/s);
  await raj.fill('.fa-prompt-input', `${DEMO_PROMPT} Add the customer to HubSpot. Add a note to the claim in Acme Policy Admin.`);
  await raj.waitForFunction(() => /HubSpot and Acme Policy Admin aren.t connected yet/.test(document.querySelector('.fa-svc-line')?.textContent || ''));
  await raj.click('[data-panel="options"] summary');
  await raj.click('[data-generator="template"]');
  assert.match(await raj.textContent('.fa-options-summary'), /Rules only \(no AI\)/);
  await capture(raj, '1b-describe');
  await slowDown(raj, 'automations/generate', 1500);
  await raj.click('.fa-wz-bar [data-primary]:has-text("Generate workflow")');
  // a slow answer shows the progress panel under the stepper: bar, phases, elapsed time, skeleton, Cancel
  const panel = '[data-progress="generate"]';
  await raj.waitForSelector(`${panel}:not([hidden])`);
  assert.ok(await raj.isHidden('.fa-wz-bar'), 'no action while generating but Cancel');
  assert.match(await raj.textContent(`${panel} [data-phase="send"]`), /Sending your description to the gateway/);
  assert.ok(await raj.isVisible(`${panel} [role="progressbar"]`));
  assert.ok(await raj.isVisible(`${panel} .fa-skeleton`));
  assert.ok(await raj.isVisible(`${panel} button:text-is("Cancel")`));
  await capture(raj, '1b-generating');
  await raj.waitForSelector('[data-generated-by="template"]');
  await raj.unroute('**/adobe/forms/af/admin/automations/generate');
  log('Act 1: Describe in one card; a slow generation shows the progress panel (phases, bar, elapsed time, skeleton, Cancel)');
  assert.match(await raj.textContent('[data-generated-by]'), /Generated by rules \(no AI\)/);
  await raj.waitForSelector('.fa-wz-saved:text("saved just now")');
  assert.match(await raj.textContent('.fa-wz-title'), /Draft/);
  // what it understood is in the Generated-by pill's popover
  await raj.click('[data-generated-by]');
  assert.match(await raj.textContent('[data-panel="understood"]'), /What it understood.*PDF attachments aren't supported yet/s);
  await raj.keyboard.press('Escape');
  // the services that aren't connected: one status line in the bar, with a Connect button each
  await raj.waitForSelector('.fa-wz-bar[data-status="placeholder"]');
  assert.match(await raj.textContent('.fa-wz-bar'), /⚠ 2 steps need a connection.*Connect HubSpot.*Connect Acme Policy Admin/s);
  assert.ok(await raj.isDisabled('.fa-wz-bar [data-action="continue"]'), 'not testable with placeholders');
  // not dropped: placeholder steps where the description puts them, saved as a draft
  assert.match(await raj.textContent('[data-diagram="edit"] [data-step-id="hubspot"].fa-node-unbound'), /Not connected.*Needs HubSpot/s);
  assert.ok(await raj.isVisible('[data-connect-step="hubspot"] [data-connect="hubspot"]'));
  assert.equal(await raj.getAttribute('[data-diagram="edit"] [data-step-id="acme_policy_admin"]', 'data-step-type'), 'agent');
  await capture(raj, '1c-placeholders');
  log('Act 1: the draft is saved; HubSpot and Acme Policy Admin aren\'t connected: their steps are placeholders, and the bar says so once, with Connect buttons');

  // Connect opens the Connections tab's Add connection form over the wizard
  await raj.click('.fa-wz-bar [data-connect-service="HubSpot"]');
  await raj.waitForSelector('.fa-modal [data-panel="add-mcp"]');
  assert.match(await raj.textContent('.fa-modal [data-panel="for-step"]'), /For “Add the customer to HubSpot”.*connected in place and you stay here/s);
  assert.deepEqual(await raj.$$eval('.fa-modal [data-connect-with]', (l) => l.map((b) => b.textContent)), ['MCP server', 'REST API', 'Import from cURL']);
  await raj.fill('[data-panel="add-mcp"] input[type="password"]:visible', env.MOCK_HUBSPOT_TOKEN);
  await capture(raj, '1c-connect');
  await raj.click('[data-panel="add-mcp"] >> text=Add and discover tools');
  await raj.waitForSelector('[data-editing="hubspot"]');
  const hubspotNode = '[data-diagram="edit"] [data-step-id="hubspot"]';
  assert.match(await raj.getAttribute(hubspotNode, 'class'), /^(?!.*fa-node-unbound)/);
  assert.match(await raj.textContent(hubspotNode), /HubSpot · (all tools|2 tools)/);
  assert.ok(raj.url().includes('#new'), 'still in the wizard');
  await raj.waitForFunction(() => /1 step needs a connection/.test(document.querySelector('.fa-wz-bar')?.textContent || ''));
  log('Act 1: HubSpot added as an MCP connection over the wizard; the placeholder was connected in place (no regeneration)');

  // the core system has no MCP server: a custom REST connector, actions imported from cURL
  await raj.click('.fa-wz-bar [data-connect-service="Acme Policy Admin"]');
  await raj.waitForSelector('.fa-modal [data-panel="add-rest"]');
  assert.equal(await raj.inputValue('[data-panel="add-rest"] input[type="url"] >> nth=0'), `${env.MOCKS_URL}/policy-admin/v1`);
  await raj.fill('[data-panel="add-rest"] input[type="password"]:visible', env.MOCK_POLICY_ADMIN_KEY);
  await capture(raj, '1d-rest-connector');
  await raj.click('[data-panel="add-rest"] >> text=Add connector');
  // no actions yet: its drawer opens on the cURL import, with the samples from the API's docs
  await raj.waitForSelector('.fa-drawer[data-connection="acme-policy-admin"] [data-panel="rest-action"]');
  assert.match(await raj.textContent('.fa-drawer [data-panel="for-step"]'), /Add the action it needs.*close this panel/s);
  const curls = await raj.$$eval('.fa-drawer [data-panel="curl-import"] [data-curl]', (l) => l.map((x) => x.textContent));
  assert.equal(curls.length, 2);
  for (let i = 0; i < curls.length; i += 1) {
    /* eslint-disable no-await-in-loop */
    if (i) await raj.click('.fa-drawer-actions button:text-is("Import from cURL")');
    await raj.click(`.fa-drawer [data-example="${i}"] button:text-is("Use this example")`);
    assert.equal(await raj.inputValue('.fa-drawer [data-panel="curl-import"] textarea'), curls[i]);
    await raj.click('.fa-drawer [data-panel="rest-action"] button:text-is("Import")');
    await raj.waitForSelector('.fa-drawer [data-panel="rest-action"] [data-imported]');
    if (!i) await capture(raj, '1d-rest-import');
    await raj.click('.fa-drawer [data-panel="rest-action"] button:text-is("Add action")');
    await raj.waitForSelector(`.fa-drawer [data-action="${i ? 'create_note' : 'get_policy'}"]`);
    /* eslint-enable no-await-in-loop */
  }
  await raj.click('.fa-drawer [data-action="get_policy"] button:text-is("Test")');
  assert.equal(await raj.inputValue('[data-panel="rest-test"] [data-param="policyNumber"]'), 'P-88231');
  await raj.click('[data-panel="rest-test"] >> text=Send test request');
  await raj.waitForSelector('[data-panel="rest-test"] .fa-http');
  assert.match(await raj.textContent('[data-panel="rest-test"] .fa-http'), /HTTP 200.*GET http:\/\/localhost:\d+\/policy-admin\/v1\/policies\/P-88231.*x-api-key: ••••.*"status": "active"/s);
  await assertNoSecrets(raj, env);
  await capture(raj, '1d-rest-test');
  log('Act 1: Acme Policy Admin (REST only) added as a custom REST connector over the wizard; actions imported from cURL; the test shows the masked request');
  await raj.click('.fa-drawer .fa-drawer-head [aria-label="Close"]');
  const noteNode = '[data-diagram="edit"] [data-step-id="acme_policy_admin"]';
  await raj.waitForSelector(`${noteNode}[data-step-type="call_action"]`);
  assert.match(await raj.textContent(noteNode), /REST action.*no AI.*POST \/claims\/\{\{claimId\}\}\/notes/s);
  // inputs first in the panel, as choices: {{ submission.submissionId }} is "Submission ID"
  assert.equal(await raj.inputValue('[data-editing="acme_policy_admin"] [data-panel="step-inputs"] select[data-map="claimId"]'), 'path:submission.submissionId');
  assert.deepEqual(await raj.$eval('[data-editing="acme_policy_admin"]', (body) => [...body.querySelectorAll('[data-panel="step-inputs"], [data-path="name"]')].map((e) => e.tagName)), ['FIELDSET', 'INPUT'], 'the inputs come before the name');
  await raj.waitForSelector('.fa-wz-bar[data-status="ready"]');
  assert.match(await raj.textContent('.fa-wz-bar'), /✓ Ready to test/);
  await capture(raj, '1d-bound');
  await raj.click('[data-editing="acme_policy_admin"] [aria-label="Close"]');
  assert.ok(await raj.isHidden('.fa-canvas > .fa-panel'), 'the panel closes with the step');
  log('Act 1: closing the drawer connected the note placeholder to the REST action create_note (call_action, no AI, inputs mapped)');

  // the field mapping is on the Trigger
  await raj.click('[data-diagram="edit"] [data-terminal="start"]');
  await raj.waitForSelector('[data-trigger] [data-table="mapping"]');
  assert.equal(await raj.$$eval('[data-table="mapping"] select', (s) => s.filter((x) => !x.value).length), 0, 'all fields mapped');
  await raj.selectOption('[data-table="mapping"] select[data-input="policyNumber"]', '');
  await raj.waitForSelector('.fa-wz-bar[data-status="unmapped"]');
  assert.match(await raj.textContent('.fa-wz-bar'), /Policy number isn.t mapped to a form field.*Map fields/s);
  await raj.selectOption('[data-table="mapping"] select[data-input="policyNumber"]', 'policyNumber');
  await raj.waitForSelector('.fa-wz-bar[data-status="ready"]');
  await raj.click('[data-trigger] [aria-label="Close"]');
  assert.equal(await raj.getAttribute('[data-diagram="edit"] [data-step-id="damage"]', 'data-step-type'), 'ai_assess');
  assert.match(await raj.getAttribute('[data-diagram="edit"] [data-step-id="damage"] .fa-chip', 'title'), new RegExp(`AI: ${SCRIPTED_MODEL}, rules if it fails`));
  assert.equal(await raj.textContent('[data-diagram="edit"] [data-step-id="damage"] .fa-chip'), 'AI', 'the model is in the header, steps say AI');
  const fraudNode = await raj.textContent('[data-diagram="edit"] [data-step-id="acme_fraud_check"]');
  assert.match(fraudNode, /AI.*Acme Fraud Check · 2 tools/s);
  assert.deepEqual(await raj.$$eval('[data-diagram="edit"] [data-owner="route"]', (l) => l.map((x) => x.textContent)), ['Auto-approve', 'Needs adjuster']);
  await raj.click('[data-diagram="edit"] [data-step-id="acme_fraud_check"]');
  assert.equal(await raj.inputValue('[data-editing="acme_fraud_check"] select[aria-label="Tools of Acme Fraud Check"]'), 'selected');
  assert.equal(await raj.inputValue('[data-editing="acme_fraud_check"] [data-path="onError"]'), 'human_review');
  await capture(raj, '1c-generated');
  await raj.click('[data-editing="acme_fraud_check"] [aria-label="Close"]');
  log('Act 1: field mapping on the Trigger ("Map fields" in the bar when a required input isn\'t mapped); the agent step says AI, with its MCP tools; its settings open beside the diagram');

  await raj.fill('.fa-refine-input', 'Auto-approve under $1,500 instead.');
  await slowDown(raj, 'automations/refine', 5000);
  await raj.click('[data-panel="ask"] button:text-is("Refine")');
  await raj.waitForSelector('[data-progress="refine"]:not([hidden])');
  await raj.click('[data-progress="refine"] button:text-is("Cancel")');
  await raj.waitForSelector('[data-progress="refine"][data-state="cancelled"]');
  assert.match(await raj.textContent('[data-progress="refine"]'), /Cancelled\. Your workflow wasn.t changed\./);
  assert.equal(await raj.$$eval('.fa-change-line', (l) => l.length), 0, 'a cancelled refinement changes nothing');
  await raj.unroute('**/adobe/forms/af/admin/automations/refine');
  log('Act 1: a refinement can be cancelled, and nothing changes');
  await raj.click('[data-panel="ask"] button:text-is("Refine")');
  await raj.waitForSelector('.fa-change-line[data-refined-by="rules"]');
  assert.match(await raj.textContent('.fa-change-line'), /Refined by rules \(no AI\).*2000.*1500/s);
  await raj.waitForSelector('[data-diagram="edit"] [data-step-id="route"].fa-node-changed');
  await capture(raj, '1c-refined');
  assert.match(await raj.textContent('[data-generated-by]'), /refined by rules \(no AI\)/);
  await raj.click('.fa-change-line button:text-is("Undo")');
  assert.doesNotMatch(await raj.textContent('[data-generated-by]'), /refined/, 'an undone refinement is not credited');
  await raj.click('[data-diagram="edit"] [data-step-id="route"]');
  assert.equal(await raj.inputValue('[data-editing="route"] .fa-condition-value >> nth=0'), '2000');
  log('Act 1: "auto-approve under $1,500 instead" was applied by the rule-based refiner as one line with Undo, then undone');

  await raj.click('[data-diagram="edit"] [data-step-id="damage"]');
  for (let i = 0; i < 3; i += 1) await raj.click('[data-editing="damage"] >> text=Move down'); // eslint-disable-line no-await-in-loop
  await raj.waitForSelector('.fa-wz-bar[data-status="invalid"]');
  assert.match(await raj.textContent('.fa-wz-bar'), /✗ \d+ problems? to fix.*uses step "damage" before it runs/s);
  assert.ok(await raj.isDisabled('.fa-wz-bar [data-action="continue"]'), 'an invalid workflow cannot be tested');
  await capture(raj, '1c-invalid-edit');
  for (let i = 0; i < 3; i += 1) await raj.click('.fa-canvas-tools [aria-label="Undo"]'); // eslint-disable-line no-await-in-loop
  await raj.waitForSelector('.fa-wz-bar[data-status="ready"]');
  log('Act 1: moving the assessment after the steps that use it is flagged in the bar; undo restores a valid workflow');

  await raj.click('.fa-wz-bar [data-action="continue"]');
  await raj.waitForSelector('[data-panel="sample"]');
  assert.match(await raj.textContent('[data-panel="sample"]'), /Maya Lopez · P-88231 · Rear-ended/);
  assert.match(await raj.textContent('.fa-wz-bar'), /Recommended: run it once.*Activate without testing.*Run test/s);
  await raj.click('.fa-wz-bar [data-action="run-test"]');
  await raj.waitForSelector('.fa-result[data-result="passed"]', { timeout: 30000 });
  assert.match(await raj.textContent('.fa-result'), /Test passed.*ran until “Adjuster review”/s);
  assert.match(await raj.textContent('.fa-test-run'), /2 tool calls/);
  await raj.waitForSelector('.fa-test-run [data-step-id="review"][data-state="waiting"]');
  assert.equal(await raj.getAttribute('.fa-test-run [data-step-id="approve_auto"]', 'data-state'), 'skipped');
  assert.equal(await raj.getAttribute('.fa-test-run [data-step-id="acme_fraud_check"]', 'data-state'), 'done');
  await raj.click('.fa-result button:text-is("Details")');
  assert.match(await raj.textContent('.fa-result-details'), /Step log.*Calls made through the gateway/s);
  await capture(raj, '1c-test-run');
  log('Act 1: test run: the sample in one line; the Acme agent called its MCP tools and the run reached the review step; one result line with Details');

  await raj.click('.fa-wz-bar [data-action="activate"]');
  await raj.waitForSelector('.fa-modal [data-panel="activate"]');
  assert.match(await raj.textContent('.fa-modal [data-panel="activate"]'), /Activating will:.*Deploy the workflow.*fd:submit\.workflow\.automationId.*Replaces “Report a car claim: triage, fraud check, adjuster review \(pre-configured\)” on this form.*Tested/s);
  await raj.click('.fa-modal [data-primary]:has-text("Activate and switch the form")');
  await raj.waitForSelector('[data-state="activated"]');
  assert.match(await raj.textContent('.fa-wz-bar'), /● Active.*submits to this automation/s);
  assert.equal(await raj.$$eval('.fa-wizard [data-primary], .fa-wizard .fa-button-primary', (l) => l.length), 1, 'one primary: Watch runs');
  await capture(raj, '1d-activated');
  const automationId = await raj.$eval('[data-state="activated"] a[href^="#automations/"]', (a) => a.getAttribute('href').split('/')[1]);
  const served = await (await fetch(`${web}/hackathon/demo/forms/claim.json`)).json();
  assert.equal(served.properties['fd:submit'].workflow.automationId, automationId);
  log(`Act 1: activated; the claim form now submits to ${automationId}`);

  // editing the live automation: nothing is saved or redeployed until Publish changes
  await raj.click(`[data-state="activated"] a[href="#automations/${automationId}"]`);
  await raj.click('a:text-is("Edit workflow")');
  await raj.waitForSelector('.fa-stepper [data-step="review"].current');
  await raj.waitForSelector('.fa-wz-bar[data-status="ready"]');
  assert.match(await raj.textContent('.fa-wz-title'), /Active/);
  await raj.click('[data-diagram="edit"] [data-step-id="damage"]');
  await raj.fill('[data-editing="damage"] [data-path="name"]', 'Damage estimate');
  await raj.waitForSelector('.fa-wz-bar [data-action="publish"]:text("Publish changes")');
  await raj.waitForTimeout(1500);
  assert.match(await raj.textContent('.fa-wz-saved'), /changes not published/, 'a live automation isn\'t autosaved');
  assert.equal((await (await fetch(`${env.GATEWAY_PUBLIC_URL}/adobe/forms/af/admin/automations/${automationId}`, { headers: { authorization: `Bearer ${env.ADMIN_DEV_TOKEN}` } })).json()).definition.steps.find((st) => st.id === 'damage').name, 'Damage assessment');
  await raj.click('.fa-canvas-tools [aria-label="Undo"]');
  await raj.waitForSelector('.fa-wz-bar [data-action="continue"]');
  log('Act 1: editing the live automation says "Publish changes" and saves nothing until then; undo returns to the published workflow');
  return { raj, automationId };
}

async function actTwoAndThree(browser, env, errors) {
  const web = `http://localhost:${env.DEMO_WEB_PORT}`;
  const maya = await browser.newPage({ viewport: { width: 480, height: 1000 } });
  trackErrors(maya, 'claim page', errors);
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
  const submittedAt = Date.now() - 1000;
  await capture(maya, '2-claim-form');
  await maya.click('#submit');
  await maya.waitForSelector('.workflow-status[data-status="IN_REVIEW"]', { timeout: 20000 });
  const states = await maya.$$eval('.workflow-status-step', (steps) => steps.map((s) => s.dataset.state));
  assert.deepEqual(states, ['done', 'done', 'current', 'pending']);
  assert.equal(await maya.textContent('[data-step="processing"] .workflow-status-label'), 'Automated review');
  await capture(maya, '2-claim-in-review');
  log('Act 2: Maya submitted the claim; her tracker shows "In review"');

  const { slack } = await (await fetch(`${env.MOCKS_URL}/api/messages`)).json();
  const message = slack.find((m) => Date.parse(m.at) >= submittedAt && !m.test);
  assert.match(message.text, /needs review\*: \$3,400, low risk/);
  const inbox = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await inbox.goto(env.MOCKS_URL);
  await capture(inbox, '3-slack');

  const ana = await browser.newPage({ viewport: { width: 900, height: 1400 } });
  trackErrors(ana, 'review page', errors);
  await ana.goto(message.link);
  await ana.waitForSelector('form[data-submit-type="workflow"]:not(.loading)');
  await ana.waitForFunction(() => document.querySelector('#assessmentEstimate')?.value === '3400');
  assert.match(await ana.inputValue('#assessmentSource'), new RegExp(`^AI: ${SCRIPTED_MODEL}`));
  assert.match(await ana.inputValue('#fraudSummary'), /^low_risk \(confidence 0\.91\)/);
  assert.equal((await ana.inputValue('#photoLinks')).split('\n').length, 2);
  await ana.check('#decision input[value="approve"]');
  await ana.fill('#approvedAmount', '3150');
  await ana.fill('#adjusterNotes', 'Body shop quote verified.');
  await capture(ana, '3-review-form');
  await ana.click('#submit');
  await ana.waitForSelector('.workflow-status[data-status="COMPLETED"]', { timeout: 20000 });
  assert.equal(await ana.textContent('[data-step="completed"] .workflow-status-label'), 'Decision recorded');
  log('Act 3: Ana opened the prefilled review form from Slack (assessment labeled with the model that made it) and approved');

  await maya.waitForSelector('.workflow-status[data-status="COMPLETED"]', { timeout: 20000 });
  assert.match(await maya.textContent('.workflow-status-message'), /We'll pay \$2,650/);
  assert.equal(await maya.textContent('[data-step="completed"] .workflow-status-label'), 'Approved');
  await capture(maya, '3-claim-approved');
  await inbox.reload();
  assert.match(await inbox.textContent('#email'), /approved/);
  assert.match(await inbox.textContent('#salesforce'), /Auto claim #\d+: Maya Lopez/);
  assert.match(await inbox.textContent('#policy-admin'), /POST \/v1\/claims\/sub_\w+\/notes.*approve/s);
  await capture(inbox, '3-email-and-salesforce');
  log('Act 3: Maya\'s tracker shows "Approved"; approval email and Salesforce case created');

  const reused = await browser.newPage();
  await reused.goto(message.link);
  await reused.waitForSelector('form[data-workflow-state="unavailable"]');
  assert.match(await reused.textContent('.error-message'), /expired or has already been used/);
  await reused.goto(`${web}/hackathon/demo/review.html`);
  await reused.waitForSelector('form[data-workflow-state="unavailable"]');
  assert.match(await reused.textContent('.error-message'), /only be opened from a review link/);
  log('used and missing review links are explained');
}

async function importFromCurl(raj, env) {
  await raj.click('a[href="#connections"]');
  // Add connection → Import from cURL
  await raj.click('[data-action="add-connection"]');
  await raj.click('.fa-modal [data-choice="curl"]');
  const form = '[data-panel="curl-connector"]';
  const mode = (key) => raj.getAttribute(`${form} [data-panel="request-values"] tr[data-key="${key}"]`, 'data-mode');
  // Resend's own sample, exactly as its docs write it (bash $'…' quoting): read, not sent
  await raj.fill(`${form} textarea`, RESEND_DOCS);
  await raj.click(`${form} button:text-is("Read command")`);
  await raj.waitForSelector(`${form} [data-panel="request-values"]`);
  assert.equal(await raj.inputValue('[data-field="base-url"]'), 'https://api.resend.com');
  assert.deepEqual(await raj.$$eval(`${form} [data-panel="request-values"] tbody tr`, (rows) => rows.map((r) => [r.dataset.key, r.dataset.mode, r.children[1].textContent])), [
    ['from', 'fixed', 'Acme <onboarding@resend.dev>'], ['to[0]', 'param', 'delivered@resend.dev'], ['subject', 'param', 'hello world'], ['html', 'param', '<p>it works!</p>'],
  ]);
  assert.doesNotMatch(await raj.textContent(form), /neither JSON nor form fields/);
  assert.equal(await raj.textContent(`${form} [data-hint="map-in-automation"]`), 'You\'ll map these to form fields in each automation that uses this action.');
  await capture(raj, '5-curl-resend');
  await raj.click(`${form} button:text-is("Start again")`);
  log('Connections: Resend\'s own sample ($\'…\' quoting) is read; to, subject and html are filled in per automation, from stays fixed');

  // Mailtrap's sandbox sample, pointed at the local Mailtrap-style mock
  await raj.fill(`${form} textarea`, `curl -X POST ${env.MOCKS_URL}/api/send/12345 -H 'Authorization: Bearer ${env.MOCK_EMAIL_API_KEY}' `
    + '-H \'Content-Type: application/json\' --data-raw \'{"from":{"email":"hello@example.com","name":"Mailtrap Test"},'
    + '"to":[{"email":"to@example.com"}],"subject":"You are awesome!","text":"Congrats"}\'');
  await raj.click(`${form} button:text-is("Read command")`);
  await raj.waitForSelector('[data-panel="credential-found"] [data-field="store-credential"]');
  assert.equal(await raj.inputValue('[data-field="base-url"]'), `${env.MOCKS_URL}/api`);
  assert.equal(await raj.inputValue(`${form} [data-field="path"]`), '/send/12345');
  assert.match(await raj.textContent('[data-panel="credential-found"]'), /Bearer token.*••••/s);
  assert.equal(await raj.isChecked('[data-field="store-credential"]'), false, 'storing the credential needs consent');
  await raj.fill('[data-field="connector-name"]', 'Mailtrap (mock)');
  assert.deepEqual(await Promise.all(['from.email', 'from.name', 'to[0].email', 'subject', 'text', 'path /send/…'].map(mode)), ['fixed', 'fixed', 'param', 'param', 'param', 'fixed']);
  // either way: keep the text fixed, then fill it in again
  await raj.click(`${form} tr[data-key="text"] [data-choice="fixed"]`);
  await raj.waitForSelector(`${form} tr[data-key="text"][data-mode="fixed"]`);
  assert.equal(await raj.$$eval(`${form} [data-param="text"]`, (l) => l.length), 0, 'the parameter goes with it');
  await raj.click(`${form} tr[data-key="text"] [data-choice="param"]`);
  await raj.waitForSelector(`${form} tr[data-key="text"][data-mode="param"]`);
  await raj.waitForSelector(`${form} [data-param="text"]`);
  const preview = await raj.textContent('[data-panel="request-preview"]');
  assert.match(preview, /POST http:\/\/localhost:\d+\/api\/send\/12345/);
  ['"email": "{{toEmail}}"', '"subject": "{{subject}}"', '"text": "{{text}}"'].forEach((part) => assert.ok(preview.includes(part), part));
  assert.doesNotMatch(preview, /Bearer/);
  await raj.check('[data-field="store-credential"]');
  await capture(raj, '5-curl-import');
  await raj.click(`${form} button:text-is("Create connector and action")`);
  await raj.waitForSelector('.fa-drawer[data-type="rest"] [data-panel="rest-test"]');
  assert.equal(await raj.inputValue('[data-panel="rest-test"] [data-param="toEmail"]'), 'to@example.com');
  await raj.fill('[data-panel="rest-test"] [data-param="subject"]', 'Claim received');
  await raj.click('[data-panel="rest-test"] >> text=Send test request');
  await raj.waitForSelector('[data-panel="rest-test"] .fa-http');
  const exchange = await raj.textContent('[data-panel="rest-test"] .fa-http');
  assert.match(exchange, /HTTP 200.*POST http:\/\/localhost:\d+\/api\/send\/12345.*authorization: Bearer ••••\n.*to@example.com/si);
  const { email } = await (await fetch(`${env.MOCKS_URL}/api/messages`)).json();
  assert.equal(email[0].to, 'to@example.com');
  assert.equal(email[0].subject, 'Claim received');
  await assertNoSecrets(raj, env);
  await capture(raj, '5-curl-test');
  log('Connections: a Mailtrap-style cURL became a connector and its action; to/subject/text filled in per automation (switchable); token stored with consent; test sent');
}

async function deleteAutomations(raj, env, liveId) {
  const admin = async (path, init = {}) => (await fetch(`${env.GATEWAY_PUBLIC_URL}/adobe/forms/af/admin/${path}`, {
    ...init, headers: { authorization: `Bearer ${env.ADMIN_DEV_TOKEN}`, 'content-type': 'application/json' },
  })).json();
  const { form, definition } = await admin(`automations/${liveId}`);
  const draft = await admin('automations', { method: 'POST', body: JSON.stringify({ name: 'Throwaway draft', form, definition }) });
  const list = async () => {
    await raj.click('a[href="#runs"]');
    await raj.click('a[href="#automations"]');
    await raj.waitForSelector('[data-table="automations"]');
  };
  const row = (id) => `[data-table="automations"] tr[data-automation="${id}"]`;
  // the connector drawer from the cURL import is still open
  await raj.keyboard.press('Escape');
  await raj.waitForSelector('.fa-drawer', { state: 'detached' });
  const toast = async (pattern) => {
    await raj.waitForFunction((source) => [...document.querySelectorAll('.fa-toast')].some((t) => new RegExp(source).test(t.textContent)), pattern.source);
  };
  await list();

  // an active automation can't be deleted: its form submits to it
  await raj.click(`${row(liveId)} [data-row-menu]`);
  assert.ok(await raj.isDisabled(`${row(liveId)} [data-menu="Delete"]`));
  assert.equal(await raj.textContent(`${row(liveId)} .fa-menu-hint`), 'Pause it first');
  await capture(raj, '6-delete-active');
  await raj.keyboard.press('Escape');

  // a throwaway draft: the claim form points at the live automation, so it's left alone
  await raj.click(`${row(draft.id)} [data-row-menu]`);
  await raj.click(`${row(draft.id)} [data-menu="Delete"]`);
  await raj.waitForSelector('[data-panel="delete"]');
  assert.equal(await raj.textContent('.fa-modal-confirm h2'), 'Delete “Throwaway draft”?');
  const lines = await raj.$$eval('[data-panel="delete"] [data-line]', (l) => l.map((x) => x.textContent));
  assert.match(lines[0], /\/hackathon\/demo\/forms\/claim\.json\): if it still submits to this automation, that's cleared/);
  assert.equal(lines[1], 'It has no runs.');
  await capture(raj, '6-delete-confirm');
  await raj.click('[data-confirm="delete"]');
  await raj.waitForSelector(row(draft.id), { state: 'detached' });
  await toast(new RegExp(`Deleted “Throwaway draft”\\. /hackathon/demo/forms/claim\\.json submits to another automation \\(${liveId}\\): left as it is\\.`));
  log('Automations: Delete is disabled while active ("Pause it first"); a draft was deleted after a confirmation naming its form and runs; the form, bound elsewhere, was left alone');

  // the live one, paused: deleted, its form cleared; its runs stay under its name
  await admin(`automations/${liveId}/deactivate`, { method: 'POST' });
  await list();
  await raj.click(`${row(liveId)} [data-row-menu]`);
  await raj.click(`${row(liveId)} [data-menu="Delete"]`);
  await raj.waitForSelector('[data-panel="delete"]');
  assert.match(await raj.textContent('[data-panel="delete"] [data-line="runs"]'), /^Its 1 run and 1 test run stay in Runs on this gateway, under its name\.$/);
  await raj.click('[data-confirm="delete"]');
  await raj.waitForSelector(row(liveId), { state: 'detached' });
  await toast(/no longer points at it \(local dev server\)/);
  await raj.click('a[href="#runs"]');
  await raj.waitForSelector('[data-table="runs"] tbody tr .fa-badge:text-is("deleted")');
  assert.ok(await raj.$$eval('[data-table="runs"] tbody tr', (rows) => rows.filter((r) => /deleted/.test(r.textContent)).every((r) => !r.querySelector('a[href^="#automations/"]'))));
  await capture(raj, '6-runs-deleted');
  log('Automations: the paused automation was deleted and its form cleared; Runs still shows its runs under its name, marked deleted');
}

async function checkRuns(raj) {
  // the list counts finished runs by outcome; the rate is about runs, not outcomes
  await raj.click('a[href="#automations"]');
  await raj.waitForSelector('[data-table="automations"] [data-runs]');
  assert.deepEqual(await raj.$$eval('[data-table="automations"] [data-runs]', (l) => l.map((c) => c.textContent)), ['1 finished · 1 approved (100% succeeded)']);
  log('Automations: the list says "1 finished · 1 approved (100% succeeded)"');
  await raj.click('a[href="#runs"]');
  await raj.waitForSelector('[data-table="runs"]');
  await raj.click('[data-table="runs"] tbody tr:has-text("submission"):not(:has-text("test")) a');
  await raj.waitForSelector('.fa-run-view [data-step-id="review"][data-state="done"]');
  const states = await raj.$$eval('.fa-run-view [data-step-id]', (nodes) => Object.fromEntries(nodes.map((n) => [n.dataset.stepId, n.dataset.state])));
  ['start', 'damage', 'policy', 'acme_fraud_check', 'route', 'review', 'approve_review', 'email_approved', 'case', 'acme_policy_admin', 'hubspot'].forEach((id) => assert.equal(states[id], 'done', id));
  const agents = await raj.$$eval('.fa-run-view [data-step-type="agent"]', (nodes) => nodes.map((n) => [n.dataset.stepId, n.dataset.state]));
  assert.equal(agents.length, 2);
  agents.forEach(([id, state]) => assert.equal(state, 'done', id));
  ['approve_auto', 'email_auto', 'reject_review', 'more_info'].forEach((id) => assert.equal(states[id], 'skipped', id));
  assert.match(await raj.getAttribute('.fa-run-view .fa-edge-label[data-owner="route"][data-branch="else"]', 'class'), /fa-edge-label-taken/);
  assert.equal(await raj.$$eval('.fa-run-view .fa-edge-taken', (l) => l.length) > 10, true, 'the path taken is highlighted');
  await raj.click('.fa-run-view [data-step-id="damage"]');
  const detail = await raj.textContent('[data-detail="damage"]');
  assert.match(detail, new RegExp(`AI: ${SCRIPTED_MODEL}`));
  assert.match(detail, /Duration/);
  assert.match(detail, /Inputs.*Outputs/s);
  await raj.click('.fa-run-view [data-step-id="route"]');
  assert.match(await raj.textContent('[data-detail="route"]'), /Needs adjuster.*estimate \$3,400 is \$2,000 or more/s);
  await capture(raj, '4-run-diagram');
  await raj.click('.fa-run-view [data-step-id="acme_fraud_check"]');
  await raj.waitForSelector('[data-agent-trace="acme_fraud_check"] .fa-call');
  assert.deepEqual(await raj.$$eval('[data-agent-trace="acme_fraud_check"] .fa-call', (l) => l.map((c) => [c.dataset.connection, c.dataset.tool])), [
    ['acme-fraud-check', 'check_claim_fraud'], ['acme-fraud-check', 'get_claim_history'],
  ]);
  const trace = await raj.textContent('[data-agent-trace="acme_fraud_check"]');
  assert.match(trace, new RegExp(`AI: ${SCRIPTED_MODEL}.*Acme Fraud Check.*check_claim_fraud.*low_risk.*low risk.*91%`, 's'));
  await raj.click('[data-agent-trace="acme_fraud_check"] .fa-call >> nth=0 >> summary:has-text("Result")');
  await capture(raj, '4-agent-trace');
  await raj.click('.fa-run-view [data-step-id="acme_policy_admin"]');
  await raj.waitForSelector('[data-detail="acme_policy_admin"] .fa-http');
  assert.match(await raj.textContent('[data-detail="acme_policy_admin"] .fa-http'), /HTTP 201.*POST .*\/claims\/sub_\w+\/notes.*x-api-key: ••••.*approve.*Output/s);
  assert.match(await raj.textContent('.fa-audit'), /REST action.*Acme Policy Admin › create_note.*POST → 201/s);
  await capture(raj, '4-rest-call');
  assert.match(await raj.textContent('.fa-audit'), /MCP tool.*Acme Fraud Check › check_claim_fraud/s);
  log('Runs: the agent step shows its tool calls (connection, tool, arguments, result, duration) and its result');
  const timeline = await raj.textContent('.fa-timeline');
  assert.match(timeline, /Adjuster review: decision received/);
  log('Runs: the run diagram shows each step\'s state, the path taken and step inputs, outputs and duration');
}

const dataDir = mkdtempSync(join(tmpdir(), 'forms-workflow-browser-'));
const env = testEnvironment(dataDir);
const llm = startTestLlm(env);
const children = startServices({ env, quiet: !process.argv.includes('--verbose') });
const browser = await chromium.launch({ headless: !process.argv.includes('--headed') });
const errors = [];
try {
  await waitForServices(env);
  const { raj, automationId } = await actOne(browser, env, errors);
  await actTwoAndThree(browser, env, errors);
  await checkRuns(raj);
  await importFromCurl(raj, env);
  await deleteAutomations(raj, env, automationId);
  assert.deepEqual(errors, []);
  console.log('Browser smoke test passed.'); // eslint-disable-line no-console
} catch (e) {
  console.error('Browser smoke test failed:', e); // eslint-disable-line no-console
  process.exitCode = 1;
  // with --screenshots: every open page as it was when the test failed
  const pages = browser.contexts().flatMap((c) => c.pages());
  await Promise.all(pages.map((p, i) => capture(p, `failed-${i}`).catch(() => {})));
} finally {
  await browser.close();
  stopServices(children);
  llm.close();
  rmSync(dataDir, { recursive: true, force: true });
}
