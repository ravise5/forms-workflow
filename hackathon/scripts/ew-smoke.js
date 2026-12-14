/*
 * Browser smoke test of the Form Automations app inside Experience Workspace, against local
 * stand-ins for da.live, the DA admin API, admin.hlx.page and IMS (scripts/fake-da.js). The app
 * is served on EW_APP_PORT, as `?ref=local` loads it, and framed from another origin.
 *   1. `npm run da:seed`'s seed() migrates the earlier sheet layout (published sheets, pages
 *      linking them) to documents with the form JSON inline, keeping the sheet's automation, and
 *      removes the sheets (unpublished, removed from preview, deleted in DA).
 *   2. The app loads in the frame: SDK context and IMS token, the gateway accepts the token
 *      (client darkalley, profile from IMS, adobe.com), the header shows the site.
 *   3. The wizard lists /forms/claim as a Document (and a sheet form, still supported);
 *      activating writes the automation into the inline JSON's fd:submit, or the sheet's
 *      submit-action-workflow tab; the gateway accepts the form's submissions; deleting the paused
 *      automation clears the document again; the form block renders the page as aem.page
 *      delivers it, switched with ?workflow-env=gateway.
 *   4. Unreachable gateway: the app asks for its URL. Rejected sign-in: the app shows the
 *      gateway's reasons, and the admin token can be used instead.
 * Usage: npm run smoke:ew [-- --headed]
 */
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// resolved from the repository root's devDependencies
// eslint-disable-next-line import/no-extraneous-dependencies
import { chromium } from '@playwright/test';
// eslint-disable-next-line import/no-relative-packages
import { WORKFLOW_CLOUD } from '../../blocks/form/constant.js';
import { DEMO_PROMPT } from '../gateway/generator/demo.js';
import {
  DA_FORMS, formSheet, linkPage, readDefinition, readFormLink, seed,
} from './da-seed.js';
import { startServices, stopServices, waitForServices } from './dev.js';
import { fakeImsToken, startFakeDa } from './fake-da.js';
import {
  MAYA, startTestLlm, submission, testEnvironment, today,
} from './smoke.js';

const log = (message) => console.log(`  ✔ ${message}`); // eslint-disable-line no-console
const ORG = 'ravise5';
const SITE = 'forms-workflow';
const RAJ = fakeImsToken('raj');
const OUTSIDER = fakeImsToken('outsider');
const USERS = {
  [RAJ]: { id: 'raj', email: 'raj@adobe.com', name: 'Raj Patel' },
  [OUTSIDER]: { id: 'outsider', email: 'sam@example.com', name: 'Sam Outsider' },
};

const dataDir = mkdtempSync(join(tmpdir(), 'forms-workflow-ew-'));
const base = testEnvironment(dataDir);
const fakePort = Number(base.SCRIPTED_LLM_PORT) + 1;
const fake = `http://localhost:${fakePort}`;
const env = {
  ...base,
  IMS_CLIENT_ID: 'darkalley',
  ADMIN_ALLOWED_EMAIL_DOMAINS: 'adobe.com',
  IMS_BASE_URL: fake,
  DA_SDK_URL: `${fake}/nx/utils/sdk.js`,
  DA_ADMIN_URL: fake,
  AEM_ADMIN_URL: fake,
  EW_PAGES_REF: 'agentic-forms',
  CORS_ALLOWED_ORIGINS: 'http://localhost:*,https://da.live,https://*.aem.page',
};
const gatewayApi = `http://localhost:${env.GATEWAY_PORT}/adobe/forms/af`;
const appUrl = (query = '') => `http://127.0.0.1:${fakePort}/app/${ORG}/${SITE}/tools/form-automations?ref=local${query}`;

