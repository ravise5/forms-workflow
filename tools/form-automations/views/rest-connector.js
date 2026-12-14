// Custom REST connectors in the Connections screen: add one (base URL, auth, default headers,
// timeout), define its actions by hand or by importing a cURL command (parsing only, no AI), and
// test an action: the app shows the exact request the gateway made (credentials masked) and the
// response. Credentials are write-only: they go to the gateway and are only ever shown masked.
import {
  badge, busy, button, field, h, jsonBlock, setContent,
} from '../dom.js';
import {
  fixParameter, makeParameter, previewRequest, renameParameter, requestFields, suggestName,
} from './curl-params.js';

export const REST_AUTH = [
  ['none', 'None'],
  ['api_key', 'API key'],
  ['bearer', 'Bearer token'],
  ['basic', 'Basic (user name and password)'],
  ['oauth2', 'OAuth 2.0 client credentials'],
];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PARAM_TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object'];
const SAMPLES = {
  policyNumber: 'P-88231',
  claimId: 'sub_test',
  text: 'Test note from Form Automations.',
  email: 'maya@example.com',
};

export function authLabel(auth = {}) {
  if (auth.type === 'api_key') return `API key in ${auth.in === 'query' ? 'query parameter' : 'header'} ${auth.name}`;
  if (auth.type === 'oauth2') return `OAuth 2.0 client credentials (${auth.tokenUrl})`;
  return (REST_AUTH.find(([v]) => v === auth.type) || [null, auth.type])[1];
}

const methodBadge = (method) => h('span', { class: `fa-method fa-method-${String(method).toLowerCase()}` }, method);

/** Rows of [key, value] inputs, e.g. query parameters or headers. */
function pairRows(entries, {
  keyLabel, valueLabel, keyPlaceholder, valuePlaceholder,
}) {
  const list = h('div', { class: 'fa-pair-rows' });
  const add = (k = '', v = '') => {
    const row = h(
      'div',
      { class: 'fa-inline-row fa-pair-row' },
      h('input', { value: k, placeholder: keyPlaceholder, 'aria-label': keyLabel }),
      h('input', { value: v, placeholder: valuePlaceholder, 'aria-label': valueLabel }),
      h('button', {
        type: 'button', class: 'fa-icon-button', 'aria-label': `Remove ${keyLabel.toLowerCase()}`, onClick: () => row.remove(),
      }, '×'),
    );
    list.append(row);
  };
  Object.entries(entries || {}).forEach(([k, v]) => add(k, v));
  return {
    el: h('div', {}, list, button(`+ ${keyLabel}`, () => add())),
    read: () => Object.fromEntries([...list.children]
      .map((row) => [...row.querySelectorAll('input')].map((i) => i.value.trim()))
      .filter(([k]) => k)),
  };
}

/** The fields for a REST connector's credential, for its auth type. */
function credentialInputs(auth) {
  const secret = (label, placeholder) => h('input', {
    type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder, 'aria-label': label,
  });
  if (auth.type === 'basic') {
    const user = h('input', { autocomplete: 'off', 'aria-label': 'User name' });
    const pass = secret('Password', '');
    return { fields: [field('User name', user), field('Password', pass)], read: () => ({ username: user.value, password: pass.value }) };
  }
  if (auth.type === 'oauth2') {
    const id = h('input', { autocomplete: 'off', 'aria-label': 'Client ID' });
    const pass = secret('Client secret', '');
    return { fields: [field('Client ID', id), field('Client secret', pass)], read: () => ({ clientId: id.value, clientSecret: pass.value }) };
  }
  if (auth.type === 'none') return { fields: [], read: () => null };
  const label = auth.type === 'bearer' ? 'Bearer token' : 'API key';
  const input = secret(label, label);
  return { fields: [field(label, input)], read: () => input.value };
}

