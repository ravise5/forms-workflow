/*
 * Browser smoke test of the Form Automations app inside Experience Workspace, against local
 * stand-ins for da.live, the DA admin API, admin.hlx.page and IMS (scripts/fake-da.js). The app
 * is served on EW_APP_PORT, as `?ref=local` loads it, and framed from another origin.
 *   1. `npm run da:seed`'s seed() creates the claim and review forms as DA documents and previews them.
 *   2. The app loads in the frame: SDK context and IMS token, the gateway accepts the token
 *      (client darkalley, profile from IMS, adobe.com), the header shows the site.
 *   3. The wizard lists the DA forms; activating an automation writes its id into the claim
 *      document's form block and previews the page; the gateway accepts the DA form's submissions;
 *      the form block renders the document as aem.page delivers it.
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
import { DEMO_PROMPT } from '../gateway/generator/demo.js';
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
    org: ORG, site: SITE, token: RAJ, ref: 'agentic-forms', gateway: `${gatewayApi}/`, daAdmin: fake, aemAdmin: fake, sheet: true,
  });
  assert.deepEqual(results.map((r) => [r.path, r.created, r.previewed]), [
    ['/forms/claim', true, true], ['/forms/review', true, true],
    ['/forms/claim-sheet.json', true, true], ['/forms/claim-sheet-page', true, true],
  ]);
  assert.equal(results[0].url, `https://agentic-forms--${SITE}--${ORG}.aem.page/forms/claim`);
  const claim = da.documents.get(`/${ORG}/${SITE}/forms/claim.html`);
  assert.match(claim.text, /<div class="form"><div><div><pre><code>\{"id":/);
  assert.match(claim.text, new RegExp(`<p>workflow-gateway</p></div><div><p>${gatewayApi}/</p>`));
  assert.equal(claim.type, 'text/html');
  const again = await seed({
    org: ORG, site: SITE, token: RAJ, gateway: `${gatewayApi}/`, daAdmin: fake, aemAdmin: fake, sheet: true,
  });
  assert.equal(again.some((r) => r.created), false, 'existing documents are kept');
  // a sheet in the same folder is not a form
  da.documents.set(`/${ORG}/${SITE}/forms/placeholders.json`, {
    text: JSON.stringify({
      ':type': 'sheet', total: 1, offset: 0, limit: 1, data: [{ Key: 'a', Text: 'b' }],
    }),
    type: 'application/json',
    lastModified: Date.now(),
  });
  log('da:seed created /forms/claim and /forms/review as DA documents (form block with the form JSON, workflow-gateway metadata), the claim form as a DA sheet with its page, and previewed them');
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

async function activate(frame, da) {
  await frame.locator('text=New automation').click();
  await frame.locator('[data-form="/forms/claim.html"]').waitFor();
  assert.match(await frame.locator('.fa-lead').first().textContent(), new RegExp(`DA: ${ORG}/${SITE}/forms`));
  assert.equal(await frame.locator('[data-form="/forms/review.html"] .fa-badge').textContent(), 'Review form');
  assert.equal(await frame.locator('[data-form="/forms/placeholders.json"]').count(), 0, 'DA sheets that aren\'t forms are not listed');
  assert.equal(await frame.locator('[data-form="/forms/claim-sheet.json"] .fa-badge').textContent(), 'Sheet');
  assert.match(await frame.locator('[data-form="/forms/claim-sheet.json"]').textContent(), /Full name.*Photos of the damage.*workflow \(auto_claims_fnol\)/s);
  await frame.locator('[data-form="/forms/claim.html"] .fa-button-primary').click();
  await frame.locator('.fa-prompt-input').fill(DEMO_PROMPT);
  await frame.locator('.fa-wizard-body select >> nth=0').selectOption('template');
  await frame.locator('text=Generate workflow').click();
  await frame.locator('[data-generated-by="template"]').waitFor();
  await frame.locator('.fa-validation[data-valid="true"]').waitFor();
  await frame.locator('text=Save draft and continue').click();
  await frame.locator('[data-list="requirements"]').waitFor();
  await frame.locator('text=Continue to test').click();
  await frame.locator('text=Skip to activate').click();
  await frame.locator('.fa-wizard-body .fa-button-primary').click();
  await frame.locator('[data-state="activated"]').waitFor();
  assert.match(await frame.locator('[data-state="activated"]').textContent(), /Saved in DA and previewed/);
  assert.equal(await frame.locator('[data-state="activated"] a:text-is("Open the form")').getAttribute('href'), `https://agentic-forms--${SITE}--${ORG}.aem.page/forms/claim`);
  const automationId = (await frame.locator('[data-state="activated"] a[href^="#automations/"]').getAttribute('href')).split('/')[1];
  const claim = da.documents.get(`/${ORG}/${SITE}/forms/claim.html`).text;
  assert.match(claim, new RegExp(`"automationId":"${automationId}"`));
  assert.match(claim, /<p>workflow-gateway<\/p>/, 'the rest of the document is kept');
  assert.deepEqual(da.previews.at(-1), { path: `/${ORG}/${SITE}/main/forms/claim`, contentSource: true });
  log(`activated: the DA claim document now submits to ${automationId}, and the page was previewed`);

  const response = await fetch(`${gatewayApi}/submit/${btoa('/forms/claim')}?automationId=${automationId}`, {
    method: 'POST', headers: { origin: `https://agentic-forms--${SITE}--${ORG}.aem.page` }, body: submission({ incidentDate: today(), ...MAYA }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(response.headers.get('access-control-allow-origin'), `https://agentic-forms--${SITE}--${ORG}.aem.page`);
  log('the gateway accepts the claim submitted from the DA page /forms/claim on aem.page (CORS allowed)');
}

/** The same for the DA sheet form: Activate writes its submit-action-workflow tab. */
async function activateSheet(frame, da) {
  await frame.locator('text=New automation').click();
  await frame.locator('[data-form="/forms/claim-sheet.json"] .fa-button-primary').click();
  await frame.locator('.fa-prompt-input').fill(DEMO_PROMPT);
  await frame.locator('.fa-wizard-body select >> nth=0').selectOption('template');
  await frame.locator('text=Generate workflow').click();
  await frame.locator('[data-generated-by="template"]').waitFor();
  await frame.locator('.fa-validation[data-valid="true"]').waitFor();
  await frame.locator('text=Save draft and continue').click();
  await frame.locator('[data-list="requirements"]').waitFor();
  await frame.locator('text=Continue to test').click();
  await frame.locator('text=Skip to activate').click();
  await frame.locator('.fa-wizard-body .fa-button-primary').click();
  await frame.locator('[data-state="activated"]').waitFor();
  assert.equal(await frame.locator('[data-state="activated"] a:text-is("Open the form")').getAttribute('href'), `https://agentic-forms--${SITE}--${ORG}.aem.page/forms/claim-sheet-page`);
  const automationId = (await frame.locator('[data-state="activated"] a[href^="#automations/"]').getAttribute('href')).split('/')[1];
  const workbook = JSON.parse(da.documents.get(`/${ORG}/${SITE}/forms/claim-sheet.json`).text);
  assert.deepEqual(workbook['submit-action-workflow'].data, [{ Id: '1', AutomationId: automationId }]);
  assert.deepEqual(workbook[':names'], ['default', 'submit-action-workflow']);
  assert.equal(workbook.default.data.length, 7, 'the form tab is kept');
  assert.deepEqual(da.previews.at(-1), { path: `/${ORG}/${SITE}/main/forms/claim-sheet.json`, contentSource: true });
  log(`activated the DA sheet form: its submit-action-workflow tab names ${automationId}, and the sheet was previewed`);
}

