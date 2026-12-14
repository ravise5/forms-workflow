// Connections, as a catalog: tiles grouped Needs attention / Connected / Available, with search
// and filters; a drawer per connection (test, tools or actions, credentials, used by, activity);
// one "Add connection" picker (MCP server, REST API, REST preset, Import from cURL). Two kinds of
// connection: MCP servers (tools for agent steps) and REST APIs (actions for call_action steps,
// review requests and agent tools), including the Slack, Email and Salesforce presets. The LLM
// and the engine are in the header (views/platform.js).
import {
  badge, busy, button, field, formatDate, h, jsonBlock, logo, openOverlay, openPopover, pill,
  setContent, tip,
} from '../dom.js';
import { openSecrets } from './platform.js';
import { addRestForm, curlConnectorForm, restDetail } from './rest-connector.js';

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

function mcpTestPanel(app, connection, onClose, toolName) {
  const tools = connection.tools || [];
  const tool = h('select', { value: toolName || tools[0]?.name, 'aria-label': 'Tool' }, tools.map((t) => h('option', { value: t.name }, t.title ? `${t.name} (${t.title})` : t.name)));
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
        badge('Through the gateway: the credential stayed there', 'info'),
      ),
      jsonBlock(outcome.result),
    );
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form fa-test-panel', dataset: { panel: 'mcp-test' } },
    h('div', { class: 'fa-pop-row' }, h('h4', {}, 'Test a tool'), h('button', {
      type: 'button', class: 'fa-icon-button', 'aria-label': 'Close the test', onClick: onClose,
    }, '×')),
    field('Tool', tool),
    description,
    field('Arguments (JSON)', args),
    h('div', { class: 'fa-actions' }, run, h('span', { class: 'fa-help' }, 'Test calls are marked [TEST] in the mock apps.')),
    result,
  );
}

/** Stores (or replaces) an MCP server's credential; onDone(saved). */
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
    await onDone(true);
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form', dataset: { panel: 'credential' } },
    h('h4', {}, connection.connected ? 'Replace credential' : 'Connect'),
    inputs.map(([name, input]) => field(name === 'token' ? 'New Bearer token' : name, input)),
    h('p', { class: 'fa-help' }, 'Write-only: stored encrypted on the gateway, never shown again.'),
    h('div', { class: 'fa-actions' }, save, button('Cancel', () => onDone(false))),
  );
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

/* ---------- catalog ---------- */

const KIND = { mcp: 'MCP', rest: 'REST', service: 'Service' };
const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const small = (el) => {
  el.classList.add('fa-button-sm');
  return el;
};

/** Connections that need attention (errors, no credential) plus services automations wait for. */
export function attentionCount(overview) {
  const broken = (overview?.connections || []).filter((c) => c.health && !c.health.ok).length;
  return broken + (overview?.needed || []).length;
}

const mockPill = (item) => (item.mock
  ? pill('Mock · no AI', 'mock', { title: 'A local mock, not a real account. It doesn\'t use AI.' })
  : null);

function statusPill(c) {
  if (c.health?.ok === false) return pill(c.health.label, 'negative', { dot: true, title: c.health.reason });
  return pill('Connected', 'positive', { dot: true });
}

function provides(c) {
  if (c.type === 'rest') return plural((c.actions || []).length, 'action');
  if (c.discoveryError) return 'Tools unavailable';
  return c.discoveredAt ? plural((c.tools || []).length, 'tool') : 'Tools not listed yet';
}

function usage(c) {
  const n = c.usedBy?.length || 0;
  return n ? `Used by ${plural(n, 'automation')}` : 'Not used yet';
}

/** Whether a suggestion (preset, mock server or API) is already a connection. */
function isAdded(s, connections) {
  return connections.some((c) => c.id === s.id || (s.preset && c.preset === s.preset)
    || (s.url && c.url === s.url) || (s.baseUrl && c.baseUrl === s.baseUrl));
}

/** Everything the catalog shows: connections, services automations wait for, suggestions. */
function catalogItems(overview, suggestions) {
  const { connections, needed = [] } = overview;
  const items = connections.map((c) => ({
    key: c.id,
    kind: c.type,
    state: c.health?.ok === false ? 'attention' : 'connected',
    connection: c,
    name: c.name,
    mock: c.mock,
    search: [c.name, c.id, c.description, c.preset, ...(c.tools || []).map((t) => t.name), ...(c.actions || []).map((a) => a.name)].join(' '),
  }));
  needed.forEach((n) => {
    const preset = n.preset && suggestions.find((s) => s.preset === n.preset);
    items.push({
      key: `needed:${n.connectionId || squash(n.service)}`,
      kind: n.preset ? 'rest' : 'service',
      state: 'needed',
      needed: n,
      suggestion: preset || null,
      name: n.service,
      mock: preset?.mock,
      search: [n.service, n.connectionId, ...n.automations.map((a) => `${a.name} ${a.stepName || ''}`)].join(' '),
    });
  });
  const waitedFor = new Set(needed.map((n) => n.preset).filter(Boolean));
  const open = suggestions.filter((s) => !isAdded(s, connections) && !waitedFor.has(s.preset));
  open.forEach((s) => items.push({
    key: `available:${s.id}`,
    kind: s.type || 'mcp',
    state: 'available',
    suggestion: s,
    name: s.name,
    mock: s.mock || /localhost/.test(s.url || s.baseUrl || ''),
    search: [s.name, s.id, s.description, s.preset, ...(s.actions || []).map((a) => a.name)].join(' '),
  }));
  return items;
}

