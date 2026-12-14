// Side panel for editing one step of a workflow definition in the wizard's review screen.
// It never keeps its own copy of the step: every change goes through ctx.apply(), which
// updates the definition (the single source of truth), the diagram and validation.
import {
  badge, button, field, h,
} from '../dom.js';
import {
  assessLabel, DEFAULT_RULE_TASKS, humanize, icon, TYPE_INFO,
} from './diagram.js';
import {
  actionParams, autoMapStep, choiceValue, fixedValue, inputChoices, readInput, withFieldInput,
} from './input-mapping.js';
import {
  availablePaths, canMove, countSteps, escalationTarget, formatValue, getPath, locate, moveStep,
  parseValue, removeStep, reviewsAfter, setPath, STEP_TYPE_OPTIONS, updateStep,
} from './workflow-edit.js';

const STATUSES = [
  ['PROCESSING', 'Processing'],
  ['IN_REVIEW', 'In review'],
  ['AWAITING_INPUT', 'Awaiting input'],
  ['COMPLETED', 'Completed (approved)'],
  ['REJECTED', 'Rejected'],
  ['FAILED', 'Failed'],
];

const OPERATORS = [
  ['lt', '<'], ['lte', '≤'], ['gt', '>'], ['gte', '≥'], ['eq', '='], ['neq', '≠'],
  ['in', 'is one of'], ['notIn', 'is not one of'], ['exists', 'is set'], ['notExists', 'is not set'],
];

let lists = 0;

/** Edits `path` of the step; text boxes coalesce into one undo entry per field. */
function edit(ctx, id, path, value) {
  ctx.apply((def) => updateStep(def, id, (s) => { setPath(s, path, value); }), { history: `${id}:${path}` });
}

function textControl(ctx, step, path, {
  multiline = false, rows = 3, placeholder, type = 'text', optional = false, list,
} = {}) {
  const control = multiline
    ? h('textarea', { rows, placeholder, spellcheck: 'true' })
    : h('input', { type, placeholder, list });
  control.value = getPath(step, path) ?? '';
  control.dataset.path = path;
  control.addEventListener('input', () => edit(ctx, step.id, path, optional && control.value === '' ? undefined : control.value));
  return control;
}

/**
 * A JSON editor for a list or object value (e.g. Salesforce record fields). Text that isn't valid
 * JSON is marked and not saved; a whole "{{ expression }}" is saved as text.
 */
function jsonControl(ctx, step, path, { rows = 6 } = {}) {
  const value = getPath(step, path);
  const control = h('textarea', {
    rows, spellcheck: 'false', class: 'fa-code', 'aria-label': path,
  });
  control.value = typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2);
  control.dataset.path = path;
  control.addEventListener('input', () => {
    const text = control.value.trim();
    if (/^\{\{[\s\S]*\}\}$/.test(text)) {
      control.removeAttribute('aria-invalid');
      edit(ctx, step.id, path, text);
      return;
    }
    try {
      const parsed = JSON.parse(text);
      control.removeAttribute('aria-invalid');
      edit(ctx, step.id, path, parsed);
    } catch (e) {
      control.setAttribute('aria-invalid', 'true');
    }
  });
  return control;
}

/** The control for one input of an action: JSON for lists and objects, text otherwise. */
function inputControl(ctx, step, path, param, options = {}) {
  const value = getPath(step, path);
  if (['array', 'object'].includes(param?.type) || (value && typeof value === 'object')) return jsonControl(ctx, step, path);
  return textControl(ctx, step, path, options);
}

function textField(ctx, step, path, label, options = {}) {
  return field(label, textControl(ctx, step, path, options), options.help);
}

function selectField(ctx, step, path, label, options, help) {
  const current = getPath(step, path) ?? '';
  const known = options.some(([v]) => v === current);
  const control = h(
    'select',
    { value: current, dataset: { path } },
    known || current === '' ? null : h('option', { value: current }, `${current} (unknown)`),
    options.map(([value, text, disabled]) => h('option', { value, disabled }, text)),
  );
  control.addEventListener('change', () => edit(ctx, step.id, path, control.value));
  return field(label, control, help);
}

const isEmpty = (value) => [undefined, null, ''].includes(value);
const sampleText = (example) => (typeof example === 'string' ? example : JSON.stringify(example));

/**
 * One input of a step: a form field (by label), an earlier step's output or a submission value
 * from a list, a typed value, or a template under "Advanced". It re-renders itself only, so
 * typing keeps the focus.
 * @param {Object} param - {name, type, required, default, example, description}
 * @param {Object} [options] - {multiline, after: an element at the end of the row}
 */
