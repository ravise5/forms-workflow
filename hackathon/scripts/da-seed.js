/*
 * One-time setup for Experience Workspace: creates the demo claim and review forms in DA as
 * documents the form block renders (the form JSON embedded in a form block, see
 * tools/form-automations/ew.js), then previews them through admin.hlx.page.
 *
 *   npm run da:seed -- --site ravise5/forms-workflow [--ref agentic-forms] [--mode gateway|fss]
 *                      [--force] [--dry-run]
 *
 * --mode sets how the forms submit (page metadata the form block reads):
 *   gateway  (default) to the laptop gateway: workflow-gateway = GATEWAY_PUBLIC_URL (:8787)
 *   fss      like FSS forms, to the local edge and collector (`npm run local:aws`):
 *            workflow-submit = fss, workflow-collector = LOCAL_COLLECTOR_URL (:3100),
 *            workflow-gateway = LOCAL_API_URL (:3103, the workflow API for status and prefill)
 * Existing documents are kept, except that with --mode their metadata is updated (the form
 * definition, e.g. an automation the app bound, stays). --force replaces them.
 *
 * Asks for your IMS access token (from da.live) and uses it for these calls only: it's never
 * written anywhere.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
// the app's own document format, so the app can read and update these forms
// eslint-disable-next-line import/no-relative-packages
import { formDocument } from '../../tools/form-automations/ew.js';
import { HACKATHON_DIR, loadEnv } from '../lib/node.js';

const FORMS = [
  { file: 'claim.json', path: '/forms/claim', title: 'Report a car claim' },
  { file: 'review.json', path: '/forms/review', title: 'Claim review' },
];

function args(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--') && !a.includes('=')));
  const value = (name) => {
    const inline = argv.find((a) => a.startsWith(`--${name}=`));
    if (inline) return inline.split('=').slice(1).join('=');
    const index = argv.indexOf(`--${name}`);
    return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : null;
  };
  return {
    site: value('site') || process.env.EW_SITE,
    ref: value('ref') || process.env.EW_PAGES_REF || 'main',
    mode: value('mode'),
    force: flags.has('--force'),
    dryRun: flags.has('--dry-run'),
  };
}

const withSlash = (url) => (url.endsWith('/') ? url : `${url}/`);

/** How the forms submit: the page metadata for a mode (gateway or fss). */
export function submitMetadata(mode = 'gateway', env = process.env) {
  if (mode === 'fss') {
    return {
      'workflow-submit': 'fss',
      'workflow-collector': withSlash(env.LOCAL_COLLECTOR_URL || 'http://localhost:3100/adobe/forms/af/'),
      'workflow-gateway': withSlash(env.LOCAL_API_URL || 'http://localhost:3103/adobe/forms/af/'),
    };
  }
  if (mode !== 'gateway') throw new Error(`--mode must be gateway or fss, not "${mode}"`);
  return { 'workflow-gateway': `${(env.GATEWAY_PUBLIC_URL || 'http://localhost:8787').replace(/\/$/, '')}/adobe/forms/af/` };
}

/** The documents to create: {path, html}. */
export function demoDocuments({ gateway, metadata = { 'workflow-gateway': gateway } }) {
  return FORMS.map(({ file, path, title }) => {
    const definition = JSON.parse(readFileSync(join(HACKATHON_DIR, 'demo', 'forms', file), 'utf8'));
    definition.id = Buffer.from(path).toString('base64');
    return { path, title, html: formDocument(definition, { title, ...metadata }) };
  });
}

const unescapeHtml = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#0*39;/g, "'")
  .replace(/&amp;/g, '&');

/** The form definition in a DA document's form block (as FSS reads it), or null. */
export function readDefinition(html) {
  const match = /class="form"[\s\S]*?<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/i.exec(String(html));
  if (!match) return null;
  try {
    return JSON.parse(unescapeHtml(match[1]).trim());
  } catch (e) {
    return null;
  }
}

/** Reads one line from stdin without echoing it when it's a terminal. */
function askSecret(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    if (process.stdin.isTTY) {
      // eslint-disable-next-line no-underscore-dangle
      rl._writeToOutput = (text) => { if (text.includes(question)) process.stdout.write(text); };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (process.stdin.isTTY) process.stdout.write('\n');
      resolve(answer.trim().replace(/^Bearer\s+/i, ''));
    });
  });
}

/**
 * @param {Object} options - {org, site, token, ref, force, daAdmin, aemAdmin, gateway, fetchImpl, log}
 * @returns {Promise<Array<{path, created, previewed, url, error?}>>}
 */
