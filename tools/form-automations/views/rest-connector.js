// Custom REST connectors in the Connections screen: add one (base URL, auth, default headers,
// timeout), define its actions by hand or by importing a cURL command (parsing only, no AI), and
// test an action: the app shows the exact request the gateway made (credentials masked) and the
// response. Credentials are write-only: they go to the gateway and are only ever shown masked.
import {
  badge, busy, button, definitionList, details, field, formatDate, h, jsonBlock, setContent,
} from '../dom.js';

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
      ...(auth.type !== 'none' && { credential: value }),
    });
    sync();
    app.toast(`${connection.name} added. Now add its actions.`);
    onAdded(connection);
  }, app));
  return h(
    'article',
    { class: 'fa-card fa-card-wide', dataset: { panel: 'add-rest' } },
    h('h3', {}, 'Add a custom REST connector'),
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

function restCredentialForm(app, connection, onDone) {
  const inputs = credentialInputs(connection.auth);
  const save = button('Save credential', null, { kind: 'primary' });
  save.addEventListener('click', busy(save, async () => {
    await app.api.put(`connections/${connection.id}/credential`, { value: inputs.read() });
    app.toast(`${connection.name}: credential stored. It can't be viewed again.`);
    onDone();
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form' },
    inputs.fields,
    h('p', { class: 'fa-help' }, 'Write-only: stored encrypted on the gateway and only shown masked.'),
    h('div', { class: 'fa-actions' }, save, button('Cancel', onDone)),
  );
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** Editor for one action: by hand, or prefilled from a cURL command. */
export function actionEditor(app, connection, { action, onSaved, onCancel }) {
  const editing = Boolean(action);
  const slot = h('div', { class: 'fa-action-editor-body' });
  const curl = h('textarea', {
    rows: 3, class: 'fa-code', spellcheck: 'false', placeholder: `curl ${connection.baseUrl}/items/{id} -H 'x-api-key: …'`,
  });
  const importNotes = h('div', {});
  let read = () => ({});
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
    const body = h('textarea', {
      rows: 6, class: 'fa-code', spellcheck: 'false', placeholder: '{"text": "{{text}}"}', dataset: { field: 'body' },
    });
    body.value = draft.body === undefined ? '' : JSON.stringify(draft.body, null, 2);
    const bodyField = field('JSON body template', body, 'Use "{{param}}" in strings; a whole "{{param}}" keeps the value\'s type.');
    const syncBody = () => { bodyField.hidden = method.value === 'GET'; };
    method.addEventListener('change', syncBody);
    syncBody();
    const params = h('ul', { class: 'fa-param-rows' });
    const addParam = (p = {}) => {
      const required = h('input', { type: 'checkbox', checked: p.required !== false, 'aria-label': 'Required' });
      const row = h(
        'li',
        { class: 'fa-param-row', dataset: { param: p.name || '' } },
        h('input', { value: p.name || '', placeholder: 'name', 'aria-label': 'Parameter name' }),
        h('select', { value: p.type || 'string', 'aria-label': 'Type' }, PARAM_TYPES.map((t) => h('option', { value: t }, t))),
        h('label', { class: 'fa-check' }, required, ' required'),
        h('input', { value: p.description || '', placeholder: 'description', 'aria-label': 'Description' }),
        h('button', {
          type: 'button', class: 'fa-icon-button', 'aria-label': 'Remove parameter', onClick: () => row.remove(),
        }, '×'),
      );
      params.append(row);
    };
    (draft.params || []).forEach(addParam);
    const readParams = () => [...params.children].map((row) => {
      const [paramName, , paramDescription] = row.querySelectorAll('input');
      return {
        name: paramName.value.trim(),
        type: row.querySelector('select').value,
        required: row.querySelector('input[type="checkbox"]').checked,
        description: paramDescription.value,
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
        field('Path', path, `Relative to ${connection.baseUrl}. Placeholders like {{policyNumber}} are filled from the parameters, encoded.`),
      ),
      h('div', { class: 'fa-field' }, h('label', {}, 'Query parameters'), query.el),
      h('div', { class: 'fa-field' }, h('label', {}, 'Headers'), headers.el),
      bodyField,
      h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Parameters'), h('p', { class: 'fa-help' }, 'The inputs a workflow step (or an agent) gives this action.'), params, h('div', { class: 'fa-actions' }, button('+ Parameter', () => addParam()), detect)),
      h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Response'), h('p', { class: 'fa-help' }, 'Pick output fields by path. Without any, the response body\'s fields are the output. httpStatus is always added.'), mapping.el, h('div', { class: 'fa-field-row' }, field('Success status codes', success), field('Idempotency header', idempotency, 'Retries for POST and PATCH only happen when this is set.'))),
    );
  };
  fill(action || {});
  const importButton = button('Import', null);
  importButton.addEventListener('click', busy(importButton, async () => {
    const { action: draft, notes } = await app.api.post(`connections/${connection.id}/import-curl`, { command: curl.value });
    fill(draft);
    setContent(importNotes, h(
      'div',
      { class: 'fa-notice', dataset: { imported: draft.name } },
      `Imported ${draft.method} ${draft.path}. Check the parameters and response, then save.`,
      notes.length ? h('ul', { class: 'fa-notes' }, notes.map((n) => h('li', {}, n))) : null,
    ));
  }, app));
  const save = button(editing ? 'Save action' : 'Add action', null, { kind: 'primary' });
  save.addEventListener('click', busy(save, async () => {
    const body = read();
    const updated = editing
      ? await app.api.put(`connections/${connection.id}/actions/${encodeURIComponent(action.name)}`, body)
      : await app.api.post(`connections/${connection.id}/actions`, body);
    app.toast(`${connection.name}: action ${body.name} saved.`);
    onSaved(updated, body.name);
  }, app));
  const curlPanel = details(
    'Import from cURL',
    h('p', { class: 'fa-help' }, 'Paste a request from the API\'s docs. It\'s parsed, not sent; credentials in it are left out. {id}, {{id}} and :id become parameters.'),
    curl,
    h('div', { class: 'fa-actions' }, importButton),
  );
  curlPanel.open = !editing;
  return h(
    'div',
    { class: 'fa-inline-form fa-action-editor', dataset: { panel: 'rest-action' } },
    h('h4', {}, editing ? `Edit ${action.name}` : 'New action'),
    curlPanel,
    importNotes,
    slot,
    h('div', { class: 'fa-actions' }, save, button('Cancel', onCancel)),
  );
}

function sampleValue(param) {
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
        ? h('textarea', { rows: 2, class: 'fa-code', dataset: { param: p.name } })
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

/** A custom REST connector: settings, actions, test panel. */
export function restCard(app, connection, rerender, { openEditor = false } = {}) {
  const card = h('article', { class: 'fa-card fa-card-wide fa-card-rest', dataset: { connection: connection.id, type: 'rest' } });
  const render = (mode = null, arg = null) => {
    let panel = null;
    if (mode === 'test') panel = restTestPanel(app, connection, { actionName: arg, onClose: () => render() });
    if (mode === 'credential') panel = restCredentialForm(app, connection, rerender);
    if (mode === 'action') {
      panel = actionEditor(app, connection, {
        action: arg,
        onSaved: (updated) => {
          Object.assign(connection, updated);
          render();
        },
        onCancel: () => render(),
      });
    }
    const remove = button('Remove', null, { kind: 'quiet' });
    remove.addEventListener('click', busy(remove, async () => {
      // eslint-disable-next-line no-alert
      if (!window.confirm(`Remove ${connection.name}? Its credential is deleted.`)) return;
      await app.api.del(`connections/${connection.id}`);
      app.toast(`${connection.name} removed.`);
      rerender();
    }, app));
    const removeAction = async (action) => {
      // eslint-disable-next-line no-alert
      if (!window.confirm(`Delete the action ${action.name}?`)) return;
      Object.assign(connection, await app.api.del(`connections/${connection.id}/actions/${encodeURIComponent(action.name)}`));
      render();
    };
    const actions = connection.actions || [];
    setContent(
      card,
      h(
        'header',
        { class: 'fa-card-head' },
        h('h3', {}, connection.name),
        h(
          'div',
          { class: 'fa-badges' },
          badge('REST', 'info', 'Custom REST connector'),
          connection.connected ? badge('Connected', 'positive') : badge('Not connected', 'negative'),
          connection.mock ? badge('Mock', 'neutral', 'A local mock API, not a real account') : null,
        ),
      ),
      connection.description ? h('p', { class: 'fa-muted' }, connection.description) : null,
      definitionList([
        ['Id', h('code', {}, connection.id)],
        ['Base URL', h('code', {}, connection.baseUrl)],
        ['Auth', authLabel(connection.auth)],
        ['Credential', connection.credential ? h('code', { class: 'fa-masked' }, connection.credential.masked) : null],
        ['Default headers', Object.keys(connection.defaultHeaders || {}).length ? Object.keys(connection.defaultHeaders).join(', ') : null],
        ['Timeout', `${(connection.timeoutMs || 10000) / 1000} s`],
        ['Connected by', connection.connectedBy],
        ['Last test', connection.lastTest && `${connection.lastTest.tool}: ${connection.lastTest.ok ? `HTTP ${connection.lastTest.status}` : connection.lastTest.error || 'failed'} · ${formatDate(connection.lastTest.at)}`],
      ]),
      h('h4', {}, `Actions (${actions.length})`),
      actions.length ? h('ul', { class: 'fa-action-list' }, actions.map((a) => h(
        'li',
        { dataset: { action: a.name } },
        methodBadge(a.method),
        h('code', { class: 'fa-action-path' }, a.path),
        h('strong', {}, a.name),
        a.description ? h('span', { class: 'fa-muted' }, a.description) : null,
        h(
          'span',
          { class: 'fa-actions fa-action-buttons' },
          button('Test', () => render('test', a.name)),
          button('Edit', () => render('action', a)),
          h('button', {
            type: 'button', class: 'fa-icon-button', 'aria-label': `Delete ${a.name}`, onClick: () => removeAction(a),
          }, '×'),
        ),
      ))) : h('p', { class: 'fa-muted' }, 'No actions yet. Add one by hand or import it from a cURL command.'),
      panel || h(
        'div',
        { class: 'fa-actions' },
        button('+ Add action', () => render('action'), { kind: actions.length ? 'secondary' : 'primary' }),
        actions.length ? button('Test an action', () => render('test')) : null,
        connection.auth?.type !== 'none' ? button(connection.connected ? 'Replace credential' : 'Connect', () => render('credential')) : null,
        remove,
      ),
    );
  };
  render(openEditor ? 'action' : null);
  return card;
}
