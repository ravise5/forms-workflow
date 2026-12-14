/*
 * Clients for the workflow gateway's admin API and for form content.
 *
 * Form content (listing forms, binding an automation to a form):
 *  - Local mode: the dev server's /dev-content API, a subset of the DA admin API.
 *  - Experience Workspace: the DA admin API (https://admin.da.live/list|source/{org}/{site}/…)
 *    with the user's IMS token, then a preview through https://admin.hlx.page. Forms are DA
 *    sheets (a form tab plus a `submit-action-workflow` tab), usually placed on a page whose form
 *    block links the sheet, or documents with the form JSON embedded in the form block (ew.js),
 *    under /forms. Tested against a stand-in for DA (scripts/fake-da.js); UE forms live in AEM
 *    instead.
 */
import {
  clearSheetWorkflow, isFormDefinition, pagesRef, readFormDocument, readFormLink, readSheetForm,
  sheetWorkflowProblem, writeFormDocument, writeSheetWorkflow,
} from './ew.js';

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || `Request failed (HTTP ${status})`);
    this.status = status;
    this.body = body;
  }
}

/**
 * Splits NDJSON text into complete lines (parsed) and the unfinished rest.
 * @returns {{events: Array, rest: string}}
 */
export function splitLines(buffer) {
  const lines = buffer.split('\n');
  const rest = lines.pop();
  return { events: lines.filter((line) => line.trim()).map((line) => JSON.parse(line)), rest };
}

/**
 * @param {string} base - The admin API's base URL
 * @param {Function} getToken
 * @param {Object} [options]
 * @param {string} [options.site] - "{org}/{site}": the AWS workflow API serves several sites
 */