function mappingRow(ctx, step, path, param, { multiline = false, after = null } = {}) {
  let row;
  const current = () => locate(ctx.definition, step.id)?.step || step;
  const set = (value) => edit(ctx, step.id, path, value);
  const render = (forced) => {
    const value = getPath(current(), path);
    const choices = inputChoices(ctx.definition, step.id, {
      formFields: ctx.formFields, connections: ctx.connections,
    });
    const read = readInput(value, choices, param);
    const mode = forced || read.mode;
    const required = param.required && param.default === undefined;
    const option = (v, text) => h('option', { value: v }, text);
    const group = (label, list) => (list.length ? h('optgroup', { label }, list) : null);
    const select = h(
      'select',
      { class: 'fa-map-select', 'aria-label': `Value of ${param.name}`, dataset: { map: param.name } },
      option('', required ? 'Choose… (required)' : 'Choose…'),
      group('Form fields', choices.fields.map((f) => option(f.path ? `path:${f.path}` : `field:${f.field}`, f.label))),
      group('Earlier steps', choices.outputs.map((o) => option(`path:${o.path}`, o.label))),
      group('This submission', choices.context.map((o) => option(`path:${o.path}`, o.label))),
      group('Other', [option(':fixed', 'Type a value…'), option(':advanced', 'Advanced: template…')]),
    );
    select.value = {
      choice: `path:${read.path}`, fixed: ':fixed', advanced: ':advanced', empty: '',
    }[mode];
    let valueEl = null;
    if (mode === 'fixed') {
      const big = multiline || ['html', 'text', 'body', 'message', 'content', 'description'].includes(param.name);
      valueEl = big ? h('textarea', { rows: 3, class: 'fa-map-input' }) : h('input', { type: 'text', class: 'fa-map-input' });
      valueEl.value = read.mode === 'fixed' ? read.text : '';
      valueEl.placeholder = param.example !== undefined ? `sample: ${sampleText(param.example)}` : param.type || '';
      valueEl.setAttribute('aria-label', `${param.name}: typed value`);
      valueEl.dataset.path = path;
      valueEl.addEventListener('input', () => {
        set(valueEl.value === '' ? '' : fixedValue(valueEl.value, param));
        row.classList.toggle('fa-input-missing', required && valueEl.value === '');
      });
    } else if (mode === 'advanced') {
      const listId = `fa-paths-${step.id}-${param.name}`;
      const template = inputControl(ctx, current(), path, param, { list: listId, multiline, placeholder: '{{ input.email }}' });
      template.classList.add('fa-map-input');
      valueEl = h(
        'div',
        { class: 'fa-map-template' },
        template,
        h('datalist', { id: listId }, [...choices.fields.filter((f) => f.path), ...choices.outputs, ...choices.context]
          .map((c) => h('option', { value: choiceValue(c.path) }, c.label))),
        h('span', { class: 'fa-help' }, 'Text with {{ … }} values and filters, or JSON.'),
      );
    }
    select.addEventListener('change', () => {
      const picked = select.value;
      let next = mode;
      if (picked === ':fixed') {
        if (read.mode !== 'fixed') set('');
        next = 'fixed';
      } else if (picked === ':advanced') {
        next = 'advanced';
      } else if (picked === '') {
        set('');
        next = undefined;
      } else if (picked.startsWith('path:')) {
        set(choiceValue(picked.slice(5)));
        next = undefined;
      } else if (picked.startsWith('field:')) {
        const formField = choices.fields.find((f) => f.field === picked.slice(6));
        ctx.apply((def) => {
          const added = withFieldInput(def, formField);
          return updateStep(added.definition, step.id, (s) => {
            setPath(s, path, choiceValue(added.path));
          });
        }, { history: `${step.id}:${path}` });
        next = undefined;
      }
      const fresh = render(next);
      row.replaceWith(fresh);
      row = fresh;
      if (next) fresh.querySelector('.fa-map-value input, .fa-map-value textarea')?.focus();
    });
    return h(
      'li',
      { class: `fa-map-row${required && isEmpty(value) ? ' fa-input-missing' : ''}`, dataset: { param: param.name, mode } },
      h('code', { class: 'fa-map-name', title: param.description || param.type || '' }, param.name, param.required ? '*' : ''),
      h('div', { class: 'fa-map-value' }, select, valueEl),
      after,
    );
  };
  row = render();
  return row;
}

const OUTPUT_TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object'];
const TOOL_MODES = [['all', 'All tools'], ['selected', 'Only selected tools'], ['except', 'All except selected']];

function numberField(ctx, step, path, label, { min, max, help }) {
  const control = h('input', {
    type: 'number', min, max, step: 1, value: getPath(step, path) ?? '', dataset: { path },
  });
  control.addEventListener('input', () => {
    const value = control.value === '' ? undefined : Number(control.value);
    edit(ctx, step.id, path, Number.isFinite(value) ? value : undefined);
  });
  return field(label, control, help);
}

const structural = (ctx, id, mutate) => ctx.apply(
  (def) => updateStep(def, id, mutate),
  { structural: true },
);

