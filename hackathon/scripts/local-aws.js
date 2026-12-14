/*
 * npm run local:aws: the Forms Submission Service path for workflow forms, with the changed
 * services on this laptop and everything else in the Forms dev account (ap-south-1):
 *
 *   :3100  local edge, a stand-in for the Forms Fastly service with the workflow patch:
 *          /adobe/forms/af/submit/{base64 path} → the collector, CORS and Private Network Access
 *   :3106  the patched FSS collector (its dev server; FSS_COLLECTOR_DIR) → dev SNS, S3
 *   :3101  forms-workflow-service (its dev server), polled continuously like the SQS event
 *          source mapping → dev SQS, DynamoDB, S3, Secrets Manager, Bedrock
 *   :3103  forms-workflow-api (same code as the Lambda) on the dev DynamoDB, S3 and Secrets
 *          Manager: the Form Automations app, the status tracker and review-form prefill
 *   :3104  mock apps (Slack, Email, Salesforce, HubSpot, Acme Policy Admin, the inbox)
 *   :3105  Acme Fraud Check MCP server
 *   :3107  the app and site code (and :3000 for Experience Workspace ?ref=local, when free)
 *   :4873  Verdaccio, only while installing the FSS shared library with the workflow type
 *
 *   npm run local:aws                     start (Ctrl+C stops)
 *   npm run local:aws -- --seed           also seed the demo: connections (one secret each),
 *                                         the policy table and the claims automation, activated
 *   npm run local:aws -- --cleanup [--yes]  delete the site's items in the dev account
 *
 * AWS credentials: the default chain (KLAM in ~/.aws/credentials). Laptop → AWS calls only; AWS
 * can't call the laptop, so the workflow service polls the queue. No AWS resource is created,
 * except a Secrets Manager secret per connection added (in the app, or by --seed).
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAcmeFraudHandler } from '../agents/acme-fraud-check/handler.js';
import {
  createLogger, HACKATHON_DIR, loadEnv, serveHandler,
} from '../lib/node.js';
import { createMockApps } from '../mocks/apps.js';
import { seedDemo } from './seed.js';
import { createEdge, SUBMIT } from '../lib/fss-edge.js';

export { createEdge };

export const PORTS = {
  edge: 3100, consumer: 3101, api: 3103, mocks: 3104, fraud: 3105, collector: 3106, web: 3107, ewApp: 3000, verdaccio: 4873,
};
export const SHARED_LIB = '@aemformssubmission/aem-forms-submissionconfig-reader';
export const SHARED_LIB_VERSION = '1.7.0-workflow.2';
const SERVICE_DIR = join(HACKATHON_DIR, 'aws', 'forms-workflow-service');
const VERDACCIO = `http://127.0.0.1:${PORTS.verdaccio}`;
const DEMO_AUTOMATION = 'auto_claims_fnol';

/** The demo's claims workflow as an app automation for the DA claim form (seed). */
export function demoAutomation({ reviewFormUrl, now = new Date() }) {
  const definition = JSON.parse(readFileSync(join(HACKATHON_DIR, 'workflows', 'claims-triage.json'), 'utf8'));
  const setForm = (steps) => steps.forEach((step) => {
    if (step.type === 'human_review') Object.assign(step, { form: reviewFormUrl });
    [step.then, step.else, step.otherwise, ...Object.values(step.on || {})].filter(Array.isArray).forEach(setForm);
  });
  setForm(definition.steps);
  const form = JSON.parse(readFileSync(join(HACKATHON_DIR, 'demo', 'forms', 'claim.json'), 'utf8'));
  const fields = [];
  const visit = (node) => (node.items || []).forEach((item) => {
    if (item.name && !['button', 'plain-text', 'panel'].includes(item.fieldType)) {
      fields.push({ name: item.name, label: item.label?.value || item.name, fieldType: item.fieldType });
    }
    visit(item);
  });
  visit(form);
  const at = now.toISOString();
  return {
    id: DEMO_AUTOMATION,
    source: 'app',
    name: 'Report a car claim: triage, fraud check, adjuster review (pre-configured)',
    prompt: null,
    form: { path: '/forms/claim', title: 'Report a car claim', fields },
    // the DA claim form: the document /forms/claim with the form JSON inline (FSS names it so)
    forms: ['/forms/claim'],
    status: 'draft',
    enabled: false,
    definition,
    generatedBy: { type: 'manual', label: 'Pre-configured demo workflow' },
    generation: null,
    refinements: [],
    edited: false,
    version: 1,
    createdBy: 'npm run local:aws -- --seed',
    createdAt: at,
    updatedAt: at,
  };
}

