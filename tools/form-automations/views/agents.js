// Agents: register customer agents (MCP or HTTP), discover MCP tools, test calls.
import {
  badge, busy, button, definitionList, details, empty, field, formatDate, h, jsonBlock, setContent,
} from '../dom.js';

const SAMPLE_REQUEST = {
  task: 'check_claim_fraud',
  instructions: 'Assess fraud risk for this auto claim.',
  submission: {
    id: 'sub_test_1042',
    form: 'hackathon/demo/forms/claim',
    data: {
      policyNumber: 'P-88231', incidentDate: new Date().toISOString().slice(0, 10), amount: 3400, description: 'Rear-ended at signal',
    },
    attachments: [{ name: 'bumper1.jpg', url: 'https://example.com/bumper1.jpg' }],
  },
  context: { previousSteps: { damageAssessor: { estimate: 3400 } } },
};

function registerForm(app, onDone, preset = {}) {
  const name = h('input', { value: preset.name || '', required: true });
  const description = h('input', { value: preset.description || '' });
  const protocol = h('select', { value: preset.protocol || 'mcp' }, h('option', { value: 'mcp' }, 'MCP (Streamable HTTP)'), h('option', { value: 'http' }, 'HTTP (agent task contract)'));
  const url = h('input', {
    type: 'url', value: preset.url || '', placeholder: 'https://fraud.acme.dev/mcp', required: true,
  });
  const authType = h(
    'select',
    { value: preset.auth?.type || 'bearer' },
    h('option', { value: 'bearer' }, 'API key (Bearer token)'),
    h('option', { value: 'header' }, 'API key (custom header)'),
    h('option', { value: 'none' }, 'None'),
  );
  const header = h('input', { value: 'x-api-key' });
  const headerField = field('Header name', header);
  const key = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false' });
  const keyField = field('API key', key, preset.credentialHint
    ? `Write-only: stored encrypted on the gateway, never shown again. Local demo key: ${preset.credentialHint}.`
    : 'Write-only: stored encrypted on the gateway, never shown again.');
  const syncAuth = () => {
    headerField.hidden = authType.value !== 'header';
    keyField.hidden = authType.value === 'none';
  };
  authType.addEventListener('change', syncAuth);
  syncAuth();
  const register = button('Register agent', null, { kind: 'primary' });
  register.addEventListener('click', busy(register, async () => {
    if (authType.value !== 'none' && !key.value) throw new Error('Enter the API key');
    let agent = await app.api.post('agents', {
      name: name.value,
      description: description.value,
      protocol: protocol.value,
      url: url.value,
      auth: { type: authType.value, ...(authType.value === 'header' && { header: header.value }) },
      ...(key.value && { credential: key.value }),
    });
    key.value = '';
    if (agent.protocol === 'mcp') {
      try {
        agent = await app.api.post(`agents/${agent.id}/discover`);
        app.toast(`${agent.name} registered. Tools discovered: ${agent.tools.map((t) => t.name).join(', ') || 'none'}.`);
      } catch (e) {
        app.toast(`${agent.name} registered, but tool discovery failed: ${e.message}`, 'negative');
      }
    } else {
      app.toast(`${agent.name} registered.`);
    }
    onDone(agent.id);
  }, app));
  return h(
    'article',
    { class: 'fa-card fa-card-wide', dataset: { panel: 'register-agent' } },
    h('h3', {}, 'Register an agent'),
    h('div', { class: 'fa-form-grid' }, field('Name', name), field('Description', description), field('Type', protocol), field('URL', url), field('Authentication', authType), headerField, keyField),
    h('div', { class: 'fa-actions' }, register, button('Cancel', () => onDone())),
  );
}

function testPanel(app, agent, rerender) {
  const request = h('textarea', { rows: 14, spellcheck: 'false', class: 'fa-code' });
  const sample = { ...SAMPLE_REQUEST, task: agent.tool || SAMPLE_REQUEST.task };
  request.value = JSON.stringify(sample, null, 2);
  const result = h('div', { class: 'fa-test-result' });
  const run = button('Run test', null, { kind: 'primary' });
  run.addEventListener('click', busy(run, async () => {
    let body;
    try {
      body = JSON.parse(request.value);
    } catch (e) {
      throw new Error('The request must be valid JSON');
    }
    result.replaceChildren(h('p', { class: 'fa-muted' }, 'Calling the agent…'));
    try {
      const { response, warnings, durationMs } = await app.api.post(`agents/${agent.id}/test`, { request: body });
      setContent(
        result,
        h(
          'div',
          { class: 'fa-badges' },
          badge(`decision: ${response.decision}`, 'info'),
          badge(`confidence: ${response.confidence}`, 'info'),
          badge(`next: ${response.nextAction}`, 'info'),
          badge(`${durationMs} ms`, 'neutral'),
          warnings.length ? badge(`${warnings.length} contract warning(s)`, 'notice') : badge('Follows the agent task contract', 'positive'),
        ),
        h('p', {}, response.summary),
        warnings.length ? h('ul', { class: 'fa-notes' }, warnings.map((w) => h('li', {}, w))) : null,
        details('Response', jsonBlock(response)),
      );
    } catch (e) {
      result.replaceChildren(h('p', { class: 'fa-error' }, e.message));
    }
  }, app));
  return h(
    'div',
    { class: 'fa-inline-form', dataset: { panel: 'agent-test' } },
    field('Agent task request', request, 'Sent as the tool arguments (MCP) or the JSON body (HTTP).'),
    h('div', { class: 'fa-actions' }, run, button('Close', rerender)),
    result,
  );
}

