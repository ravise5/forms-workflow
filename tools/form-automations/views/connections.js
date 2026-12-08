// Connections: shared app credentials, the LLM provider, the workflow engine and stored secrets.
import {
  badge, busy, button, definitionList, empty, field, formatDate, h, setContent,
} from '../dom.js';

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

function addConnection(app, rerender) {
  const types = app.session.connectionTypes;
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
  panel.append(h('h3', {}, 'Add a connection'), h('p', { class: 'fa-muted' }, 'Slack, email or Salesforce.'), button('Add connection', show));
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
      ? h('p', {}, `${llm.label}. Used to generate and refine workflows and by "Assess" steps.${llm.vision ? ' Photos are sent to the model.' : ''} If a call fails, rule-based logic is used and labeled as such.`)
      : h(
        'p',
        {},
        'Workflows are generated with the rule-based template and "Assess" steps use rule-based fallbacks. ',
        'Nothing is labeled as AI unless an LLM actually ran.',
      ),
    h('p', { class: 'fa-muted' }, 'Set on the gateway with environment variables (LLM_BASE_URL, LLM_API_KEY, LLM_MODEL), so the key never reaches the browser.'),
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
  const [{ connections }, { secrets }] = await Promise.all([app.api.get('connections'), app.api.get('secrets')]);
  root.replaceChildren(
    h(
      'section',
      {},
      h('h2', {}, 'Connections'),
      h('p', { class: 'fa-lead' }, 'Connected once by an admin; any automation can use them. Credentials are write-only: the gateway stores them encrypted and the app only ever sees masked values.'),
      h('div', { class: 'fa-grid' }, connections.map((c) => connectionCard(app, c, rerender)), addConnection(app, rerender)),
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
}
