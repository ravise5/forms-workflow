// Edits on a forms-workflow/v1 definition. Every operation returns a new definition; the
// definition stays the single source of truth (the diagram and the side panel only read it).
// Lists are addressed as {owner, key}: owner null and key "steps" is the top level; otherwise
// owner is a step id and key is "then", "else", "on.<decision>" or "otherwise".

const clone = (value) => JSON.parse(JSON.stringify(value));

export const STEP_TYPE_OPTIONS = [
  ['update_status', 'Update status', 'Change the status the customer sees'],
  ['ai_assess', 'Assessment', 'Estimate or classify (LLM if configured, else rules)'],
  ['lookup', 'Look up data', 'Find a record by key'],
  ['agent', 'Agent', 'An LLM that works with MCP tools'],
  ['call_action', 'REST action', 'Call one action of a custom REST connector (no AI)'],
  ['decision', 'Decision', 'Branch on a condition'],
  ['human_review', 'Human review', 'Send a prefilled review form and wait'],
  // call_action steps on the REST presets
  ['send_email', 'Send an email', 'Email preset: send_email (REST, no AI)'],
  ['post_message', 'Post to Slack', 'Slack preset: post_message (REST, no AI)'],
  ['create_case', 'Create a Salesforce case', 'Salesforce preset: create_case (REST, no AI)'],
];

// insert-menu shortcuts: a call_action on a preset's action
const PRESET_STEPS = {
  send_email: { preset: 'email', name: 'Email the customer' },
  post_message: { preset: 'slack', name: 'Post to Slack' },
  create_case: { preset: 'salesforce', name: 'Create Salesforce case' },
};

function branchList(step, key, create) {
  if (key === 'then' || key === 'else' || key === 'otherwise') {
    if (!Array.isArray(step[key]) && create) step[key] = [];
    return step[key];
  }
  if (key.startsWith('on.')) {
    const name = key.slice(3);
    if (create && (!step.on || typeof step.on !== 'object')) step.on = {};
    if (!step.on || !Object.hasOwn(step.on, name)) {
      if (!create) return undefined;
      step.on[name] = [];
    }
    return step.on[name];
  }
  return undefined;
}

function childKeys(step) {
  if (step?.type === 'decision') return ['then', 'else'];
  if (step?.type === 'human_review') return [...Object.keys(step.on || {}).map((k) => `on.${k}`), 'otherwise'];
  return [];
}

/** Finds a step: {step, list, index, owner, key}, or null. */
export function locate(definition, id) {
  const search = (list, owner, key) => {
    if (!Array.isArray(list)) return null;
    for (let index = 0; index < list.length; index += 1) {
      const step = list[index];
      if (step?.id === id) {
        return {
          step, list, index, owner, key,
        };
      }
      const found = childKeys(step)
        .reduce((hit, k) => hit || search(branchList(step, k, false), step.id, k), null);
      if (found) return found;
    }
    return null;
  };
  return search(definition?.steps, null, 'steps');
}

export function listAt(definition, { owner, key }, create = true) {
  if (!owner) return definition.steps;
  const found = locate(definition, owner);
  return found ? branchList(found.step, key, create) : undefined;
}

/** The steps after the step with this id: the rest of each enclosing list, innermost first. */
export function continuationAfter(definition, id) {
  const path = [];
  const search = (list, enclosing) => (list || []).some((step, index) => {
    const here = [...enclosing, { list, index }];
    if (step?.id === id) {
      path.push(...here);
      return true;
    }
    return childKeys(step).some((k) => search(branchList(step, k, false), here));
  });
  search(definition?.steps, []);
  return path.reverse().flatMap(({ list, index }) => list.slice(index + 1));
}

/** The human_review steps that can still run after the step with this id, in order. */
export function reviewsAfter(definition, id) {
  const forward = [];
  const visit = (list) => (list || []).forEach((s) => {
    if (!s || typeof s !== 'object') return;
    forward.push(s);
    childKeys(s).forEach((k) => visit(branchList(s, k, false)));
  });
  visit(continuationAfter(definition, id));
  return forward.filter((s) => s.type === 'human_review');
}

/** The human_review step an agent step hands the run to (escalateTo, or the first one after it). */
export function escalationTarget(definition, step) {
  const reviews = reviewsAfter(definition, step.id);
  if (step.escalateTo) return reviews.find((s) => s.id === step.escalateTo) || null;
  return reviews[0] || null;
}

export function allSteps(definition) {
  const out = [];
  const visit = (list) => (list || []).forEach((step) => {
    if (!step || typeof step !== 'object') return;
    out.push(step);
    childKeys(step).forEach((k) => visit(branchList(step, k, false)));
  });
  visit(definition?.steps);
  return out;
}

/** Steps a generator added for services that aren't connected yet. */
export function placeholderSteps(definition) {
  return allSteps(definition).filter((s) => s?.needsConnection && ['agent', 'call_action'].includes(s.type));
}