function portFree(port) {
  return new Promise((done) => {
    const server = net.createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

async function waitFor(check, { timeoutMs = 60000, what }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`${what} did not start`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 300); });
  }
}

const answers = (url) => () => fetch(url).then(() => true);

function installedVersion(dir) {
  const file = join(dir, 'node_modules', ...SHARED_LIB.split('/'), 'package.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).version : null;
}

/** Only for installing: the shared library with the workflow type lives in a local Verdaccio. */
async function ensureSharedLibrary(dirs, log) {
  const missing = dirs.filter(({ dir }) => installedVersion(dir) !== SHARED_LIB_VERSION);
  if (!missing.length) return;
  let verdaccio = null;
  if (!await answers(`${VERDACCIO}/-/ping`)().catch(() => false)) {
    log(`starting Verdaccio on :${PORTS.verdaccio} to install ${SHARED_LIB}@${SHARED_LIB_VERSION}`);
    verdaccio = spawn('npx', ['--yes', 'verdaccio@6', '--config', 'aws/verdaccio/config.yaml'], { cwd: HACKATHON_DIR, stdio: 'ignore' });
    await waitFor(answers(`${VERDACCIO}/-/ping`), { what: 'Verdaccio', timeoutMs: 180000 });
  }
  try {
    const published = await fetch(`${VERDACCIO}/${SHARED_LIB.replace('/', '%2f')}`).then((r) => (r.ok ? r.json() : {}));
    if (!published.versions?.[SHARED_LIB_VERSION]) {
      throw new Error(`${SHARED_LIB}@${SHARED_LIB_VERSION} isn't in Verdaccio: publish it first (hackathon/README.md, "Local end-to-end with Verdaccio")`);
    }
    missing.forEach(({ dir, name, save }) => {
      const npmrc = join(dir, '.npmrc');
      if (!existsSync(npmrc)) writeFileSync(npmrc, `@aemformssubmission:registry=${VERDACCIO.replace('127.0.0.1', 'localhost')}/\n`);
      log(`installing ${SHARED_LIB}@${SHARED_LIB_VERSION} in ${name}`);
      execFileSync('npm', save ? ['install', '--no-audit', '--no-fund'] : ['install', '--no-audit', '--no-fund', '--no-save', `${SHARED_LIB}@${SHARED_LIB_VERSION}`], { cwd: dir, stdio: 'inherit' });
    });
  } finally {
    verdaccio?.kill();
  }
}

function startChild(name, argv, { cwd, env, quiet }) {
  const child = spawn(process.execPath, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const forward = (stream, out) => stream.on('data', (chunk) => {
    chunk.toString().split('\n').filter(Boolean).forEach((line) => {
      if (!quiet?.(line)) out.write(`[${name}] ${line}\n`);
    });
  });
  forward(child.stdout, process.stdout);
  forward(child.stderr, process.stderr);
  child.on('exit', (code) => {
    if (!child.stopping) process.stderr.write(`[${name}] exited (code ${code})\n`);
  });
  return child;
}

// only what the children need from this process: no hackathon/.env values (the service secret
// must win over the laptop demo's LLM settings)
const BASE_ENV = ['PATH', 'HOME', 'USER', 'TMPDIR', 'SHELL', 'LANG', 'AWS_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

function args(argv) {
  return {
    seed: argv.includes('--seed'), cleanup: argv.includes('--cleanup'), yes: argv.includes('--yes'),
  };
}

async function main() {
  const shell = Object.fromEntries(BASE_ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  loadEnv();
  const options = args(process.argv.slice(2));
  const log = createLogger('local:aws');
  const region = process.env.LOCAL_AWS_REGION || 'ap-south-1';
  const site = process.env.LOCAL_AWS_SITE || process.env.EW_SITE || 'ravise5/forms-workflow';
  const ref = process.env.LOCAL_AWS_PAGES_REF || 'agentic-forms';
  const [org, siteName] = site.split('/');
  const formHost = `${ref}--${siteName}--${org}.aem.page`;
  process.env.AWS_REGION = region;

  const collectorDir = process.env.FSS_COLLECTOR_DIR && resolve(HACKATHON_DIR, process.env.FSS_COLLECTOR_DIR);
  if (!options.cleanup && (!collectorDir || !existsSync(join(collectorDir, 'test', 'dev', 'server.mjs')))) {
    throw new Error('Set FSS_COLLECTOR_DIR in hackathon/.env to a checkout of aem-forms-collector (garageweek/2026-dec with the workflow attachments patch): see hackathon/README.md, "Test the full flow locally".');
  }
  if (!existsSync(join(HACKATHON_DIR, 'aws', 'forms-workflow-api', 'node_modules'))) {
    execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: join(HACKATHON_DIR, 'aws', 'forms-workflow-api'), stdio: 'inherit' });
  }

  // the API package resolves the AWS SDK and the runtime's AWS stores
  const local = await import(pathToFileURL(join(HACKATHON_DIR, 'aws', 'forms-workflow-api', 'scripts', 'local.js')).href);
  let settings;
  try {
    settings = await local.loadAwsSettings({ region });
  } catch (e) {
    throw new Error(`Can't read the service settings from Secrets Manager (${e.name || e.message}). Refresh your AWS credentials for the Forms dev account (KLAM, ~/.aws/credentials, region ${region}).`);
  }
  const bucket = process.env.ATTACHMENTS_BUCKET || `forms-workflow-attachments-${settings.account}-${region}`;
  const tools = local.createAwsTools({ AWS_REGION: region, ATTACHMENTS_BUCKET: bucket }, site);

  if (options.cleanup) {
    const counts = await tools.cleanup({ dryRun: !options.yes });
    log(`${options.yes ? 'deleted' : 'would delete (add --yes)'} for ${site}: ${Object.keys(counts).length ? JSON.stringify(counts) : 'nothing'}`);
    return;
  }

  // the deployed workflow service and this laptop's would take turns with the same queue's messages
  const queueArn = `arn:aws:sqs:${region}:${settings.account}:form-submission-workflow.fifo`;
  let consumers = [];
  try {
    consumers = await local.queueConsumers(queueArn, { region });
  } catch (e) {
    log(`couldn't check the queue's event source mappings (${e.name || e.message}): make sure the cloud workflow service's mapping is off`);
  }
  const on = consumers.filter((c) => !['Disabled', 'Disabling'].includes(c.state));
  if (on.length) {
    throw new Error(`The deployed workflow service consumes form-submission-workflow.fifo (event source mapping ${on.map((c) => `${c.uuid}: ${c.state}`).join(', ')}). `
      + 'Switch it off first: aws lambda update-event-source-mapping --region ap-south-1 --no-enabled --uuid <uuid>. See hackathon/README.md, "Switching between the cloud and local:aws".');
  }

  const needed = Object.entries(PORTS).filter(([name]) => !['ewApp', 'verdaccio'].includes(name));
  const free = await Promise.all(needed.map(([, port]) => portFree(port)));
  const busy = needed.filter((_, i) => !free[i]).map(([name, port]) => `${port} (${name})`);
  if (busy.length) throw new Error(`Ports in use: ${busy.join(', ')}. Is npm run local:aws already running?`);
  const ewApp = await portFree(PORTS.ewApp);

  await ensureSharedLibrary([
    { dir: collectorDir, name: 'the collector', save: false },
    { dir: SERVICE_DIR, name: 'forms-workflow-service', save: true },
  ], log);

  const children = [];
  const servers = [];
  const stop = () => {
    children.forEach((child) => { child.stopping = true; child.kill(); });
    servers.forEach((server) => server.close());
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // mock apps and Acme Fraud Check (in this process), with the laptop demo's mock credentials
  const { rows: policies, key } = JSON.parse(readFileSync(join(HACKATHON_DIR, 'demo', 'data', 'policies.json'), 'utf8'));
  servers.push(serveHandler(createMockApps({ env: process.env, log: createLogger('mocks'), policies }).handle, { port: PORTS.mocks, log }));
  servers.push(serveHandler(createAcmeFraudHandler({ apiKey: process.env.ACME_FRAUD_API_KEY, log: createLogger('acme-fraud') }), { port: PORTS.fraud, log }));

  const awsEnv = { ...shell, AWS_REGION: region };
  children.push(startChild('collector', ['test/dev/server.mjs'], {
    cwd: collectorDir,
    env: {
      ...awsEnv,
      NODE_ENV: 'development',
      HELIX_DEVELOPMENT_SERVER: 'true',
      WEBSERVER_PORT: String(PORTS.collector),
      AWS_FORMS_SNS_TOPIC: `arn:aws:sns:${region}:${settings.account}:form-submission.fifo`,
      FORMS_SOURCE_LOCATION_CACHE: 'forms-source-location-cache',
      ATTACHMENTS_BUCKET: bucket,
    },
    // the collector logs every request in detail; the readiness check isn't a submission
    quiet: (line) => /^\{"rawPath"|transactionCount=|hostname \[null\] with form path \[\]|^\s*$/.test(line),
  }));
  children.push(startChild('workflow-service', ['test/dev/server.mjs'], {
    cwd: SERVICE_DIR,
    env: {
      ...awsEnv,
      WEBSERVER_PORT: String(PORTS.consumer),
      // an ARN: the shared library's queue client takes anything else for a queue URL
      SQS_QUEUE_NAME: `arn:aws:sqs:${region}:${settings.account}:form-submission-workflow.fifo`,
      SQS_MESSAGE_COUNT_PER_INVOCATION: '1',
      ATTACHMENTS_BUCKET: bucket,
      WORKFLOW_SITE: site,
      WORKFLOW_ALLOW_LOCAL_TARGETS: 'true',
      SERVICE_SECRET_JSON: settings.serviceJson,
    },
    // the polling (every 10 s) logs its setup each time
    quiet: (line) => /queue is empty|Received 0 messages|local secrets not loaded|forms handler initialized|fetched queue url/.test(line),
  }));
  servers.push(serveHandler(createEdge({
    collector: `http://127.0.0.1:${PORTS.collector}`,
    dropFormCache: tools.dropFormCache,
    log: createLogger('edge'),
  }), { port: PORTS.edge, log }));

  const api = `http://localhost:${PORTS.api}`;
  const mocks = `http://localhost:${PORTS.mocks}`;
  const apiEnv = {
    ...settings.api,
    AWS_REGION: region,
    WORKFLOW_SITE: site,
    WORKFLOW_SITES: site,
    ATTACHMENTS_BUCKET: bucket,
    SECRETS_PREFIX: '/helix-deploy/vega/forms-workflow/',
    RECORD_TTL_DAYS: '30',
    WORKFLOW_SERVICE_URL: `http://127.0.0.1:${PORTS.consumer}/`,
    GATEWAY_PUBLIC_URL: api,
    GATEWAY_ALLOW_LOCAL_TARGETS: 'true',
    MOCKS_URL: mocks,
    CORS_ALLOWED_ORIGINS: 'https://da.live,https://*.preview.da.live,https://*.aem.page,https://*.aem.live,http://localhost:*,http://127.0.0.1:*',
    // local mode sign-in (Experience Workspace uses the DA IMS token, checked against IMS)
    ADMIN_DEV_TOKEN: process.env.ADMIN_DEV_TOKEN,
  };
  const apiLog = createLogger('api');
  const apiHandle = local.createLocalApi(apiEnv, { log: { info: (m) => apiLog(m), error: (m) => apiLog(m) } });
  servers.push(serveHandler(apiHandle, { port: PORTS.api, log }));

  children.push(startChild('web', ['scripts/static-server.js'], {
    cwd: HACKATHON_DIR,
    env: {
      ...process.env,
      DEMO_WEB_PORT: String(PORTS.web),
      EW_APP_PORT: ewApp ? String(PORTS.ewApp) : '0',
      GATEWAY_PUBLIC_URL: api,
      MOCKS_URL: mocks,
      EW_PAGES_REF: ref,
    },
  }));

  await Promise.all([
    waitFor(answers(`http://127.0.0.1:${PORTS.edge}/health`), { what: 'the local edge' }),
    waitFor(answers(`http://127.0.0.1:${PORTS.collector}/`), { what: 'the collector' }),
    waitFor(answers(`http://127.0.0.1:${PORTS.consumer}/_status_check/healthcheck.json`), { what: 'forms-workflow-service' }),
    waitFor(answers(`${api}${'/adobe/forms/af/admin/session'}`), { what: 'the workflow API' }),
    waitFor(answers(`http://127.0.0.1:${PORTS.web}/hackathon/demo/`), { what: 'the web server' }),
  ]);

  if (options.seed) {
    await tools.seedTable('policies', { key, rows: policies });
    const seedEnv = {
      ...process.env, GATEWAY_PUBLIC_URL: api, MOCKS_URL: mocks, ACME_FRAUD_MCP_URL: `http://localhost:${PORTS.fraud}/mcp`,
    };
    const created = await seedDemo(seedEnv, (m) => log(m));
    const reviewFormUrl = `https://${formHost}/forms/review`;
    const { created: automation } = await tools.seedAutomation(demoAutomation({ reviewFormUrl }));
    const activated = await fetch(`${api}/adobe/forms/af/admin/automations/${DEMO_AUTOMATION}/activate`, {
      method: 'POST', headers: { authorization: `Bearer ${process.env.ADMIN_DEV_TOKEN}`, 'content-type': 'application/json' }, body: '{}',
    });
    log(`seeded ${site}: policy table, connections ${created.length ? created.join(', ') : '(already there)'}, automation ${DEMO_AUTOMATION} ${automation ? 'created' : '(already there)'}, ${activated.ok ? 'active' : `not activated (HTTP ${activated.status})`}`);
  }

  // the SQS event source mapping, from the laptop: AWS can't call in, so the service polls
  let polling = true;
  process.on('exit', () => { polling = false; });
  (async () => {
    while (polling) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const response = await fetch(`http://127.0.0.1:${PORTS.consumer}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"source":"aws.events"}' });
        // eslint-disable-next-line no-await-in-loop
        const text = await response.text();
        if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
        if (response.status !== 204 && text) {
          const r = JSON.parse(text);
          log(`queue: ${r.totalMessages} message(s): ${r.successResults} ok, ${r.failedResults} to retry (after the 15-minute visibility timeout), ${r.validationFailedResults} dropped${r.validationErrors?.length ? ` (${r.validationErrors.join('; ')})` : ''}`);
        }
      } catch (e) {
        // the service is starting, or AWS refused (e.g. expired credentials): its log says why
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => { setTimeout(r, 5000); });
      }
    }
  })();

  const token = process.env.ADMIN_DEV_TOKEN ? `#token=${process.env.ADMIN_DEV_TOKEN}` : '';
  process.stdout.write(`
  Local + dev AWS ready (Forms dev account, ${region}; site ${site})
    App, local mode:            http://localhost:${PORTS.web}/tools/form-automations.html${token}
    App in Experience Workspace: https://da.live/app/${site}/tools/form-automations?ref=local
                                ${ewApp ? `(localhost:${PORTS.ewApp} serves the app, pointed at this API)` : `(localhost:${PORTS.ewApp} is taken, e.g. by npm start: in the app, Platform ▾ › Gateway › Change to ${api}/adobe/forms/af/)`}
    Claim form (Maya, Chrome):  https://${formHost}/forms/claim?workflow-env=local
                                (switches this browser to this stack, once; ?workflow-env=prod switches back)
    Mock inbox (Ana):           ${mocks}/
    Workflow API:               ${api}/adobe/forms/af/
    Local edge (FSS submit):    http://localhost:${PORTS.edge}${SUBMIT}/{base64 form path}
    Workflow service:           http://localhost:${PORTS.consumer}/ (polling form-submission-workflow.fifo)
  Ctrl+C stops. npm run local:aws -- --cleanup shows what --cleanup --yes would delete.

`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