/** Form to add a custom REST connector; `preset` fills it (a "Ready to connect" suggestion). */
export function addRestForm(app, { preset = {}, onAdded, onCancel }) {
  const name = h('input', { value: preset.name || '', placeholder: 'e.g. Acme Policy Admin', required: true });
  const id = h('input', { value: preset.type === 'rest' ? preset.id || '' : '', placeholder: 'from the name' });
  const description = h('input', { value: preset.description || '' });
  const baseUrl = h('input', {
    type: 'url', value: preset.baseUrl || '', placeholder: 'https://api.example.com/v1', required: true,
  });
  const authType = h('select', { value: preset.auth?.type || 'api_key' }, REST_AUTH.map(([v, label]) => h('option', { value: v }, label)));
  const keyIn = h('select', { value: preset.auth?.in || 'header' }, h('option', { value: 'header' }, 'Header'), h('option', { value: 'query' }, 'Query parameter'));
  const keyName = h('input', { value: preset.auth?.name || 'x-api-key' });
  const tokenUrl = h('input', { type: 'url', value: preset.auth?.tokenUrl || '', placeholder: 'https://login.example.com/oauth2/token' });
  const scope = h('input', { value: preset.auth?.scope || '' });
  const clientAuth = h('select', {}, h('option', { value: 'basic' }, 'Basic header'), h('option', { value: 'body' }, 'In the request body'));
  const apiKeyFields = h('div', { class: 'fa-field-row' }, field('Send the key in', keyIn), field('Name', keyName));
  const oauthFields = h('div', {}, field('Token URL', tokenUrl), h('div', { class: 'fa-field-row' }, field('Scope', scope), field('Client authentication', clientAuth)));
  const credentialSlot = h('div', {});
  const authOf = () => {
    if (authType.value === 'api_key') return { type: 'api_key', in: keyIn.value, name: keyName.value.trim() };
    if (authType.value === 'oauth2') {
      return {
        type: 'oauth2', tokenUrl: tokenUrl.value.trim(), scope: scope.value.trim(), clientAuth: clientAuth.value,
      };
    }
    return { type: authType.value };
  };
  let credential = null;
  const sync = () => {
    apiKeyFields.hidden = authType.value !== 'api_key';
    oauthFields.hidden = authType.value !== 'oauth2';
    credential = credentialInputs({ type: authType.value });
    const hint = preset.credentialHint ? `Local demo key: ${preset.credentialHint}. ` : '';
    setContent(credentialSlot, credential.fields, credential.fields.length
      ? h('p', { class: 'fa-help' }, `${hint}Write-only: stored encrypted on the gateway, never shown again.`) : null);
  };
  authType.addEventListener('change', sync);
  sync();
  const headers = pairRows(preset.defaultHeaders, {
    keyLabel: 'Header', valueLabel: 'Value', keyPlaceholder: 'e.g. x-tenant', valuePlaceholder: 'value (not a secret)',
  });
  const timeout = h('input', {
    type: 'number', min: 1, max: 30, value: String((preset.timeoutMs || 10000) / 1000),
  });
  const add = button('Add connector', null, { kind: 'primary' });
  add.addEventListener('click', busy(add, async () => {
    const value = credential.read();
    const auth = authOf();
    const empty = value === null || value === '' || (typeof value === 'object' && Object.values(value).some((v) => !v));
    if (auth.type !== 'none' && empty) throw new Error('Enter the credential');
    const connection = await app.api.post('connections', {
      type: 'rest',
      name: name.value,
      ...(id.value.trim() && { id: id.value.trim() }),
      description: description.value,
      baseUrl: baseUrl.value.trim(),
      auth,
      defaultHeaders: headers.read(),
      timeoutMs: Math.round(Number(timeout.value || 10) * 1000),
      mock: Boolean(preset.mock || /^http:\/\/localhost/.test(baseUrl.value)),
      // a REST preset (Slack, Email, Salesforce): the gateway adds its actions
      ...(preset.preset && { preset: preset.preset }),
      ...(auth.type !== 'none' && { credential: value }),
    });
    sync();
    app.toast(`${connection.name} added. Now add its actions.`);
    onAdded(connection);
  }, app));
  return h(
    'article',
    { class: 'fa-card fa-card-wide', dataset: { panel: 'add-rest' } },
    h('h3', {}, preset.preset ? `Connect ${preset.name}` : 'Add a custom REST connector'),
    h('p', { class: 'fa-muted' }, 'For any REST API, including ones with no MCP server. You define the actions; nothing is generated. The gateway makes every request, adds the credential, and only calls this base URL.'),
    h(
      'div',
      { class: 'fa-form-grid' },
      field('Name', name),
      field('Id (optional)', id),
      field('Description', description),
      field('Base URL', baseUrl, 'Every action\'s path is relative to it; requests can\'t leave it.'),
      field('Authentication', authType),
      apiKeyFields,
      oauthFields,
      credentialSlot,
      field('Timeout (seconds)', timeout),
    ),
    h('div', { class: 'fa-field' }, h('label', {}, 'Default headers'), headers.el, h('p', { class: 'fa-help' }, 'Sent with every action. Put credentials in Authentication instead.')),
    h('div', { class: 'fa-actions' }, add, button('Cancel', onCancel)),
  );
}

