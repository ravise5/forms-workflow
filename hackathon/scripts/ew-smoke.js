/*
 * Browser smoke test of the Form Automations app inside Experience Workspace, against local
 * stand-ins for da.live, the DA admin API, admin.hlx.page and IMS (scripts/fake-da.js). The app
 * is served on EW_APP_PORT, as `?ref=local` loads it, and framed from another origin.
 *   1. `npm run da:seed`'s seed() creates the claim and review forms as DA sheets (previewed and
 *      published) and pages whose form block links them.
 *   2. The app loads in the frame: SDK context and IMS token, the gateway accepts the token
 *      (client darkalley, profile from IMS, adobe.com), the header shows the site.
 *   3. The wizard lists the DA forms (sheets, and an older document with the JSON inline);
 *      activating writes the claim sheet's submit-action-workflow tab and publishes it, or the
 *      inline JSON; the gateway accepts the sheet form's submissions; the form block renders the
 *      linking page as aem.page delivers it, switched with ?workflow-env=gateway.
 *   4. Unreachable gateway: the app asks for its URL. Rejected sign-in: the app shows the
 *      gateway's reasons, and the admin token can be used instead.
 * Usage: npm run smoke:ew [-- --headed]
 */
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// resolved from the repository root's devDependencies
// eslint-disable-next-line import/no-extraneous-dependencies
import { chromium } from '@playwright/test';
// eslint-disable-next-line import/no-relative-packages
import { formDocument } from '../../tools/form-automations/ew.js';
// eslint-disable-next-line import/no-relative-packages
import { WORKFLOW_CLOUD } from '../../blocks/form/constant.js';
import { DEMO_PROMPT } from '../gateway/generator/demo.js';
import { HACKATHON_DIR } from '../lib/node.js';
import { seed } from './da-seed.js';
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
  const results = await seed({
    org: ORG, site: SITE, token: RAJ, ref: 'agentic-forms', daAdmin: fake, aemAdmin: fake,
  });
  assert.deepEqual(results.map((r) => [r.path, r.created, r.previewed, r.published]), [
    ['/forms/claim.json', true, true, true], ['/forms/claim', true, true, undefined],
    ['/forms/review.json', true, true, true], ['/forms/review', true, true, undefined],
  ]);
  assert.equal(results[1].url, `https://agentic-forms--${SITE}--${ORG}.aem.page/forms/claim`);
  const page = da.documents.get(`/${ORG}/${SITE}/forms/claim.html`);
  assert.match(page.text, /<div class="form"><div><div><a href="\/forms\/claim.json">/);
  assert.doesNotMatch(page.text, /metadata|<code>/, 'the page only links the sheet');
  assert.deepEqual(JSON.parse(da.documents.get(`/${ORG}/${SITE}/forms/claim.json`).text)[':names'], ['default', 'submit-action-workflow', 'workflow-labels']);
  assert.deepEqual(da.published.map((p) => p.path), [`/${ORG}/${SITE}/main/forms/claim.json`, `/${ORG}/${SITE}/main/forms/review.json`]);
  const again = await seed({
    org: ORG, site: SITE, token: RAJ, daAdmin: fake, aemAdmin: fake,
  });
  assert.equal(again.some((r) => r.created), false, 'existing sheets and pages are kept');
  const put = (path, text, type) => da.documents.set(`/${ORG}/${SITE}${path}`, { text, type, lastModified: Date.now() });
  // a sheet in the same folder that isn't a form, and an older document with the form JSON inline
  put('/forms/placeholders.json', JSON.stringify({
    ':type': 'sheet', total: 1, offset: 0, limit: 1, data: [{ Key: 'a', Text: 'b' }],
  }), 'application/json');
  const legacy = JSON.parse(readFileSync(join(HACKATHON_DIR, 'demo', 'forms', 'claim.json'), 'utf8'));
  put('/forms/legacy-claim.html', formDocument({ ...legacy, title: 'Legacy claim (inline JSON)' }, { title: 'Legacy claim' }), 'text/html');
  log('da:seed created /forms/claim and /forms/review as DA sheets (published) and pages whose form block only links them, without metadata');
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
  const row = frame.locator('.fa-form-row[data-form="/forms/claim.json"]');
  await row.waitFor();
  assert.match(await frame.locator('.fa-wz-q .fa-muted').first().textContent(), new RegExp(`DA: ${ORG}/${SITE}/forms`));
  assert.equal(await row.locator('.fa-form-name').textContent(), 'Report a car claim');
  assert.equal(await row.locator('.fa-pill').textContent(), 'Sheet');
  await row.click();
  assert.match(await row.textContent(), /\/forms\/claim\.json · \d+ fields.*Submits to .*today: activating this one replaces it\./s);
  assert.equal(await frame.locator('[data-form="/forms/review.json"]').count(), 0, 'a review form is not a trigger');
  await frame.locator('[data-panel="options"] summary').click();
  assert.match(await frame.locator('[data-panel="options"] select').textContent(), /\/forms\/review\.json/, 'reviewers decide in the review form');
  assert.equal(await frame.locator('[data-form="/forms/claim.html"]').count(), 0, 'a page that links a sheet is not a form of its own');
  assert.equal(await frame.locator('.fa-form-row[data-form="/forms/legacy-claim.html"] .fa-pill').textContent(), 'Document', 'documents with the form JSON inline are still listed');
  assert.equal(await frame.locator('[data-form="/forms/placeholders.json"]').count(), 0, 'DA sheets that aren\'t forms are not listed');
  await frame.locator('a[href="#automations"]').first().click();

  const automationId = await generateAndActivate(frame, '/forms/claim.json');
  assert.match(await frame.locator('[data-state="activated"]').textContent(), /previewed and published/);
  assert.equal(await frame.locator('[data-state="activated"] a:has-text("Open the form")').getAttribute('href'), `https://agentic-forms--${SITE}--${ORG}.aem.page/forms/claim`);
  const workbook = JSON.parse(da.documents.get(`/${ORG}/${SITE}/forms/claim.json`).text);
  assert.deepEqual(workbook['submit-action-workflow'].data, [{ Id: '1', AutomationId: automationId }]);
  assert.deepEqual(workbook[':names'], ['default', 'submit-action-workflow', 'workflow-labels'], 'the other tabs are kept');
  assert.deepEqual(da.previews.at(-1), { path: `/${ORG}/${SITE}/main/forms/claim.json`, contentSource: true });
  assert.deepEqual(da.published.at(-1), { path: `/${ORG}/${SITE}/main/forms/claim.json`, contentSource: true });
  log(`activated: the DA claim sheet's submit-action-workflow tab names ${automationId}; the sheet was previewed and published`);

  const response = await fetch(`${gatewayApi}/submit/${btoa('/forms/claim.json')}?automationId=${automationId}`, {
    method: 'POST', headers: { origin: `https://agentic-forms--${SITE}--${ORG}.aem.page` }, body: submission({ incidentDate: today(), ...MAYA }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(response.headers.get('access-control-allow-origin'), `https://agentic-forms--${SITE}--${ORG}.aem.page`);
  log('the gateway accepts the claim sheet\'s submissions from aem.page (CORS allowed)');
  return automationId;
}

/** The older kind of DA form: Activate writes the automation into the inline JSON. */
async function activateLegacy(frame, da) {
  const automationId = await generateAndActivate(frame, '/forms/legacy-claim.html');
  assert.match(await frame.locator('[data-state="activated"]').textContent(), /Saved in DA and previewed/);
  const legacy = da.documents.get(`/${ORG}/${SITE}/forms/legacy-claim.html`).text;
  assert.match(legacy, new RegExp(`"automationId":"${automationId}"`));
  assert.deepEqual(da.previews.at(-1), { path: `/${ORG}/${SITE}/main/forms/legacy-claim`, contentSource: true });
  log(`activated a DA document with the form JSON inline: its fd:submit names ${automationId}`);
}

/**
 * The claim page as aem.page delivers it (a form block linking the sheet, no metadata), served
 * with the sheet by the dev server, which delivers its tabs like AEM. This browser is switched to
 * the laptop gateway with ?workflow-env=gateway (on the test port), and stays switched.
 */
async function renders(page, da, automationId) {
  const folder = join(dataDir, 'content', 'hackathon', 'demo', 'forms');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'da-claim.json'), da.documents.get(`/${ORG}/${SITE}/forms/claim.json`).text);
  const sheet = '/hackathon/demo/forms/da-claim.json';
  writeFileSync(join(folder, 'da-claim.html'), `<!DOCTYPE html><html><head><title>Report a car claim</title>
<script src="/scripts/aem.js" type="module"></script><script src="/scripts/scripts.js" type="module"></script>
<link rel="stylesheet" href="/styles/styles.css"></head>
<body><header></header><main><div><div class="form"><div><div><a href="${sheet}">${sheet}</a></div></div></div></div></main><footer></footer></body></html>`);
  const url = `http://localhost:${env.DEMO_WEB_PORT}/hackathon/demo/forms/da-claim.html`;
  const expected = `${gatewayApi}/submit/${btoa(sheet)}?automationId=${automationId}`;
  await page.goto(`${url}?workflow-env=gateway&gateway=${encodeURIComponent(`${gatewayApi}/`)}`);
  await page.waitForSelector('form[data-submit-type="workflow"][data-source="sheet"] input[name="policyNumber"]');
  assert.equal(await page.getAttribute('form', 'data-action'), expected);
  assert.match(await page.textContent('.workflow-env'), /Test mode/);
  await page.goto(url);
  await page.waitForSelector('form[data-submit-type="workflow"][data-workflow-env="gateway"]');
  assert.equal(await page.getAttribute('form', 'data-action'), expected, 'the browser stays switched');
  await page.goto(`${url}?workflow-env=prod`);
  await page.waitForSelector('form[data-submit-type="workflow"]');
  // the default: the project's cloud collector while WORKFLOW_CLOUD is set, else forms.adobe.com
  const collector = WORKFLOW_CLOUD.collector || 'https://forms.adobe.com/adobe/forms/af/';
  assert.equal(await page.getAttribute('form', 'data-action'), `${collector}submit/${btoa(sheet)}`);
  log('the form block renders the page as aem.page delivers it (a link to the sheet, no metadata): the default endpoints (the cloud deployment), the laptop gateway after ?workflow-env=gateway, until ?workflow-env=prod');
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
  await activateLegacy(await signedIn(page), da);
  await renders(await browser.newPage(), da, automationId);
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