const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Connected MCP servers and REST connectors that look like they're for a service. */
export function connectionsForService(service, connections = []) {
  const key = squash(service);
  return connections.filter((c) => ['mcp', 'rest'].includes(c.type) && c.connected
    && [squash(c.name), squash(c.id)]
      .some((n) => n && (n.includes(key) || (key.length > 4 && key.includes(n)))));
}

/** Number of steps in a step, including nested ones. */
export function countSteps(step) {
  return 1 + childKeys(step).reduce((sum, k) => sum + (branchList(step, k, false) || [])
    .reduce((n, s) => n + countSteps(s), 0), 0);
}

export function uniqueId(definition, base) {
  const ids = new Set(allSteps(definition).map((s) => s.id));
  const root = String(base).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
    .slice(0, 30) || 'step';
  const start = /^[a-z]/.test(root) ? root : `step_${root}`;
  if (!ids.has(start)) return start;
  let n = 2;
  while (ids.has(`${start}_${n}`)) n += 1;
  return `${start}_${n}`;
}

/**
 * Paths a condition or template at a position can use: inputs and outputs of earlier steps.
 * @returns {Array<{path, label}>}
 */
export function availablePaths(definition, before, connections = []) {
  const paths = Object.entries(definition?.inputs || {}).map(([name, spec]) => ({ path: `input.${name}`, label: spec.label || name }));
  const outputs = {
    ai_assess: ['estimate', 'summary'],
    lookup: ['found', 'status', 'deductible', 'vehicle'],
    agent: ['decision', 'confidence', 'nextAction', 'summary'],
    decision: ['result'],
    human_review: [],
  };
  const steps = allSteps(definition);
  const stop = before ? steps.findIndex((s) => s.id === before) : -1;
  (stop >= 0 ? steps.slice(0, stop) : steps).forEach((step) => {
    let fields = step.type === 'agent' ? Object.keys(step.output?.fields || {}).map((f) => `fields.${f}`) : [];
    if (step.type === 'call_action') {
      const connection = (connections || []).find((c) => c.id === step.connection);
      const action = (connection?.actions || []).find((a) => a.name === step.action);
      fields = ['httpStatus', ...Object.keys(action?.response?.fields || {})];
    }
    [...(outputs[step.type] || []), ...fields].forEach((field) => paths.push({ path: `steps.${step.id}.output.${field}`, label: `${step.name || step.id}: ${field}` }));
    if (step.type === 'human_review') paths.push({ path: `review.data.${step.decisionField || 'decision'}`, label: `${step.name || step.id}: decision` });
  });
  return paths;
}

/**
 * A new step with working defaults.
 * @param {string} type
 * @param {Object} definition
 * @param {Object} context - {connections, reviewFormUrl, before}
 */
export function createStep(type, definition, {
  connections = [], reviewFormUrl = '', before,
} = {}) {
  // a connector made from a preset, else the preset's id (connected later)
  const preset = (id) => (connections.find((c) => c.preset === id)
    || connections.find((c) => c.id === id))?.id || id;
  const inputs = definition?.inputs || {};
  if (Object.hasOwn(PRESET_STEPS, type)) {
    const { preset: id, name } = PRESET_STEPS[type];
    const input = {
      send_email: {
        to: inputs.email ? '{{ input.email }}' : '', subject: 'Update on your submission #{{ run.number }}', text: 'Hi, there is an update on your submission.',
      },
      post_message: { channel: '#claims-review', text: 'Submission #{{ run.number }}: there is an update.' },
      create_case: { subject: 'Submission #{{ run.number }}', origin: 'Web form', status: 'New' },
    }[type];
    return {
      id: uniqueId(definition, type), type: 'call_action', name, connection: preset(id), action: type, input, onError: 'fail',
    };
  }
  const base = { id: uniqueId(definition, type === 'human_review' ? 'review' : type), type };
  switch (type) {
    case 'update_status':
      return {
        ...base, name: 'Update status', status: 'PROCESSING', publicMessage: 'We are working on your request.',
      };
    case 'ai_assess':
      return {
        ...base,
        name: 'Assessment',
        task: 'estimate_vehicle_damage',
        mode: 'auto',
        instructions: 'Estimate the repair cost of the damage described by the customer.',
        input: inputs.description ? { description: '{{ input.description }}' } : {},
      };
    case 'lookup':
      return {
        ...base, name: 'Look up policy', table: 'policies', key: inputs.policyNumber ? '{{ input.policyNumber }}' : '',
      };
    case 'agent': {
      const mcp = connections.find((c) => c.type === 'mcp');
      const input = Object.fromEntries(Object.keys(inputs).map((name) => [name, `{{ input.${name} }}`]));
      return {
        ...base,
        id: uniqueId(definition, mcp?.name || 'agent'),
        name: mcp ? `${mcp.name} agent` : 'Agent',
        instructions: mcp
          ? `Use the ${mcp.name} tools to handle this submission. Summarize what you did.`
          : 'Review this submission and summarize it.',
        input,
        tools: mcp ? [{ connection: mcp.id, mode: 'all' }] : [],
        output: { fields: {} },
        maxToolCalls: 6,
        timeoutSeconds: 120,
        onError: 'human_review',
      };
    }
    case 'call_action': {
      const rest = connections.find((c) => c.type === 'rest' && (c.actions || []).length);
      const action = rest?.actions[0];
      const fromForm = (name) => (Object.hasOwn(inputs, name) ? `{{ input.${name} }}` : '');
      return {
        ...base,
        id: uniqueId(definition, action ? action.name : 'call_action'),
        name: action ? `${action.name.replace(/_/g, ' ')} in ${rest.name}` : 'REST action',
        connection: rest?.id || '',
        action: action?.name || '',
        input: Object.fromEntries((action?.params || []).map((p) => [p.name, fromForm(p.name)])),
        onError: 'fail',
      };
    }
    case 'decision': {
      const paths = availablePaths(definition, before, connections);
      const numeric = paths.find((p) => /\.(estimate|amount|deductible)$/.test(p.path));
      const path = numeric?.path || paths[0]?.path || 'input.value';
      return {
        ...base,
        name: 'Decision',
        labels: { then: 'Yes', else: 'No' },
        when: { all: [numeric ? { path, op: 'lt', value: 1000 } : { path, op: 'exists' }] },
        then: [],
        else: [],
      };
    }
    case 'human_review':
      return {
        ...base,
        name: 'Human review',
        assignee: 'Reviewer',
        form: reviewFormUrl,
        prefill: {},
        publicMessage: 'Someone is reviewing your submission. We will update you here.',
        // the review link is {{ link.url }}; Slack shows <url|label> as a link
        notify: {
          connection: preset('slack'),
          action: 'post_message',
          input: { channel: '#claims-review', text: 'Please review submission #{{ run.number }}.\n<{{ link.url }}|Review>' },
        },
        decisionField: 'decision',
        ackMessage: 'Decision recorded.',
        on: { approve: [], reject: [] },
      };
    default:
      throw new Error(`Unknown step type "${type}"`);
  }
}