/** Which MCP servers an agent step may use, and which of their tools. */
function toolsEditor(ctx, step) {
  const mcp = ctx.connections.filter((c) => c.type === 'mcp');
  const used = (step.tools || []).map((t) => t.connection);
  const rows = (step.tools || []).map((entry, index) => {
    const connection = mcp.find((c) => c.id === entry.connection);
    const mode = entry.mode || 'all';
    const names = entry.names || [];
    const toggle = (name, on) => structural(ctx, step.id, (s) => {
      const t = s.tools[index];
      const current = t.names || [];
      t.names = on ? [...new Set([...current, name])] : current.filter((n) => n !== name);
    });
    const label = connection?.name || entry.connection;
    const modeSelect = h(
      'select',
      { value: mode, 'aria-label': `Tools of ${label}` },
      TOOL_MODES.map(([v, text]) => h('option', { value: v }, text)),
    );
    modeSelect.addEventListener('change', () => structural(ctx, step.id, (s) => {
      const t = s.tools[index];
      t.mode = modeSelect.value;
      if (t.mode === 'all') delete t.names;
      else if (!t.names) t.names = [];
    }));
    const tools = connection?.tools || [];
    const unknown = names.filter((n) => !tools.some((t) => t.name === n));
    let status = null;
    const addLink = `#connections?add=${encodeURIComponent(entry.connection)}`;
    if (!connection) {
      status = h('p', { class: 'fa-help fa-negative' }, `“${entry.connection}” isn't an MCP connection here. `, h('a', { href: addLink }, 'Add it'));
    } else if (!connection.connected) {
      status = h('p', { class: 'fa-help fa-negative' }, 'No credential stored yet. ', h('a', { href: '#connections' }, 'Connect it'));
    }
    return h(
      'li',
      { class: 'fa-agent-tools-item', dataset: { connection: entry.connection } },
      h(
        'div',
        { class: 'fa-agent-tools-head' },
        h('strong', {}, connection?.name || entry.connection),
        modeSelect,
        h('button', {
          type: 'button',
          class: 'fa-icon-button',
          title: 'Remove this MCP server',
          'aria-label': `Remove ${connection?.name || entry.connection}`,
          onClick: () => structural(ctx, step.id, (s) => { s.tools.splice(index, 1); }),
        }, '×'),
      ),
      status,
      mode === 'all'
        ? h('p', { class: 'fa-help' }, tools.length ? `${tools.length} tools: ${tools.map((t) => t.name).join(', ')}` : 'Tools are listed after discovery.')
        : h('div', { class: 'fa-tool-picks' }, [...tools.map((t) => t.name), ...unknown].map((name) => {
          const box = h('input', { type: 'checkbox', checked: names.includes(name), value: name });
          box.addEventListener('change', () => toggle(name, box.checked));
          const description = tools.find((t) => t.name === name)?.description;
          return h('label', { class: `fa-tool-pick${unknown.includes(name) ? ' fa-tool-pick-unknown' : ''}`, title: description || (unknown.includes(name) ? 'Not offered by this server' : '') }, box, h('code', {}, name));
        })),
    );
  });
  const available = mcp.filter((c) => !used.includes(c.id));
  const add = h('select', { 'aria-label': 'Add an MCP server' }, h('option', { value: '' }, '+ Add an MCP server…'), available.map((c) => h('option', { value: c.id }, `${c.name}${c.connected ? '' : ' (not connected)'}`)));
  add.addEventListener('change', () => {
    if (!add.value) return;
    const id = add.value;
    structural(ctx, step.id, (s) => { s.tools = [...(s.tools || []), { connection: id, mode: 'all' }]; });
  });
  return [
    rows.length ? h('ul', { class: 'fa-agent-tools' }, rows) : h('p', { class: 'fa-help' }, 'No MCP servers: the agent can only reason over the input.'),
    h('div', { class: 'fa-actions' }, available.length ? add : null, h('a', { href: '#connections?from=new', class: 'fa-link' }, 'Add MCP connection')),
  ];
}

/** Extra fields the agent must return besides decision, confidence, summary and nextAction. */
function outputFieldsEditor(ctx, step) {
  const fields = Object.entries(step.output?.fields || {});
  const setFields = (mutate) => structural(ctx, step.id, (s) => {
    const entries = Object.entries(s.output?.fields || {});
    s.output = { ...(s.output || {}), fields: Object.fromEntries(mutate(entries)) };
  });
  const rows = fields.map(([name, spec], index) => {
    const nameInput = h('input', { value: name, 'aria-label': 'Field name', placeholder: 'name' });
    nameInput.addEventListener('change', () => setFields((entries) => entries.map((e, i) => (i === index ? [nameInput.value.trim(), e[1]] : e))));
    const type = h('select', { value: spec?.type || 'string', 'aria-label': 'Type' }, OUTPUT_TYPES.map((t) => h('option', { value: t }, t)));
    type.addEventListener('change', () => setFields((entries) => entries.map((e, i) => (i === index ? [e[0], { ...e[1], type: type.value }] : e))));
    const description = h('input', { value: spec?.description || '', 'aria-label': 'Description', placeholder: 'What it is' });
    description.addEventListener('change', () => setFields((entries) => entries.map((e, i) => (i === index ? [e[0], { ...e[1], description: description.value }] : e))));
    return h(
      'li',
      { class: 'fa-output-field' },
      nameInput,
      type,
      description,
      h('button', {
        type: 'button', class: 'fa-icon-button', 'aria-label': `Remove ${name}`, onClick: () => setFields((entries) => entries.filter((e, i) => i !== index)),
      }, '×'),
    );
  });
  const addField = () => setFields((entries) => {
    const taken = new Set(entries.map(([k]) => k));
    const name = [...Array(entries.length + 2).keys()].map((i) => `field${i + 1}`)
      .find((k) => !taken.has(k));
    return [...entries, [name, { type: 'string', description: '' }]];
  });
  return [
    h('p', { class: 'fa-help' }, 'Always returned: decision, confidence, summary and nextAction (continue, needs_human, request_more_info or reject). Later steps use them as steps.', h('code', {}, step.id), '.output.…'),
    rows.length ? h('ul', { class: 'fa-output-fields' }, rows) : null,
    h('div', { class: 'fa-actions' }, button('+ Output field', addField)),
  ];
}

/** Data passed to the agent: name → expression. */
function inputEditor(ctx, step) {
  const entries = Object.entries(step.input || {});
  const setInput = (mutate) => structural(ctx, step.id, (s) => {
    s.input = Object.fromEntries(mutate(Object.entries(s.input || {})));
  });
  return h(
    'ul',
    { class: 'fa-kv' },
    entries.map(([name]) => mappingRow(ctx, step, `input.${name}`, { name }, {
      after: h('button', {
        type: 'button', class: 'fa-icon-button', 'aria-label': `Remove ${name}`, onClick: () => setInput((list) => list.filter(([k]) => k !== name)),
      }, '×'),
    })),
    h('li', {}, button('+ Input', () => {
      // eslint-disable-next-line no-alert
      const name = window.prompt('Name of the new input, e.g. policyNumber');
      if (name && /^[A-Za-z_][\w]*$/.test(name)) setInput((list) => [...list, [name, '']]);
    })),
  );
}

