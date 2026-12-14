/*
 * One-time setup for Experience Workspace: the demo claim and review forms as DA documents with
 * the adaptive form JSON inline in a form block (as AEM Forms authors write them in DA; see
 * scripts/da-forms.js), previewed through admin.hlx.page, and published when the earlier sheets
 * were.
 *
 *   npm run da:seed -- --site ravise5/forms-workflow [--ref agentic-forms] [--force]
 *                      [--remove-sheets] [--dry-run]
 *
 *   /forms/claim, /forms/review   one form block whose cell is <pre><code>{form JSON}</code></pre>.
 *        properties["fd:submit"] names only the automation:
 *        claim  {"actionName": "workflow", "workflow": {"automationId": "auto_claims_fnol"}}
 *        review {"actionName": "workflow", "workflow": {"resumeOnly": true}}
 *
 * An existing document is kept (the app may have bound another automation); --force replaces it.
 * Replacing a page of the earlier sheet layout (a form block linking /forms/claim.json) keeps the
 * automation that sheet's submit-action-workflow tab names.
 *
 * --remove-sheets: then removes the earlier sheet layout, once both documents hold the form
 *   inline: /forms/claim.json, /forms/review.json, /forms/claim-sheet.json and
 *   /forms/claim-sheet-page are deleted in DA, then unpublished and removed from preview
 *   (admin.hlx.page refuses both while the source exists).
 * --only-remove: only that removal; the documents are read, not written or previewed again.
 * --dry-run: prints what it would write and remove; nothing is sent.
 *
 * No page metadata: the form block submits to the production endpoints unless the browser was
 * switched with `?workflow-env=local` (npm run local:aws) or `?workflow-env=gateway` (npm start).
 * The sheet layout (formSheet, linkPage) stays supported by the app and the form block.
 *
 * Asks for your IMS access token (from da.live) and uses it for these calls only: it's never
 * written anywhere.
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
// the app's own sheet format, so the app can read and update these forms
// eslint-disable-next-line import/no-relative-packages
import {
  FORM_SHEET, formDocument, LABELS_SHEET, readSheetForm, WORKFLOW_SHEET,
} from '../../tools/form-automations/ew.js';
// eslint-disable-next-line import/no-relative-packages
import { WORKFLOW_CLOUD } from '../../blocks/form/constant.js';
import { loadEnv } from '../lib/node.js';
import { DA_DOCUMENTS } from './da-forms.js';

const COLUMNS = ['Name', 'Type', 'Label', 'Placeholder', 'Mandatory', 'ReadOnly', 'Accept', 'Options', 'OptionNames', 'Value', 'Action'];
const RO = { ReadOnly: 'x' };

/**
 * The earlier layout: the demo forms as DA sheets (still supported by the app and the form
 * block; da:seed migrates away from it).
 */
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

/** The earlier sheet layout, removed with --remove-sheets: paths as AEM serves them, and in DA. */
export const SHEET_LAYOUT = [
  { path: '/forms/claim.json', source: '/forms/claim.json' },
  { path: '/forms/review.json', source: '/forms/review.json' },
  { path: '/forms/claim-sheet.json', source: '/forms/claim-sheet.json' },
  { path: '/forms/claim-sheet-page', source: '/forms/claim-sheet-page.html' },
];

/** A DA document holding only a form block with the definition inline. */
export const formPage = (definition) => formDocument(definition);

/**
 * @param {Object} options - {org, site, token, ref, force, removeSheets, onlyRemove, daAdmin,
 *   aemAdmin, fetchImpl, log}
 * @returns {Promise<{documents: Array<{path, automationId, created, migrated, kept, previewed,
 *   published, url, error?}>, removed: Array<{path, inDa, unpublished, unpreviewed, deleted,
 *   error?}>}>}
 */