async function seedForms(da) {
  const put = (path, text, type) => da.documents.set(`/${ORG}/${SITE}${path}`, { text, type, lastModified: Date.now() });
  const doc = (path) => da.documents.get(`/${ORG}/${SITE}${path}`)?.text;
  // the earlier layout: published sheets and pages linking them
  put('/forms/claim.json', JSON.stringify(formSheet(DA_FORMS[0])), 'application/json');
  put('/forms/review.json', JSON.stringify(formSheet(DA_FORMS[1])), 'application/json');
  put('/forms/claim.html', linkPage('/forms/claim.json'), 'text/html');
  put('/forms/review.html', linkPage('/forms/review.json'), 'text/html');
  put('/forms/claim-sheet.json', JSON.stringify(formSheet(DA_FORMS[0])), 'application/json');
  put('/forms/claim-sheet-page.html', linkPage('/forms/claim-sheet.json'), 'text/html');
  ['claim.json', 'review.json'].forEach((name) => da.published.push({ path: `/${ORG}/${SITE}/main/forms/${name}`, contentSource: true }));

  const { documents, removed } = await seed({
    org: ORG, site: SITE, token: RAJ, ref: 'agentic-forms', daAdmin: fake, aemAdmin: fake, force: true, removeSheets: true,
  });
  assert.deepEqual(documents.map((r) => [r.path, r.migrated, r.previewed, r.published, r.automationId]), [
    ['/forms/claim', true, true, true, 'auto_claims_fnol'], ['/forms/review', true, true, true, null],
  ]);
  assert.equal(documents[0].url, `https://agentic-forms--${SITE}--${ORG}.aem.page/forms/claim`);
  const claim = readDefinition(doc('/forms/claim.html'));
  assert.deepEqual(claim.properties['fd:submit'], { actionName: 'workflow', workflow: { automationId: 'auto_claims_fnol', statusLabels: { processing: 'Automated review', completed: 'Approved' } } });
  assert.equal(readFormLink(doc('/forms/claim.html')), null, 'no link to a sheet');
  assert.deepEqual(removed.map((r) => [r.path, r.unpublished, r.unpreviewed, r.deleted]), [
    ['/forms/claim.json', true, true, true], ['/forms/review.json', true, true, true],
    ['/forms/claim-sheet.json', true, true, true], ['/forms/claim-sheet-page', true, true, true],
  ]);
  assert.deepEqual([...da.documents.keys()].sort(), [`/${ORG}/${SITE}/forms/claim.html`, `/${ORG}/${SITE}/forms/review.html`]);
  assert.deepEqual(da.removed.filter((r) => r.path.includes('claim-sheet-page')).map((r) => r.kind), ['source', 'live', 'preview'], 'deleted in DA first');
  const again = await seed({
    org: ORG, site: SITE, token: RAJ, daAdmin: fake, aemAdmin: fake,
  });
  assert.equal(again.documents.some((r) => r.created || r.migrated), false, 'existing documents are kept');
  // a sheet in the same folder that isn't a form, and a sheet form (still supported)
  put('/forms/placeholders.json', JSON.stringify({
    ':type': 'sheet', total: 1, offset: 0, limit: 1, data: [{ Key: 'a', Text: 'b' }],
  }), 'application/json');
  put('/forms/legacy-sheet.json', JSON.stringify(formSheet({ ...DA_FORMS[0], title: 'Legacy claim (sheet)' })), 'application/json');
  log('da:seed migrated the sheet layout: /forms/claim and /forms/review hold the form JSON inline (fd:submit: auto_claims_fnol, from the sheet; review: resumeOnly), published like the sheets were; the four sheet paths were deleted in DA, then unpublished and removed from preview');
}

async function signedIn(page) {
  await page.goto(appUrl());
  const frame = page.frameLocator('iframe');
  await frame.locator('[data-table="automations"]').waitFor();
  assert.match(await frame.locator('.fa-header').textContent(), new RegExp(`Experience Workspace · ${ORG}/${SITE}.*Raj Patel`, 's'));
  assert.equal(new URL(page.frames()[1].url()).hash, '#automations', 'da.live\'s #/{org}/{site} hash is not taken as a route');
  log('the app loads in the frame with the SDK context; the gateway accepted the IMS token (darkalley, adobe.com); the header shows the site');
  return frame;
}