const FILTERS = [
  ['all', 'All'],
  ['connected', 'Connected'],
  ['attention', 'Needs attention'],
  ['available', 'Available'],
];
const inFilter = (item, filter) => filter === 'all'
  || (filter === 'attention' ? ['attention', 'needed'].includes(item.state) : item.state === filter);

function tile(item, { open, connect }) {
  const { connection: c, needed, suggestion: s } = item;
  let description;
  let meta;
  let status;
  let action = null;
  if (c) {
    description = c.description || (c.type === 'mcp' ? c.url : c.baseUrl);
    meta = `${KIND[c.type]} · ${provides(c)} · ${usage(c)}`;
    status = statusPill(c);
    if (c.health?.ok === false) action = small(button('Fix', () => open(c.id)));
  } else if (needed) {
    const [first] = needed.automations;
    description = needed.preset ? s?.description : 'Not connected yet: an automation has a placeholder step for it.';
    meta = `Waiting: ${first.name}${first.stepName ? ` · ${first.stepName}` : ''}`;
    status = pill(`Needed by ${plural(needed.automations.length, 'automation')}`, 'notice', { dot: true });
    action = small(button('Connect', () => connect(item), { kind: 'primary' }));
  } else {
    description = s.description;
    if (s.type === 'mcp') meta = 'MCP · tools for agents';
    else meta = s.preset ? `REST preset · ${(s.actions || []).map((a) => a.name).join(', ')}` : 'REST · no MCP server';
    status = pill('Available', 'neutral');
    action = small(button('Connect', () => connect(item)));
  }
  const name = h('button', {
    type: 'button', class: 'fa-tile-link', onClick: () => (c ? open(c.id) : connect(item)),
  }, item.name);
  return h(
    'article',
    {
      class: `fa-tile fa-tile-${item.state}`,
      dataset: {
        connection: c?.id || '', type: item.kind, state: item.state, ...(s && { suggestion: s.id }), ...(needed && { needed: needed.service }),
      },
    },
    h(
      'div',
      { class: 'fa-tile-top' },
      logo(item.name, { ghost: !c }),
      h(
        'div',
        { class: 'fa-grow' },
        h('h3', { class: 'fa-tile-name' }, name),
        description ? h('p', { class: 'fa-tile-desc fa-truncate', title: description }, description) : null,
        h('p', { class: 'fa-tile-meta fa-truncate', title: meta }, meta),
      ),
    ),
    h(
      'div',
      { class: 'fa-tile-foot' },
      status,
      mockPill(item),
      c?.preset || s?.preset ? pill('Preset', 'info', { title: 'Base URL, sign-in and actions filled in' }) : null,
      h('span', { class: 'fa-grow' }),
      action,
    ),
  );
}

const GROUP_TITLES = {
  attention: ['Needs attention', 'Errors, and services an automation is waiting for'],
  connected: ['Connected', null],
  available: ['Available', 'Suggested; connect when an automation needs it'],
  mcp: ['MCP servers', 'Tools for agent steps'],
  rest: ['REST APIs', 'Actions for call_action steps, review requests and agents. No AI.'],
  service: ['Not connected yet', 'Services automations are waiting for'],
};

/* ---------- drawer ---------- */

function alerts(c, {
  back, note, showPanel, refreshTools,
}) {
  const list = [];
  if (note) list.push(h('div', { class: 'fa-alert fa-alert-info', dataset: { panel: 'for-step' } }, h('div', {}, note)));
  if (back) {
    list.push(h(
      'div',
      { class: 'fa-alert fa-alert-info', dataset: { panel: 'back' } },
      h('div', {}, 'Adding a connection for your new automation. ', h('a', { href: '#new' }, 'Back to the automation')),
    ));
  }
  if (c.health?.ok !== false) return list;
  const users = c.usedBy || [];
  const impact = users.length
    ? `${users.map((a) => `“${a.name}”`).join(', ')} can't use it until it's fixed.`
    : 'No automation uses it yet.';
  list.push(h(
    'div',
    { class: `fa-alert ${c.connected ? 'fa-alert-negative' : 'fa-alert-notice'}`, role: 'alert', dataset: { panel: 'health' } },
    h(
      'div',
      {},
      h('p', { class: 'fa-alert-title' }, c.health.reason),
      h('p', {}, impact),
      h(
        'div',
        { class: 'fa-actions' },
        c.auth?.type !== 'none' ? small(button(c.connected ? 'Replace credential' : 'Connect', () => showPanel('credential'), { kind: 'primary' })) : null,
        c.type === 'mcp' ? small(refreshTools()) : null,
      ),
    ),
  ));
  return list;
}

