/*
 * Declarative workflow definitions ("forms-workflow/v1") and their validation.
 * Shared by the gateway (generation, requirements, activation) and the local engine (execution).
 *
 * {
 *   "schema": "forms-workflow/v1",
 *   "name": "...",
 *   "inputs": { "policyNumber": { "field": "policyNumber", "label": "Policy number", "required": true } },
 *   "steps": [ { "id": "start", "type": "update_status", "status": "PROCESSING" }, ... ]
 * }
 *
 * Step types: update_status, ai_assess, lookup, agent, decision, human_review, notify,
 * create_record. `decision` has `then`/`else` step lists (and optional display `labels`:
 * {then, else}); `human_review` pauses the run until the review form is submitted and continues
 * with `on[<decision>]` (or `otherwise`), then with the steps after it. Values may use the
 * expression language in lib/expressions.js.
 */
import {
  checkCondition, checkExpression, listExpressions,
} from '../lib/expressions.js';
import { own } from '../lib/own.js';

export const SCHEMA = 'forms-workflow/v1';
export const ENGINE_STATUSES = ['PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW', 'COMPLETED', 'REJECTED', 'FAILED'];
export const ASSESS_MODES = ['auto', 'llm', 'rules'];
// ai_assess tasks with rule-based logic (engine/steps.js), used without an LLM or when it fails
export const RULE_ASSESS_TASKS = ['estimate_vehicle_damage'];
const MAX_STEPS = 60;
const MAX_DEPTH = 5;
const ID = /^[a-z][a-z0-9_]{0,40}$/i;

export const STEP_TYPES = {
  update_status: { label: 'Update status', required: ['status'] },
  ai_assess: { label: 'Assess (LLM or rule-based fallback)', required: ['task'] },
  lookup: { label: 'Look up data', required: ['table', 'key'] },
  agent: { label: 'Call agent', required: ['task'] },
  decision: { label: 'Decision', required: ['when'] },
  human_review: { label: 'Human review', required: ['form', 'notify'] },
  notify: { label: 'Notify', required: ['connection'] },
  create_record: { label: 'Create record', required: ['connection', 'object', 'fields'] },
};

/** Child step lists of a step, with a label for each. */
export function childLists(step) {
  if (step.type === 'decision') {
    return [['then', step.then || []], ['else', step.else || []]];
  }
  if (step.type === 'human_review') {
    return [
      ...Object.entries(step.on || {}).map(([key, list]) => [`on.${key}`, list]),
      ['otherwise', step.otherwise || []],
    ];
  }
  return [];
}

/** Visits every step, depth first. */
export function walkSteps(steps, visit, depth = 0, path = 'steps') {
  (steps || []).forEach((step, index) => {
    const here = `${path}[${index}]`;
    visit(step, { depth, path: here });
    if (step && typeof step === 'object') {
      childLists(step).forEach(([name, list]) => {
        if (Array.isArray(list)) walkSteps(list, visit, depth + 1, `${here}.${name}`);
      });
    }
  });
}

/**
 * Lists what a definition depends on.
 * @returns {{agents: Array, connections: string[], inputs: string[]}}
 *   agents: {stepId, id, name} where id is null for a placeholder (agent mentioned by name only)
 */
export function collectReferences(definition) {
  const agents = [];
  const connections = new Set();
  walkSteps(definition?.steps, (step) => {
    if (!step || typeof step !== 'object') return;
    if (step.type === 'agent') agents.push({ stepId: step.id, id: step.agent || null, name: step.agentName || step.name || null });
    if (['notify', 'create_record'].includes(step.type) && step.connection) connections.add(step.connection);
    if (step.type === 'human_review' && step.notify?.connection) connections.add(step.notify.connection);
  });
  return { agents, connections: [...connections], inputs: Object.keys(definition?.inputs || {}) };
}

function checkReference(root, name, where, known) {
  if (root === 'input' && !known.inputs.has(name)) return [`${where}: unknown input "${name}"`];
  if (root !== 'steps') return [];
  if (!known.steps.has(name)) return [`${where}: unknown step "${name}"`];
  if (known.available && !known.available.has(name)) return [`${where}: uses step "${name}" before it runs`];
  return [];
}

