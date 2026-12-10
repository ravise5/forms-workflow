/*
 * One-time setup for Experience Workspace: creates the demo claim and review forms in DA as
 * documents the form block renders (the form JSON embedded in a form block, see
 * tools/form-automations/ew.js), then previews them through admin.hlx.page.
 *
 *   npm run da:seed -- --site ravise5/forms-workflow [--ref agentic-forms] [--mode gateway|fss]
 *                      [--sheet] [--force] [--dry-run]
 *
 * --sheet also creates the claim form as a DA sheet: /forms/claim-sheet (a `default` tab with the
 * fields, a `submit-action-workflow` tab naming auto_claims_fnol, as FSS reads it) and the page
 * /forms/claim-sheet-page, whose form block links to the sheet.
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
import { formDocument, WORKFLOW_SHEET } from '../../tools/form-automations/ew.js';
import { HACKATHON_DIR, loadEnv } from '../lib/node.js';

const FORMS = [
  { file: 'claim.json', path: '/forms/claim', title: 'Report a car claim' },
  { file: 'review.json', path: '/forms/review', title: 'Claim review' },
];

export const SHEET_FORM = {
  path: '/forms/claim-sheet', page: '/forms/claim-sheet-page', title: 'Report a car claim (sheet)', automationId: 'auto_claims_fnol',
};

/**
 * The claim form as a DA sheet (DA's multi-sheet source): the `default` tab holds the fields as
 * the form block's document-based forms read them; its submit row's Action points at the
 * workbook itself, so FSS reads the `submit-action-workflow` tab, which names the automation.
 * @param {Object} options - {action: the workbook's URL, automationId}
 */
export function claimSheet({ action, automationId = SHEET_FORM.automationId }) {
  const columns = ['Name', 'Type', 'Label', 'Placeholder', 'Mandatory', 'Accept', 'Value', 'Action'];
  const row = (values) => Object.fromEntries(columns.map((column) => [column, values[column] ?? '']));
  const data = [
    row({
      Name: 'fullName', Type: 'text', Label: 'Full name', Mandatory: 'x',
    }),
    row({
      Name: 'email', Type: 'email', Label: 'Email', Mandatory: 'x',
    }),
    row({
      Name: 'policyNumber', Type: 'text', Label: 'Policy number', Placeholder: 'P-88231', Mandatory: 'x',
    }),
    row({
      Name: 'incidentDate', Type: 'date', Label: 'Date of the incident', Mandatory: 'x',
    }),
    row({
      Name: 'description', Type: 'textarea', Label: 'What happened?', Mandatory: 'x',
    }),
    row({
      Name: 'photos', Type: 'file', Label: 'Photos of the damage', Accept: 'image/*',
    }),
    row({
      Name: 'submit', Type: 'submit', Label: 'Submit claim', Value: 'Thanks, we\'ve received your claim. You can follow its progress here.', Action: action,
    }),
  ];
  const tab = (rows) => ({
    total: rows.length, limit: rows.length, offset: 0, data: rows,
  });
  return {
    default: tab(data),
    [WORKFLOW_SHEET]: tab([{ Id: '1', AutomationId: automationId }]),
    ':names': ['default', WORKFLOW_SHEET],
    ':version': 3,
    ':type': 'multi-sheet',
  };
}