export async function seed({
  org, site, token, ref = 'main', force = false, removeSheets = false, onlyRemove = false,
  daAdmin = 'https://admin.da.live', aemAdmin = 'https://admin.hlx.page', fetchImpl = fetch, log = () => {},
}) {
  const auth = { authorization: `Bearer ${token}` };
  const adminHeaders = { ...auth, 'x-content-source-authorization': `Bearer ${token}` };
  const pages = `https://${ref}--${site}--${org}.aem.page`;
  const source = (path) => `${daAdmin}/source/${org}/${site}${path}`;
  const adminUrl = (action, path) => `${aemAdmin}/${action}/${org}/${site}/main${path}`;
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
  const failure = (response) => `HTTP ${response.status}${response.headers.get('x-error') ? `: ${response.headers.get('x-error')}` : ''}`;
  // admin.hlx.page: preview, then publish; DA sites need both headers
  const admin = async (result, action, path) => {
    const response = await fetchImpl(adminUrl(action, path), { method: 'POST', headers: adminHeaders });
    const done = action === 'live' ? 'published' : 'previewed';
    result[done] = response.ok;
    if (!response.ok) result.error = `${action === 'live' ? 'publish' : 'preview'} failed (${failure(response)})`;
    log(`${path}: ${response.ok ? done : result.error}`);
    return response.ok;
  };
  const isLive = async (path) => {
    const response = await fetchImpl(adminUrl('status', path), { headers: adminHeaders });
    if (!response.ok) return false;
    const status = await response.json().catch(() => ({}));
    return status?.live?.status === 200;
  };

  const documents = [];
  for (let i = 0; i < DA_DOCUMENTS.length; i += 1) {
    const { name, path, form } = DA_DOCUMENTS[i];
    const sheetPath = `${path}.json`;
    // eslint-disable-next-line no-await-in-loop
    const [page, sheetText, sheetLive, pageLive] = await Promise.all([read(`${path}.html`), read(sheetPath), isLive(sheetPath), isLive(path)]);
    let sheet = null;
    try {
      sheet = sheetText && readSheetForm(JSON.parse(sheetText));
    } catch (e) {
      sheet = null;
    }
    const inline = page !== null ? readDefinition(page) : null;
    const automationId = name === 'claim'
      ? sheet?.automationId || inline?.properties?.['fd:submit']?.workflow?.automationId || 'auto_claims_fnol'
      : null;
    const entry = {
      path, automationId, created: false, migrated: false, kept: false, previewed: false, published: false, url: `${pages}${path}`,
    };
    documents.push(entry);
    if (onlyRemove) {
      entry.kept = page !== null;
      entry.inline = Boolean(inline);
      log(`${path}: ${inline ? 'holds the form JSON inline' : `${page === null ? 'not in DA' : 'doesn\'t hold the form inline'}`} (not written: --only-remove)`);
      // eslint-disable-next-line no-continue
      continue;
    }
    if (page !== null && !force) {
      entry.kept = true;
      entry.inline = Boolean(inline);
      log(`${path}: already in DA ${inline ? 'with the form JSON inline' : `linking ${readFormLink(page) || 'no form'}`}, kept (use --force to replace it with the form JSON inline)`);
    } else {
      // eslint-disable-next-line no-await-in-loop
      await save(`${path}.html`, formPage(form(automationId ? { automationId } : {})), 'text/html');
      entry.created = page === null;
      entry.migrated = page !== null;
      entry.inline = true;
      const from = sheet ? `, automation ${automationId} from ${sheetPath}` : '';
      log(`${path}: ${page === null ? 'saved in DA' : 'replaced'}: a form block with the form JSON inline${automationId ? ` (fd:submit: ${automationId}${from})` : ' (fd:submit: review links only)'}`);
    }
    // eslint-disable-next-line no-await-in-loop
    if (await admin(entry, 'preview', path) && (sheetLive || pageLive)) await admin(entry, 'live', path);
  }

  const removed = [];
  if (removeSheets || onlyRemove) {
    const notInline = documents.filter((d) => !d.inline);
    if (notInline.length) {
      log(`The sheets stay: ${notInline.map((d) => d.path).join(' and ')} ${notInline.length === 1 ? "doesn't" : "don't"} hold the form inline yet (use --force)`);
    } else {
      // admin.hlx.page refuses to unpublish or unpreview while the DA source exists: delete it
      // first. A 404 (not live, not previewed, not in DA) counts as done, so a re-run finishes.
      const done = (response) => response.ok || response.status === 404;
      for (let i = 0; i < SHEET_LAYOUT.length; i += 1) {
        const { path, source: sourceFile } = SHEET_LAYOUT[i];
        const result = {
          path, inDa: false, deleted: false, unpublished: false, unpreviewed: false,
        };
        removed.push(result);
        /* eslint-disable no-await-in-loop */
        result.inDa = await read(sourceFile) !== null;
        if (result.inDa) {
          const deleted = await fetchImpl(source(sourceFile), { method: 'DELETE', headers: auth });
          result.deleted = done(deleted);
          if (!result.deleted) result.error = `deleting in DA failed (${failure(deleted)})`;
        } else {
          result.deleted = true;
        }
        if (result.deleted) {
          const live = await fetchImpl(adminUrl('live', path), { method: 'DELETE', headers: adminHeaders });
          result.unpublished = done(live);
          const preview = await fetchImpl(adminUrl('preview', path), { method: 'DELETE', headers: adminHeaders });
          result.unpreviewed = done(preview);
          if (!result.unpublished) result.error = `unpublishing failed (${failure(live)})`;
          else if (!result.unpreviewed) result.error = `removing the preview failed (${failure(preview)})`;
        }
        /* eslint-enable no-await-in-loop */
        log(`${path}: ${result.error || `${result.inDa ? 'deleted in DA' : 'not in DA'}, unpublished, removed from preview`}`);
      }
    }
  }
  return { documents, removed };
}