function checkTemplates(value, where, known) {
  return listExpressions(value).flatMap((expression) => {
    const errors = checkExpression(expression).map((e) => `${where}: ${e}`);
    [...expression.matchAll(/\b(input|steps)\.([\w$-]+)/g)].forEach(([, root, name]) => {
      errors.push(...checkReference(root, name, where, known));
    });
    return errors;
  });
}

function conditionPaths(condition) {
  if (!condition || typeof condition !== 'object') return [];
  const list = condition.all || condition.any;
  if (Array.isArray(list)) return list.flatMap(conditionPaths);
  if (condition.not) return conditionPaths(condition.not);
  return typeof condition.path === 'string' ? [condition.path] : [];
}

function checkStep(step, where, known) {
  const errors = [];
  const type = own(STEP_TYPES, step?.type);
  if (!type) return [`${where}: unknown step type "${step?.type}"`];
  type.required.forEach((field) => {
    if (step[field] === undefined || step[field] === null || step[field] === '') errors.push(`${where} (${step.id}): "${field}" is required`);
  });
  const {
    when, then: thenSteps, else: elseSteps, on, otherwise, ...rest
  } = step;
  errors.push(...checkTemplates(rest, `${where} (${step.id})`, known));
  switch (step.type) {
    case 'update_status':
      if (!ENGINE_STATUSES.includes(step.status)) errors.push(`${where}: status must be one of ${ENGINE_STATUSES.join(', ')}`);
      break;
    case 'ai_assess':
      if (step.mode && !ASSESS_MODES.includes(step.mode)) errors.push(`${where}: mode must be one of ${ASSESS_MODES.join(', ')}`);
      break;
    case 'agent':
      if (!step.agent && !step.agentName) errors.push(`${where} (${step.id}): "agent" (an agent id) is required`);
      break;
    case 'decision':
      if (step.labels !== undefined && (typeof step.labels !== 'object' || step.labels === null || Array.isArray(step.labels)
        || ['then', 'else'].some((k) => step.labels[k] !== undefined && typeof step.labels[k] !== 'string'))) {
        errors.push(`${where}: labels must be {"then": text, "else": text}`);
      }
      errors.push(...checkCondition(when, `${where}.when`));
      if (when) errors.push(...checkTemplates(when, `${where}.when`, known));
      conditionPaths(when).forEach((path) => {
        const [root, name] = path.split('.');
        if (name) errors.push(...checkReference(root, name, `${where}.when`, known));
      });
      if (!Array.isArray(thenSteps)) errors.push(`${where}: "then" must be a list of steps`);
      if (elseSteps !== undefined && !Array.isArray(elseSteps)) errors.push(`${where}: "else" must be a list of steps`);
      break;
    case 'human_review':
      if (!step.notify?.connection) errors.push(`${where}: notify.connection is required`);
      if (on !== undefined && (typeof on !== 'object' || Object.values(on).some((l) => !Array.isArray(l)))) {
        errors.push(`${where}: "on" must map decisions to lists of steps`);
      }
      if (otherwise !== undefined && !Array.isArray(otherwise)) errors.push(`${where}: "otherwise" must be a list of steps`);
      break;
    case 'create_record':
      if (typeof step.fields !== 'object' || Array.isArray(step.fields)) errors.push(`${where}: "fields" must be an object`);
      break;
    default:
      break;
  }
  return errors;
}

/**
 * Validates a definition and says which step each error belongs to.
 * @returns {Array<{message: string, stepId: string|null}>} Errors; empty when valid
 */
