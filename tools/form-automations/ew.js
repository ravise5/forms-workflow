/*
 * Experience Workspace helpers: where the workflow gateway is, and forms stored as DA documents.
 */

// the form block's endpoints; WORKFLOW_CLOUD.api is the workflow API of the cloud deployment
import { WORKFLOW_CLOUD } from '../../blocks/form/constant.js';

// Hackathon: the gateway runs on the developer's machine (`npm start` in hackathon/). In
// production this would be the Forms Submission Service.
export const LOCAL_GATEWAY = 'http://localhost:8787/adobe/forms/af/';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Normalizes a gateway base URL, or returns null when it isn't acceptable. Loopback URLs are always
 * accepted; other https URLs (e.g. a tunnel) only when the user typed them, because the user's
 * sign-in token is sent to the gateway and a link must not be able to redirect it.
 * @param {string} value
 * @param {{typed?: boolean, trusted?: boolean}} [options] - trusted: set by the server that
 *   served the app (meta tag)
 */
export function checkGatewayUrl(value, { typed = false, trusted = false } = {}) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch (e) {
    return null;
  }
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (!trusted && !loopback && !(typed && url.protocol === 'https:')) return null;
  url.search = '';
  url.hash = '';
  if (url.pathname === '/') url.pathname = '/adobe/forms/af/';
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}

/**
 * The gateway base URL: ?gateway= (loopback only; da.live passes its own query to the app), the
 * URL the user saved on the "gateway unreachable" screen (or in Platform › Gateway), the
 * `workflow-gateway` meta tag (added by the local dev server), the cloud deployment's workflow API
 * (WORKFLOW_CLOUD, when configured), then the local default.
 */
export function resolveGateway({
  query, meta, saved, cloud = WORKFLOW_CLOUD.api,
} = {}) {
  return checkGatewayUrl(query) || checkGatewayUrl(saved, { typed: true })
    || checkGatewayUrl(meta, { trusted: true }) || checkGatewayUrl(cloud, { trusted: true })
    || LOCAL_GATEWAY;
}

/** An adaptive form definition, not a DA sheet or other JSON. */
export function isFormDefinition(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
  if (json[':type'] === 'sheet' || json[':type'] === 'multi-sheet' || json[':names']) return false;
  return json.fieldType === 'form' || Array.isArray(json.items) || Array.isArray(json[':itemsOrder']);
}

/*
 * Forms as DA documents. Adaptive Forms authoring in DA isn't supported by AEM Forms (Universal
 * Editor is); this works because the form block also renders a definition embedded in the block
 * as code: a `form` block whose cell is <pre><code>{the form JSON}</code></pre>.
 */

const escapeHtml = (text) => String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * A DA document holding a form: the form block, then page metadata (title, and e.g.
 * workflow-gateway, which the form block reads).
 * @param {Object} definition - Adaptive form JSON
 * @param {Object<string, string>} [metadata]
 */
export function formDocument(definition, metadata = {}) {
  const rows = Object.entries(metadata).filter(([, value]) => value)
    .map(([key, value]) => `<div><div><p>${escapeHtml(key)}</p></div><div><p>${escapeHtml(value)}</p></div></div>`);
  return [
    '<body>',
    '  <header></header>',
    '  <main>',
    '    <div>',
    `      <div class="form"><div><div><pre><code>${escapeHtml(JSON.stringify(definition, null, 2))}</code></pre></div></div></div>`,
    rows.length ? `      <div class="metadata">${rows.join('')}</div>` : null,
    '    </div>',
    '  </main>',
    '  <footer></footer>',
    '</body>',
  ].filter((line) => line !== null).join('\n');
}

function formCode(doc) {
  return [...doc.querySelectorAll('.form pre code, .form code')][0] || null;
}

/** The form definition embedded in a DA document, or null. */
export function readFormDocument(html) {
  const code = formCode(new DOMParser().parseFromString(html, 'text/html'));
  if (!code) return null;
  try {
    return JSON.parse(code.textContent);
  } catch (e) {
    return null;
  }
}

/**
 * The DA document with its embedded form definition replaced; everything else is kept, including
 * whether the JSON was indented (as authors write it in DA) or on one line.
 */
export function writeFormDocument(html, definition) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const code = formCode(doc);
  if (!code) throw new Error('The document has no form block with an embedded form definition');
  code.textContent = JSON.stringify(definition, null, code.textContent.trim().includes('\n') ? 2 : undefined);
  return doc.body.outerHTML;
}

