/*
 * npm run aws:connections -- cloud|local [--yes]
 *
 * Points the demo's mock connections in the Forms dev account (site ravise5/forms-workflow) at
 *   cloud  the demo services' Lambdas, with the demo secret's mock credentials
 *          (/helix-deploy/vega/forms-workflow-demo): for the workflow Lambda
 *   local  npm run local:aws's mocks (:3104, :3105), with hackathon/.env's mock credentials: start
 *          local:aws first, so the Acme Fraud Check tools can be discovered
 * The connections: slack, email, salesforce (the REST presets on the mocks) and acme-fraud-check
 * (MCP). Only those whose URL is a mock's are changed, so a connection moved to a real service
 * (e.g. real Slack) is left alone, as are all other connections (e.g. resend).
 *
 * Runs the workflow API's own code in process on the dev tables (connection PATCH with the URL and
 * the credential, then MCP tool discovery), so credentials take the same write-only path as in
 * the app: one Secrets Manager secret per connection, updated in place. Without --yes it only lists
 * the changes. Credentials and account ids are never printed. AWS credentials: KLAM.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLogger, HACKATHON_DIR, loadEnv } from '../lib/node.js';
import { demoConnections } from './seed.js';
import { PORTS } from './local-aws.js';

/** The demo services' Function URLs (aws/forms-workflow-demo-services/README.md). */
export const CLOUD_MOCKS = {
  mocks: 'https://jj7qpa7wplc55g6z3thczcnp3e0jfujv.lambda-url.ap-south-1.on.aws',
  fraud: 'https://yi2maasirmmby3xbtclyqbhabm0nvrin.lambda-url.ap-south-1.on.aws/mcp',
};
export const DEMO_SECRET = '/helix-deploy/vega/forms-workflow-demo';

const LOCAL = {
  mocks: `http://localhost:${PORTS.mocks}`,
  fraud: `http://localhost:${PORTS.fraud}/mcp`,
};
// origins a mock connection may have now: local:aws, the laptop demo (npm start), the cloud mocks
const MOCK_ORIGINS = [
  LOCAL.mocks, LOCAL.fraud, 'http://localhost:8792', 'http://localhost:8791', CLOUD_MOCKS.mocks, CLOUD_MOCKS.fraud,
].map((u) => new URL(u).origin);

/**
 * The demo's mock connections for a target, with their credentials.
 * @param {'cloud'|'local'} target
 * @param {Object} credentials - MOCK_* and ACME_FRAUD_API_KEY values
 */
export function targetConnections(target, credentials) {
  const urls = target === 'cloud' ? CLOUD_MOCKS : LOCAL;
  return demoConnections({ ...credentials, MOCKS_URL: urls.mocks, ACME_FRAUD_MCP_URL: urls.fraud });
}

/** What to change: [{id, from, to}] for existing connections that are on a mock and elsewhere. */
export function planChanges(current, wanted) {
  return wanted.flatMap((w) => {
    const found = current.find((c) => c.id === w.id);
    const from = found && (found.url || found.baseUrl);
    const to = w.url || w.baseUrl;
    if (!from || !MOCK_ORIGINS.includes(new URL(from).origin)) return [];
    return [{
      id: w.id, type: w.type, from, to, unchanged: from === to,
    }];
  });
}

async function main() {
  loadEnv();
  const argv = process.argv.slice(2);
  const target = argv.find((a) => !a.startsWith('--'));
  const apply = argv.includes('--yes');
  const log = createLogger('aws:connections');
  if (!['cloud', 'local'].includes(target)) throw new Error('Usage: npm run aws:connections -- cloud|local [--yes]');
  const region = process.env.LOCAL_AWS_REGION || 'ap-south-1';
  const site = process.env.LOCAL_AWS_SITE || process.env.EW_SITE || 'ravise5/forms-workflow';
  process.env.AWS_REGION = region;

  const local = await import(pathToFileURL(join(HACKATHON_DIR, 'aws', 'forms-workflow-api', 'scripts', 'local.js')).href);
  const settings = await local.loadAwsSettings({ region });
  const credentials = target === 'cloud' ? await local.readJsonSecret(DEMO_SECRET, { region }) : process.env;
  const token = randomBytes(24).toString('base64url');
  const api = local.createLocalApi({
    ...settings.api,
    AWS_REGION: region,
    WORKFLOW_SITE: site,
    WORKFLOW_SITES: site,
    ATTACHMENTS_BUCKET: `forms-workflow-attachments-${settings.account}-${region}`,
    SECRETS_PREFIX: '/helix-deploy/vega/forms-workflow/',
    // in-process only, for this run's calls
    ADMIN_DEV_TOKEN: token,
    ADMIN_DEV_USER_NAME: 'aws:connections',
    ...(target === 'local' && { GATEWAY_ALLOW_LOCAL_TARGETS: 'true' }),
  });
  const call = async (method, path, body) => {
    const response = await api(new Request(`http://localhost/adobe/forms/af/admin/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    }));
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${json.error?.message || json.message || ''}`);
    return json;
  };

  const { connections } = await call('GET', 'connections');
  const wanted = targetConnections(target, credentials);
  const missing = wanted.filter((w) => !w.credential).map((w) => w.id);
  if (missing.length) throw new Error(`No mock credential for ${missing.join(', ')} (${target === 'cloud' ? DEMO_SECRET : 'hackathon/.env'})`);
  const plan = planChanges(connections, wanted);
  plan.forEach((p) => log(`${p.id}: ${p.from} → ${p.to}${p.unchanged ? ' (same URL: credential refreshed)' : ''}`));
  wanted.filter((w) => !plan.some((p) => p.id === w.id)).forEach((w) => log(`${w.id}: left alone (missing, or not on a mock)`));
  if (!apply) {
    log('dry run: add --yes to apply');
    return;
  }
  // one at a time: each writes the connections table and the connection's secret
  // eslint-disable-next-line no-restricted-syntax
  for (const p of plan) {
    const w = wanted.find((x) => x.id === p.id);
    // eslint-disable-next-line no-await-in-loop
    await call('PATCH', `connections/${p.id}`, { [p.type === 'mcp' ? 'url' : 'baseUrl']: p.to, credential: w.credential });
    if (p.type === 'mcp') {
      try {
        // eslint-disable-next-line no-await-in-loop
        const found = await call('POST', `connections/${p.id}/discover`);
        log(`${p.id}: ${(found.tools || []).length} tools discovered`);
      } catch (e) {
        log(`${p.id}: tools not discovered (${e.message}); discover them in the app (Connections) once the server runs`);
      }
    }
    log(`${p.id}: updated`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // eslint-disable-next-line no-console
    console.error(e.message);
    process.exit(1);
  });
}