function credentialsSection(app, c, showPanel) {
  let body;
  if (c.auth?.type === 'none') body = h('p', { class: 'fa-muted' }, 'No sign-in: this service needs no credential.');
  else if (c.credential) {
    body = h(
      'div',
      { class: 'fa-secret' },
      h('span', { 'aria-hidden': 'true' }, '🔒'),
      h(
        'div',
        { class: 'fa-grow' },
        h('div', {}, c.credentialLabel || 'Credential', ' ', h('code', { class: 'fa-masked' }, c.credential.masked)),
        h('div', { class: 'fa-muted' }, `Stored${c.credential.updatedBy ? ` by ${c.credential.updatedBy}` : ''} · ${formatDate(c.credential.updatedAt)}`),
      ),
      small(button('Replace', () => showPanel('credential'))),
    );
  } else {
    body = h(
      'div',
      { class: 'fa-secret fa-secret-missing' },
      h('span', { class: 'fa-grow' }, `No ${String(c.credentialLabel || 'credential').toLowerCase()} stored.`),
      small(button('Connect', () => showPanel('credential'), { kind: 'primary' })),
    );
  }
  return h(
    'section',
    { class: 'fa-sec', dataset: { sec: 'credentials' } },
    h('div', { class: 'fa-sec-title' }, h('h3', {}, 'Credentials'), button('All secrets', () => openSecrets(app, app.layer), { kind: 'link' })),
    body,
    h('p', { class: 'fa-help' }, 'Write-only. The gateway adds it to every call; engines and the browser never see it.'),
  );
}

function usedBySection(c) {
  const users = c.usedBy || [];
  return h(
    'section',
    { class: 'fa-sec', dataset: { sec: 'used-by' } },
    h('div', { class: 'fa-sec-title' }, h('h3', {}, `Used by (${users.length})`)),
    users.length ? h('ul', { class: 'fa-used-list' }, users.map((a) => h(
      'li',
      { class: 'fa-used-item', dataset: { automation: a.id } },
      h('a', { href: `#automations/${a.id}` }, a.name),
      ' ',
      badge(a.status || 'draft', a.status === 'active' ? 'positive' : 'neutral'),
      a.steps?.length ? h('span', { class: 'fa-muted' }, ` · ${a.steps.join(', ')}`) : null,
    ))) : h('p', { class: 'fa-muted' }, 'Not used by any automation yet.'),
  );
}

function activitySection(app, c) {
  const list = h('ul', { class: 'fa-activity' }, h('li', { class: 'fa-muted' }, 'Loading…'));
  app.api.get(`connections/${encodeURIComponent(c.id)}/activity`).then(({ events }) => {
    setContent(list, events.length ? events.map((e) => h(
      'li',
      { class: `fa-activity-${e.kind}` },
      h('span', { class: 'fa-activity-mark', 'aria-hidden': 'true' }, { ok: '✓', error: '✗', info: '•' }[e.kind] || '•'),
      h(
        'span',
        {},
        e.text,
        e.test ? [' ', badge('test', 'notice')] : null,
        e.runId ? [' ', h('a', { href: `#runs/${e.runId}` }, 'run')] : null,
      ),
      h('time', { datetime: e.at }, formatDate(e.at)),
    )) : h('li', { class: 'fa-muted' }, 'Nothing yet.'));
  }).catch((e) => setContent(list, h('li', { class: 'fa-error' }, e.message)));
  return h('section', { class: 'fa-sec', dataset: { sec: 'activity' } }, h('div', { class: 'fa-sec-title' }, h('h3', {}, 'Activity')), list);
}

function factsSection(rows) {
  const shown = rows.filter(([, value]) => value !== null && value !== undefined && value !== '');
  return h(
    'section',
    { class: 'fa-sec', dataset: { sec: 'details' } },
    h('div', { class: 'fa-sec-title' }, h('h3', {}, 'Details')),
    h('dl', { class: 'fa-facts' }, shown.map(([label, value]) => [h('dt', {}, label), h('dd', {}, value)])),
  );
}

function toolsSection(c, showPanel) {
  const tools = c.tools || [];
  const rows = h('ul', { class: 'fa-tool-rows', dataset: { tools: c.id } });
  const filter = h('input', {
    type: 'search', class: 'fa-filter-input', placeholder: 'Filter tools', 'aria-label': 'Filter tools',
  });
  const fill = () => {
    const q = filter.value.trim().toLowerCase();
    const shown = tools.filter((t) => !q || `${t.name} ${t.description}`.toLowerCase().includes(q));
    setContent(rows, shown.map((t) => h(
      'li',
      { class: 'fa-list-row', dataset: { tool: t.name } },
      h('div', { class: 'fa-grow' }, h('div', { class: 'fa-mono fa-strong' }, t.name), t.description ? h('div', { class: 'fa-muted' }, t.description) : null),
      small(button('Test', () => showPanel('test', t.name))),
    )), shown.length ? null : h('li', { class: 'fa-muted fa-list-row' }, 'No tool matches.'));
  };
  filter.addEventListener('input', fill);
  fill();
  return h(
    'section',
    { class: 'fa-sec', dataset: { sec: 'tools' } },
    h('div', { class: 'fa-sec-title' }, h('h3', {}, `Tools (${tools.length})`)),
    c.discoveredAt ? [tools.length > 4 ? filter : null, rows] : h('p', { class: 'fa-muted' }, c.discoveryError ? 'The tools couldn\'t be listed (see above).' : 'Tools not listed yet: Refresh tools.'),
    h('p', { class: 'fa-help' }, 'Agent steps call them through the gateway, limited to the tools each workflow selects.'),
  );
}

/**
 * The drawer for one connection. ctx: {find(id), reload(), back, examplesFor(connection)}.
 * @returns {{id, render, close, isOpen, showPanel}}
 */
