// Connections: MCP servers (tools for agent steps), custom REST connectors (actions for
// call_action steps and agent tools), app connections (Slack, Email, Salesforce actions), the LLM
// provider, the workflow engine and stored secrets.
import {
  badge, busy, button, definitionList, details, empty, field, formatDate, h, jsonBlock, setContent,
} from '../dom.js';
import { addRestForm, curlConnectorForm, restCard } from './rest-connector.js';

const SAMPLE_VALUES = {
  policyNumber: 'P-88231',
  incidentDate: () => new Date().toISOString().slice(0, 10),
  amount: 3400,
  photoCount: 2,
  email: 'maya@example.com',
  query: 'maya@example.com',
  firstname: 'Maya',
  lastname: 'Lopez',
  channel: '#claims-review',
  to: 'maya@example.com',
  subject: 'Test from Form Automations',
  text: 'Test message from Form Automations.',
};

/** Example arguments for a tool, from its input schema. */
function sampleArguments(tool) {
  const properties = tool?.inputSchema?.properties || {};
  const required = new Set(tool?.inputSchema?.required || []);
  return Object.fromEntries(Object.entries(properties)
    .filter(([name]) => required.has(name) || Object.hasOwn(SAMPLE_VALUES, name))
    .map(([name, spec]) => {
      const sample = SAMPLE_VALUES[name];
      if (sample !== undefined) return [name, typeof sample === 'function' ? sample() : sample];
      return [name, { number: 0, integer: 0, boolean: false }[spec.type] ?? ''];
    }));
}

const AUTH_LABELS = { none: 'None', bearer: 'Bearer token', headers: 'Custom headers' };