/** A call_action step: which connector and action, its inputs, and what happens on failure. */
function callActionFields(ctx, step) {
  const rest = ctx.connections.filter((c) => c.type === 'rest');
  const connection = rest.find((c) => c.id === step.connection);
  const actions = connection?.actions || [];
  const action = actions.find((a) => a.name === step.action);
  const connectionSelect = h(
    'select',
    { value: step.connection || '', dataset: { path: 'connection' }, 'aria-label': 'Connector' },
    connection ? null : h('option', { value: step.connection || '' }, step.connection ? `${step.connection} (not connected)` : 'Choose a connector…'),
    rest.map((c) => h('option', { value: c.id }, `${c.name}${c.connected ? '' : ' (no credential)'}`)),
  );
  // a newly picked action gets its obvious inputs from the form (to → Email); the rest stay empty
  const autoName = (c, a) => (a ? `${a.name.replace(/_/g, ' ')} in ${c.name}` : 'REST action');
  const bindAction = (mutate) => ctx.apply((def) => {
    const named = !step.name || step.name === autoName(connection || {}, action);
    const next = updateStep(def, step.id, (s) => {
      mutate(s);
      const c = rest.find((x) => x.id === s.connection);
      // a name the app made follows the action; one the user wrote stays
      if (named && c) s.name = autoName(c, (c.actions || []).find((a) => a.name === s.action));
    });
    const bound = locate(next, step.id).step;
    return autoMapStep(next, step.id, {
      params: actionParams(ctx.connections, bound),
      formFields: ctx.formFields,
      connections: ctx.connections,
    }).definition;
  }, { structural: true });
  connectionSelect.addEventListener('change', () => bindAction((s) => {
    const next = rest.find((c) => c.id === connectionSelect.value);
    Object.assign(s, { connection: connectionSelect.value, action: next?.actions?.[0]?.name || '' });
    s.input = Object.fromEntries((next?.actions?.[0]?.params || []).map((p) => [p.name, s.input?.[p.name] ?? '']));
  }));
  const actionSelect = h(
    'select',
    { value: step.action || '', dataset: { path: 'action' }, 'aria-label': 'Action' },
    action ? null : h('option', { value: step.action || '' }, step.action ? `${step.action} (no such action)` : 'Choose an action…'),
    actions.map((a) => h('option', { value: a.name }, `${a.name} (${a.method} ${a.path})`)),
  );
  actionSelect.addEventListener('change', () => bindAction((s) => {
    const next = actions.find((a) => a.name === actionSelect.value);
    s.action = actionSelect.value;
    // keep values of parameters with the same name
    s.input = Object.fromEntries((next?.params || []).map((p) => [p.name, s.input?.[p.name] ?? '']));
  }));
  const params = action?.params || [];
  const extra = Object.keys(step.input || {}).filter((k) => !params.some((p) => p.name === k));
  const inputRows = params.map((p) => mappingRow(ctx, step, `input.${p.name}`, p));
  const target = escalationTarget(ctx.definition, step);
  return [
    h('p', { class: 'fa-agent-model' }, badge('No AI', 'rules', 'Runs the same request every time'), h('span', { class: 'fa-help' }, ' The gateway makes the request with the stored credential.')),
    field('Connector', connectionSelect, rest.length ? null : 'No custom REST connectors yet: add one under Connections.'),
    h(
      'div',
      { class: 'fa-actions' },
      ['rest', 'curl'].map((kind) => h('a', {
        href: `#connections?add=&kind=${kind}&from=new${step.id ? `&bind=${encodeURIComponent(step.id)}` : ''}`,
        class: 'fa-link',
        dataset: { kind },
      }, kind === 'rest' ? 'Add custom REST connector' : 'Import from cURL')),
    ),
    connection ? field('Action', actionSelect) : null,
    action ? h(
      'p',
      { class: 'fa-request-preview' },
      h('span', { class: `fa-method fa-method-${action.method.toLowerCase()}` }, action.method),
      h('code', {}, ` ${connection.baseUrl}${action.path}`),
    ) : null,
    action ? h(
      'fieldset',
      { class: 'fa-fieldset fa-inputs-top', dataset: { panel: 'step-inputs' } },
      h('legend', {}, 'Inputs'),
      h('p', { class: 'fa-help' }, `What ${connection.name} gets for ${action.name}: pick a form field or an earlier step's output, or type a value. * is required.`),
      h('ul', { class: 'fa-kv fa-map-list' }, inputRows, extra.map((k) => h('li', { class: 'fa-input-unknown' }, h('code', {}, k), h('span', { class: 'fa-help' }, ' not a parameter of this action (ignored)')))),
    ) : null,
    action ? h('p', { class: 'fa-help' }, `Output: steps.${step.id}.output.${['httpStatus', ...Object.keys(action.response?.fields || {})].join(', .')}${Object.keys(action.response?.fields || {}).length ? '' : ' and the response body\'s fields'}`) : null,
    selectField(ctx, step, 'onError', 'If the request fails', [
      ['fail', 'Fail the run'],
      ['continue', 'Continue (later steps see httpStatus and error)'],
      ['human_review', `Hand to a person${target ? ` (${target.name || target.id})` : ' (needs a review step after it)'}`],
    ], 'Failed: a network error, a timeout, or a status code that isn\'t a success code for the action.'),
  ];
}