/**
 * The page aem.page delivers for the DA document: the form block's cell with its <pre><code>, and
 * the metadata block as meta tags. Served by the dev server (a content override), it must render.
 */
async function renders(page, da) {
  const source = da.documents.get(`/${ORG}/${SITE}/forms/claim.html`).text;
  const block = /<div class="form">.*?<\/code><\/pre><\/div><\/div><\/div>/s.exec(source)[0];
  const delivered = `<!DOCTYPE html><html><head><title>Report a car claim</title>
<meta name="workflow-gateway" content="${gatewayApi}/">
<script src="/scripts/aem.js" type="module"></script><script src="/scripts/scripts.js" type="module"></script>
<link rel="stylesheet" href="/styles/styles.css"></head>
<body><header></header><main><div>${block}</div></main><footer></footer></body></html>`;
  const folder = join(dataDir, 'content', 'hackathon', 'demo', 'forms');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'da-claim.html'), delivered);
  await page.goto(`http://localhost:${env.DEMO_WEB_PORT}/hackathon/demo/forms/da-claim.html`);
  await page.waitForSelector('form[data-submit-type="workflow"] input[name="policyNumber"]');
  const action = await page.getAttribute('form', 'data-action');
  assert.ok(action.startsWith(`${gatewayApi}/submit/`), action);
  assert.match(action, /\?automationId=auto_\w+$/);
  log('the form block renders the DA document as aem.page delivers it, and submits to the workflow-gateway from its metadata');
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
  await activate(frame, da);
  // a fresh app: the wizard keeps the last automation's state until reloaded
  await activateSheet(await signedIn(page), da);
  await renders(await browser.newPage(), da);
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