function agentCard(app, agent, rerender) {
  const card = h('article', { class: 'fa-card', dataset: { agent: agent.id } });
  const discover = button('Discover tools', null);
  discover.addEventListener('click', busy(discover, async () => {
    const updated = await app.api.post(`agents/${agent.id}/discover`);
    app.toast(`Found ${updated.tools.length} tool(s).`);
    rerender();
  }, app));
  const remove = button('Remove', null, { kind: 'quiet' });
  remove.addEventListener('click', busy(remove, async () => {
    await app.api.del(`agents/${agent.id}`);
    app.toast(`${agent.name} removed; its key was deleted.`);
    rerender();
  }, app));
  const toolPicker = agent.tools?.length > 1 ? h('select', { value: agent.tool }, agent.tools.map((t) => h('option', { value: t.name }, t.name))) : null;
  toolPicker?.addEventListener('change', async () => {
    await app.api.patch(`agents/${agent.id}`, { tool: toolPicker.value });
    rerender();
  });
  const last = agent.lastTest;
  const body = h(
    'div',
    {},
    definitionList([
      ['Type', agent.protocol.toUpperCase()],
      ['URL', h('code', {}, agent.url)],
      ['Auth', agent.auth.type === 'none' ? 'none' : h('code', { class: 'fa-masked' }, agent.credential?.masked || 'no key stored')],
      ['Server', agent.server && `${agent.server.title || agent.server.name} ${agent.server.version || ''}`],
      ['Tool', toolPicker || agent.tool || (agent.protocol === 'mcp' ? 'not discovered yet' : 'POST to the URL')],
      ['Registered by', agent.registeredBy],
      ['Last test', last && (last.ok
        ? `${last.decision} (${last.confidence}), ${last.durationMs} ms, ${formatDate(last.at)}`
        : `failed: ${last.error}`)],
    ]),
    agent.tools?.length ? details('Tools', h('ul', { class: 'fa-plain-list' }, agent.tools.map((t) => h('li', {}, h('code', {}, t.name), ` ${t.description}`)))) : null,
  );
  setContent(
    card,
    h(
      'header',
      { class: 'fa-card-head' },
      h('h3', {}, agent.name),
      h('div', { class: 'fa-badges' }, badge(agent.protocol.toUpperCase(), 'info'), last ? badge(last.ok ? 'Test passed' : 'Test failed', last.ok ? 'positive' : 'negative') : null),
    ),
    agent.description ? h('p', { class: 'fa-muted' }, agent.description) : null,
    body,
    h('div', { class: 'fa-actions' }, button('Test', () => card.replaceChildren(h('h3', {}, `Test ${agent.name}`), testPanel(app, agent, rerender)), { kind: 'primary' }), agent.protocol === 'mcp' ? discover : null, remove),
  );
  return card;
}

export default async function renderAgents(app, root, { register = false, preset } = {}) {
  const rerender = (options) => renderAgents(app, root, options);
  const { agents } = await app.api.get('agents');
  const suggestions = (app.session.suggestions?.agents || [])
    .filter((s) => !agents.some((a) => a.name === s.name));
  root.replaceChildren(h(
    'section',
    {},
    h('div', { class: 'fa-section-head' }, h('h2', {}, 'Agents'), register ? null : button('Register agent', () => rerender({ register: true }), { kind: 'primary' })),
    h('p', { class: 'fa-lead' }, 'Your own agents, exposed over MCP or HTTP. Automations call them with one agent task contract, through the gateway, so their keys never reach the workflow engine.'),
    register ? registerForm(app, () => rerender(), preset) : null,
    !register && suggestions.length ? h(
      'div',
      { class: 'fa-suggestions' },
      h('h3', {}, 'Ready to register'),
      suggestions.map((s) => h(
        'div',
        { class: 'fa-suggestion', dataset: { suggestion: s.name } },
        h('div', {}, h('strong', {}, s.name), h('p', { class: 'fa-muted' }, `${s.description} ${s.url}`)),
        button('Use', () => rerender({ register: true, preset: s })),
      )),
    ) : null,
    agents.length ? h('div', { class: 'fa-grid' }, agents.map((a) => agentCard(app, a, () => rerender()))) : empty('No agents registered yet.'),
  ));
}