function connectionDrawer(app, ctx, id, { panel: firstPanel = null, arg: firstArg } = {}) {
  const overlay = openOverlay(app.layer, { kind: 'drawer', label: 'Connection', onClose: () => ctx.onClose(id) });
  const el = overlay.panel;
  let mode = firstPanel;
  let modeArg = firstArg;
  const drawer = {
    id, close: overlay.close, isOpen: overlay.isOpen,
  };
  const reload = async () => {
    mode = null;
    await ctx.reload();
  };
  drawer.showPanel = (next, arg) => {
    mode = next;
    modeArg = arg;
    drawer.render();
    el.querySelector('.fa-drawer-panel')?.scrollIntoView?.({ block: 'nearest' });
  };
  drawer.render = () => {
    const c = ctx.find(id);
    if (!c) {
      overlay.close();
      return;
    }
    el.dataset.connection = c.id;
    el.dataset.type = c.type;
    el.setAttribute('aria-label', c.name);
    const refreshTools = () => {
      const refresh = button('↻ Refresh tools', null);
      refresh.addEventListener('click', busy(refresh, async () => {
        try {
          const updated = await app.api.post(`connections/${c.id}/discover`);
          app.toast(`${c.name}: ${plural(updated.tools.length, 'tool')}.`);
        } finally {
          await reload();
        }
      }, app));
      return refresh;
    };
    const rest = c.type === 'rest' ? restDetail(app, c, {
      showPanel: drawer.showPanel, refresh: reload, examples: ctx.examplesFor(c),
    }) : null;
    let panel = null;
    if (mode === 'credential') {
      panel = c.type === 'mcp'
        ? mcpCredentialForm(app, c, async (saved) => {
          if (!saved) {
            drawer.showPanel(null);
            return;
          }
          // with the new credential, list the tools again (that clears a discovery error)
          try {
            const updated = await app.api.post(`connections/${c.id}/discover`);
            app.toast(`${c.name}: ${plural(updated.tools.length, 'tool')}.`);
          } catch (e) {
            app.toast(`Listing the tools of ${c.name} still fails: ${e.message}`, 'negative');
          }
          await reload();
        })
        : rest.panel('credential');
    } else if (mode && c.type === 'mcp') panel = mcpTestPanel(app, c, () => drawer.showPanel(null), modeArg);
    else if (mode) panel = rest.panel(mode, modeArg);
    const more = h('button', {
      type: 'button', class: 'fa-icon-button', 'aria-label': `More for ${c.name}`, 'aria-haspopup': 'menu', title: 'More',
    }, '⋯');
    const bar = h('div', { class: 'fa-drawer-actions' });
    more.addEventListener('click', () => {
      const remove = h('button', { type: 'button', class: 'fa-menu-danger' }, 'Remove connection');
      const menu = openPopover(bar, more, h(
        'div',
        { class: 'fa-menu', role: 'menu' },
        c.auth?.type !== 'none' ? h('button', {
          type: 'button',
          role: 'menuitem',
          onClick: () => {
            menu.close();
            drawer.showPanel('credential');
          },
        }, c.connected ? 'Replace credential' : 'Connect') : null,
        remove,
      ));
      remove.setAttribute('role', 'menuitem');
      remove.addEventListener('click', async () => {
        menu.close();
        // eslint-disable-next-line no-alert
        if (!window.confirm(`Remove ${c.name}? Its credential is deleted.`)) return;
        try {
          await app.api.del(`connections/${c.id}`);
          app.toast(`${c.name} removed.`);
          overlay.close();
          await ctx.reload();
        } catch (e) {
          app.toast(e.status === 409 ? `Can't remove ${c.name}: ${e.message.replace(/^Used by/, 'used by')}.` : e.message, 'negative');
        }
      });
    });
    setContent(
      bar,
      c.type === 'mcp' ? [
        c.tools?.length ? button('▷ Test a tool', () => drawer.showPanel('test'), { kind: 'primary' }) : null,
        refreshTools(),
      ] : rest.buttons,
      h('span', { class: 'fa-grow' }),
      more,
    );
    setContent(
      el,
      h(
        'div',
        { class: 'fa-drawer-head' },
        logo(c.name, { size: 44 }),
        h(
          'div',
          { class: 'fa-grow' },
          h('h2', {}, c.name),
          h('div', { class: 'fa-pills' }, pill(KIND[c.type], 'kind'), statusPill(c), mockPill(c), c.preset ? pill('Preset', 'info') : null),
          c.description ? h('p', { class: 'fa-muted' }, c.description) : null,
        ),
        h('button', {
          type: 'button', class: 'fa-icon-button', 'aria-label': 'Close', onClick: overlay.close,
        }, '×'),
      ),
      bar,
      h(
        'div',
        { class: 'fa-drawer-body' },
        alerts(c, {
          back: ctx.back, note: ctx.note, showPanel: drawer.showPanel, refreshTools,
        }),
        panel ? h('div', { class: 'fa-drawer-panel' }, panel) : null,
        c.type === 'mcp' ? toolsSection(c, drawer.showPanel) : rest.list,
        credentialsSection(app, c, drawer.showPanel),
        usedBySection(c),
        activitySection(app, c),
        factsSection(c.type === 'mcp' ? [
          ['Id', h('code', {}, c.id)],
          ['URL', h('code', {}, c.url)],
          ['Sign-in', AUTH_LABELS[c.auth?.type] || c.auth?.type],
          ['Server', c.server && [c.server.title || c.server.name, c.server.version && ` ${c.server.version}`]],
          ['Connected by', c.connectedBy],
          ['Calls, last 24 h', String(c.calls24h || 0)],
        ] : [...rest.facts, ['Connected by', c.connectedBy], ['Calls, last 24 h', String(c.calls24h || 0)]]),
      ),
    );
  };
  drawer.render();
  return drawer;
}