/** The wizard on a form: Describe, Generate, Review, Activate without testing; the automation id. */
async function generateAndActivate(frame, formPath) {
  await frame.locator('text=New automation').click();
  await frame.locator(`.fa-form-row[data-form="${formPath}"]`).click();
  await frame.locator('.fa-prompt-input').fill(DEMO_PROMPT);
  await frame.locator('[data-panel="options"] summary').click();
  await frame.locator('[data-generator="template"]').click();
  await frame.locator('.fa-wz-bar [data-primary]:has-text("Generate workflow")').click();
  await frame.locator('[data-generated-by="template"]').waitFor();
  await frame.locator('.fa-wz-bar[data-status="ready"]').waitFor();
  await frame.locator('[data-action="continue"]').click();
  await frame.locator('[data-panel="sample"]').waitFor();
  await frame.locator('[data-action="activate"]:has-text("Activate without testing")').click();
  await frame.locator('.fa-modal [data-panel="activate"]').waitFor();
  await frame.locator('.fa-modal [data-primary]').click();
  await frame.locator('[data-state="activated"]').waitFor();
  return (await frame.locator('[data-state="activated"] a[href^="#automations/"]').getAttribute('href')).split('/')[1];
}

async function activate(frame, da) {
  await frame.locator('text=New automation').click();
  const row = frame.locator('.fa-form-row[data-form="/forms/claim"]');
  await row.waitFor();
  assert.match(await frame.locator('.fa-wz-q .fa-muted').first().textContent(), new RegExp(`DA: ${ORG}/${SITE}/forms`));
  assert.equal(await row.locator('.fa-form-name').textContent(), 'Report a car claim');
  assert.equal(await row.locator('.fa-pill').textContent(), 'Document');
  await row.click();
  assert.match(await row.textContent(), /\/forms\/claim · \d+ fields.*Submits to .*today: activating this one replaces it\./s);
  assert.equal(await frame.locator('[data-form="/forms/review"]').count(), 0, 'a review form is not a trigger');
  await frame.locator('[data-panel="options"] summary').click();
  assert.match(await frame.locator('[data-panel="options"] select').textContent(), /\/forms\/review/, 'reviewers decide in the review form');
  assert.equal(await frame.locator('.fa-form-row[data-form="/forms/legacy-sheet.json"] .fa-pill').textContent(), 'Sheet', 'sheet forms are still listed');
  assert.equal(await frame.locator('[data-form="/forms/placeholders.json"]').count(), 0, 'DA sheets that aren\'t forms are not listed');
  await frame.locator('a[href="#automations"]').first().click();

  const automationId = await generateAndActivate(frame, '/forms/claim');
  assert.match(await frame.locator('[data-state="activated"]').textContent(), /Saved in DA and previewed/);
  assert.equal(await frame.locator('[data-state="activated"] a:has-text("Open the form")').getAttribute('href'), `https://agentic-forms--${SITE}--${ORG}.aem.page/forms/claim`);
  const { text } = da.documents.get(`/${ORG}/${SITE}/forms/claim.html`);
  assert.deepEqual(readDefinition(text).properties['fd:submit'], { actionName: 'workflow', workflow: { automationId, statusLabels: { processing: 'Automated review', completed: 'Approved' } } }, 'Activate keeps the status labels');
  assert.match(text, /<pre><code>\{\n {2}"adaptiveform"/, 'the JSON stays indented');
  assert.deepEqual(da.previews.at(-1), { path: `/${ORG}/${SITE}/main/forms/claim`, contentSource: true });
  log(`activated: /forms/claim's inline fd:submit names ${automationId}; the page was previewed`);

  const response = await fetch(`${gatewayApi}/submit/${btoa('/forms/claim')}?automationId=${automationId}`, {
    method: 'POST', headers: { origin: `https://agentic-forms--${SITE}--${ORG}.aem.page` }, body: submission({ incidentDate: today(), ...MAYA }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(response.headers.get('access-control-allow-origin'), `https://agentic-forms--${SITE}--${ORG}.aem.page`);
  log('the gateway accepts the claim form\'s submissions from aem.page (CORS allowed)');
  return automationId;
}

/** The sheet layout, still supported: Activate writes the sheet's submit-action-workflow tab. */
async function activateSheet(frame, da) {
  const automationId = await generateAndActivate(frame, '/forms/legacy-sheet.json');
  assert.match(await frame.locator('[data-state="activated"]').textContent(), /previewed and published/);
  const workbook = JSON.parse(da.documents.get(`/${ORG}/${SITE}/forms/legacy-sheet.json`).text);
  assert.deepEqual(workbook['submit-action-workflow'].data, [{ Id: '1', AutomationId: automationId }]);
  assert.deepEqual(da.published.at(-1), { path: `/${ORG}/${SITE}/main/forms/legacy-sheet.json`, contentSource: true });
  log(`activated a DA sheet form (still supported): its submit-action-workflow tab names ${automationId}, previewed and published`);
}

/** Deleting the paused automation clears the inline fd:submit it set. */
async function deleteClears(frame, da, automationId) {
  const paused = await fetch(`${gatewayApi}/admin/automations/${automationId}/deactivate`, { method: 'POST', headers: { authorization: `Bearer ${RAJ}` } });
  assert.equal(paused.status, 200);
  await frame.locator('a[href="#runs"]').first().click();
  await frame.locator('a[href="#automations"]').first().click();
  const row = `[data-table="automations"] tr[data-automation="${automationId}"]`;
  await frame.locator(`${row} [data-row-menu]`).click();
  await frame.locator(`${row} [data-menu="Delete"]`).click();
  assert.match(await frame.locator('[data-panel="delete"] [data-line="form"]').textContent(), /^Report a car claim \(\/forms\/claim\)/);
  await frame.locator('[data-confirm="delete"]').click();
  await frame.locator(row).waitFor({ state: 'detached' });
  await frame.locator('.fa-toast:has-text("/forms/claim no longer points at it: saved in DA and previewed")').waitFor();
  assert.deepEqual(readDefinition(da.documents.get(`/${ORG}/${SITE}/forms/claim.html`).text).properties['fd:submit'], { actionName: 'workflow', workflow: { statusLabels: { processing: 'Automated review', completed: 'Approved' } } }, 'only the automation goes');
  log('deleting the paused automation cleared /forms/claim\'s inline automationId (saved in DA, previewed)');
}

/**
 * The claim page as aem.page delivers it (the form JSON inline in a form block, no metadata),
 * served by the dev server. This browser is switched to the laptop gateway with
 * ?workflow-env=gateway (on the test port), and stays switched.
 */
async function renders(page, da, automationId) {
  const folder = join(dataDir, 'content', 'hackathon', 'demo', 'forms');
  mkdirSync(folder, { recursive: true });
  const body = da.documents.get(`/${ORG}/${SITE}/forms/claim.html`).text;
  writeFileSync(join(folder, 'da-claim.html'), `<!DOCTYPE html><html><head><title>Report a car claim</title>
<script src="/scripts/aem.js" type="module"></script><script src="/scripts/scripts.js" type="module"></script>
<link rel="stylesheet" href="/styles/styles.css"></head>${body}</html>`);
  // the form's path is the page's (aem.page serves /forms/claim; the dev server needs .html)
  const pagePath = '/hackathon/demo/forms/da-claim.html';
  const url = `http://localhost:${env.DEMO_WEB_PORT}${pagePath}`;
  const expected = `${gatewayApi}/submit/${btoa(pagePath)}?automationId=${automationId}`;
  await page.goto(`${url}?workflow-env=gateway&gateway=${encodeURIComponent(`${gatewayApi}/`)}`);
  await page.waitForSelector('form[data-submit-type="workflow"][data-source="aem"] input[name="policyNumber"]');
  assert.equal(await page.getAttribute('form', 'data-action'), expected);
  assert.equal(await page.textContent('form h1'), 'Report a car claim');
  assert.match(await page.textContent('.workflow-env'), /Test mode/);
  await page.goto(url);
  await page.waitForSelector('form[data-submit-type="workflow"][data-workflow-env="gateway"]');
  assert.equal(await page.getAttribute('form', 'data-action'), expected, 'the browser stays switched');
  await page.goto(`${url}?workflow-env=prod`);
  await page.waitForSelector('form[data-submit-type="workflow"]');
  // the default: the project's cloud collector while WORKFLOW_CLOUD is set, else forms.adobe.com
  const collector = WORKFLOW_CLOUD.collector || 'https://forms.adobe.com/adobe/forms/af/';
  assert.equal(await page.getAttribute('form', 'data-action'), `${collector}submit/${btoa(pagePath)}`);
  log('the form block renders the page as aem.page delivers it (the form JSON inline, no metadata): the default endpoints (the cloud deployment), the laptop gateway after ?workflow-env=gateway, until ?workflow-env=prod');
}

async function unreachable(page) {
  await page.route('**/adobe/forms/af/admin/session', (route) => route.abort());
  await page.goto(appUrl());
  const frame = page.frameLocator('iframe');
  await frame.locator('[data-state="unreachable"]').waitFor();
  assert.match(await frame.locator('[data-state="unreachable"]').textContent(), /unreachable.*npm start.*Safari.*Chrome/s);
  await frame.locator('[data-field="gateway"]').fill('http://elsewhere.test/adobe/forms/af/');
  await frame.locator('text=Save and retry').click();
  assert.match(await frame.locator('[data-state="unreachable"] [role="alert"]').textContent(), /Enter a localhost URL/);
  // another URL for the same gateway than the dev server's meta tag: the saved one wins
  const typed = `http://127.0.0.1:${env.GATEWAY_PORT}/adobe/forms/af/`;
  await frame.locator('[data-field="gateway"]').fill(typed);
  await page.unroute('**/adobe/forms/af/admin/session');
  await frame.locator('text=Save and retry').click();
  await frame.locator('[data-table="automations"]').waitFor();
  assert.match(await frame.locator('.fa-header .fa-badge').first().getAttribute('title'), new RegExp(`Gateway: ${typed}admin/`));
  log('unreachable gateway: the app explains (npm start, Chrome, Safari) and uses the gateway URL entered (localhost, or https only)');
}

async function rejected(page, env2) {
  await page.goto(appUrl('&user=outsider'));
  const frame = page.frameLocator('iframe');
  await frame.locator('[data-state="rejected"]').waitFor();
  const text = await frame.locator('[data-state="rejected"]').textContent();
  assert.match(text, /not allowed to manage automations.*domain is example\.com; the gateway allows adobe\.com/s);
  assert.ok(!text.includes(OUTSIDER), 'the token is never shown');
  await frame.locator('summary:has-text("admin token")').click();
  await frame.locator('[data-state="rejected"] input[type="password"]').fill(env2.ADMIN_DEV_TOKEN);
  await frame.locator('[data-state="rejected"] button:text-is("Sign in")').click();
  await frame.locator('[data-table="automations"]').waitFor();
  assert.match(await frame.locator('.fa-header').textContent(), /Acme admin/);
  log('rejected sign-in: the app shows the gateway\'s reasons (never the token); the admin token works instead');
}

const llm = startTestLlm(env);
const da = await startFakeDa({ port: fakePort, appPort: Number(env.EW_APP_PORT), users: USERS });
const children = startServices({ env, quiet: !process.argv.includes('--verbose') });
const browser = await chromium.launch({ headless: !process.argv.includes('--headed') });
const errors = [];
try {
  await waitForServices(env);
  await seedForms(da);
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  const frame = await signedIn(page);
  const automationId = await activate(frame, da);
  // a fresh app: the wizard keeps the last automation's state until reloaded
  await activateSheet(await signedIn(page), da);
  await renders(await browser.newPage(), da, automationId);
  await deleteClears(await signedIn(page), da, automationId);
  await unreachable(await browser.newPage());
  await rejected(await browser.newPage(), env);
  assert.deepEqual(errors, []);
  console.log('Experience Workspace smoke test passed.'); // eslint-disable-line no-console
} catch (e) {
  console.error('Experience Workspace smoke test failed:', e); // eslint-disable-line no-console
  process.exitCode = 1;
} finally {
  await browser.close();
  stopServices(children);
  llm.close();
  da.server.close();
  rmSync(dataDir, { recursive: true, force: true });
}