export function createApi(base, getToken, { site } = {}) {
  const siteHeader = site ? { 'x-forms-site': site } : {};
  async function request(method, path, { json, form } = {}) {
    const headers = { authorization: `Bearer ${getToken()}`, ...siteHeader };
    let body;
    if (json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (form) {
      body = form;
    }
    let response;
    try {
      response = await fetch(`${base}${path}`, { method, headers, body });
    } catch (e) {
      throw new ApiError(0, { message: `The workflow gateway is unreachable (${base})` });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(response.status, data);
    return data;
  }
  /**
   * POST that reports progress: the gateway streams {phase} lines, then {result} or {error}.
   * Falls back to a plain JSON answer. An aborted signal rejects with an AbortError.
   */
  async function stream(path, json, { signal, onPhase = () => {} } = {}) {
    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${getToken()}`, 'content-type': 'application/json', accept: 'application/x-ndjson', ...siteHeader,
        },
        body: JSON.stringify(json),
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new ApiError(0, { message: `The workflow gateway is unreachable (${base})` });
    }
    if (!(response.headers.get('content-type') || '').includes('ndjson')) {
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new ApiError(response.status, data);
      return data;
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let outcome = null;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const { value, done } = await reader.read();
      if (done) break;
      const { events, rest } = splitLines(buffer + value);
      buffer = rest;
      events.filter((event) => event.phase).forEach((event) => onPhase(event.phase));
      outcome = events.find((event) => !event.phase) || outcome;
    }
    if (outcome?.error) throw new ApiError(outcome.error.status, outcome.error);
    if (!outcome) throw new ApiError(0, { message: 'The gateway closed the connection before answering' });
    return outcome.result;
  }
  return {
    base,
    stream,
    get: (path) => request('GET', path),
    post: (path, json = {}) => request('POST', path, { json }),
    put: (path, json) => request('PUT', path, { json }),
    patch: (path, json) => request('PATCH', path, { json }),
    del: (path) => request('DELETE', path),
    postForm: (path, form) => request('POST', path, { form }),
  };
}

const FIELD_TYPES_WITHOUT_DATA = ['button', 'plain-text', 'panel', 'image', 'heading', 'captcha'];

/** Lists a form definition's data fields (adaptive form JSON: items, or :items/:itemsOrder). */
export function formFields(definition) {
  const fields = [];
  const visit = (node) => {
    const children = Array.isArray(node?.items) ? node.items
      : (node?.[':itemsOrder'] || []).map((key) => node[':items'][key]);
    children.forEach((item) => {
      if (!item) return;
      if (item.name && !FIELD_TYPES_WITHOUT_DATA.includes(item.fieldType)) {
        fields.push({
          name: item.name, label: item.label?.value || item.name, fieldType: item.fieldType,
        });
      }
      visit(item);
    });
  };
  visit(definition);
  return fields;
}

function describeForm(path, definition, pageUrl) {
  const workflow = definition?.properties?.['fd:submit']?.workflow || {};
  return {
    path,
    title: definition?.title || path.split('/').pop(),
    fields: formFields(definition),
    actionName: definition?.properties?.['fd:submit']?.actionName || null,
    automationId: workflow.automationId || null,
    resumeOnly: Boolean(workflow.resumeOnly),
    pageUrl,
  };
}

/**
 * A DA sheet form, described like an adaptive form (`kind: 'sheet'`). `unsupported`: why
 * Activate couldn't point it at an automation (e.g. it submits to a SharePoint spreadsheet).
 */
function describeSheetForm(path, sheet, pageUrl, unsupported = null) {
  return {
    path,
    title: sheet.title || path.split('/').pop().replace(/\.json$/, ''),
    fields: sheet.fields,
    actionName: sheet.automationId || sheet.resumeOnly ? 'workflow' : null,
    automationId: sheet.automationId,
    resumeOnly: sheet.resumeOnly,
    pageUrl,
    kind: 'sheet',
    unsupported,
  };
}

function setAutomation(definition, automationId) {
  const copy = structuredClone(definition);
  copy.properties ??= {};
  const submit = copy.properties['fd:submit'] || {};
  copy.properties['fd:submit'] = {
    ...submit,
    actionName: 'workflow',
    workflow: { ...(submit.workflow || {}), automationId },
  };
  return copy;
}

/**
 * The form definition without its automation, when fd:submit.workflow.automationId is
 * `automationId` (after that automation is deleted); null when it points elsewhere.
 * @returns {{definition: Object|null, current: string|null}} current: what it points at
 */
export function clearAutomation(definition, automationId) {
  const current = definition?.properties?.['fd:submit']?.workflow?.automationId || null;
  if (!current || current !== automationId) return { definition: null, current };
  const copy = structuredClone(definition);
  delete copy.properties['fd:submit'].workflow.automationId;
  return { definition: copy, current };
}

function upload(text, type, name) {
  const body = new FormData();
  body.append('data', new Blob([text], { type }), name);
  return body;
}

const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content;

/**
 * @param {Object} options
 * @param {'local'|'ew'} options.mode
 * @param {Function} options.getToken - Token for the content API (the IMS token in EW)
 * @param {Object} [options.context] - DA App SDK context ({org, repo, ref, ...})
 * @param {string} [options.formsPath] - Folder holding the forms
 */
export function createContent({
  mode, getToken, context = {}, formsPath,
}) {
  const local = mode === 'local';
  const folder = formsPath || (local ? '/hackathon/demo/forms' : '/forms');
  // the da-admin and aem-admin meta tags only exist in smoke tests (a stand-in for DA)
  const base = local ? `${window.location.origin}/dev-content` : (meta('da-admin') || 'https://admin.da.live');
  const aemAdmin = meta('aem-admin') || 'https://admin.hlx.page';
  const site = local ? '' : `/${context.org}/${context.repo}`;
  const auth = () => ({ authorization: `Bearer ${getToken()}` });
  const ref = pagesRef(window.location.hostname, meta('pages-ref'));
  const pageUrl = (path) => {
    // local demo pages sit next to the forms folder:
    // /hackathon/demo/forms/claim.json → /hackathon/demo/claim.html
    if (local) return `${window.location.origin}${path.replace('/forms/', '/').replace(/\.json$/, '.html')}`;
    return `https://${ref}--${context.repo}--${context.org}.aem.page${path.replace(/\.html$/, '')}`;
  };
  // a DA document is known by its page path (/forms/claim, as FSS and automations name it) or
  // its source path (/forms/claim.html); .json files are sheets or form definitions
  const isDocument = (path) => !path.endsWith('.json');
  const sourcePath = (path) => (isDocument(path) && !path.endsWith('.html') ? `${path}.html` : path);
  const fileName = (path) => sourcePath(path).split('/').pop();

  async function read(path) {
    const response = await fetch(`${base}/source${site}${sourcePath(path)}`, { headers: auth() });
    if (!response.ok) throw new ApiError(response.status, { message: `Couldn't read ${path} (HTTP ${response.status})` });
    return isDocument(path) ? response.text() : response.json();
  }

  /** The form definition in a document's form block, or a JSON file that is one (not a sheet). */
  function definitionOf(path, source) {
    const definition = isDocument(path) ? readFormDocument(source) : source;
    if (!isFormDefinition(definition)) {
      throw new ApiError(422, { message: `${path} doesn't hold an adaptive form definition` });
    }
    return definition;
  }

  const sheetOf = (path, source) => (!isDocument(path) && !isFormDefinition(source)
    ? readSheetForm(source) : null);

  /**
   * A form, from its source: a DA sheet form (shown on the page that links it), or an adaptive
   * form (a document with the JSON inline, or a JSON file).
   */
  function describe(path, source, page = null) {
    const sheet = sheetOf(path, source);
    if (sheet) {
      const problem = sheetWorkflowProblem(source);
      return describeSheetForm(path, sheet, page ? pageUrl(page) : null, problem);
    }
    return { ...describeForm(path, definitionOf(path, source), pageUrl(path)), kind: isDocument(path) ? 'document' : 'form' };
  }

  /** Previews (`preview`) or publishes (`live`) a DA path; DA sites need both headers. */
  async function aem(action, path) {
    const url = `${aemAdmin}/${action}/${context.org}/${context.repo}/main${path.replace(/\.html$/, '')}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...auth(), 'x-content-source-authorization': `Bearer ${getToken()}` },
      referrerPolicy: 'unsafe-url',
    });
    if (!response.ok) throw new ApiError(response.status, { message: `${action === 'live' ? 'Publishing' : 'Preview'} failed (HTTP ${response.status})` });
  }

  return {
    mode,
    location: local ? 'local dev server' : `DA: ${context.org}/${context.repo}${folder}`,
    async listForms() {
      const response = await fetch(`${base}/list${site}${folder}`, { headers: auth() });
      if (!response.ok) throw new ApiError(response.status, { message: `Couldn't list forms in ${folder} (HTTP ${response.status})` });
      // DA lowercases paths; documents (.html) hold a form block, .json files are sheets or forms
      const items = (await response.json()).filter((item) => item.ext === 'json' || (!local && item.ext === 'html'));
      const paths = items.map((item) => item.path.slice(site.length).replace(/\.html$/, ''));
      const fromFolder = await Promise.all(paths.map((path) => read(path).catch(() => null)));
      const sources = new Map(paths.map((path, index) => [path, fromFolder[index]]));
      // pages whose form block links a sheet: the sheet is the form, the page shows it
      const pageOf = new Map();
      sources.forEach((source, path) => {
        const linked = isDocument(path) && source ? readFormLink(source, context) : null;
        if (linked && !pageOf.has(linked)) pageOf.set(linked, path);
      });
      const elsewhere = [...pageOf.keys()].filter((path) => !sources.has(path));
      const outside = await Promise.all(elsewhere.map((path) => read(path).catch(() => null)));
      elsewhere.forEach((path, index) => sources.set(path, outside[index]));
      const forms = [...sources].map(([path, source]) => {
        try {
          return source && (!isDocument(path) || readFormDocument(source))
            ? describe(path, source, pageOf.get(path)) : null;
        } catch (e) {
          // a page without a form, or a sheet that isn't a form: nothing the app can automate
          return null;
        }
      });
      return forms.filter(Boolean);
    },
    async getForm(path) {
      const source = await read(path);
      let page = null;
      if (sheetOf(path, source)) {
        // the page next to the sheet, when it links it (npm run da:seed's layout)
        const candidate = path.replace(/\.json$/, '');
        const html = await read(candidate).catch(() => null);
        page = html && readFormLink(html, context) === path ? candidate : null;
      }
      return describe(path, source, page);
    },
    /**
     * Sets the form's automation: fd:submit.workflow.automationId, or a sheet form's
     * `submit-action-workflow` tab. In DA, also previews the page, or previews and publishes the
     * sheet (pages link the published sheet).
     */
    async bindAutomation(path, automationId) {
      const source = await read(path);
      const document = isDocument(path);
      const sheet = !document && !isFormDefinition(source) && readSheetForm(source);
      let body;
      if (sheet) {
        let workbook;
        try {
          workbook = writeSheetWorkflow(source, automationId, { action: path });
        } catch (e) {
          throw new ApiError(422, { message: e.message });
        }
        body = upload(JSON.stringify(workbook), 'application/json', fileName(path));
      } else {
        const updated = setAutomation(definitionOf(path, source), automationId);
        body = document
          ? upload(writeFormDocument(source, updated), 'text/html', fileName(path))
          : upload(JSON.stringify(updated, null, 2), 'application/json', 'form.json');
      }
      const response = await fetch(`${base}/source${site}${sourcePath(path)}`, { method: 'PUT', headers: auth(), body });
      if (!response.ok) throw new ApiError(response.status, { message: `Couldn't update the form (HTTP ${response.status})` });
      if (local) return { note: 'The local form now uses this automation.' };
      try {
        await aem('preview', path);
        if (sheet) await aem('live', path);
        return {
          note: sheet ? 'Saved in DA, previewed and published: the form submits to this automation on aem.page and aem.live.'
            : 'Saved in DA and previewed. Publish the page when it\'s ready for everyone.',
        };
      } catch (e) {
        return { note: `Saved in DA, but ${e.message}. ${sheet ? 'Preview and publish the sheet' : 'Preview the page'} from DA.` };
      }
    },
    /**
     * After an automation is deleted: clears the form's automation if it's still that one (a
     * sheet's AutomationId, or fd:submit.workflow.automationId), then previews (and, for a sheet,
     * publishes) it as bindAutomation does. A form that points elsewhere is left alone.
     * @returns {Promise<{changed: boolean, current: string|null, note: string}>}
     */
    async unbindAutomation(path, automationId) {
      const source = await read(path);
      const document = isDocument(path);
      const sheet = !document && !isFormDefinition(source) && readSheetForm(source);
      let body;
      let current;
      if (sheet) {
        const cleared = clearSheetWorkflow(source, automationId);
        current = cleared.current;
        if (cleared.workbook) body = upload(JSON.stringify(cleared.workbook), 'application/json', fileName(path));
      } else {
        const cleared = clearAutomation(definitionOf(path, source), automationId);
        current = cleared.current;
        if (cleared.definition) {
          body = document
            ? upload(writeFormDocument(source, cleared.definition), 'text/html', fileName(path))
            : upload(JSON.stringify(cleared.definition, null, 2), 'application/json', 'form.json');
        }
      }
      if (!body) {
        return {
          changed: false,
          current,
          note: current ? `${path} submits to another automation (${current}): left as it is.` : `${path} didn't point at it.`,
        };
      }
      const response = await fetch(`${base}/source${site}${sourcePath(path)}`, { method: 'PUT', headers: auth(), body });
      if (!response.ok) throw new ApiError(response.status, { message: `Couldn't update ${path} (HTTP ${response.status})` });
      const cleared = `${path} no longer points at it`;
      if (local) return { changed: true, current, note: `${cleared} (local dev server).` };
      try {
        await aem('preview', path);
        if (sheet) await aem('live', path);
        return { changed: true, current, note: sheet ? `${cleared}: saved in DA, previewed and published.` : `${cleared}: saved in DA and previewed. Publish the page to update aem.live.` };
      } catch (e) {
        return { changed: true, current, note: `${cleared} in DA, but ${e.message}. ${sheet ? 'Preview and publish the sheet' : 'Preview the page'} from DA.` };
      }
    },
  };
}