/** How a review request is sent: an action of a REST connector (e.g. the Slack or Email preset). */
function notifyActionFields(ctx, step) {
  const rest = ctx.connections.filter((c) => c.type === 'rest');
  const notify = step.notify || {};
  const connection = rest.find((c) => c.id === notify.connection);
  const actions = connection?.actions || [];
  const action = actions.find((a) => a.name === notify.action);
  const inputsFor = (next, current = {}) => Object.fromEntries((next?.params || []).map((p) => [p.name, current[p.name] ?? '']));
  const connectionSelect = h(
    'select',
    { value: notify.connection || '', dataset: { path: 'notify.connection' }, 'aria-label': 'Send the review request via' },
    connection ? null : h('option', { value: notify.connection || '' }, notify.connection ? `${notify.connection} (not connected)` : 'Choose a connector…'),
    rest.map((c) => h('option', { value: c.id }, `${c.name}${c.connected ? '' : ' (no credential)'}`)),
  );
  connectionSelect.addEventListener('change', () => structural(ctx, step.id, (s) => {
    const next = rest.find((c) => c.id === connectionSelect.value);
    const first = next?.actions?.[0];
    s.notify = { connection: connectionSelect.value, action: first?.name || '', input: inputsFor(first, s.notify?.input) };
  }));
  const actionSelect = h(
    'select',
    { value: notify.action || '', dataset: { path: 'notify.action' }, 'aria-label': 'Action' },
    action ? null : h('option', { value: notify.action || '' }, notify.action || 'Choose an action…'),
    actions.map((a) => h('option', { value: a.name }, `${a.name} (${a.method} ${a.path})`)),
  );
  actionSelect.addEventListener('change', () => structural(ctx, step.id, (s) => {
    const next = actions.find((a) => a.name === actionSelect.value);
    s.notify = { ...s.notify, action: actionSelect.value, input: inputsFor(next, s.notify?.input) };
  }));
  const params = action?.params || (Object.keys(notify.input || {}).map((name) => ({ name })));
  return [
    field('Send the review request via', connectionSelect, 'A REST action, without an LLM, so reviews still go out when the LLM is down.'),
    connection ? field('Action', actionSelect) : null,
    h(
      'fieldset',
      { class: 'fa-fieldset' },
      h('legend', {}, 'Message'),
      h('p', { class: 'fa-help' }, '{{ link.url }} is the review link. In Slack, <{{ link.url }}|Review claim> shows it as a link.'),
      h('ul', { class: 'fa-kv' }, params.map((p) => h(
        'li',
        { dataset: { param: p.name } },
        h('code', { title: p.description || p.type || '' }, p.name, p.required ? '*' : ''),
        inputControl(ctx, step, `notify.input.${p.name}`, p, { multiline: ['text', 'body', 'description'].includes(p.name), rows: 5 }),
      ))),
    ),
  ];
}

/** Less used settings, closed: "More settings". */
function more(children) {
  return h('details', { class: 'fa-details fa-more' }, h('summary', {}, 'More settings'), children);
}

function agentFields(ctx, step) {
  const llm = ctx.llm?.configured ? ctx.llm : null;
  const reviews = reviewsAfter(ctx.definition, step.id);
  const target = escalationTarget(ctx.definition, step);
  const escalate = h(
    'select',
    { value: step.escalateTo || '', 'aria-label': 'Hand the run to' },
    h('option', { value: '' }, reviews.length ? `The next review (${reviews[0].name || reviews[0].id})` : 'No review step after this one'),
    reviews.map((r) => h('option', { value: r.id }, r.name || r.id)),
  );
  escalate.addEventListener('change', () => edit(ctx, step.id, 'escalateTo', escalate.value || undefined));
  return [
    h(
      'p',
      { class: 'fa-agent-model' },
      'Model: ',
      llm
        ? badge(`AI: ${llm.model}`, 'informative', `${llm.label || llm.api || ''}`.trim() || undefined)
        : badge('Requires an LLM', 'negative', 'No LLM is configured'),
      llm ? null : h('span', { class: 'fa-help' }, ' None is configured, so runs follow “If it fails”. See the README to enable one.'),
    ),
    textField(ctx, step, 'instructions', 'Instructions', { multiline: true, rows: 6, help: 'Plain language. The agent decides which tools to call.' }),
    h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'MCP tools it may use'), toolsEditor(ctx, step)),
    selectField(ctx, step, 'onError', 'If it fails (no LLM, error or timeout)', [
      ['human_review', `Hand to a person${target ? ` (${target.name || target.id})` : ' (needs a review step after it)'}`],
      ['continue', 'Continue without its result'],
      ['fail', 'Fail the run'],
    ], 'Also used when the agent answers needs_human or request_more_info.'),
    more([
      h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Input'), inputEditor(ctx, step)),
      h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Output'), outputFieldsEditor(ctx, step)),
      h(
        'div',
        { class: 'fa-field-row' },
        numberField(ctx, step, 'maxToolCalls', 'Max tool calls', { min: 0, max: 50 }),
        numberField(ctx, step, 'timeoutSeconds', 'Timeout (seconds)', { min: 5, max: 900 }),
      ),
      field('Hand the run to', escalate, 'The review step that takes over when the agent needs a person.'),
    ]),
  ];
}

const connectionOptions = (ctx, types) => ctx.connections
  .filter((c) => !types || types.includes(c.type))
  .map((c) => [c.id, `${c.name}${c.connected ? '' : ' (not connected)'}`]);