export function validateDefinitionDetailed(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return [{ message: 'Definition must be an object', stepId: null }];
  const errors = [];
  const seen = new Set();
  const add = (message, stepId) => {
    if (seen.has(`${stepId}\n${message}`)) return;
    seen.add(`${stepId}\n${message}`);
    errors.push({ message, stepId });
  };
  const stepErrors = (stepId, messages) => messages.forEach((message) => add(message, stepId));
  const general = (message) => add(message, null);
  if (definition.schema !== SCHEMA) general(`schema must be "${SCHEMA}"`);
  if (typeof definition.name !== 'string' || !definition.name.trim()) general('name is required');
  const inputs = definition.inputs || {};
  if (typeof inputs !== 'object' || Array.isArray(inputs)) {
    general('inputs must be an object');
  } else {
    Object.entries(inputs).forEach(([name, input]) => {
      if (!ID.test(name)) general(`input "${name}": invalid name`);
      if (input?.field !== null && typeof input?.field !== 'string') general(`input "${name}": field must be a form field name or null`);
    });
  }
  if (!Array.isArray(definition.steps) || !definition.steps.length) {
    general('steps must be a non-empty list');
    return errors;
  }
  const known = { inputs: new Set(Object.keys(inputs)), steps: new Set() };
  let count = 0;
  walkSteps(definition.steps, (step, { depth, path }) => {
    count += 1;
    if (!step || typeof step !== 'object') {
      general(`${path}: step must be an object`);
      return;
    }
    const stepId = typeof step.id === 'string' ? step.id : null;
    if (!ID.test(step.id || '')) stepErrors(stepId, [`${path}: id must be letters, digits or _`]);
    else if (known.steps.has(step.id)) stepErrors(stepId, [`${path}: duplicate step id "${step.id}"`]);
    else known.steps.add(step.id);
    if (depth >= MAX_DEPTH) stepErrors(stepId, [`${path}: steps are nested too deeply`]);
  });
  if (count > MAX_STEPS) general(`at most ${MAX_STEPS} steps are allowed`);
  // steps can only use outputs of steps that run before them: earlier steps, the enclosing
  // step (in its branches) and anything nested in earlier steps (which may have run)
  const check = (list, available, path) => list.forEach((step, index) => {
    const here = `${path}[${index}]`;
    if (!step || typeof step !== 'object') return;
    stepErrors(typeof step.id === 'string' ? step.id : null, checkStep(step, here, { ...known, available }));
    // branches exclude each other: each starts from what ran before the step
    childLists(step).forEach(([name, children]) => {
      if (Array.isArray(children)) check(children, new Set([...available, step.id]), `${here}.${name}`);
    });
    walkSteps([step], (s) => available.add(s?.id));
  });
  check(definition.steps, new Set(), 'steps');
  return errors;
}

/**
 * Validates a definition's structure and expressions. Agent placeholders (an agent step with
 * `agentName` but no `agent` id) are valid here; they show up as unmet requirements.
 * @returns {string[]} Errors; empty when valid
 */
export function validateDefinition(definition) {
  return validateDefinitionDetailed(definition).map((e) => e.message);
}

/**
 * Compares a definition's references with what's registered, connected and mapped.
 * @param {Object} definition
 * @param {Object} available
 * @param {Array} available.agents - Registered agents ({id, name})
 * @param {Array} available.connections - Connections ({id, name, connected})
 * @param {Array} [available.formFields] - Field names of the form, when known
 * @returns {Array<{kind, id, name, ok, message}>}
 */
export function checkRequirements(definition, { agents = [], connections = [], formFields } = {}) {
  const refs = collectReferences(definition);
  const requirements = [];
  refs.agents.forEach(({ stepId, id, name }) => {
    const agent = agents.find((a) => a.id === id);
    requirements.push({
      kind: 'agent',
      id,
      name: agent?.name || name || id,
      stepId,
      ok: Boolean(agent),
      message: agent ? 'Registered' : `Agent "${name || id}" isn't registered`,
    });
  });
  refs.connections.forEach((id) => {
    const connection = connections.find((c) => c.id === id);
    let message = 'Connected';
    if (!connection) message = `Connection "${id}" doesn't exist`;
    else if (!connection.connected) message = 'No credential stored';
    requirements.push({
      kind: 'connection', id, name: connection?.name || id, ok: Boolean(connection?.connected), message,
    });
  });
  Object.entries(definition?.inputs || {}).forEach(([name, input]) => {
    if (!input.required) return;
    const mapped = Boolean(input.field) && (!formFields || formFields.includes(input.field));
    requirements.push({
      kind: 'field',
      id: name,
      name: input.label || name,
      ok: mapped,
      message: mapped ? `Mapped to "${input.field}"` : 'Not mapped to a form field',
    });
  });
  return requirements;
}

/** Fills agent placeholders whose name matches a registered agent. Returns a new definition. */
export function resolveAgentPlaceholders(definition, agents) {
  const copy = structuredClone(definition);
  walkSteps(copy.steps, (step) => {
    if (step?.type === 'agent' && !step.agent && step.agentName) {
      const match = agents.find((a) => a.name.toLowerCase() === step.agentName.toLowerCase());
      if (match) step.agent = match.id;
    }
  });
  return copy;
}
