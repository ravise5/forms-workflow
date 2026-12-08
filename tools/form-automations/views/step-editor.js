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
  availablePaths, canMove, countSteps, formatValue, getPath, locate, moveStep, parseValue,
  removeStep, setPath, STEP_TYPE_OPTIONS, updateStep,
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
  const paths = availablePaths(ctx.definition, step.id);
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
        selectField(ctx, step, 'mode', 'Mode', [
          ['auto', auto],
          ['rules', rules ? 'Rules only (no AI)' : 'Rules only (not available for this task)'],
          ['llm', llm ? `AI only (${llm}): fails if the call fails` : 'AI only (no LLM configured: runs fail)'],
        ], `Tasks with rule-based logic: ${ruleTasks.join(', ')}. In automatic mode they run on rules when no LLM is configured or a call fails, and the run says so.`),
        textField(ctx, step, 'task', 'Task'),
        textField(ctx, step, 'instructions', 'Instructions', { multiline: true, rows: 4 }),
      ];
    }
    case 'lookup':
      return [
        selectField(ctx, step, 'table', 'Table', [['policies', 'policies (mock data)']]),
        textField(ctx, step, 'key', 'Key', { help: 'An expression, e.g. {{ input.policyNumber }}' }),
      ];
    case 'agent': {
      const agentSelect = h(
        'select',
        { value: step.agent || '' },
        step.agent ? null : h('option', { value: '' }, `${step.agentName || 'Agent'} (not registered)`),
        ctx.agents.map((a) => h('option', { value: a.id }, `${a.name} (${String(a.protocol || '').toUpperCase()})`)),
      );
      agentSelect.addEventListener('change', () => {
        const agent = ctx.agents.find((a) => a.id === agentSelect.value);
        ctx.apply((def) => updateStep(def, step.id, (s) => {
          Object.assign(s, { agent: agent.id, agentName: agent.name, task: agent.tool || s.task || 'invoke' });
        }), { structural: true });
      });
      return [
        field('Agent', agentSelect, step.agent ? 'Called with the agent task contract; its key stays in the gateway.' : 'Register this agent under Agents, then pick it here.'),
        textField(ctx, step, 'task', 'Tool / task'),
        textField(ctx, step, 'instructions', 'Instructions', { multiline: true }),
      ];
    }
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
        textField(ctx, step, 'assignee', 'Assignee'),
        textField(ctx, step, 'form', 'Review form page', { type: 'url', help: 'Reviewers get a prefilled link to this page.' }),
        selectField(ctx, step, 'notify.connection', 'Send the review request via', connectionOptions(ctx, ['slack', 'email'])),
        textField(ctx, step, 'notify.to', 'To'),
        textField(ctx, step, 'notify.subject', 'Subject'),
        textField(ctx, step, 'notify.text', 'Message', { multiline: true, rows: 5 }),
        textField(ctx, step, 'publicMessage', 'Status message shown to the customer', { multiline: true, rows: 2 }),
        h('fieldset', { class: 'fa-fieldset' }, h('legend', {}, 'Decisions'), outcomesEditor(ctx, step)),
      ];
    case 'notify':
      return [
        selectField(ctx, step, 'connection', 'Send via', connectionOptions(ctx, ['slack', 'email'])),
        textField(ctx, step, 'to', 'To'),
        textField(ctx, step, 'subject', 'Subject', { optional: true }),
        textField(ctx, step, 'text', 'Message', { multiline: true, rows: 4 }),
      ];
    case 'create_record':
      return [
        selectField(ctx, step, 'connection', 'Create in', connectionOptions(ctx, ['salesforce'])),
        textField(ctx, step, 'object', 'Object'),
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
 * @param {Object} ctx - {definition, apply(mutator, opts), select(id), close(), toast, agents,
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
    textField(ctx, step, 'name', 'Name'),
    typeFields(ctx, step),
    jsonEditor(ctx, step),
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