function conditionEditor(ctx, step) {
  const { when } = step;
  const group = when?.all ? 'all' : (when?.any && 'any') || null;
  const leaves = group ? when[group] : [when];
  const simple = leaves.every((c) => c && typeof c === 'object' && !c.all && !c.any && !c.not && typeof c.path === 'string');
  const thenLabel = step.labels?.then || 'Yes';
  if (!simple) {
    const json = h('textarea', { rows: 10, class: 'fa-code', spellcheck: 'false' });
    json.value = JSON.stringify(when, null, 2);
    return [
      h('p', { class: 'fa-help' }, 'This condition has nested groups, so it is edited as JSON.'),
      json,
      h('div', { class: 'fa-actions' }, button('Apply condition', () => {
        let parsed;
        try {
          parsed = JSON.parse(json.value);
        } catch (e) {
          ctx.toast('The condition must be valid JSON', 'negative');
          return;
        }
        ctx.apply((def) => updateStep(def, step.id, (s) => {
          s.when = parsed;
        }), { structural: true });
      })),
    ];
  }
  lists += 1;
  const listId = `fa-paths-${lists}`;
  const paths = availablePaths(ctx.definition, step.id, ctx.connections);
  // single conditions are edited as a one-item "all" group
  const at = (i) => (group ? `when.${group}.${i}` : 'when');
  const rows = leaves.map((leaf, i) => {
    const path = h('input', {
      type: 'text', list: listId, value: leaf.path, 'aria-label': 'Value to check', class: 'fa-condition-path',
    });
    path.addEventListener('input', () => edit(ctx, step.id, `${at(i)}.path`, path.value));
    const op = h('select', { value: leaf.op, 'aria-label': 'Comparison' }, OPERATORS.map(([v, t]) => h('option', { value: v }, t)));
    const value = h('input', {
      type: 'text', value: formatValue(leaf.value), 'aria-label': 'Compare with', class: 'fa-condition-value', hidden: ['exists', 'notExists'].includes(leaf.op),
    });
    op.addEventListener('change', () => {
      value.hidden = ['exists', 'notExists'].includes(op.value);
      ctx.apply((def) => updateStep(def, step.id, (s) => {
        const target = getPath(s, at(i));
        target.op = op.value;
        if (value.hidden) delete target.value;
        else target.value = parseValue(value.value, op.value);
      }), { history: `${step.id}:${at(i)}.op` });
    });
    value.addEventListener('input', () => edit(ctx, step.id, `${at(i)}.value`, parseValue(value.value, op.value)));
    const reason = h('input', {
      type: 'text', value: leaf.reason || '', placeholder: 'Reason shown when this is false (optional)', 'aria-label': 'Reason when false', class: 'fa-condition-reason',
    });
    reason.addEventListener('input', () => edit(ctx, step.id, `${at(i)}.reason`, reason.value || undefined));
    const remove = h('button', {
      type: 'button', class: 'fa-icon-button', title: 'Remove this condition', 'aria-label': 'Remove this condition', disabled: leaves.length < 2,
    }, '×');
    remove.addEventListener('click', () => ctx.apply((def) => updateStep(def, step.id, (s) => {
      s.when[group].splice(i, 1);
    }), { structural: true }));
    return h('li', { class: 'fa-condition', dataset: { condition: String(i) } }, h('div', { class: 'fa-condition-row' }, path, op, value, remove), reason);
  });
  const mode = h('select', { value: group || 'all', 'aria-label': 'Match' }, h('option', { value: 'all' }, 'all'), h('option', { value: 'any' }, 'any'));
  mode.addEventListener('change', () => ctx.apply((def) => updateStep(def, step.id, (s) => {
    const list = group ? s.when[group] : [s.when];
    s.when = { [mode.value]: list };
  }), { structural: true }));
  const add = button('+ Add condition', () => ctx.apply((def) => updateStep(def, step.id, (s) => {
    const list = group ? s.when[group] : [s.when];
    s.when = { [group || 'all']: [...list, { path: paths[0]?.path || 'input.value', op: 'exists' }] };
  }), { structural: true }));
  return [
    h('p', { class: 'fa-condition-intro' }, `Take “${thenLabel}” when `, mode, ' of these are true:'),
    h('datalist', { id: listId }, paths.map((p) => h('option', { value: p.path }, p.label))),
    h('ol', { class: 'fa-conditions' }, rows),
    h('div', { class: 'fa-actions' }, add),
  ];
}

function outcomesEditor(ctx, step) {
  const on = step.on || {};
  const name = h('input', { type: 'text', placeholder: 'e.g. escalate', 'aria-label': 'New decision value' });
  const add = button('Add', () => {
    const key = name.value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
    if (!key) return;
    if (Object.hasOwn(on, key)) {
      ctx.toast(`"${key}" is already a decision`, 'negative');
      return;
    }
    ctx.apply((def) => updateStep(def, step.id, (s) => {
      s.on = { ...(s.on || {}), [key]: [] };
    }), { structural: true });
  });
  return [
    h('p', { class: 'fa-help' }, `The reviewer's “${step.decisionField || 'decision'}” field picks the branch. Each value gets its own path in the diagram.`),
    h('ul', { class: 'fa-outcomes' }, Object.entries(on).map(([key, list]) => {
      const nested = (list || []).reduce((n, s) => n + countSteps(s), 0);
      const remove = h('button', {
        type: 'button', class: 'fa-icon-button', title: `Remove "${key}"`, 'aria-label': `Remove ${key}`,
      }, '×');
      remove.addEventListener('click', () => {
        // eslint-disable-next-line no-alert
        if (nested && !window.confirm(`Remove "${key}" and its ${nested} step(s)?`)) return;
        ctx.apply((def) => updateStep(def, step.id, (s) => {
          delete s.on[key];
        }), { structural: true });
      });
      return h('li', {}, h('code', {}, key), ` ${humanize(key)} · ${nested} step${nested === 1 ? '' : 's'} `, remove);
    })),
    h('div', { class: 'fa-inline-row' }, name, add),
  ];
}