/**
 * The branch whose code renders the site's pages: from the app's own host when it's served by
 * AEM ({ref}--{site}--{org}.aem.page|live), else the `pages-ref` meta tag (local dev server,
 * EW_PAGES_REF), else main. Content is shared by all branches; the code isn't.
 */
export function pagesRef(hostname, meta) {
  const [, ref] = /^([a-z0-9-]+?)--[a-z0-9-]+--[a-z0-9-]+\.aem\.(?:page|live)$/i.exec(hostname || '') || [];
  return ref || meta || 'main';
}

/*
 * DA sheet forms: a workbook whose form tab lists the fields (Name, Type, Label, … as the form
 * block's document-based forms read them) and whose `submit-action-workflow` tab names the
 * automation (`Id | AutomationId`), which FSS reads. AEM delivers the `default` tab as the form
 * (`/forms/x.json`) and the other tabs only on request (`?sheet=submit-action-workflow`).
 */
export const FORM_SHEET = 'default';
export const WORKFLOW_SHEET = 'submit-action-workflow';
// optional: renames the status tracker's steps (Step | Label), read by the form block
export const LABELS_SHEET = 'workflow-labels';

const SHEET_FIELD_TYPES = {
  text: 'text-input',
  number: 'number-input',
  file: 'file-input',
  select: 'drop-down',
  textarea: 'multiline-input',
  'text-area': 'multiline-input',
  date: 'date-input',
  tel: 'telephone-input',
  radio: 'radio-group',
};
const SHEET_NON_DATA_TYPES = ['submit', 'reset', 'button', 'plain-text', 'plaintext', 'fieldset'];
// a sheet form's submit row pointing here submits to that spreadsheet, not through its tabs
const EXTERNAL_SUBMIT_SHEET = /sharepoint\.com|1drv\.ms|docs\.google\.com/;
const YES = /^(true|yes|y|x|1)$/i;

const rowType = (row) => String(row?.Type ?? row?.type ?? '').trim().toLowerCase();
const isFieldRows = (rows) => Array.isArray(rows) && rows.some((row) => row?.Name && rowType(row));

function sheetTabs(json) {
  if (json?.[':type'] === 'multi-sheet') return (json[':names'] || []).map((name) => [name, json[name]]);
  if (Array.isArray(json?.data)) return [[json[':sheetname'] || 'data', json]];
  return [];
}

/** The tab holding a sheet form's fields: `default`, else the first tab with Name and Type. */
export function sheetFormTab(json) {
  const candidates = sheetTabs(json).filter(([name, sheet]) => !name.startsWith('submit-action-')
    && !name.startsWith('private-') && isFieldRows(sheet?.data));
  return (candidates.find(([name]) => name === FORM_SHEET) || candidates[0] || [])[0] || null;
}

/**
 * A DA sheet as a form: its fields (for the wizard's field mapping) and its workflow, or null
 * when the sheet isn't a form (no tab with Name and Type columns).
 * @param {Object} json - The sheet's DA source (single or multi-sheet)
 */
export function readSheetForm(json) {
  const tab = sheetFormTab(json);
  if (!tab) return null;
  const rows = (json[':type'] === 'multi-sheet' ? json[tab] : json).data;
  const fields = rows.filter((row) => row?.Name && !SHEET_NON_DATA_TYPES.includes(rowType(row)))
    .map((row) => ({
      name: row.Name,
      label: row.Label || row.Name,
      fieldType: SHEET_FIELD_TYPES[rowType(row)] || rowType(row) || 'text-input',
    }));
  const submit = rows.find((row) => rowType(row) === 'submit');
  const workflow = json[':type'] === 'multi-sheet' ? json[WORKFLOW_SHEET]?.data?.[0] : null;
  const title = rows.find((row) => row?.Name === 'title' && ['plain-text', 'plaintext'].includes(rowType(row)));
  return {
    tab,
    title: title?.Value || title?.Label || null,
    fields,
    action: submit?.Action || '',
    automationId: String(workflow?.AutomationId ?? '').trim() || null,
    resumeOnly: YES.test(String(workflow?.ResumeOnly ?? '').trim()),
  };
}