/** Stores (or replaces) a REST connector's credential; onDone(saved). */
function restCredentialForm(app, connection, onDone) {
  const inputs = credentialInputs(connection.auth);
  const save = button('Save credential', null, { kind: 'primary' });
  save.addEventListener('click', busy(save, async () => {
    await app.api.put(`connections/${connection.id}/credential`, { value: inputs.read() });
    app.toast(`${connection.name}: credential stored. It can't be viewed again.`);
    await onDone(true);
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form', dataset: { panel: 'credential' } },
    h('h4', {}, connection.connected ? 'Replace credential' : 'Connect'),
    inputs.fields,
    h('p', { class: 'fa-help' }, 'Write-only: stored encrypted on the gateway, never shown again.'),
    h('div', { class: 'fa-actions' }, save, button('Cancel', () => onDone(false))),
  );
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

function showExample(value) {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function readExample(text) {
  const raw = text.trim();
  if (!raw) return undefined;
  if (/^(-?\d+(\.\d+)?|true|false|null|\[.*\]|\{.*\})$/s.test(raw)) {
    try {
      return JSON.parse(raw);
    } catch (e) {
      // plain text
    }
  }
  return raw;
}

/** A sample value in one line, for the values table. */
function sampleText(value) {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/**
 * Editor for one action: by hand, or prefilled from a cURL command, with every value of the
 * request listed (filled in per automation, or fixed) and a live preview of the request.
 * @param {Object} options - {action (to edit), draft (to start from), importing (show the cURL
 *   box), onSaved, onCancel, onSubmit (instead of saving to the connector), submitLabel,
 *   baseUrl() (for a connector that isn't saved yet)}
 */
export function actionEditor(app, connection, {
  action, draft: initial, importing = false, onSaved, onCancel, onSubmit, submitLabel, baseUrl,
  examples = [],
}) {
  const editing = Boolean(action);
  const base = () => (baseUrl ? baseUrl() : connection.baseUrl);
  const slot = h('div', { class: 'fa-action-editor-body' });
  const values = h('div', { class: 'fa-request-values', dataset: { panel: 'request-values' } });
  const preview = h('pre', { class: 'fa-json fa-request-live', dataset: { panel: 'request-preview' } });
  const curl = h('textarea', {
    rows: 4, class: 'fa-code', spellcheck: 'false', placeholder: `curl ${base()}/items/{id} -H 'x-api-key: …'`, 'aria-label': 'cURL command',
  });
  const importNotes = h('div', {});
  let read = () => ({});
  let refreshTimer = null;
  const refresh = () => {
    let current;
    try {
      current = read();
    } catch (e) {
      preview.textContent = e.message;
      return;
    }
    preview.textContent = previewRequest(base(), current);
    const rows = requestFields(current);
    const taken = (current.params || []).map((p) => p.name);
    const choose = (row, mode) => {
      if (mode === (row.param ? 'param' : 'fixed')) return;
      // eslint-disable-next-line no-use-before-define
      if (mode === 'param') fill(makeParameter(read(), row, suggestName(row, taken)));
      // eslint-disable-next-line no-use-before-define
      else fill(fixParameter(read(), row));
    };
    const rename = (row) => {
      // eslint-disable-next-line no-alert
      const name = window.prompt(`New name for {{${row.param}}}`, row.param);
      if (!name || name.trim() === row.param) return;
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name.trim()) || taken.includes(name.trim())) {
        app.toast('A parameter name is letters, digits and _, starting with a letter, and not used yet', 'negative');
        return;
      }
      // eslint-disable-next-line no-use-before-define
      fill(renameParameter(read(), row.param, name.trim()));
    };
    const filled = rows.filter((r) => r.param).length;
    setContent(
      values,
      rows.length ? [
        h(
          'div',
          { class: 'fa-request-values-head' },
          h('h4', { class: 'fa-values-title' }, 'Values in the request'),
          h('span', { class: 'fa-muted' }, `${filled} filled in per automation, ${rows.length - filled} fixed`),
        ),
        h('p', { class: 'fa-help' }, 'Filled in per automation: each workflow step that uses this action gives a value; the sample is kept for tests. Fixed: the same in every request.'),
        filled ? h('p', { class: 'fa-values-where', dataset: { hint: 'map-in-automation' } }, 'You\'ll map these to form fields in each automation that uses this action.') : null,
        h('table', { class: 'fa-table fa-values-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Value'), h('th', {}, 'Sample'), h('th', {}, 'In each request'))), h('tbody', {}, rows.map((row) => {
          const mode = row.param ? 'param' : 'fixed';
          const canFix = !row.param || row.value !== undefined;
          return h(
            'tr',
            { dataset: { value: row.id, key: row.key, mode } },
            h('td', {}, h('code', {}, row.key), row.where === 'body' ? null : h('span', { class: 'fa-muted' }, ` ${row.where}`)),
            h('td', { class: 'fa-values-sample', title: row.value === undefined ? '' : String(typeof row.value === 'string' ? row.value : JSON.stringify(row.value)) }, row.value === undefined ? h('span', { class: 'fa-muted' }, 'no sample') : sampleText(row.value)),
            h(
              'td',
              { class: 'fa-values-mode' },
              h('div', { class: 'fa-seg', role: 'group', 'aria-label': `${row.key}: in each request` }, [['param', 'Filled in per automation'], ['fixed', 'Fixed']].map(([value, label]) => h('button', {
                type: 'button',
                class: 'fa-values-choice',
                'aria-pressed': String(mode === value),
                disabled: value === 'fixed' && !canFix,
                title: value === 'fixed' && !canFix ? 'No sample value to fix it to: edit the body instead' : undefined,
                dataset: { choice: value },
                onClick: () => choose(row, value),
              }, label))),
              row.param ? h('button', {
                type: 'button', class: 'fa-button fa-button-link fa-param-name', title: 'Rename this parameter', onClick: () => rename(row),
              }, `{{${row.param}}} ✎`) : null,
            ),
          );
        }))),
      ] : null,
    );
  };
  const scheduleRefresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 150);
  };
  slot.addEventListener('input', scheduleRefresh);
  slot.addEventListener('change', scheduleRefresh);
  slot.addEventListener('click', (e) => {
    if (e.target.closest('.fa-icon-button, button')) scheduleRefresh();
  });
  const fill = (draft = {}) => {
    const name = h('input', { value: draft.name || '', placeholder: 'e.g. get_policy', dataset: { field: 'name' } });
    const description = h('input', { value: draft.description || '', placeholder: 'What it does (agents read this)', dataset: { field: 'description' } });
    const method = h('select', { value: draft.method || 'GET', dataset: { field: 'method' } }, METHODS.map((m) => h('option', { value: m }, m)));
    const path = h('input', { value: draft.path || '/', placeholder: '/policies/{{policyNumber}}', dataset: { field: 'path' } });
    const query = pairRows(draft.query, {
      keyLabel: 'Query parameter', valueLabel: 'Value', keyPlaceholder: 'name', valuePlaceholder: 'value or {{param}}',
    });
    const headers = pairRows(draft.headers, {
      keyLabel: 'Header', valueLabel: 'Value', keyPlaceholder: 'name', valuePlaceholder: 'value or {{param}}',
    });
    const encoding = h(
      'select',
      { value: draft.bodyEncoding === 'form' ? 'form' : 'json', dataset: { field: 'bodyEncoding' }, 'aria-label': 'Body encoding' },
      h('option', { value: 'json' }, 'JSON'),
      h('option', { value: 'form' }, 'Form fields (x-www-form-urlencoded)'),
    );
    const body = h('textarea', {
      rows: 7, class: 'fa-code', spellcheck: 'false', placeholder: '{"text": "{{text}}"}', dataset: { field: 'body' },
    });
    body.value = draft.body === undefined ? '' : JSON.stringify(draft.body, null, 2);
    const bodyField = h(
      'div',
      { class: 'fa-field' },
      h('div', { class: 'fa-field-row fa-body-head' }, h('label', {}, 'Body'), encoding),
      body,
      h('p', { class: 'fa-help' }, 'JSON: use "{{param}}" in strings; a whole "{{param}}" keeps the value\'s type. Form fields: a JSON object of field → value, sent as application/x-www-form-urlencoded (Twilio and Mailgun style).'),
    );
    const syncBody = () => { bodyField.hidden = method.value === 'GET'; };
    method.addEventListener('change', syncBody);
    syncBody();
    const params = h('ul', { class: 'fa-param-rows' });
    const addParam = (p = {}) => {
      const required = h('input', { type: 'checkbox', checked: p.required !== false, 'aria-label': 'Required' });
      const row = h(
        'li',
        // a default (e.g. a migrated Slack connector's channel) isn't edited here, but kept
        { class: 'fa-param-row', dataset: { param: p.name || '', default: p.default === undefined ? '' : JSON.stringify(p.default) } },
        h('input', { value: p.name || '', placeholder: 'name', 'aria-label': 'Parameter name' }),
        h('select', { value: p.type || 'string', 'aria-label': 'Type' }, PARAM_TYPES.map((t) => h('option', { value: t }, t))),
        h('label', { class: 'fa-check' }, required, ' required'),
        h('input', { value: p.description || '', placeholder: 'description', 'aria-label': 'Description' }),
        h('input', {
          value: showExample(p.example), placeholder: 'example', 'aria-label': 'Example', class: 'fa-param-example',
        }),
        h('button', {
          type: 'button', class: 'fa-icon-button', 'aria-label': 'Remove parameter', onClick: () => row.remove(),
        }, '×'),
      );
      params.append(row);
    };
    (draft.params || []).forEach(addParam);
    const readParams = () => [...params.children].map((row) => {
      const [paramName, , paramDescription, example] = row.querySelectorAll('input');
      const value = readExample(example.value);
      return {
        name: paramName.value.trim(),
        type: row.querySelector('select').value,
        required: row.querySelector('input[type="checkbox"]').checked,
        description: paramDescription.value,
        ...(value !== undefined && { example: value }),
        ...(row.dataset.default && { default: JSON.parse(row.dataset.default) }),
      };
    }).filter((p) => p.name);
    const detect = button('Find {{parameters}}', () => {
      const known = new Set(readParams().map((p) => p.name));
      const text = [path.value, body.value, ...Object.entries(query.read()).flat(), ...Object.entries(headers.read()).flat()].join(' ');
      const found = [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);
      [...new Set(found)].filter((n) => !known.has(n)).forEach((n) => addParam({ name: n }));
    });
    const mapping = pairRows(draft.response?.fields, {
      keyLabel: 'Output field', valueLabel: 'Response path', keyPlaceholder: 'e.g. status', valuePlaceholder: 'e.g. data.status or items[0].id',
    });
    const success = h('input', { value: (draft.successStatus || []).join(', '), placeholder: 'any 2xx' });
    const idempotency = h('input', { value: draft.idempotencyHeader || '', placeholder: 'e.g. Idempotency-Key' });
    read = () => {
      let parsedBody;
      if (method.value !== 'GET' && body.value.trim()) {
        try {
          parsedBody = JSON.parse(body.value);
        } catch (e) {
          throw new Error('The body must be valid JSON (put {{placeholders}} inside strings)');
        }
      }
      return {
        name: name.value.trim(),
        description: description.value,
        method: method.value,
        path: path.value.trim(),
        query: query.read(),
        headers: headers.read(),
        ...(parsedBody !== undefined && { body: parsedBody }),
        bodyEncoding: encoding.value,
        params: readParams(),
        response: { fields: mapping.read() },
        successStatus: success.value.split(/[\s,]+/).filter(Boolean).map(Number),
        idempotencyHeader: idempotency.value.trim() || null,
      };
    };
    setContent(
      slot,
      h('div', { class: 'fa-field-row' }, field('Name', name), field('Description', description)),
      h(
        'div',
        { class: 'fa-request-line' },
        field('Method', method),
        field('Path', path, `Relative to ${base()}. Placeholders like {{policyNumber}} are filled from the parameters, encoded.`),
      ),
      h('div', { class: 'fa-field' }, h('label', {}, 'Query parameters'), query.el),
      h('div', { class: 'fa-field' }, h('label', {}, 'Headers'), headers.el),
      bodyField,
      h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Parameters'), h('p', { class: 'fa-help' }, 'The inputs a workflow step (or an agent) gives this action. The example is used in tests and shown to agents.'), params, h('div', { class: 'fa-actions' }, button('+ Parameter', () => addParam()), detect)),
      h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Response'), h('p', { class: 'fa-help' }, 'Pick output fields by path. Without any, the response body\'s fields are the output. httpStatus is always added.'), mapping.el, h('div', { class: 'fa-field-row' }, field('Success status codes', success), field('Idempotency header', idempotency, 'Retries for POST and PATCH only happen when this is set.'))),
    );
    refresh();
  };
  fill(initial || action || {});
  const importBox = h(
    'div',
    { class: 'fa-curl-box', dataset: { panel: 'curl-import' }, hidden: !importing },
    h('label', {}, 'Paste a cURL command from the API\'s docs'),
    h('p', { class: 'fa-help' }, 'It\'s read, not sent. Credentials in it are left out of the action. {id}, {{id}} and :id become parameters.'),
    curl,
    examples.length ? h(
      'div',
      { class: 'fa-curl-examples' },
      h('p', { class: 'fa-help' }, 'From the API\'s docs:'),
      examples.map((command, i) => h(
        'div',
        { class: 'fa-curl-example', dataset: { example: String(i) } },
        h('pre', { class: 'fa-json fa-curl', dataset: { curl: '' } }, command),
        button('Use this example', () => {
          curl.value = command;
          curl.focus();
        }, { kind: 'link' }),
      )),
    ) : null,
  );
  const importButton = button('Import', null, { kind: 'primary' });
  importBox.append(h('div', { class: 'fa-actions' }, importButton));
  importButton.addEventListener('click', busy(importButton, async () => {
    const { action: draft, notes } = await app.api.post(`connections/${connection.id}/import-curl`, { command: curl.value });
    fill(draft);
    importBox.hidden = true;
    setContent(importNotes, h(
      'div',
      { class: 'fa-notice', dataset: { imported: draft.name } },
      `Imported ${draft.method} ${draft.path}. Check which values each automation fills in (below), the response, then save.`,
      notes.length ? h('ul', { class: 'fa-notes' }, notes.map((n) => h('li', {}, n))) : null,
    ));
  }, app));
  const save = button(submitLabel || (editing ? 'Save action' : 'Add action'), null, { kind: 'primary' });
  save.addEventListener('click', busy(save, async () => {
    const body = read();
    if (onSubmit) {
      await onSubmit(body);
      return;
    }
    const updated = editing
      ? await app.api.put(`connections/${connection.id}/actions/${encodeURIComponent(action.name)}`, body)
      : await app.api.post(`connections/${connection.id}/actions`, body);
    app.toast(`${connection.name}: action ${body.name} saved.`);
    onSaved(updated, body.name);
  }, app));
  const showImport = connection.id && !onSubmit
    ? button('Import from cURL', () => {
      importBox.hidden = false;
      curl.focus();
    }) : null;
  const el = h(
    'div',
    { class: 'fa-inline-form fa-action-editor', dataset: { panel: 'rest-action' } },
    h('div', { class: 'fa-section-head' }, h('h4', {}, editing ? `Edit ${action.name}` : 'New action'), importing ? null : showImport),
    importBox,
    importNotes,
    values,
    slot,
    h('div', { class: 'fa-field' }, h('label', {}, 'Request preview'), h('p', { class: 'fa-help' }, 'What this action sends, with {{parameters}} still in place. The connector adds the credential.'), preview),
    h('div', { class: 'fa-actions' }, save, onCancel ? button('Cancel', onCancel) : null),
  );
  el.readAction = () => read();
  el.fillAction = (draft) => fill(draft);
  return el;
}