function typeFields(ctx, step) {
  switch (step.type) {
    case 'update_status':
      return [
        selectField(ctx, step, 'status', 'Status', STATUSES),
        textField(ctx, step, 'publicMessage', 'Message shown to the customer', { multiline: true, optional: true }),
      ];
    case 'ai_assess': {
      const ruleTasks = ctx.ruleTasks || DEFAULT_RULE_TASKS;
      const label = assessLabel(step, ctx.llm, ruleTasks);
      const rules = ruleTasks.includes(step.task);
      const llm = ctx.llm?.configured ? ctx.llm.model : null;
      let auto = 'Automatic: needs an LLM (no rule-based logic for this task)';
      if (llm) auto = rules ? `Automatic: AI (${llm}), rules if the call fails` : `Automatic: AI (${llm})`;
      else if (rules) auto = 'Automatic: rules (no AI) until an LLM is configured';
      return [
        h('p', {}, 'Runs on: ', badge(label.text, label.kind, label.title)),
        textField(ctx, step, 'instructions', 'Instructions', { multiline: true, rows: 4 }),
        more([
          selectField(ctx, step, 'mode', 'Mode', [
            ['auto', auto],
            ['rules', rules ? 'Rules only (no AI)' : 'Rules only (not available for this task)'],
            ['llm', llm ? `AI only (${llm}): fails if the call fails` : 'AI only (no LLM configured: runs fail)'],
          ], `Tasks with rule-based logic: ${ruleTasks.join(', ')}. In automatic mode they run on rules when no LLM is configured or a call fails, and the run says so.`),
          textField(ctx, step, 'task', 'Task'),
        ]),
      ];
    }
    case 'lookup':
      return [
        selectField(ctx, step, 'table', 'Table', [['policies', 'policies (mock data)']]),
        textField(ctx, step, 'key', 'Key', { help: 'An expression, e.g. {{ input.policyNumber }}' }),
      ];
    case 'agent':
      return agentFields(ctx, step);
    case 'call_action':
      return callActionFields(ctx, step);
    case 'decision':
      return [
        h(
          'div',
          { class: 'fa-field-row' },
          textField(ctx, step, 'labels.then', 'When true', { placeholder: 'Yes' }),
          textField(ctx, step, 'labels.else', 'Otherwise', { placeholder: 'No' }),
        ),
        h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Condition'), conditionEditor(ctx, step)),
      ];
    case 'human_review':
      return [
        textField(ctx, step, 'form', 'Review form page', { type: 'url', help: 'Reviewers get a prefilled link to this page.' }),
        ...(step.notify?.tool ? [
          selectField(ctx, step, 'notify.connection', 'Send the review request via (MCP)', connectionOptions(ctx, ['mcp'])),
          textField(ctx, step, 'notify.tool', 'Tool', { help: 'Called directly, without an LLM, so reviews still go out when the LLM is down.' }),
          h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Tool arguments'), h('ul', { class: 'fa-kv' }, Object.keys(step.notify.arguments || {}).map((name) => h('li', {}, h('code', {}, name), textControl(ctx, step, `notify.arguments.${name}`, { multiline: name === 'text' || name === 'body', rows: 4 }))))),
        ] : notifyActionFields(ctx, step)),
        h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Decisions'), outcomesEditor(ctx, step)),
        more([
          textField(ctx, step, 'assignee', 'Assignee'),
          textField(ctx, step, 'publicMessage', 'Status message shown to the customer', { multiline: true, rows: 2 }),
        ]),
      ];
    default:
      return [];
  }
}

const BRANCH_KEYS = { decision: ['then', 'else'], human_review: ['on', 'otherwise'] };

function jsonEditor(ctx, { id }) {
  // always from the current definition: other fields of the panel may have changed the step
  const current = () => locate(ctx.definition, id)?.step;
  const settingsOf = (step) => {
    const skip = BRANCH_KEYS[step.type] || [];
    return Object.fromEntries(Object.entries(step).filter(([k]) => !skip.includes(k)));
  };
  const json = h('textarea', { rows: 12, class: 'fa-code', spellcheck: 'false' });
  let shown = '';
  const refresh = () => {
    shown = JSON.stringify(settingsOf(current()), null, 2);
    json.value = shown;
  };
  refresh();
  const apply = button('Apply JSON', () => {
    const step = current();
    if (!step) return;
    const skip = BRANCH_KEYS[step.type] || [];
    if (JSON.stringify(settingsOf(step), null, 2) !== shown
      // eslint-disable-next-line no-alert
      && !window.confirm('This step changed after the JSON was shown. Apply the JSON anyway and replace those changes?')) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(json.value);
    } catch (e) {
      ctx.toast('The step must be valid JSON', 'negative');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      ctx.toast('The step must be a JSON object', 'negative');
      return;
    }
    const branches = Object.fromEntries(skip.filter((k) => step[k] !== undefined)
      .map((k) => [k, step[k]]));
    ctx.apply(
      (def) => updateStep(def, step.id, () => ({ ...parsed, ...branches })),
      { structural: true, select: parsed.id },
    );
  });
  const panel = h(
    'details',
    { class: 'fa-details' },
    h('summary', {}, 'Edit as JSON'),
    h('p', { class: 'fa-help' }, 'All settings of this step, without its branches. Validated before you can save.'),
    json,
    h('div', { class: 'fa-actions' }, apply),
  );
  panel.addEventListener('toggle', () => {
    if (panel.open) refresh();
  });
  return panel;
}