/* ---------- Add connection ---------- */

const TYPE_CHOICES = [
  ['mcp', 'MCP server', 'Tools for agent steps. Paste the server URL.'],
  ['rest', 'REST API', 'Any HTTP API. You define the actions; no AI.'],
  ['presets', 'REST preset…', 'Slack, Email or Salesforce, filled in for you.'],
  ['curl', 'Import from cURL', 'Paste a request from API docs. Creates a connector and its first action.'],
];

/**
 * The "Add connection" picker. ctx: {overview, suggestions, added(connection, info), back}.
 * @param {Object} start - {form: 'mcp' | 'rest' | 'curl' | 'presets' | 'service', preset, name,
 *   command, needed, wizard}. wizard: {service, note, presets: {mcp, rest}} opens it over the New
 *   automation wizard for one service: "Connect <service>", a "Connect with" switch instead of the
 *   other connection types, and "Open in Connections".
 */
function addConnectionModal(app, ctx, start = {}) {
  const { wizard } = start;
  const overlay = openOverlay(app.layer, { kind: 'modal', label: wizard ? `Connect ${wizard.service}` : 'Add connection', className: 'fa-modal-picker' });
  const body = h('div', { class: 'fa-modal-body', dataset: { panel: 'add-connection' } });
  const forWhom = start.needed?.automations?.length
    ? h('div', { class: 'fa-alert fa-alert-info' }, h('div', {}, `For ${start.needed.automations.map((a) => `“${a.name}”${a.stepName ? ` (step “${a.stepName}”)` : ''}`).join(', ')}.`))
    : null;
  const backNote = ctx.back
    ? h('div', { class: 'fa-alert fa-alert-info', dataset: { panel: 'back' } }, h('div', {}, 'For your new automation. You\'ll go back to it when you\'re done. ', h('a', { href: '#new' }, 'Back to the automation')))
    : null;
  const close = h('button', {
    type: 'button', class: 'fa-icon-button', 'aria-label': 'Close', onClick: overlay.close,
  }, '×');
  const described = wizard && (wizard.presets?.mcp || wizard.presets?.rest)?.description;
  const openInConnections = wizard ? h('a', {
    class: 'fa-link',
    href: `#connections?${new URLSearchParams({ add: start.preset?.id || '', kind: start.form, name: wizard.service })}`,
    onClick: () => overlay.close(),
  }, 'Open in Connections ↗') : null;
  setContent(
    overlay.panel,
    wizard
      ? h('div', { class: 'fa-modal-head' }, logo(wizard.service, { size: 36, ghost: !described }), h('div', { class: 'fa-grow' }, h('h2', {}, `Connect ${wizard.service}`), described ? h('p', { class: 'fa-muted' }, described) : null), close)
      : h('div', { class: 'fa-modal-head' }, h('h2', {}, 'Add connection'), close),
    h('div', { class: 'fa-modal-notes' }, backNote, forWhom, wizard?.note ? h('div', { class: 'fa-alert fa-alert-info', dataset: { panel: 'for-step' } }, h('div', {}, wizard.note)) : null),
    body,
    h('div', { class: 'fa-modal-foot' }, h('span', { class: 'fa-muted fa-grow' }, 'Connected once, usable by every automation. ', openInConnections), wizard ? null : button('Cancel', overlay.close, { kind: 'link' })),
  );
  const added = (connection, info) => {
    overlay.close();
    ctx.added(connection, info);
  };
  let showChoices;
  // eslint-disable-next-line prefer-const
  let showForm;
  const backButton = () => button('← All connection types', () => showChoices(), { kind: 'link' });
  // over the wizard: one service, three ways to connect it
  const connectWith = (current) => h(
    'div',
    { class: 'fa-connect-with' },
    h('span', { class: 'fa-connect-with-label' }, 'Connect with'),
    h('div', { class: 'fa-seg', role: 'group', 'aria-label': 'Connect with' }, [['mcp', 'MCP server'], ['rest', 'REST API'], ['curl', 'Import from cURL']].map(([kind, label]) => h('button', {
      type: 'button',
      'aria-pressed': String(kind === current),
      dataset: { connectWith: kind },
      onClick: () => showForm(kind, {
        name: wizard.service, preset: wizard.presets?.[kind] || { name: wizard.service },
      }),
    }, label))),
  );
  showForm = (form, options = {}) => {
    const onCancel = () => (wizard ? overlay.close() : showChoices());
    let content;
    if (form === 'mcp') {
      content = addMcpForm(app, { preset: options.preset || { name: options.name || '' }, onAdded: (c) => added(c, { kind: 'mcp' }), onCancel });
    } else if (form === 'rest') {
      content = addRestForm(app, { preset: options.preset || { name: options.name || '' }, onAdded: (c) => added(c, { kind: 'rest' }), onCancel });
    } else if (form === 'curl') {
      content = curlConnectorForm(app, {
        name: options.name || '', command: options.command || '', onAdded: (c, actionName) => added(c, { kind: 'curl', actionName }), onCancel,
      });
    } else if (form === 'presets') {
      const presets = ctx.suggestions.filter((s) => s.preset);
      content = h(
        'div',
        { class: 'fa-sec', dataset: { panel: 'presets' } },
        h('h3', {}, 'REST presets'),
        h('p', { class: 'fa-muted' }, 'Base URL, sign-in and actions filled in. Paste the token, then test an action.'),
        h('div', { class: 'fa-choice-cards' }, presets.map((p) => {
          const done = isAdded(p, ctx.overview.connections);
          return h(
            'button',
            {
              type: 'button', class: 'fa-choice', disabled: done, dataset: { preset: p.preset }, onClick: () => showForm('rest', { preset: p }),
            },
            h('span', { class: 'fa-choice-title' }, logo(p.name, { size: 28 }), p.name.replace(/ \(.*\)$/, ''), done ? ' ✓' : ''),
            h('span', { class: 'fa-choice-desc' }, done ? 'Added' : (p.actions || []).map((a) => a.name).join(', ')),
            p.mock ? mockPill(p) : null,
          );
        })),
      );
    } else {
      // a service an automation waits for: three ways to connect it
      content = h(
        'div',
        { class: 'fa-sec', dataset: { panel: 'connect-service' } },
        h('h3', {}, `Connect ${options.name}`),
        h('div', { class: 'fa-choice-cards' }, [
          ['mcp', 'Connect with MCP', 'If it has an MCP server: tools for agent steps.'],
          ['rest', 'Add custom REST connector', 'Any HTTP API: you define the actions; no AI.'],
          ['curl', 'Import from cURL', 'Paste one request from its API docs.'],
        ].map(([kind, title, text]) => h(
          'button',
          {
            type: 'button', class: 'fa-choice', dataset: { choice: kind }, onClick: () => showForm(kind, { name: options.name }),
          },
          h('span', { class: 'fa-choice-title' }, title),
          h('span', { class: 'fa-choice-desc' }, text),
        ))),
      );
    }
    setContent(body, wizard ? connectWith(form) : backButton(), content);
    body.querySelector('input:not([type="hidden"]), textarea')?.focus();
  };
  showChoices = () => {
    const search = h('input', {
      type: 'search', class: 'fa-search-input', placeholder: 'Search services, or paste an MCP URL, an API URL or a curl command', 'aria-label': 'Search services',
    });
    const grid = h('div', { class: 'fa-choice-cards', dataset: { list: 'suggested' } });
    const { connections, needed = [] } = ctx.overview;
    const services = [
      ...needed.map((n) => ({
        needed: n,
        name: n.service,
        preset: ctx.suggestions.find((s) => s.preset && s.preset === n.preset),
      })),
      ...ctx.suggestions.filter((s) => !needed.some((n) => n.preset && n.preset === s.preset))
        .map((s) => ({ suggestion: s, name: s.name })),
    ];
    // a pasted (or entered) command or URL goes straight to its form; not while typing
    const shortcut = (text) => {
      const value = String(text || '').trim();
      if (/^curl\s/i.test(value)) {
        showForm('curl', { command: value });
        return true;
      }
      if (/^https?:\/\/\S+$/i.test(value)) {
        if (/\/(mcp|sse)(\/|$)/i.test(value)) showForm('mcp', { preset: { url: value, name: '' } });
        else showForm('rest', { preset: { baseUrl: value, name: '' } });
        return true;
      }
      return false;
    };
    search.addEventListener('paste', (e) => {
      if (shortcut(e.clipboardData?.getData('text'))) e.preventDefault();
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') shortcut(search.value);
    });
    const fill = () => {
      const q = search.value.trim().toLowerCase();
      const shown = services.filter((x) => !q || `${x.name} ${x.suggestion?.description || ''}`.toLowerCase().includes(q));
      setContent(grid, shown.map((x) => {
        const s = x.suggestion || x.preset;
        const done = s && isAdded(s, connections);
        let detail = 'Not connected yet';
        if (x.needed) detail = `Needed by ${plural(x.needed.automations.length, 'automation')}`;
        else if (done) detail = 'Added';
        else if (s?.type === 'mcp') detail = 'MCP tools for agents';
        else if (s?.preset) detail = 'REST preset';
        else if (s) detail = 'REST API';
        let onClick;
        if (x.needed && !s) onClick = () => showForm('service', { name: x.name });
        else onClick = () => showForm(s.type === 'mcp' ? 'mcp' : 'rest', { preset: s });
        return h(
          'button',
          {
            type: 'button', class: `fa-choice${x.needed ? ' fa-choice-needed' : ''}`, disabled: done, dataset: { service: x.name }, onClick,
          },
          h('span', { class: 'fa-choice-title' }, logo(x.name, { size: 28, ghost: !s }), x.name, done ? ' ✓' : ''),
          h('span', { class: 'fa-choice-desc' }, x.needed ? pill(detail, 'notice') : detail, ' ', s ? mockPill({ mock: s.mock || /localhost/.test(s.url || s.baseUrl || '') }) : null),
        );
      }), shown.length ? null : h('p', { class: 'fa-muted' }, `No suggestion matches “${search.value.trim()}”. Start from a type below.`));
    };
    search.addEventListener('input', fill);
    fill();
    setContent(
      body,
      search,
      h('h3', { class: 'fa-sec-title' }, 'Suggested'),
      grid,
      h('h3', { class: 'fa-sec-title' }, 'Or start from a type'),
      h('div', { class: 'fa-choice-cards fa-type-cards' }, TYPE_CHOICES.map(([form, title, text]) => h(
        'button',
        {
          type: 'button', class: 'fa-choice', dataset: { choice: form }, onClick: () => showForm(form, form === 'curl' ? { name: '' } : {}),
        },
        h('span', { class: 'fa-choice-title' }, title),
        h('span', { class: 'fa-choice-desc' }, text),
      ))),
    );
    search.focus();
  };
  if (start.form) showForm(start.form, start);
  else showChoices();
  return overlay;
}

