/*
 * One-time setup for Experience Workspace: creates the demo claim and review forms in DA as
 * sheets, and their pages, then previews them through admin.hlx.page and publishes the sheets.
 *
 *   npm run da:seed -- --site ravise5/forms-workflow [--ref agentic-forms] [--force] [--dry-run]
 *
 *   /forms/claim.json, /forms/review.json  DA sheets: a `default` tab with the fields (as the form
 *        block's document-based forms read them), a `submit-action-workflow` tab naming the
 *        automation (FSS reads it; the review form is `ResumeOnly`) and a `workflow-labels` tab
 *        renaming the status tracker's steps. Previewed and published.
 *   /forms/claim, /forms/review            pages holding only a form block that links the sheet.
 *
 * No page metadata: the form block submits to the production endpoints unless the browser was
 * switched with `?workflow-env=local` (npm run local:aws) or `?workflow-env=gateway` (npm start).
 *
 * Existing sheets are kept (the app may have bound another automation). An existing page that
 * doesn't link its sheet (e.g. one with the form JSON inline) is kept too; --force replaces it
 * with the link page, and recreates the sheets. A sheet created next to such a page takes over
 * the automation the page's form names.
 *
 * Asks for your IMS access token (from da.live) and uses it for these calls only: it's never
 * written anywhere.
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
// the app's own sheet format, so the app can read and update these forms
// eslint-disable-next-line import/no-relative-packages
import { FORM_SHEET, LABELS_SHEET, WORKFLOW_SHEET } from '../../tools/form-automations/ew.js';
import { loadEnv } from '../lib/node.js';

const COLUMNS = ['Name', 'Type', 'Label', 'Placeholder', 'Mandatory', 'ReadOnly', 'Accept', 'Options', 'OptionNames', 'Value', 'Action'];
const RO = { ReadOnly: 'x' };

/** The demo forms: the same fields as demo/forms/{claim,review}.json (the laptop demo's). */
export const DA_FORMS = [
  {
    name: 'claim',
    title: 'Report a car claim',
    workflow: { AutomationId: 'auto_claims_fnol' },
    labels: { processing: 'Automated review', completed: 'Approved' },
    rows: [
      { Name: 'title', Type: 'plain-text', Value: 'Report a car claim' },
      { Name: 'intro', Type: 'plain-text', Value: 'Tell us what happened and add photos of the damage. We\'ll assess it and keep you updated on this page.' },
      {
        Name: 'fullName', Type: 'text', Label: 'Full name', Mandatory: 'x',
      },
      {
        Name: 'email', Type: 'email', Label: 'Email', Mandatory: 'x',
      },
      {
        Name: 'policyNumber', Type: 'text', Label: 'Policy number', Placeholder: 'P-88231', Mandatory: 'x',
      },
      {
        Name: 'incidentDate', Type: 'date', Label: 'Date of the incident', Mandatory: 'x',
      },
      {
        Name: 'description', Type: 'textarea', Label: 'What happened?', Mandatory: 'x',
      },
      {
        Name: 'photos', Type: 'file', Label: 'Photos of the damage', Accept: 'image/*',
      },
      {
        Name: 'submit', Type: 'submit', Label: 'Submit claim', Value: 'Thanks, we\'ve received your claim. You can follow its progress here.',
      },
    ],
  },
  {
    name: 'review',
    title: 'Claim review',
    workflow: { ResumeOnly: 'x' },
    labels: { completed: 'Decision recorded' },
    rows: [
      { Name: 'title', Type: 'plain-text', Value: 'Claim review' },
      { Name: 'intro', Type: 'plain-text', Value: 'The workflow prefilled this form with the claim and the automated findings. "Assessment made by" says whether an AI model or a rule-based estimator produced the estimate. Check them, adjust the amount if needed and record your decision.' },
      {
        Name: 'claimReference', Type: 'text', Label: 'Claim', ...RO,
      },
      {
        Name: 'claimantName', Type: 'text', Label: 'Customer', ...RO,
      },
      {
        Name: 'email', Type: 'email', Label: 'Customer email', ...RO,
      },
      {
        Name: 'policyNumber', Type: 'text', Label: 'Policy number', ...RO,
      },
      {
        Name: 'policySummary', Type: 'text', Label: 'Policy', ...RO,
      },
      {
        Name: 'incidentDate', Type: 'text', Label: 'Date of the incident', ...RO,
      },
      {
        Name: 'description', Type: 'textarea', Label: 'Customer\'s description', ...RO,
      },
      {
        Name: 'assessmentSummary', Type: 'textarea', Label: 'Damage assessment', ...RO,
      },
      {
        Name: 'assessmentEstimate', Type: 'number', Label: 'Estimated repair cost (USD)', ...RO,
      },
      {
        Name: 'assessmentSource', Type: 'text', Label: 'Assessment made by', ...RO,
      },
      {
        Name: 'fraudSummary', Type: 'textarea', Label: 'Acme Fraud Check (customer agent)', ...RO,
      },
      {
        Name: 'reviewReasons', Type: 'textarea', Label: 'Why this claim needs a review', ...RO,
      },
      {
        Name: 'photoLinks', Type: 'textarea', Label: 'Photo links', ...RO,
      },
      {
        Name: 'decision',
        Type: 'radio-group',
        Label: 'Decision',
        Mandatory: 'x',
        Options: 'approve,reject,request_more_info',
        OptionNames: 'Approve,Reject,Ask the customer for more information',
      },
      { Name: 'approvedAmount', Type: 'number', Label: 'Approved repair amount (USD)' },
      { Name: 'adjusterNotes', Type: 'textarea', Label: 'Notes' },
      {
        Name: 'submit', Type: 'submit', Label: 'Submit decision', Value: 'Thanks, your decision was sent to the workflow.',
      },
    ],
  },
];