const CURL_AUTH = REST_AUTH.filter(([v]) => v !== 'oauth2');

/**
 * A new connector from one pasted cURL command: base URL, sign-in type and first action are read
 * from it (parsing only, nothing is sent). A credential in the command is only stored when the
 * user ticks "Store this credential"; it's never put in the action.
 */
export function curlConnectorForm(app, {
  name: presetName = '', command: presetCommand = '', onAdded, onCancel,
}) {
  const card = h('article', { class: 'fa-card fa-card-wide', dataset: { panel: 'curl-connector' } });
  const command = h('textarea', {
    rows: 6,
    class: 'fa-code',
    spellcheck: 'false',
    'aria-label': 'cURL command',
    placeholder: "curl -X POST https://api.example.com/v1/messages -H 'Authorization: Bearer …' -H 'Content-Type: application/json' -d '{\"to\": \"…\"}'",
  });
  command.value = presetCommand;
  const intro = h('p', { class: 'fa-muted' }, `${presetName ? `Connect ${presetName}: ` : ''}paste a request from the API's docs or Postman ("Copy as cURL"). It's read here, not sent. You get a connector (base URL and sign-in) and its first action, then pick which values to fill in per run.`);
  const read = button('Read command', null, { kind: 'primary' });
  const showPaste = () => setContent(
    card,
    h('h3', {}, presetName ? `Import ${presetName} from cURL` : 'New connector from cURL'),
    intro,
    field('cURL command', command),
    h('div', { class: 'fa-actions' }, read, button('Cancel', onCancel)),
  );
  // eslint-disable-next-line no-use-before-define
  read.addEventListener('click', busy(read, async () => showDraft(await app.api.post('connections/import-curl', { command: command.value })), app));

  function showDraft(draft) {
    const name = h('input', { value: presetName || draft.connector.name, dataset: { field: 'connector-name' } });
    const id = h('input', { placeholder: draft.connector.id ? `from the name, e.g. ${draft.connector.id}` : 'from the name' });
    const baseUrl = h('input', { type: 'url', value: draft.connector.baseUrl, dataset: { field: 'base-url' } });
    const authType = h('select', { value: draft.connector.auth.type }, CURL_AUTH.map(([v, label]) => h('option', { value: v }, label)));
    const keyIn = h('select', { value: draft.connector.auth.in || 'header' }, h('option', { value: 'header' }, 'Header'), h('option', { value: 'query' }, 'Query parameter'));
    const keyName = h('input', { value: draft.connector.auth.name || 'x-api-key' });
    const apiKeyFields = h('div', { class: 'fa-field-row' }, field('Send the key in', keyIn), field('Name', keyName));
    const store = h('input', { type: 'checkbox', dataset: { field: 'store-credential' } });
    const { found } = draft.credential;
    const credentialBox = h('div', { class: 'fa-credential-found', dataset: { panel: 'credential-found' } });
    const sync = () => {
      apiKeyFields.hidden = authType.value !== 'api_key';
      // consent is given for the credential shown; a hidden box can't stay ticked
      store.checked = false;
      if (authType.value === 'none') setContent(credentialBox, null);
      else if (found && authType.value === draft.connector.auth.type) {
        setContent(
          credentialBox,
          h('p', {}, 'The command contains a credential: ', h('strong', {}, draft.credential.label), ' ', h('code', { class: 'fa-masked' }, draft.credential.masked)),
          h('label', { class: 'fa-check' }, store, ' Store this credential (encrypted on the gateway, never shown again)'),
          h('p', { class: 'fa-help' }, 'It\'s never put in the action, the workflow or the logs. Leave this unticked to drop it and add the credential later with Connect.'),
        );
      } else {
        setContent(credentialBox, h('p', { class: 'fa-help' }, 'No credential for this sign-in type in the command. Add it after creating the connector (Connect).'));
      }
    };
    authType.addEventListener('change', sync);
    sync();
    const authOf = () => (authType.value === 'api_key'
      ? { type: 'api_key', in: keyIn.value, name: keyName.value.trim() }
      : { type: authType.value });
    let previousBase = baseUrl.value.trim().replace(/\/+$/, '');
    const draftConnection = { name: name.value, baseUrl: previousBase, auth: draft.connector.auth };
    const editor = actionEditor(app, draftConnection, {
      draft: draft.action,
      baseUrl: () => baseUrl.value.trim().replace(/\/+$/, ''),
      submitLabel: 'Create connector and action',
      onSubmit: async (action) => {
        const auth = authOf();
        const connection = await app.api.post('connections', {
          type: 'rest',
          name: name.value,
          ...(id.value.trim() && { id: id.value.trim() }),
          baseUrl: baseUrl.value.trim(),
          auth,
          defaultHeaders: {},
          mock: /^http:\/\/(localhost|127\.0\.0\.1)/.test(baseUrl.value),
          actions: [action],
          curl: {
            command: command.value,
            storeCredential: credentialBox.contains(store) && store.checked,
          },
        });
        app.toast(`${connection.name} added with the action ${action.name}.${connection.connected ? ' Send a test request.' : ''}`);
        onAdded(connection, action.name);
      },
    });
    // keep the action's full URL when the base URL is edited: https://h/v1 + /a/b ⇄ https://h + /v1/a/b
    baseUrl.addEventListener('change', () => {
      const next = baseUrl.value.trim().replace(/\/+$/, '');
      const current = editor.readAction();
      const full = `${previousBase}${current.path}`;
      if (next && full.startsWith(next)) {
        editor.fillAction({ ...current, path: full.slice(next.length) || '/' });
        previousBase = next;
      } else {
        baseUrl.value = previousBase;
        app.toast('The base URL must be the start of the request\'s URL', 'negative');
      }
    });
    setContent(
      card,
      h('h3', {}, presetName ? `Import ${presetName} from cURL` : 'New connector from cURL'),
      draft.notes.length ? h('ul', { class: 'fa-notes' }, draft.notes.map((n) => h('li', {}, n))) : null,
      h('h4', {}, 'Connector'),
      h(
        'div',
        { class: 'fa-form-grid' },
        field('Name', name),
        field('Id (optional)', id),
        field('Base URL', baseUrl, 'Every action\'s path is relative to it; requests can\'t leave it. Edit it if the API\'s common prefix is longer or shorter.'),
        field('Sign-in', authType, 'Read from the command. Change it if it\'s wrong.'),
        apiKeyFields,
      ),
      credentialBox,
      editor,
      h('div', { class: 'fa-actions' }, button('Start again', showPaste), button('Cancel', onCancel)),
    );
  }
  showPaste();
  return card;
}