/**
 * Connects the service a placeholder step waits for without leaving the New automation wizard: the
 * Add connection form over it, prefilled from the "Ready to connect" suggestion. onConnected(c)
 * runs once the connection can serve the step: an MCP server, or a REST connector with actions
 * (one added without any opens its drawer to import them; closing the drawer connects the step).
 * @param {Object} options - {service, stepName, automationName, onConnected}
 */
export async function connectInPlace(app, {
  service, stepName, automationName, onConnected,
}) {
  const suggestions = app.session.suggestions?.connections || [];
  let overview = await app.api.get('connections');
  let drawer = null;
  const forService = (kind) => suggestions.find((sg) => (sg.type || 'mcp') === kind && !sg.preset
    && (squash(sg.name).includes(squash(service)) || squash(sg.id).includes(squash(service))));
  const presets = { mcp: forService('mcp'), rest: forService('rest') };
  const note = `For “${stepName}”${automationName ? ` in “${automationName}”` : ''}. When it's added, the step is connected in place and you stay here.`;
  const ctx = {
    back: false,
    get overview() { return overview; },
    suggestions,
    find: (id) => overview.connections.find((c) => c.id === id),
    examplesFor: (c) => suggestions
      .find((sg) => sg.id === c.id || (sg.baseUrl && sg.baseUrl === c.baseUrl))?.curl || [],
    onClose: () => {},
    reload: async () => {
      overview = await app.api.get('connections');
      app.setAttention?.(attentionCount(overview));
      if (drawer?.isOpen()) drawer.render();
    },
  };
  ctx.added = async (connection) => {
    await ctx.reload();
    const added = ctx.find(connection.id) || connection;
    if (added.type !== 'rest' || (added.actions || []).length) {
      await onConnected(added);
      return;
    }
    // a REST connector without actions: import them from cURL, then the step is connected
    drawer = connectionDrawer(app, {
      ...ctx,
      note: `${note.replace(/ When it's added.*$/, '')} Add the action it needs (Import from cURL), then close this panel: the step is connected to ${added.name}.`,
      onClose: async () => {
        drawer = null;
        await ctx.reload();
        const latest = ctx.find(added.id);
        if (latest?.actions?.length) await onConnected(latest);
        else app.toast(`${added.name} has no actions yet, so the step isn't connected. Add one in Connections, then Connect again.`, 'negative');
      },
    }, added.id, { panel: 'import' });
  };
  let form = 'mcp';
  if (presets.rest && !presets.mcp) form = 'rest';
  return addConnectionModal(app, ctx, {
    form,
    preset: presets[form] || { name: service },
    name: service,
    wizard: { service, note, presets },
  });
}