const sheetPathOf = (name) => `/forms/${name}.json`;
const pagePathOf = (name) => `/forms/${name}`;

const tab = (rows) => ({
  total: rows.length, limit: rows.length, offset: 0, data: rows,
});

/**
 * A form as a DA sheet (DA's multi-sheet source). Every row has every column (DA's sheet editor
 * takes the columns from the first row). The submit row's Action points at the workbook, so FSS
 * reads its `submit-action-workflow` tab.
 * @param {Object} form - An entry of DA_FORMS
 * @param {Object} [options]
 * @param {string} [options.automationId] - Instead of the form's own (not for review forms)
 */
export function formSheet(form, { automationId } = {}) {
  const sheetPath = sheetPathOf(form.name);
  const data = form.rows.map((values) => Object.fromEntries(COLUMNS.map((column) => [
    column, column === 'Action' && values.Type === 'submit' ? sheetPath : values[column] ?? '',
  ])));
  const workflow = automationId && form.workflow.AutomationId ? { AutomationId: automationId } : form.workflow;
  return {
    [FORM_SHEET]: tab(data),
    [WORKFLOW_SHEET]: tab([{ Id: '1', ...workflow }]),
    [LABELS_SHEET]: tab(Object.entries(form.labels).map(([Step, Label]) => ({ Step, Label }))),
    ':names': [FORM_SHEET, WORKFLOW_SHEET, LABELS_SHEET],
    ':version': 3,
    ':type': 'multi-sheet',
  };
}

/** A page whose only content is a form block linking a sheet form. */
export function linkPage(sheetPath) {
  return [
    '<body>',
    '  <header></header>',
    '  <main>',
    '    <div>',
    `      <div class="form"><div><div><a href="${sheetPath}">${sheetPath}</a></div></div></div>`,
    '    </div>',
    '  </main>',
    '  <footer></footer>',
    '</body>',
  ].join('\n');
}

const unescapeHtml = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#0*39;/g, "'")
  .replace(/&amp;/g, '&');