function sampleValue(param) {
  if (param.example !== undefined) return showExample(param.example);
  if (Object.hasOwn(SAMPLES, param.name)) return SAMPLES[param.name];
  return { number: '0', integer: '0', boolean: 'false' }[param.type] ?? '';
}

/** A request and its response, as the gateway reports them (credentials already masked). */
export function httpExchange(outcome) {
  if (!outcome?.request) return null;
  const { request, response } = outcome;
  let statusKind = 'neutral';
  if (outcome.ok) statusKind = 'positive';
  else if (outcome.status) statusKind = 'negative';
  return h(
    'div',
    { class: 'fa-http', dataset: { ok: String(Boolean(outcome.ok)) } },
    h(
      'div',
      { class: 'fa-badges' },
      badge(outcome.status ? `HTTP ${outcome.status}` : 'No response', statusKind),
      outcome.durationMs !== undefined ? badge(`${outcome.durationMs} ms`, 'neutral') : null,
      outcome.attempts > 1 ? badge(`${outcome.attempts} attempts`, 'notice') : null,
      outcome.error ? badge(outcome.error, 'negative') : null,
    ),
    h('h5', {}, 'Request'),
    h(
      'pre',
      { class: 'fa-json fa-http-request' },
      `${request.method} ${request.url}\n`,
      Object.entries(request.headers || {}).map(([k, v]) => `${k}: ${v}\n`),
      request.body !== undefined ? `\n${JSON.stringify(request.body, null, 2)}` : '',
    ),
    response ? [h('h5', {}, 'Response'), jsonBlock(response.body ?? null)] : null,
    outcome.output ? [h('h5', {}, 'Output (what later steps get)'), jsonBlock(outcome.output)] : null,
  );
}