/* ---------- page ---------- */

// kept while the app is open: the list looks the same when you come back
const view = { filter: 'all', group: 'status', query: '' };

export default async function renderConnections(app, root) {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const suggestions = app.session.suggestions?.connections || [];
  const back = params.get('from') === 'new';
  let overview = await app.api.get('connections');
  app.setAttention?.(attentionCount(overview));
  let drawer = null;

  const list = h('div', { class: 'fa-groups', 'aria-live': 'polite' });
  const segment = h('div', { class: 'fa-seg', role: 'group', 'aria-label': 'Show' });
  const search = h('input', {
    type: 'search', class: 'fa-search-input', placeholder: 'Search connections, tools and actions', 'aria-label': 'Search connections', value: view.query,
  });
  const group = h(
    'select',
    { class: 'fa-select', 'aria-label': 'Group', value: view.group },
    h('option', { value: 'status' }, 'Group by status'),
    h('option', { value: 'kind' }, 'Group by kind'),
  );

  const ctx = {
    back,
    get overview() { return overview; },
    suggestions,
    find: (id) => overview.connections.find((c) => c.id === id),
    // sample cURL commands from the API's docs, for the import panel
    examplesFor: (c) => suggestions
      .find((s) => s.id === c.id || (s.baseUrl && s.baseUrl === c.baseUrl))?.curl || [],
    onClose: (id) => {
      if (drawer?.id === id) drawer = null;
      list.querySelector('.fa-tile.is-open')?.classList.remove('is-open');
    },
    reload: async () => {
      overview = await app.api.get('connections');
      app.setAttention?.(attentionCount(overview));
      // eslint-disable-next-line no-use-before-define
      renderList();
      if (drawer?.isOpen()) drawer.render();
    },
  };

  const open = (id, options) => {
    if (drawer?.isOpen()) drawer.close();
    drawer = connectionDrawer(app, ctx, id, options);
    list.querySelector(`.fa-tile[data-connection="${CSS.escape(id)}"]`)?.classList.add('is-open');
  };
  ctx.added = async (connection, { kind, actionName }) => {
    // from the wizard: an MCP server is all a placeholder needs; go back and connect it in place
    if (back && kind === 'mcp') {
      app.toast('Back to your automation: the step is connected to the new server.');
      app.navigate('new');
      return;
    }
    await ctx.reload();
    let panel = null;
    if (kind === 'curl') panel = { panel: 'test', arg: actionName };
    else if (connection.type === 'rest') panel = connection.actions?.length ? { panel: 'test', arg: connection.actions[0].name } : { panel: 'import' };
    open(connection.id, panel || {});
  };
  const connect = (item) => {
    if (item.needed && !item.suggestion) addConnectionModal(app, ctx, { form: 'service', name: item.needed.service, needed: item.needed });
    else if (item.suggestion) {
      addConnectionModal(app, ctx, {
        form: item.suggestion.type === 'mcp' ? 'mcp' : 'rest', preset: item.suggestion, needed: item.needed,
      });
    }
  };

  function renderList() {
    const q = view.query.trim().toLowerCase();
    const items = catalogItems(overview, suggestions)
      .filter((item) => !q || item.search.toLowerCase().includes(q));
    const countOf = (id) => items.filter((item) => inFilter(item, id)).length;
    const counts = Object.fromEntries(FILTERS.map(([id]) => [id, countOf(id)]));
    setContent(segment, FILTERS.map(([id, label]) => h(
      'button',
      {
        type: 'button',
        'aria-pressed': String(view.filter === id),
        dataset: { filter: id },
        onClick: () => {
          view.filter = id;
          renderList();
        },
      },
      label,
      ' ',
      h('span', { class: `fa-seg-n${id === 'attention' && counts[id] ? ' fa-seg-attn' : ''}` }, String(counts[id])),
    )));
    const shown = items.filter((item) => inFilter(item, view.filter));
    const groups = view.group === 'kind'
      ? ['mcp', 'rest', 'service'].map((key) => [key, shown.filter((item) => item.kind === key)])
      : [
        ['attention', shown.filter((item) => ['attention', 'needed'].includes(item.state))],
        ['connected', shown.filter((item) => item.state === 'connected')],
        ['available', shown.filter((item) => item.state === 'available')],
      ];
    const order = {
      attention: 0, needed: 1, connected: 2, available: 3,
    };
    const handlers = { open, connect };
    const nonEmpty = groups.filter(([, entries]) => entries.length);
    if (!nonEmpty.length) {
      setContent(list, h('p', { class: 'fa-empty' }, q ? `No connection matches “${view.query.trim()}”.` : 'Nothing here.'));
      return;
    }
    setContent(list, nonEmpty.map(([key, entries]) => {
      const [title, hint] = GROUP_TITLES[key];
      return h(
        'section',
        { class: 'fa-group', dataset: { group: key } },
        h(
          'div',
          { class: `fa-group-head${key === 'attention' ? ' fa-group-attn' : ''}` },
          key === 'attention' ? h('span', { 'aria-hidden': 'true' }, '⚠') : null,
          h('h3', {}, title),
          h('span', { class: 'fa-group-n' }, String(entries.length)),
          hint ? h('span', { class: 'fa-group-hint' }, `· ${hint}`) : null,
        ),
        h('div', { class: 'fa-tiles' }, entries.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name))
          .map((item) => tile(item, handlers))),
      );
    }));
    if (drawer?.isOpen()) list.querySelector(`.fa-tile[data-connection="${CSS.escape(drawer.id)}"]`)?.classList.add('is-open');
  }

  search.addEventListener('input', () => {
    view.query = search.value;
    renderList();
  });
  group.addEventListener('change', () => {
    view.group = group.value;
    renderList();
  });
  const addButton = button('+ Add connection', () => addConnectionModal(app, ctx), { kind: 'primary' });
  addButton.dataset.action = 'add-connection';
  setContent(
    root,
    h(
      'div',
      { class: 'fa-page-head' },
      h('div', {}, h('h2', {}, 'Connections'), h('p', { class: 'fa-muted' }, 'Connect a service once; every automation can use it. ', tip('MCP servers give agent steps tools. REST APIs, including the Slack, Email and Salesforce presets, run actions without AI. The gateway keeps every credential; engines never see one.'))),
      addButton,
    ),
    back ? h('div', { class: 'fa-alert fa-alert-info', dataset: { panel: 'back' } }, h('div', {}, 'Adding a connection for your new automation. ', h('a', { href: '#new' }, 'Back to the automation'))) : null,
    h('div', { class: 'fa-toolbar' }, h('label', { class: 'fa-search' }, h('span', { 'aria-hidden': 'true' }, '⌕'), search), segment, h('div', { class: 'fa-toolbar-end' }, group)),
    list,
  );
  renderList();

  // deep links: #connections?add=<suggestion id>&kind=mcp|rest|curl&name=…&from=new, ?open=<id>
  const wanted = params.get('add');
  if (wanted !== null) {
    const kind = ['rest', 'curl'].includes(params.get('kind')) ? params.get('kind') : 'mcp';
    const match = kind !== 'curl' && suggestions.find((sg) => sg.id === wanted && (sg.type || 'mcp') === kind);
    const name = params.get('name') || '';
    const needed = (overview.needed || []).find((n) => squash(n.service) === squash(name)) || null;
    addConnectionModal(app, ctx, {
      form: kind, preset: match || { name, type: kind }, name, needed,
    });
  } else if (params.get('open') && ctx.find(params.get('open'))) open(params.get('open'));
}