function mcpTestPanel(app, connection, onClose) {
  const tools = connection.tools || [];
  const tool = h('select', {}, tools.map((t) => h('option', { value: t.name }, t.title ? `${t.name} (${t.title})` : t.name)));
  const args = h('textarea', { rows: 8, spellcheck: 'false', class: 'fa-code' });
  const description = h('p', { class: 'fa-help' });
  const sync = () => {
    const selected = tools.find((t) => t.name === tool.value);
    args.value = JSON.stringify(sampleArguments(selected), null, 2);
    description.textContent = selected?.description || '';
  };
  tool.addEventListener('change', sync);
  sync();
  const result = h('div', { class: 'fa-test-result' });
  const run = button('Call tool', null, { kind: 'primary' });
  run.addEventListener('click', busy(run, async () => {
    let parsed;
    try {
      parsed = JSON.parse(args.value || '{}');
    } catch (e) {
      throw new Error('The arguments must be valid JSON');
    }
    const outcome = await app.api.post(`connections/${connection.id}/test`, { tool: tool.value, arguments: parsed });
    setContent(
      result,
      h(
        'div',
        { class: 'fa-badges' },
        outcome.isError ? badge('Tool error', 'negative') : badge('OK', 'positive'),
        badge(`${outcome.durationMs} ms`, 'neutral'),
        badge('called through the gateway; the credential stayed there', 'info'),
      ),
      jsonBlock(outcome.result),
    );
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form', dataset: { panel: 'mcp-test' } },
    field('Tool', tool),
    description,
    field('Arguments (JSON)', args),
    h('div', { class: 'fa-actions' }, run, button('Close', onClose)),
    result,
  );
}

function mcpCredentialForm(app, connection, onDone) {
  const headers = connection.auth?.headers || [];
  const inputs = connection.auth?.type === 'headers'
    ? headers.map((name) => [name, h('input', { type: 'password', autocomplete: 'off', placeholder: name })])
    : [['token', h('input', { type: 'password', autocomplete: 'off', placeholder: 'Bearer token' })]];
  const save = button('Save credential', null, { kind: 'primary' });
  save.addEventListener('click', busy(save, async () => {
    const value = connection.auth?.type === 'headers'
      ? Object.fromEntries(inputs.map(([name, input]) => [name, input.value]))
      : inputs[0][1].value;
    await app.api.put(`connections/${connection.id}/credential`, { value });
    app.toast(`${connection.name}: credential stored. It can't be viewed again.`);
    onDone();
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form' },
    inputs.map(([name, input]) => field(name === 'token' ? 'Bearer token' : name, input)),
    h('p', { class: 'fa-help' }, 'Write-only: stored encrypted on the gateway and only shown masked.'),
    h('div', { class: 'fa-actions' }, save, button('Cancel', onDone)),
  );
}

function mcpCard(app, connection, rerender) {
  const card = h('article', { class: 'fa-card fa-card-mcp', dataset: { connection: connection.id, type: 'mcp' } });
  const render = (mode = null) => {
    const discover = button('Refresh tools', null);
    discover.addEventListener('click', busy(discover, async () => {
      const updated = await app.api.post(`connections/${connection.id}/discover`);
      app.toast(`${connection.name}: ${updated.tools.length} tools.`);
      rerender();
    }, app));
    const remove = button('Remove', null, { kind: 'quiet' });
    remove.addEventListener('click', busy(remove, async () => {
      // eslint-disable-next-line no-alert
      if (!window.confirm(`Remove ${connection.name}? Its credential is deleted.`)) return;
      await app.api.del(`connections/${connection.id}`);
      app.toast(`${connection.name} removed.`);
      rerender();
    }, app));
    let panel = null;
    if (mode === 'test') panel = mcpTestPanel(app, connection, () => render());
    if (mode === 'credential') panel = mcpCredentialForm(app, connection, rerender);
    setContent(
      card,
      h(
        'header',
        { class: 'fa-card-head' },
        h('h3', {}, connection.name),
        h(
          'div',
          { class: 'fa-badges' },
          badge('MCP', 'info'),
          connection.connected ? badge('Connected', 'positive') : badge('Not connected', 'negative'),
          connection.mock ? badge('Mock', 'neutral', 'A local mock server, not a real account') : null,
        ),
      ),
      connection.description ? h('p', { class: 'fa-muted' }, connection.description) : null,
      definitionList([
        ['Id', h('code', {}, connection.id)],
        ['URL', h('code', {}, connection.url)],
        ['Auth', AUTH_LABELS[connection.auth?.type] || connection.auth?.type],
        ['Credential', connection.credential ? h('code', { class: 'fa-masked' }, connection.credential.masked) : null],
        ['Server', connection.server && [connection.server.title || connection.server.name, connection.server.version && ` ${connection.server.version}`]],
        ['Connected by', connection.connectedBy],
        ['Last test', connection.lastTest && `${connection.lastTest.tool}: ${connection.lastTest.ok ? 'ok' : connection.lastTest.error || 'tool error'} · ${formatDate(connection.lastTest.at)}`],
      ]),
      h(
        'div',
        { class: 'fa-tool-list', dataset: { tools: connection.id } },
        connection.discoveredAt
          ? (connection.tools || []).map((t) => h('span', { class: 'fa-tool-chip', title: t.description || '' }, t.name))
          : h('span', { class: 'fa-muted' }, 'Tools not discovered yet.'),
      ),
      panel || h(
        'div',
        { class: 'fa-actions' },
        connection.tools?.length ? button('Test a tool', () => render('test'), { kind: 'primary' }) : null,
        discover,
        connection.auth?.type !== 'none' ? button(connection.connected ? 'Replace credential' : 'Connect', () => render('credential')) : null,
        remove,
      ),
    );
  };
  render();
  return card;
}

/** Form to add an MCP server; `preset` fills it (a "Ready to connect" suggestion). */
function addMcpForm(app, { preset = {}, onAdded, onCancel }) {
  const name = h('input', { value: preset.name || '', placeholder: 'e.g. HubSpot', required: true });
  const id = h('input', { value: preset.id || '', placeholder: 'from the name', pattern: '[a-z][a-z0-9-]+' });
  const description = h('input', { value: preset.description || '' });
  const url = h('input', {
    type: 'url', value: preset.url || '', placeholder: 'https://mcp.example.com/mcp', required: true,
  });
  const authType = h(
    'select',
    { value: preset.auth?.type || 'bearer' },
    h('option', { value: 'bearer' }, 'Bearer token'),
    h('option', { value: 'headers' }, 'Custom headers'),
    h('option', { value: 'none' }, 'None'),
  );
  const token = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
  const tokenField = field('Bearer token', token, preset.credentialHint
    ? `Write-only: stored encrypted on the gateway, never shown again. Local demo token: ${preset.credentialHint}.`
    : 'Write-only: stored encrypted on the gateway, never shown again.');
  const headerRows = h('div', { class: 'fa-header-rows' });
  const addHeader = (headerName = '') => headerRows.append(h(
    'div',
    { class: 'fa-inline-row' },
    h('input', { value: headerName, placeholder: 'Header name, e.g. x-api-key', 'aria-label': 'Header name' }),
    h('input', {
      type: 'password', autocomplete: 'off', placeholder: 'Value', 'aria-label': 'Header value',
    }),
  ));
  addHeader('x-api-key');
  const headersField = h('div', {}, h('label', {}, 'Headers'), headerRows, button('+ Header', () => addHeader()), h('p', { class: 'fa-help' }, 'Values are write-only.'));
  const sync = () => {
    tokenField.hidden = authType.value !== 'bearer';
    headersField.hidden = authType.value !== 'headers';
  };
  authType.addEventListener('change', sync);
  sync();
  const add = button('Add and discover tools', null, { kind: 'primary' });
  add.addEventListener('click', busy(add, async () => {
    const rows = [...headerRows.children].map((row) => [...row.querySelectorAll('input')].map((i) => i.value.trim()));
    if (authType.value === 'bearer' && !token.value.trim()) throw new Error('Paste the Bearer token');
    let connection = await app.api.post('connections', {
      type: 'mcp',
      name: name.value,
      ...(id.value.trim() && { id: id.value.trim() }),
      description: description.value,
      url: url.value,
      mock: Boolean(preset.mock || /^http:\/\/localhost/.test(url.value)),
      auth: authType.value === 'headers' ? { type: 'headers', headers: rows.filter(([n]) => n).map(([n]) => n) } : { type: authType.value },
      ...(authType.value === 'bearer' && { credential: token.value }),
      ...(authType.value === 'headers' && { credential: Object.fromEntries(rows.filter(([n]) => n)) }),
    });
    token.value = '';
    try {
      connection = await app.api.post(`connections/${connection.id}/discover`);
      app.toast(`${connection.name} connected. Tools: ${connection.tools.map((t) => t.name).join(', ') || 'none'}.`);
    } catch (e) {
      app.toast(`${connection.name} added, but listing its tools failed: ${e.message}`, 'negative');
    }
    onAdded(connection);
  }, app));
  return h(
    'article',
    { class: 'fa-card fa-card-wide', dataset: { panel: 'add-mcp' } },
    h('h3', {}, 'Add an MCP server'),
    h('p', { class: 'fa-muted' }, 'Any MCP server reachable over Streamable HTTP. Agent steps can then use its tools; the gateway adds the credential to every call.'),
    h('div', { class: 'fa-form-grid' }, field('Name', name), field('Id (optional)', id), field('Description', description), field('URL', url), field('Authentication', authType), tokenField, headersField),
    h('div', { class: 'fa-actions' }, add, button('Cancel', onCancel)),
  );
}

function suggestionsCard(app, suggestions, connections, onUse, { rest = false, onCurl } = {}) {
  const same = (c, s) => c.id === s.id || (c.url && c.url === s.url)
    || (c.baseUrl && c.baseUrl === s.baseUrl);
  const added = (s) => connections.some((c) => same(c, s));
  const open = suggestions.filter((s) => !added(s));
  if (!open.length) return null;
  return h(
    'article',
    { class: 'fa-card', dataset: { panel: rest ? 'rest-suggestions' : 'mcp-suggestions' } },
    h('h3', {}, 'Ready to connect'),
    h('p', { class: 'fa-muted' }, rest
      ? 'A local mock REST API for the demo (no MCP server). Paste the key from hackathon/.env, then import its actions from the cURL commands below.'
      : 'Local mock MCP servers for the demo. Paste the token from hackathon/.env.'),
    h('ul', { class: 'fa-plain-list' }, open.map((s) => h(
      'li',
      { dataset: { suggestion: s.id } },
      h('strong', {}, s.name),
      ' ',
      h('span', { class: 'fa-muted' }, s.description),
      ' ',
      button('Use', () => onUse(s)),
      s.curl?.length && onCurl ? button('Import from cURL', () => onCurl(s.name, s.curl[0])) : null,
      s.curl?.length ? details('API docs: sample cURL commands', s.curl.map((c) => h('pre', { class: 'fa-json fa-curl', dataset: { curl: '' } }, c))) : null,
    ))),
  );
}

function credentialForm(app, connection, onDone) {
  const input = h('input', {
    type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: connection.credentialLabel, required: true,
  });
  const save = button('Save credential', null, { kind: 'primary' });
  save.addEventListener('click', busy(save, async () => {
    if (!input.value.trim()) throw new Error('Enter the credential');
    await app.api.put(`connections/${connection.id}/credential`, { value: input.value });
    input.value = '';
    app.toast(`${connection.name}: credential stored. It can't be viewed again.`);
    onDone();
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form' },
    field(connection.credentialLabel, input, 'Write-only: stored encrypted on the gateway and only shown masked.'),
    h('div', { class: 'fa-actions' }, save, button('Cancel', onDone)),
  );
}

function connectionCard(app, connection, rerender) {
  const card = h('article', { class: 'fa-card', dataset: { connection: connection.id } });
  const render = (editing = false) => {
    const disconnect = button('Disconnect', null, { kind: 'quiet' });
    disconnect.addEventListener('click', busy(disconnect, async () => {
      await app.api.del(`connections/${connection.id}/credential`);
      app.toast(`${connection.name} disconnected; its credential was deleted.`);
      rerender();
    }, app));
    setContent(
      card,
      h(
        'header',
        { class: 'fa-card-head' },
        h('h3', {}, connection.name),
        h(
          'div',
          { class: 'fa-badges' },
          connection.connected ? badge('Connected', 'positive') : badge('Not connected', 'negative'),
          connection.mock ? badge('Mock', 'neutral', 'A local mock app, not a real account') : null,
        ),
      ),
      h('p', { class: 'fa-muted' }, connection.typeLabel),
      definitionList([
        ['Connected by', connection.connectedBy],
        ['Connected', connection.connectedAt && formatDate(connection.connectedAt)],
        [connection.credentialLabel, connection.credential ? h('code', { class: 'fa-masked' }, connection.credential.masked) : 'none'],
        ...Object.entries(connection.config || {}).map(([k, v]) => [k, v]),
      ]),
      editing ? credentialForm(app, connection, rerender) : h(
        'div',
        { class: 'fa-actions' },
        button(connection.connected ? 'Replace credential' : 'Connect', () => render(true)),
        connection.connected ? disconnect : null,
      ),
    );
  };
  render();
  return card;
}

function addConnection(app, rerender, pick) {
  const types = app.session.connectionTypes.filter((t) => t.type !== 'mcp');
  const panel = h('article', { class: 'fa-card fa-card-new' });
  const show = () => {
    const type = h('select', {}, types.map((t) => h('option', { value: t.type }, t.label)));
    const configFields = h('div', {});
    const id = h('input', { placeholder: 'e.g. slack-support', pattern: '[a-z][a-z0-9-]+' });
    const name = h('input', { placeholder: 'e.g. Slack: #support' });
    const credential = h('input', { type: 'password', autocomplete: 'off' });
    const credentialField = h('div', {});
    const renderConfig = () => {
      const t = types.find((x) => x.type === type.value);
      configFields.replaceChildren(...t.config.map((c) => field(`${c.label}${c.required ? '' : ' (optional)'}`, h('input', { name: c.name }))));
      credentialField.replaceChildren(field(t.credentialLabel, credential, 'Write-only: stored encrypted on the gateway.'));
    };
    type.addEventListener('change', renderConfig);
    renderConfig();
    const create = button('Add connection', null, { kind: 'primary' });
    create.addEventListener('click', busy(create, async () => {
      const config = Object.fromEntries([...configFields.querySelectorAll('input')].filter((i) => i.value).map((i) => [i.name, i.value]));
      await app.api.post('connections', {
        id: id.value,
        type: type.value,
        name: name.value,
        config,
        ...(credential.value && { credential: credential.value }),
      });
      app.toast('Connection added.');
      rerender();
    }, app));
    panel.replaceChildren(
      h('h3', {}, 'Add a connection'),
      field('Type', type),
      field('Id', id, 'Used by workflows to refer to this connection.'),
      field('Name', name),
      configFields,
      credentialField,
      h('div', { class: 'fa-actions' }, create, button('Cancel', rerender)),
    );
  };
  panel.append(
    h('h3', {}, 'Add an app connection'),
    h('p', { class: 'fa-muted' }, 'Slack, email or Salesforce, for notify, create record and review-request steps.'),
    button('Add connection', show),
    h('p', { class: 'fa-muted' }, 'Any other service:'),
    h(
      'div',
      { class: 'fa-actions', dataset: { panel: 'connect-picker' } },
      button('Add MCP connection', () => pick.mcp()),
      button('Add custom REST connector', () => pick.rest()),
      button('Import from cURL', () => pick.curl()),
    ),
  );
  return panel;
}

function llmCard(llm) {
  return h(
    'article',
    { class: 'fa-card', dataset: { panel: 'llm' } },
    h(
      'header',
      { class: 'fa-card-head' },
      h('h3', {}, 'AI provider (LLM)'),
      llm.configured ? badge('Configured', 'ai') : badge('Not configured', 'notice'),
    ),
    llm.configured
      ? h('p', {}, `${llm.label}. Runs agent steps (with MCP tools), generates and refines workflows, and runs "Assess" steps.${llm.vision ? ' Photos are sent to the model.' : ''} `
        + 'If a call fails, agent steps follow their onError setting; generation, refinement and "Assess" steps use rule-based logic, labeled as such.')
      : h(
        'p',
        {},
        'Agent steps need an LLM: without one they hand the run to a person (or follow their onError setting). ',
        'Workflows are generated with the rule-based template and "Assess" steps use rule-based logic. ',
        'Nothing is labeled as AI unless an LLM actually ran.',
      ),
    h('p', { class: 'fa-muted' }, 'Set on the gateway and the engine with environment variables (LLM_API, LLM_BASE_URL, LLM_API_KEY, LLM_MODEL), so the key never reaches the browser.'),
  );
}

function engineCard(engines) {
  return h(
    'article',
    { class: 'fa-card', dataset: { panel: 'engine' } },
    h('header', { class: 'fa-card-head' }, h('h3', {}, 'Workflow engine')),
    h('ul', { class: 'fa-plain-list' }, engines.map((e) => h(
      'li',
      {},
      h('strong', {}, e.label),
      ' ',
      e.selected ? badge('In use', 'positive') : null,
      e.available ? null : badge('Not available', 'neutral'),
      h('ul', { class: 'fa-notes' }, e.notes.map((n) => h('li', {}, n))),
    ))),
  );
}

function secretsTable(list) {
  if (!list.length) return empty('No secrets stored yet.');
  return h(
    'table',
    { class: 'fa-table', dataset: { table: 'secrets' } },
    h('thead', {}, h('tr', {}, ['Secret', 'Kind', 'Belongs to', 'Value', 'Updated'].map((c) => h('th', {}, c)))),
    h('tbody', {}, list.map((s) => h(
      'tr',
      {},
      h('td', {}, s.name),
      h('td', {}, s.kind),
      h('td', {}, `${s.owner?.type} ${s.owner?.id}`),
      h('td', {}, h('code', { class: 'fa-masked' }, s.masked)),
      h('td', {}, `${formatDate(s.updatedAt)}${s.updatedBy ? ` by ${s.updatedBy}` : ''}`),
    ))),
  );
}

export default async function renderConnections(app, root) {
  const rerender = () => renderConnections(app, root);
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const [{ connections }, { secrets }] = await Promise.all([app.api.get('connections'), app.api.get('secrets')]);
  const suggestions = app.session.suggestions?.connections || [];
  const mcp = connections.filter((c) => c.type === 'mcp');
  const rest = connections.filter((c) => c.type === 'rest');
  const apps = connections.filter((c) => !['mcp', 'rest'].includes(c.type));
  const slot = h('div', {});
  const restSlot = h('div', {});
  const back = params.get('from') === 'new';
  const backNotice = () => (back ? h('p', { class: 'fa-notice' }, 'Adding a connection for your new automation. ', h('a', { href: '#new' }, 'Back to the automation')) : null);
  const showRestForm = (preset = {}) => {
    setContent(restSlot, addRestForm(app, {
      preset,
      // a connector needs actions before a workflow can use it: open the cURL import
      onAdded: (connection) => setContent(
        restSlot,
        backNotice(),
        restCard(app, connection, rerender, { openEditor: 'import' }),
      ),
      onCancel: () => restSlot.replaceChildren(),
    }));
    restSlot.scrollIntoView?.({ block: 'nearest' });
  };
  const showCurlForm = (name = '', command = '') => {
    setContent(restSlot, curlConnectorForm(app, {
      name,
      command,
      // created with its first action: open the test panel on it
      onAdded: (connection, actionName) => setContent(
        restSlot,
        backNotice(),
        restCard(app, connection, rerender, { openTest: actionName }),
      ),
      onCancel: () => restSlot.replaceChildren(),
    }));
    restSlot.scrollIntoView?.({ block: 'nearest' });
  };
  const showForm = (preset = {}) => {
    if (preset.type === 'curl') {
      showCurlForm(preset.name);
      return;
    }
    if (preset.type === 'rest') {
      showRestForm(preset);
      return;
    }
    setContent(slot, addMcpForm(app, {
      preset,
      onAdded: () => {
        if (back) {
          app.toast('Back to your automation: generate it again (or refine it) to use the new connection.');
          app.navigate('new');
        } else rerender();
      },
      onCancel: () => slot.replaceChildren(),
    }));
    slot.scrollIntoView?.({ block: 'nearest' });
  };
  root.replaceChildren(
    h(
      'section',
      {},
      h('div', { class: 'fa-section-head' }, h('h2', {}, 'MCP servers'), button('Add MCP connection', () => showForm(), { kind: 'primary' })),
      h('p', { class: 'fa-lead' }, 'Third-party tools for agent steps. Connected once by an admin; any automation can use them. Engines never see the credentials: every tool call goes through the gateway, limited to the tools the workflow uses.'),
      back ? h('p', { class: 'fa-notice' }, 'Adding a connection for your new automation. ', h('a', { href: '#new' }, 'Back to the automation')) : null,
      slot,
      h('div', { class: 'fa-grid' }, mcp.map((c) => mcpCard(app, c, rerender)), suggestionsCard(app, suggestions.filter((sg) => sg.type !== 'rest'), connections, showForm)),
      mcp.length ? null : empty('No MCP servers yet.'),
    ),
    h(
      'section',
      { dataset: { section: 'rest' } },
      h(
        'div',
        { class: 'fa-section-head' },
        h('h2', {}, 'Custom REST connectors'),
        h(
          'div',
          { class: 'fa-actions' },
          button('Import from cURL', () => showCurlForm(), { kind: 'primary' }),
          button('Add custom REST connector', () => showRestForm()),
        ),
      ),
      h('p', { class: 'fa-lead' }, 'For APIs with no MCP server, like a core system. Paste one cURL command from the API\'s docs to get a connector and its first action, or set it up by hand; no AI generates them. call_action steps run one action, the same way every time; agent steps can use the actions as tools.'),
      restSlot,
      h('div', { class: 'fa-grid fa-grid-wide' }, rest.map((c) => restCard(app, c, rerender)), suggestionsCard(app, suggestions.filter((sg) => sg.type === 'rest'), connections, showRestForm, { rest: true, onCurl: showCurlForm })),
      rest.length ? null : empty('No custom REST connectors yet.'),
    ),
    h(
      'section',
      {},
      h('h2', {}, 'App connections'),
      h('p', { class: 'fa-lead' }, 'Fixed actions for notify, create record and review-request steps. Credentials are write-only: the gateway stores them encrypted and the app only ever sees masked values.'),
      h('div', { class: 'fa-grid' }, apps.map((c) => connectionCard(app, c, rerender)), addConnection(app, rerender, { mcp: () => showForm(), rest: () => showRestForm(), curl: () => showCurlForm() })),
    ),
    h('section', {}, h('h2', {}, 'Platform'), h('div', { class: 'fa-grid' }, llmCard(app.session.llm), engineCard(app.session.engines))),
    h(
      'section',
      {},
      h('h2', {}, 'Stored secrets'),
      h('p', { class: 'fa-lead' }, 'Everything the gateway holds on your behalf. Values can be replaced but never read back.'),
      secretsTable(secrets),
    ),
  );
  const wanted = params.get('add');
  if (wanted !== null) {
    const kind = ['rest', 'curl'].includes(params.get('kind')) ? params.get('kind') : 'mcp';
    const match = kind !== 'curl' && suggestions.find((sg) => sg.id === wanted && (sg.type || 'mcp') === kind);
    const preset = match || { name: params.get('name') || '', type: kind };
    showForm(preset);
    (kind === 'mcp' ? slot : restSlot).scrollIntoView?.({ block: 'start' });
  }
}