/** The form definition inline in a DA document's form block (as FSS reads it), or null. */
export function readDefinition(html) {
  const match = /class="form"[\s\S]*?<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/i.exec(String(html));
  if (!match) return null;
  try {
    return JSON.parse(unescapeHtml(match[1]).trim());
  } catch (e) {
    return null;
  }
}

/** The path a DA document's form block links to (relative, or on an aem.page|live host), or null. */
export function readFormLink(html) {
  const match = /class="form"[\s\S]*?<a\s[^>]*href="([^"]+)"/i.exec(String(html));
  if (!match) return null;
  try {
    const url = new URL(unescapeHtml(match[1]), 'https://site.invalid');
    return url.hostname === 'site.invalid' || /\.aem\.(page|live)$/.test(url.hostname) ? url.pathname : null;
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
 * @param {Object} options - {org, site, token, ref, force, daAdmin, aemAdmin, fetchImpl, log}
 * @returns {Promise<Array<{path, kind, created, kept?, migrated?, previewed, published?, url,
 *   error?}>>}
 */
export async function seed({
  org, site, token, ref = 'main', force = false,
  daAdmin = 'https://admin.da.live', aemAdmin = 'https://admin.hlx.page', fetchImpl = fetch, log = () => {},
}) {
  const auth = { authorization: `Bearer ${token}` };
  const pages = `https://${ref}--${site}--${org}.aem.page`;
  const source = (path) => `${daAdmin}/source/${org}/${site}${path}`;
  const read = async (path) => {
    const response = await fetchImpl(source(path), { headers: auth });
    if (response.status === 401 || response.status === 403) {
      throw new Error(`DA refused the token (HTTP ${response.status}). Copy a fresh one from da.live and check you can edit ${org}/${site}.`);
    }
    return response.ok ? response.text() : null;
  };
  const save = async (path, content, type) => {
    const body = new FormData();
    body.append('data', new Blob([content], { type }), path.split('/').pop());
    const saved = await fetchImpl(source(path), { method: 'PUT', headers: auth, body });
    if (!saved.ok) throw new Error(`${path}: DA answered HTTP ${saved.status}`);
  };
  // admin.hlx.page: preview, then (sheets) publish; DA sites need both headers
  const admin = async (result, action, path) => {
    const response = await fetchImpl(`${aemAdmin}/${action}/${org}/${site}/main${path}`, {
      method: 'POST', headers: { ...auth, 'x-content-source-authorization': `Bearer ${token}` },
    });
    const done = action === 'live' ? 'published' : 'previewed';
    result[done] = response.ok;
    if (!response.ok) {
      result.error = `${action === 'live' ? 'publish' : 'preview'} failed (HTTP ${response.status}${response.headers.get('x-error') ? `: ${response.headers.get('x-error')}` : ''})`;
    }
    log(`${path}: ${response.ok ? done : result.error}`);
    return response.ok;
  };

  const results = [];
  for (let i = 0; i < DA_FORMS.length; i += 1) {
    const form = DA_FORMS[i];
    const sheetPath = sheetPathOf(form.name);
    const pagePath = pagePathOf(form.name);
    // eslint-disable-next-line no-await-in-loop
    const page = await read(`${pagePath}.html`);
    const linked = page !== null && readFormLink(page) === sheetPath;

    const sheet = {
      path: sheetPath, kind: 'sheet', created: false, previewed: false, published: false, url: `${pages}${sheetPath}`,
    };
    results.push(sheet);
    // eslint-disable-next-line no-await-in-loop
    if (!force && await read(sheetPath) !== null) {
      sheet.kept = true;
      log(`${sheetPath}: already in DA, kept (use --force to replace)`);
    } else {
      // an old page with the form JSON inline keeps its automation in the new sheet
      const automationId = readDefinition(page)?.properties?.['fd:submit']?.workflow?.automationId;
      // eslint-disable-next-line no-await-in-loop
      await save(sheetPath, JSON.stringify(formSheet(form, { automationId })), 'application/json');
      sheet.created = true;
      log(`${sheetPath}: saved in DA (tabs ${FORM_SHEET}, ${WORKFLOW_SHEET}, ${LABELS_SHEET})${automationId ? `, automation ${automationId} from the old page` : ''}`);
    }
    // eslint-disable-next-line no-await-in-loop
    if (await admin(sheet, 'preview', sheetPath)) await admin(sheet, 'live', sheetPath);

    const entry = {
      path: pagePath, kind: 'page', created: false, previewed: false, url: `${pages}${pagePath}`,
    };
    results.push(entry);
    if (linked) {
      entry.kept = true;
      log(`${pagePath}: links ${sheetPath}, kept`);
    } else if (page !== null && !force) {
      entry.kept = true;
      log(`${pagePath}: already in DA ${readDefinition(page) ? 'with the form JSON inline' : 'without a link to the sheet'}, kept (use --force to replace it with a form block linking ${sheetPath})`);
    } else {
      // eslint-disable-next-line no-await-in-loop
      await save(`${pagePath}.html`, linkPage(sheetPath), 'text/html');
      entry.created = page === null;
      entry.migrated = page !== null;
      log(`${pagePath}: ${page === null ? 'saved in DA' : 'replaced'}: a form block linking ${sheetPath}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await admin(entry, 'preview', pagePath);
  }
  return results;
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
    force: flags.has('--force'),
    dryRun: flags.has('--dry-run'),
  };
}

async function main() {
  loadEnv();
  const options = args(process.argv.slice(2));
  const [org, site] = String(options.site || '').split('/');
  if (!org || !site) {
    process.stderr.write('Usage: npm run da:seed -- --site {org}/{site} [--ref {branch}] [--force] [--dry-run]\n');
    process.exit(1);
  }
  if (options.mode) {
    throw new Error('--mode is gone: the forms carry no submit metadata now. Switch your browser instead: open a form page once with ?workflow-env=local (npm run local:aws) or ?workflow-env=gateway (npm start); ?workflow-env=prod switches back.');
  }
  if (options.dryRun) {
    DA_FORMS.forEach((form) => {
      process.stdout.write(`--- ${org}/${site}${sheetPathOf(form.name)}\n${JSON.stringify(formSheet(form), null, 2)}\n`);
      process.stdout.write(`--- ${org}/${site}${pagePathOf(form.name)}.html\n${linkPage(sheetPathOf(form.name))}\n`);
    });
    return;
  }
  const paths = DA_FORMS.flatMap((form) => [sheetPathOf(form.name), pagePathOf(form.name)]);
  process.stdout.write(`Creates ${paths.join(', ')} in DA ${org}/${site}, previews them and publishes the sheets.\n`
    + 'In a da.live tab, open the browser console and run: copy(adobeIMS.getAccessToken().token)\n');
  const token = await askSecret('Paste the token (not shown, not stored): ');
  if (!token) throw new Error('No token');
  const results = await seed({
    org,
    site,
    token,
    ref: options.ref,
    force: options.force,
    daAdmin: process.env.DA_ADMIN_URL || undefined,
    aemAdmin: process.env.AEM_ADMIN_URL || undefined,
    log: (line) => process.stdout.write(`  ${line}\n`),
  });
  const claim = results.find((r) => r.path === '/forms/claim');
  const review = results.find((r) => r.path === '/forms/review');
  process.stdout.write(`\nThe forms submit to the production endpoints. To test them locally, open ${claim.url} once with`
    + ' ?workflow-env=local (npm run local:aws) or ?workflow-env=gateway (npm start); ?workflow-env=prod switches back.\n'
    + `For adjuster review links of the laptop demo, set REVIEW_FORM_URL=${review.url} in hackathon/.env and restart.\n`);
  if (results.some((r) => r.error)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