export function insertStep(definition, list, index, step) {
  const next = clone(definition);
  const target = listAt(next, list, true);
  if (!target) throw new Error('That branch no longer exists');
  target.splice(Math.max(0, Math.min(index, target.length)), 0, clone(step));
  return next;
}

export function removeStep(definition, id) {
  const next = clone(definition);
  const found = locate(next, id);
  if (!found) return next;
  found.list.splice(found.index, 1);
  return next;
}

/**
 * Moves a step up (-1) or down (+1) among its siblings. At either end of a branch it moves out
 * of the branch, before or after the step that owns it.
 * @returns {Object|null} The new definition, or null when the step can't move that way
 */
export function moveStep(definition, id, direction) {
  const next = clone(definition);
  const found = locate(next, id);
  if (!found) return null;
  const { list, index, owner } = found;
  const target = index + direction;
  if (target >= 0 && target < list.length) {
    [list[index], list[target]] = [list[target], list[index]];
    return next;
  }
  if (!owner) return null;
  const parent = locate(next, owner);
  list.splice(index, 1);
  parent.list.splice(direction < 0 ? parent.index : parent.index + 1, 0, found.step);
  return next;
}

export function canMove(definition, id, direction) {
  const found = locate(definition, id);
  if (!found) return false;
  const target = found.index + direction;
  return Boolean(found.owner) || (target >= 0 && target < found.list.length);
}

/** Applies `mutate(step)` to a copy of the step with this id. */
export function updateStep(definition, id, mutate) {
  const next = clone(definition);
  const found = locate(next, id);
  if (!found) return next;
  const result = mutate(found.step);
  if (result && typeof result === 'object') found.list[found.index] = result;
  return next;
}

/** Sets a dotted path ("notify.connection") on an object, creating objects on the way. */
export function setPath(object, path, value) {
  const keys = path.split('.');
  let target = object;
  keys.slice(0, -1).forEach((k) => {
    if (!target[k] || typeof target[k] !== 'object') target[k] = {};
    target = target[k];
  });
  const last = keys[keys.length - 1];
  if (value === undefined) delete target[last];
  else target[last] = value;
  return object;
}

export function getPath(object, path) {
  return path.split('.').reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), object);
}

/** Reads a condition value typed in a text box: numbers and booleans become JSON values. */
export function parseValue(text, op) {
  const value = String(text ?? '').trim();
  if (op === 'in' || op === 'notIn') return value ? value.split(',').map((v) => parseValue(v)) : [];
  if (/^-?\d+(\.\d+)?$/.test(value.replace(/,/g, '')) && value !== '') return Number(value.replace(/,/g, ''));
  if (value === 'true' || value === 'false') return value === 'true';
  return value;
}

export function formatValue(value) {
  if (Array.isArray(value)) return value.join(', ');
  return value === undefined || value === null ? '' : String(value);
}