/** Runs an action with sample inputs: the exact request (credentials masked) and the response. */
export function restTestPanel(app, connection, { actionName, onClose }) {
  const actions = connection.actions || [];
  const select = h('select', { value: actionName || actions[0]?.name, 'aria-label': 'Action' }, actions.map((a) => h('option', { value: a.name }, `${a.name} (${a.method} ${a.path})`)));
  const inputs = h('div', { class: 'fa-form-grid' });
  const result = h('div', { class: 'fa-test-result' });
  let controls = [];
  const sync = () => {
    const action = actions.find((a) => a.name === select.value);
    controls = (action?.params || []).map((p) => {
      const input = ['array', 'object'].includes(p.type)
        ? h('textarea', {
          rows: 2, class: 'fa-code', dataset: { param: p.name }, value: sampleValue(p),
        })
        : h('input', { value: sampleValue(p), dataset: { param: p.name } });
      return { p, input, el: field(`${p.name}${p.required ? '' : ' (optional)'}`, input, p.description || p.type) };
    });
    setContent(inputs, controls.map((c) => c.el));
    if (!controls.length) inputs.append(h('p', { class: 'fa-muted' }, 'No parameters.'));
  };
  select.addEventListener('change', sync);
  sync();
  const run = button('Send test request', null, { kind: 'primary' });
  run.addEventListener('click', busy(run, async () => {
    const args = {};
    controls.forEach(({ p, input }) => {
      const raw = input.value.trim();
      if (raw === '') return;
      if (['array', 'object'].includes(p.type)) {
        try {
          args[p.name] = JSON.parse(raw);
        } catch (e) {
          throw new Error(`${p.name} must be JSON`);
        }
      } else args[p.name] = raw;
    });
    const outcome = await app.api.post(`connections/${connection.id}/test`, { tool: select.value, arguments: args });
    setContent(result, httpExchange(outcome));
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form', dataset: { panel: 'rest-test' } },
    field('Action', select),
    inputs,
    h('p', { class: 'fa-help' }, 'Sent by the gateway with the stored credential and the header X-Adobe-Forms-Test: true.'),
    h('div', { class: 'fa-actions' }, run, button('Close', onClose)),
    result,
  );
}

/**
 * A REST connector's parts for the connection drawer: its buttons, its actions, its settings and
 * the panels (test, action editor, cURL import, credential) that open at the top of the drawer.
 * @param {Object} ctx - {showPanel(mode, arg), refresh()}
 */
export function restDetail(app, connection, ctx) {
  const actions = connection.actions || [];
  const removeAction = async (action) => {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Delete the action ${action.name}?`)) return;
    await app.api.del(`connections/${connection.id}/actions/${encodeURIComponent(action.name)}`);
    app.toast(`${connection.name}: action ${action.name} deleted.`);
    await ctx.refresh();
  };
  const panel = (mode, arg) => {
    if (mode === 'test') return restTestPanel(app, connection, { actionName: arg, onClose: () => ctx.showPanel(null) });
    if (mode === 'credential') {
      return restCredentialForm(app, connection, async (saved) => {
        if (saved) await ctx.refresh();
        else ctx.showPanel(null);
      });
    }
    if (mode === 'action' || mode === 'import') {
      return actionEditor(app, connection, {
        action: arg,
        importing: mode === 'import',
        examples: mode === 'import' ? ctx.examples || [] : [],
        onSaved: () => ctx.refresh(),
        onCancel: () => ctx.showPanel(null),
      });
    }
    return null;
  };
  const list = h(
    'section',
    { class: 'fa-sec', dataset: { sec: 'actions' } },
    h('h3', { class: 'fa-sec-title' }, `Actions (${actions.length})`),
    actions.length ? h('ul', { class: 'fa-tool-rows' }, actions.map((a) => h(
      'li',
      { class: 'fa-list-row', dataset: { action: a.name } },
      methodBadge(a.method),
      h(
        'div',
        { class: 'fa-grow' },
        h('div', {}, h('strong', { class: 'fa-mono' }, a.name), ' ', h('code', { class: 'fa-action-path' }, a.path)),
        a.description ? h('div', { class: 'fa-muted' }, a.description) : null,
      ),
      h(
        'span',
        { class: 'fa-actions fa-action-buttons' },
        button('Test', () => ctx.showPanel('test', a.name), { kind: 'small' }),
        button('Edit', () => ctx.showPanel('action', a), { kind: 'small' }),
        h('button', {
          type: 'button', class: 'fa-icon-button', 'aria-label': `Delete ${a.name}`, onClick: () => removeAction(a),
        }, '×'),
      ),
    ))) : h('p', { class: 'fa-empty' }, 'No actions yet: Add action, or paste a cURL command from the API\'s docs.'),
    h('p', { class: 'fa-help' }, 'Same input, same request. No AI.'),
  );
  return {
    buttons: [
      actions.length ? button('▷ Test action', () => ctx.showPanel('test'), { kind: 'primary' }) : null,
      button('+ Add action', () => ctx.showPanel('action'), { kind: actions.length ? 'secondary' : 'primary' }),
      button('Import from cURL', () => ctx.showPanel('import')),
    ],
    list,
    facts: [
      ['Id', h('code', {}, connection.id)],
      ['Base URL', h('code', {}, connection.baseUrl)],
      ['Sign-in', authLabel(connection.auth)],
      ['Default headers', Object.keys(connection.defaultHeaders || {}).length ? Object.keys(connection.defaultHeaders).join(', ') : null],
      ['Timeout', `${(connection.timeoutMs || 10000) / 1000} s`],
      ['Preset', connection.preset ? `${connection.preset}${connection.migratedFrom ? ' (migrated from the app connection)' : ''}` : null],
    ],
    panel,
  };
}