/**
 * The DA sheet with its automation set: the `submit-action-workflow` tab (one row), and the
 * submit row's Action pointing at the workbook so FSS reads that tab. A single-sheet workbook
 * gets its form tab named `default`, which AEM keeps delivering as the form.
 * @param {Object} json - The sheet's DA source
 * @param {string} automationId
 * @param {Object} options
 * @param {string} options.action - The workbook's path, for a submit row without an Action
 * @returns {Object} the new DA source (multi-sheet)
 * @throws {Error} for a sheet that isn't a form, or one that submits to another spreadsheet
 */
export function writeSheetWorkflow(json, automationId, { action }) {
  const tab = sheetFormTab(json);
  if (!tab) throw new Error('This sheet isn\'t a form: no tab has Name and Type columns');
  let workbook;
  if (json[':type'] === 'multi-sheet') {
    if (tab !== FORM_SHEET) {
      throw new Error(`Name the form's tab "${FORM_SHEET}" first: AEM delivers that tab as the form when the workbook has several`);
    }
    workbook = structuredClone(json);
  } else {
    const {
      ':sheetname': ignored, ':type': type, ':private': hidden, ...sheet
    } = structuredClone(json);
    workbook = {
      [FORM_SHEET]: sheet, ':names': [FORM_SHEET], ':version': 3, ':type': 'multi-sheet',
    };
    if (hidden) workbook[':private'] = hidden;
  }
  const form = workbook[FORM_SHEET];
  const submitIndex = form.data.findIndex((row) => rowType(row) === 'submit');
  if (submitIndex < 0) throw new Error('The form has no submit button (a row whose Type is submit)');
  const submitAction = form.data[submitIndex].Action;
  if (submitAction && EXTERNAL_SUBMIT_SHEET.test(submitAction)) {
    throw new Error('The form submits to a SharePoint or Google spreadsheet (its submit row\'s Action); clear that Action to use an automation');
  }
  if (!submitAction) {
    form.data = form.data.map((row, index) => ({ ...row, Action: index === submitIndex ? action : (row.Action ?? '') }));
  }
  workbook[WORKFLOW_SHEET] = {
    total: 1, limit: 1, offset: 0, data: [{ Id: '1', AutomationId: automationId }],
  };
  if (!workbook[':names'].includes(WORKFLOW_SHEET)) workbook[':names'] = [...workbook[':names'], WORKFLOW_SHEET];
  return workbook;
}

/**
 * The DA sheet without its automation, when its `submit-action-workflow` tab points at
 * `automationId` (after that automation is deleted): the AutomationId is emptied, so the form
 * refuses to submit instead of submitting somewhere else. Null when the sheet points elsewhere.
 * @param {Object} json - The sheet's DA source
 * @param {string} automationId
 * @returns {{workbook: Object|null, current: string|null}} current: what it points at
 */
export function clearSheetWorkflow(json, automationId) {
  const tab = json?.[':type'] === 'multi-sheet' ? json[WORKFLOW_SHEET] : null;
  const row = tab?.data?.[0];
  const current = String(row?.AutomationId ?? '').trim() || null;
  if (!current || current !== automationId) return { workbook: null, current };
  const workbook = structuredClone(json);
  workbook[WORKFLOW_SHEET].data = [{ ...row, AutomationId: '' }, ...tab.data.slice(1)];
  return { workbook, current };
}

/**
 * Why a sheet form can't be pointed at an automation (writeSheetWorkflow would refuse it), or
 * null: shown in the wizard before anyone picks the form.
 */
export function sheetWorkflowProblem(json) {
  try {
    writeSheetWorkflow(json, 'check', { action: '/check.json' });
    return null;
  } catch (e) {
    return e.message;
  }
}

/**
 * The sheet a DA document's form block links to (the recommended way to place a sheet form on a
 * page): its path, when the link is relative or on the site's aem.page|live hosts; else null.
 * @param {string} html - The document's DA source
 * @param {Object} [site] - {org, repo}
 */
export function readFormLink(html, { org, repo } = {}) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const href = doc.querySelector('.form a[href]')?.getAttribute('href');
  if (!href) return null;
  try {
    const url = new URL(href, 'https://site.invalid');
    const ownHost = new RegExp(`^[a-z0-9-]+--${repo}--${org}\\.aem\\.(page|live)$`, 'i');
    if (url.hostname !== 'site.invalid' && !(org && repo && ownHost.test(url.hostname))) return null;
    return url.pathname.endsWith('.json') ? decodeURI(url.pathname) : null;
  } catch (e) {
    return null;
  }
}
