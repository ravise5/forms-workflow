/*
 * Clients for the workflow gateway's admin API and for form content.
 *
 * Form content (listing forms, binding an automation to a form):
 *  - Local mode: the dev server's /dev-content API, a subset of the DA admin API.
 *  - Experience Workspace: the DA admin API (https://admin.da.live/list|source/{org}/{site}/…)
 *    with the user's IMS token. UNVERIFIED: not exercised in this project. It assumes form
 *    definitions are stored as JSON files under `formsPath`; UE forms live in AEM instead.
 */
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || `Request failed (HTTP ${status})`);
    this.status = status;
    this.body = body;
  }
}

export function createApi(base, getToken) {
  async function request(method, path, { json, form } = {}) {
    const headers = { authorization: `Bearer ${getToken()}` };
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
  return {
    base,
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

function jsonUpload(definition) {
  const body = new FormData();
  body.append('data', new Blob([JSON.stringify(definition, null, 2)], { type: 'application/json' }), 'form.json');
  return body;
}

/**
 * @param {Object} options
 * @param {'local'|'ew'} options.mode
 * @param {Function} options.getToken
 * @param {Object} [options.context] - DA App SDK context ({org, repo, ...})
 * @param {string} [options.formsPath] - Folder holding the form definitions
 */
export function createContent({
  mode, getToken, context = {}, formsPath = '/hackathon/demo/forms',
}) {
  const local = mode === 'local';
  const base = local ? `${window.location.origin}/dev-content` : 'https://admin.da.live';
  const site = local ? '' : `/${context.org}/${context.repo}`;
  const auth = () => ({ authorization: `Bearer ${getToken()}` });
  // local demo pages sit next to the forms folder:
  // /hackathon/demo/forms/claim.json → /hackathon/demo/claim.html
  const pageUrl = (path) => (local ? `${window.location.origin}${path.replace('/forms/', '/').replace(/\.json$/, '.html')}` : null);

  async function getDefinition(path) {
    const response = await fetch(`${base}/source${site}${path}`, { headers: auth() });
    if (!response.ok) throw new ApiError(response.status, { message: `Couldn't read ${path} (HTTP ${response.status})` });
    return response.json();
  }

  return {
    mode,
    location: local ? 'local dev server' : `DA: ${context.org}/${context.repo}${formsPath}`,
    async listForms() {
      const response = await fetch(`${base}/list${site}${formsPath}`, { headers: auth() });
      if (!response.ok) throw new ApiError(response.status, { message: `Couldn't list forms (HTTP ${response.status})` });
      const items = (await response.json()).filter((item) => item.ext === 'json');
      return Promise.all(items.map(async (item) => {
        const path = item.path.slice(site.length);
        return describeForm(path, await getDefinition(path), pageUrl(path));
      }));
    },
    async getForm(path) {
      return describeForm(path, await getDefinition(path), pageUrl(path));
    },
    /** Sets fd:submit.workflow.automationId on the form definition. */
    async bindAutomation(path, automationId) {
      const updated = setAutomation(await getDefinition(path), automationId);
      const response = await fetch(`${base}/source${site}${path}`, { method: local ? 'PUT' : 'POST', headers: auth(), body: jsonUpload(updated) });
      if (!response.ok) throw new ApiError(response.status, { message: `Couldn't update the form (HTTP ${response.status})` });
      return {
        note: local ? 'The local form now uses this automation.' : 'Saved in DA. Preview and publish the form so the site uses it.',
      };
    },
  };
}