export async function seed({
  org, site, token, ref = 'main', force = false, gateway, mode = null, metadata = mode ? submitMetadata(mode) : { 'workflow-gateway': gateway },
  daAdmin = 'https://admin.da.live', aemAdmin = 'https://admin.hlx.page', fetchImpl = fetch, log = () => {},
}) {
  const auth = { authorization: `Bearer ${token}` };
  const results = [];
  const documents = demoDocuments({ metadata });
  for (let i = 0; i < documents.length; i += 1) {
    const { path, html } = documents[i];
    const source = `${daAdmin}/source/${org}/${site}${path}.html`;
    const result = {
      path, created: false, previewed: false, url: `https://${ref}--${site}--${org}.aem.page${path}`,
    };
    results.push(result);
    // eslint-disable-next-line no-await-in-loop
    const existing = await fetchImpl(source, { headers: auth });
    if (existing.status === 401 || existing.status === 403) {
      throw new Error(`DA refused the token (HTTP ${existing.status}). Copy a fresh one from da.live and check you can edit ${org}/${site}.`);
    }
    let content = html;
    // eslint-disable-next-line no-await-in-loop
    const definition = existing.ok && !force && mode ? readDefinition(await existing.text()) : null;
    if (existing.ok && !force && !definition) {
      log(`${path}: already in DA, kept (use --force to replace)`);
    } else {
      if (definition) {
        // the definition stays (e.g. the automation the app bound); only the metadata changes
        content = formDocument(definition, { title: documents[i].title, ...metadata });
        result.metadataOnly = true;
      }
      const body = new FormData();
      body.append('data', new Blob([content], { type: 'text/html' }), `${path.split('/').pop()}.html`);
      // eslint-disable-next-line no-await-in-loop
      const saved = await fetchImpl(source, { method: 'PUT', headers: auth, body });
      if (!saved.ok) throw new Error(`${path}: DA answered HTTP ${saved.status}`);
      result.created = !definition;
      log(`${path}: ${definition ? `metadata set for ${mode} mode` : 'saved in DA'}`);
    }
    // eslint-disable-next-line no-await-in-loop
    const preview = await fetchImpl(`${aemAdmin}/preview/${org}/${site}/main${path}`, {
      method: 'POST', headers: { ...auth, 'x-content-source-authorization': `Bearer ${token}` },
    });
    result.previewed = preview.ok;
    if (!preview.ok) result.error = `preview failed (HTTP ${preview.status}${preview.headers.get('x-error') ? `: ${preview.headers.get('x-error')}` : ''})`;
    log(`${path}: ${preview.ok ? `previewed, ${result.url}` : result.error}`);
  }
  return results;
}

async function main() {
  loadEnv();
  const options = args(process.argv.slice(2));
  const [org, site] = String(options.site || '').split('/');
  if (!org || !site) {
    process.stderr.write('Usage: npm run da:seed -- --site {org}/{site} [--ref {branch}] [--mode gateway|fss] [--force] [--dry-run]\n');
    process.exit(1);
  }
  const metadata = submitMetadata(options.mode || 'gateway');
  const gateway = metadata['workflow-gateway'];
  if (options.dryRun) {
    demoDocuments({ metadata }).forEach(({ path, html }) => process.stdout.write(`--- ${org}/${site}${path}.html\n${html}\n`));
    return;
  }
  process.stdout.write(`Creates ${FORMS.map((f) => f.path).join(' and ')} in DA ${org}/${site} and previews them.\n`
    + 'In a da.live tab, open the browser console and run: copy(adobeIMS.getAccessToken().token)\n');
  const token = await askSecret('Paste the token (not shown, not stored): ');
  if (!token) throw new Error('No token');
  const results = await seed({
    org,
    site,
    token,
    ref: options.ref,
    force: options.force,
    mode: options.mode,
    metadata,
    daAdmin: process.env.DA_ADMIN_URL || undefined,
    aemAdmin: process.env.AEM_ADMIN_URL || undefined,
    log: (line) => process.stdout.write(`  ${line}\n`),
  });
  process.stdout.write(metadata['workflow-submit'] === 'fss'
    ? `\nForms submit like FSS forms to ${metadata['workflow-collector']} (npm run local:aws); status and review prefill from ${gateway}.\n`
    : `\nForms submit to ${gateway} (page metadata workflow-gateway).\n`
      + `For adjuster review links on the site, set REVIEW_FORM_URL=${results[1].url} in hackathon/.env and restart.\n`);
  if (results.some((r) => r.error)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