/** What a run would do, without sending anything (--dry-run). */
export function plan({
  org, site, removeSheets = false, onlyRemove = false,
}) {
  const lines = [`In DA ${org}/${site}:`];
  if (onlyRemove) {
    lines.push(`  check that ${DA_DOCUMENTS.map((d) => d.path).join(' and ')} hold the form JSON inline (not written or previewed)`);
  }
  (onlyRemove ? [] : DA_DOCUMENTS).forEach(({ name, path }) => {
    lines.push(`  write ${path}.html: a form block with the form JSON inline${name === 'claim'
      ? ' (fd:submit automationId: the one in /forms/claim.json\'s submit-action-workflow tab, else the current page\'s, else auto_claims_fnol; statusLabels "Automated review", "Approved")'
      : ' (fd:submit: resumeOnly; statusLabels "Decision recorded")'}`);
    lines.push(`    only if it doesn't exist, or with --force; then preview ${path}, and publish it if ${path}.json or ${path} is published`);
  });
  if (removeSheets || onlyRemove) {
    lines.push('  then, once both hold the form inline, remove the sheet layout:');
    SHEET_LAYOUT.forEach(({ path, source }) => lines.push(`    ${path}: delete ${source} in DA, then DELETE live, DELETE preview`));
  } else {
    lines.push('  the sheet layout stays (add --remove-sheets to remove it)');
  }
  return lines.join('\n');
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
    removeSheets: flags.has('--remove-sheets'),
    onlyRemove: flags.has('--only-remove'),
    dryRun: flags.has('--dry-run'),
  };
}

async function main() {
  loadEnv();
  const options = args(process.argv.slice(2));
  const [org, site] = String(options.site || '').split('/');
  if (!org || !site) {
    process.stderr.write('Usage: npm run da:seed -- --site {org}/{site} [--ref {branch}] [--force] [--remove-sheets] [--only-remove] [--dry-run]\n');
    process.exit(1);
  }
  if (options.mode) {
    throw new Error('--mode is gone: the forms carry no submit metadata now. Switch your browser instead: open a form page once with ?workflow-env=local (npm run local:aws) or ?workflow-env=gateway (npm start); ?workflow-env=prod switches back.');
  }
  if (options.dryRun) {
    process.stdout.write(`${plan({
      org, site, removeSheets: options.removeSheets, onlyRemove: options.onlyRemove,
    })}\n\n`);
    DA_DOCUMENTS.forEach(({ name, path, form }) => {
      process.stdout.write(`--- ${org}/${site}${path}.html\n${formPage(form(name === 'claim' ? { automationId: 'auto_claims_fnol' } : {}))}\n`);
    });
    return;
  }
  process.stdout.write(`${plan({
    org, site, removeSheets: options.removeSheets, onlyRemove: options.onlyRemove,
  })}\n`
    + 'In a da.live tab, open the browser console and run: copy(adobeIMS.getAccessToken().token)\n');
  const token = await askSecret('Paste the token (not shown, not stored): ');
  if (!token) throw new Error('No token');
  const { documents, removed } = await seed({
    org,
    site,
    token,
    ref: options.ref,
    force: options.force,
    removeSheets: options.removeSheets,
    onlyRemove: options.onlyRemove,
    daAdmin: process.env.DA_ADMIN_URL || undefined,
    aemAdmin: process.env.AEM_ADMIN_URL || undefined,
    log: (line) => process.stdout.write(`  ${line}\n`),
  });
  const claim = documents.find((r) => r.path === '/forms/claim');
  const review = documents.find((r) => r.path === '/forms/review');
  const where = WORKFLOW_CLOUD.collector ? `the project's cloud deployment (WORKFLOW_CLOUD in blocks/form/constant.js; ${WORKFLOW_CLOUD.collector})` : 'the Forms Submission Service (forms.adobe.com)';
  process.stdout.write(`\nThe forms submit to ${where}. To test them locally, open ${claim.url} once with`
    + ' ?workflow-env=local (npm run local:aws) or ?workflow-env=gateway (npm start); ?workflow-env=prod switches back.\n'
    + `For adjuster review links of the laptop demo, set REVIEW_FORM_URL=${review.url} in hackathon/.env and restart.\n`);
  if ([...documents, ...removed].some((r) => r.error)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