/** A DA document whose form block links to a sheet form, with page metadata. */
export function sheetPage({ sheetPath, metadata = {} }) {
  const rows = Object.entries(metadata).filter(([, value]) => value)
    .map(([key, value]) => `<div><div><p>${key}</p></div><div><p>${value}</p></div></div>`);
  return [
    '<body>',
    '  <header></header>',
    '  <main>',
    '    <div>',
    `      <div class="form"><div><div><a href="${sheetPath}">${sheetPath}</a></div></div></div>`,
    rows.length ? `      <div class="metadata">${rows.join('')}</div>` : null,
    '    </div>',
    '  </main>',
    '  <footer></footer>',
    '</body>',
  ].filter((line) => line !== null).join('\n');
}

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
    sheet: flags.has('--sheet'),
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
  sheet = false, daAdmin = 'https://admin.da.live', aemAdmin = 'https://admin.hlx.page', fetchImpl = fetch, log = () => {},
}) {
  const auth = { authorization: `Bearer ${token}` };
  const results = [];
  const preview = async (result, path) => {
    const response = await fetchImpl(`${aemAdmin}/preview/${org}/${site}/main${path}`, {
      method: 'POST', headers: { ...auth, 'x-content-source-authorization': `Bearer ${token}` },
    });
    result.previewed = response.ok;
    if (!response.ok) result.error = `preview failed (HTTP ${response.status}${response.headers.get('x-error') ? `: ${response.headers.get('x-error')}` : ''})`;
    log(`${path}: ${response.ok ? `previewed, ${result.url}` : result.error}`);
  };
  const save = async (path, content, type) => {
    const body = new FormData();
    body.append('data', new Blob([content], { type }), path.split('/').pop());
    const saved = await fetchImpl(`${daAdmin}/source/${org}/${site}${path}`, { method: 'PUT', headers: auth, body });
    if (!saved.ok) throw new Error(`${path}: DA answered HTTP ${saved.status}`);
  };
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
      // eslint-disable-next-line no-await-in-loop
      await save(`${path}.html`, content, 'text/html');
      result.created = !definition;
      log(`${path}: ${definition ? `metadata set for ${mode} mode` : 'saved in DA'}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await preview(result, path);
  }
  if (sheet) {
    const pages = `https://${ref}--${site}--${org}.aem.page`;
    const sheetPath = `${SHEET_FORM.path}.json`;
    const workbook = {
      path: sheetPath, created: false, previewed: false, url: `${pages}${sheetPath}`,
    };
    results.push(workbook);
    const existing = await fetchImpl(`${daAdmin}/source/${org}/${site}${sheetPath}`, { headers: auth });
    if (existing.ok && !force) {
      log(`${sheetPath}: already in DA, kept (use --force to replace)`);
    } else {
      await save(sheetPath, JSON.stringify(claimSheet({ action: `${pages}${sheetPath}` })), 'application/json');
      workbook.created = true;
      log(`${sheetPath}: saved in DA (tabs default and ${WORKFLOW_SHEET})`);
    }
    await preview(workbook, sheetPath);
    // the page only links to the sheet: it's rewritten with the mode's metadata
    const page = {
      path: SHEET_FORM.page, created: false, previewed: false, url: `${pages}${SHEET_FORM.page}`,
    };
    results.push(page);
    const pageExists = (await fetchImpl(`${daAdmin}/source/${org}/${site}${SHEET_FORM.page}.html`, { headers: auth })).ok;
    if (pageExists && !force && !mode) {
      log(`${SHEET_FORM.page}: already in DA, kept (use --force to replace)`);
    } else {
      await save(`${SHEET_FORM.page}.html`, sheetPage({ sheetPath, metadata: { title: SHEET_FORM.title, ...metadata } }), 'text/html');
      page.created = !pageExists;
      log(`${SHEET_FORM.page}: ${pageExists ? `metadata set${mode ? ` for ${mode} mode` : ''}` : 'saved in DA'}`);
    }
    await preview(page, SHEET_FORM.page);
  }
  return results;
}

async function main() {
  loadEnv();
  const options = args(process.argv.slice(2));
  const [org, site] = String(options.site || '').split('/');
  if (!org || !site) {
    process.stderr.write('Usage: npm run da:seed -- --site {org}/{site} [--ref {branch}] [--mode gateway|fss] [--sheet] [--force] [--dry-run]\n');
    process.exit(1);
  }
  const metadata = submitMetadata(options.mode || 'gateway');
  const gateway = metadata['workflow-gateway'];
  if (options.dryRun) {
    demoDocuments({ metadata }).forEach(({ path, html }) => process.stdout.write(`--- ${org}/${site}${path}.html\n${html}\n`));
    if (options.sheet) {
      const sheetPath = `${SHEET_FORM.path}.json`;
      const action = `https://${options.ref}--${site}--${org}.aem.page${sheetPath}`;
      process.stdout.write(`--- ${org}/${site}${sheetPath}\n${JSON.stringify(claimSheet({ action }), null, 2)}\n`);
      process.stdout.write(`--- ${org}/${site}${SHEET_FORM.page}.html\n${sheetPage({ sheetPath, metadata: { title: SHEET_FORM.title, ...metadata } })}\n`);
    }
    return;
  }
  const paths = [...FORMS.map((f) => f.path), ...(options.sheet ? [`${SHEET_FORM.path}.json`, SHEET_FORM.page] : [])];
  process.stdout.write(`Creates ${paths.join(', ')} in DA ${org}/${site} and previews them.\n`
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
    sheet: options.sheet,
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