/**
 * @param {Object} ctx - {definition, apply(mutator, opts), select(id), close(), toast,
 *   connections, llm, errors: Object<stepId, string[]>}
 */
export function renderStepEditor(ctx, id) {
  const found = locate(ctx.definition, id);
  if (!found) return null;
  const { step, owner, key } = found;
  const info = TYPE_INFO[step.type] || { label: step.type, icon: 'record' };
  const errors = ctx.errors[id] || [];
  const nested = countSteps(step) - 1;
  const parent = owner && locate(ctx.definition, owner)?.step;
  const branchName = ['then', 'else'].includes(key)
    ? parent?.labels?.[key] || (key === 'then' ? 'Yes' : 'No')
    : humanize(key);
  const where = owner ? `In “${branchName}” of ${parent?.name || owner}` : 'Main flow';
  const move = (direction) => {
    const next = moveStep(ctx.definition, id, direction);
    if (next) ctx.apply(() => next, { structural: true });
  };
  const remove = () => {
    // eslint-disable-next-line no-alert
    if (nested && !window.confirm(`Delete “${step.name || id}” and the ${nested} step(s) inside it?`)) return;
    ctx.apply((def) => removeStep(def, id), { structural: true, select: null });
  };
  // the type's less used settings are in "More settings", and Edit as JSON with them
  const all = typeFields(ctx, step).flat(Infinity);
  // what the step gets comes first, above its name and connector
  const inputsEl = all.find((f) => f?.classList?.contains('fa-inputs-top'));
  const fields = all.filter((f) => f !== inputsEl);
  const json = jsonEditor(ctx, step);
  const moreEl = fields.find((f) => f?.classList?.contains('fa-more'));
  moreEl?.append(json);
  return h(
    'div',
    { class: `fa-panel-body fa-step-editor fa-step-editor-${step.type.replace(/_/g, '-')}`, dataset: { editing: id } },
    h(
      'header',
      { class: 'fa-panel-head' },
      h('span', { class: `fa-node-icon fa-node-type-${step.type.replace(/_/g, '-')}` }, icon(info.icon)),
      h('div', {}, h('div', { class: 'fa-node-kicker' }, info.label), h('h3', {}, step.name || id), h('p', { class: 'fa-muted' }, h('code', {}, id), ` · ${where}`)),
      h('button', {
        type: 'button', class: 'fa-icon-button', title: 'Close', 'aria-label': 'Close', onClick: () => ctx.select(null),
      }, '×'),
    ),
    errors.length ? h('ul', { class: 'fa-step-errors' }, errors.map((e) => h('li', {}, e))) : null,
    step.needsConnection ? h(
      'div',
      { class: 'fa-placeholder-notice', dataset: { placeholder: step.id } },
      h('strong', {}, `Not connected: needs ${step.needsConnection.service}`),
      step.needsConnection.purpose ? h('p', { class: 'fa-muted' }, `From your description: “${step.needsConnection.purpose}”`) : null,
      h('p', { class: 'fa-help' }, 'Connect it with an MCP server or a custom REST connector. It\'s connected in place: the rest of the workflow is kept. The draft can be saved until then, but not tested or activated.'),
      ctx.renderConnect ? ctx.renderConnect(step) : null,
    ) : null,
    inputsEl,
    textField(ctx, step, 'name', 'Name'),
    fields,
    moreEl ? null : more([json]),
    h(
      'div',
      { class: 'fa-actions fa-panel-actions' },
      button('↑ Move up', () => move(-1), { disabled: !canMove(ctx.definition, id, -1), title: owner ? 'At the top of a branch, moves out of it' : undefined }),
      button('↓ Move down', () => move(1), { disabled: !canMove(ctx.definition, id, 1) }),
      button('Delete step', remove, { kind: 'danger' }),
    ),
  );
}

/** Panel content for choosing what to insert at a position. */
export function renderInsertMenu(ctx, position, onPick) {
  const owner = position.list.owner ? locate(ctx.definition, position.list.owner)?.step : null;
  const branchLabel = owner && (owner.labels?.[position.list.key] || humanize(position.list.key));
  return h(
    'div',
    { class: 'fa-panel-body', dataset: { inserting: `${position.list.owner || ''}:${position.list.key}:${position.index}` } },
    h(
      'header',
      { class: 'fa-panel-head' },
      h('div', {}, h('div', { class: 'fa-node-kicker' }, 'Add a step'), h('h3', {}, owner ? `In “${branchLabel}” of ${owner.name || owner.id}` : 'In the main flow'), h('p', { class: 'fa-muted' }, `Position ${position.index + 1}`)),
      h('button', {
        type: 'button', class: 'fa-icon-button', title: 'Cancel', 'aria-label': 'Cancel', onClick: () => ctx.select(null),
      }, '×'),
    ),
    h('ul', { class: 'fa-type-menu' }, STEP_TYPE_OPTIONS.map(([type, label, help]) => h(
      'li',
      {},
      h(
        'button',
        {
          type: 'button', class: 'fa-type-option', dataset: { type }, onClick: () => onPick(type),
        },
        h('span', { class: `fa-node-icon fa-node-type-${type.replace(/_/g, '-')}` }, icon((TYPE_INFO[type] || {}).icon)),
        h('span', {}, h('strong', {}, label), h('span', { class: 'fa-muted' }, type === 'ai_assess' ? assessLabel({ mode: 'auto', task: 'estimate_vehicle_damage' }, ctx.llm, ctx.ruleTasks).text : help)),
      ),
    ))),
  );
}
