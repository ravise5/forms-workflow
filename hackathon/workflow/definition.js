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
 * Step types: update_status, ai_assess, lookup, agent, call_action, decision, human_review.
 * `decision` has `then`/`else` step lists (and optional display `labels`:
 * {then, else}); `human_review` pauses the run until the review form is submitted and continues
 * with `on[<decision>]` (or `otherwise`), then with the steps after it. Values may use the
 * expression language in lib/expressions.js.
 *
 * `agent` runs the configured LLM in a tool-use loop over MCP connections:
 *   {instructions, input?, attachments?, tools: [{connection, mode: all|selected|except, names}],
 *    output?: {fields: {<name>: {type, description}}}, maxToolCalls?, timeoutSeconds?,
 *    onError?: human_review|fail|continue, escalateTo?: <human_review step id>}
 * Its output follows the agent task contract: {decision, confidence, summary, nextAction, fields}.
 * A nextAction of needs_human or request_more_info, or a failure with onError human_review (the
 * default), hands the run to a person: it continues at the human_review step `escalateTo`, or the
 * first one that runs after the agent step (see escalationTarget()).
 *
 * `call_action` runs one action of a custom REST connector, deterministically (no LLM):
 *   {connection, action, input?: {<param>: expression}, onError?: fail|continue|human_review,
 *    escalateTo?}
 * Its output is the action's mapped response fields plus httpStatus. Emails, Slack messages and
 * Salesforce records are call_action steps on the REST presets (gateway/presets.js).
 *
 * `human_review` sends the review link with a REST action or an MCP tool (no LLM):
 *   notify: {connection, action, input: {<param>: expression}}       e.g. send_email, post_message
 *   notify: {connection, tool, arguments: {<name>: expression}}       an MCP tool
 * `{{ link.url }}` is the review link. The old notify and create_record steps, and the old
 * {to, subject, text, linkText} notify, are migrated by workflow/migrate.js.
 *
 * Placeholders: when a description names a service that isn't connected, generators still add
 * its step (an `agent` with no tools, or a `call_action` with no connection) marked
 * `needsConnection: {service, purpose?}`. Drafts with placeholders validate and can be saved; they
 * are unmet, blocking requirements, so a workflow can't be tested or activated until every
 * placeholder is bound to a connection (and the marker removed).
 */
import {
  checkCondition, checkExpression, listExpressions,
} from '../lib/expressions.js';
import { own } from '../lib/own.js';

export const SCHEMA = 'forms-workflow/v1';
export const ENGINE_STATUSES = ['PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW', 'COMPLETED', 'REJECTED', 'FAILED'];
export const ASSESS_MODES = ['auto', 'llm', 'rules'];
export const NEXT_ACTIONS = ['continue', 'needs_human', 'request_more_info', 'reject'];
export const ESCALATING_ACTIONS = ['needs_human', 'request_more_info'];
export const ON_ERROR = ['human_review', 'fail', 'continue'];
export const TOOL_MODES = ['all', 'selected', 'except'];
export const OUTPUT_TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object'];
export const AGENT_DEFAULTS = { maxToolCalls: 8, timeoutSeconds: 120, onError: 'human_review' };
export const ACTION_DEFAULTS = { onError: 'fail' };
// steps whose onError can hand the run to a person
export const ESCALATING_STEPS = ['agent', 'call_action'];
// ai_assess tasks with rule-based logic (engine/steps.js), used without an LLM or when it fails
export const RULE_ASSESS_TASKS = ['estimate_vehicle_damage'];
const MAX_STEPS = 60;
const MAX_DEPTH = 5;
const ID = /^[a-z][a-z0-9_]{0,40}$/i;

export const STEP_TYPES = {
  update_status: { label: 'Update status', required: ['status'] },
  ai_assess: { label: 'Assess (LLM or rule-based fallback)', required: ['task'] },
  lookup: { label: 'Look up data', required: ['table', 'key'] },
  agent: { label: 'Agent (LLM with MCP tools)', required: ['instructions'] },
  call_action: { label: 'Call a REST action', required: ['connection', 'action'] },
  decision: { label: 'Decision', required: ['when'] },
  human_review: { label: 'Human review', required: ['form', 'notify'] },
};

// replaced by call_action on the REST presets; workflow/migrate.js converts them
const RETIRED_TYPES = {
  notify: 'call_action with the Email preset\'s send_email or the Slack preset\'s post_message',
  create_record: 'call_action with the Salesforce preset\'s create_record or create_case',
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

/** A step a generator added for a service that isn't connected yet. */
export function isPlaceholder(step) {
  return Boolean(step?.needsConnection) && ['agent', 'call_action'].includes(step?.type);
}

/**
 * Lists what a definition depends on.
 * @returns {{agents: Array, connections: string[], inputs: string[]}}
 *   agents: {stepId, id, name} where id is null for a placeholder (agent mentioned by name only)
 */
export function collectReferences(definition) {
  const connections = new Set();
  // steps waiting for a connection: {stepId, name, service}
  const placeholders = [];
  // MCP tools: {stepId, connection, filter: {mode, names}} for agent steps, {stepId, connection, tool} for review requests
  const tools = [];
  let agentSteps = 0;
  walkSteps(definition?.steps, (step) => {
    if (!step || typeof step !== 'object') return;
    if (isPlaceholder(step)) {
      placeholders.push({ stepId: step.id, name: step.name || step.id, service: step.needsConnection.service });
      return;
    }
    if (step.type === 'agent') {
      agentSteps += 1;
      (Array.isArray(step.tools) ? step.tools : []).forEach((t) => {
        if (typeof t?.connection !== 'string') return;
        connections.add(t.connection);
        tools.push({ stepId: step.id, connection: t.connection, filter: { mode: t.mode || 'all', names: t.names || [] } });
      });
    }
    if (step.type === 'call_action' && typeof step.connection === 'string' && step.connection) {
      connections.add(step.connection);
      if (typeof step.action === 'string' && step.action) {
        tools.push({
          stepId: step.id, connection: step.connection, tool: step.action, kind: 'action', input: step.input || {},
        });
      }
    }
    if (step.type === 'human_review' && step.notify?.connection) {
      connections.add(step.notify.connection);
      if (step.notify.tool) tools.push({ stepId: step.id, connection: step.notify.connection, tool: step.notify.tool });
      if (step.notify.action) {
        tools.push({
          stepId: step.id, connection: step.notify.connection, tool: step.notify.action, kind: 'action', input: step.notify.input || {},
        });
      }
    }
  });
  return {
    connections: [...connections], tools, agentSteps, placeholders, inputs: Object.keys(definition?.inputs || {}),
  };
}

/** The list of steps, the position of the step with this id and the enclosing lists' paths. */
function locateStep(steps, id, enclosing = []) {
  for (let index = 0; index < (steps || []).length; index += 1) {
    const step = steps[index];
    if (step && typeof step === 'object') {
      const here = [...enclosing, { list: steps, index }];
      if (step.id === id) return here;
      const found = childLists(step).reduce((hit, [, list]) => hit || (Array.isArray(list) && locateStep(list, id, here)), null);
      if (found) return found;
    }
  }
  return null;
}

/** The steps that run after the step with this id: the rest of each enclosing list, innermost first. */
export function continuationAfter(definition, id) {
  const path = locateStep(definition?.steps, id);
  if (!path) return [];
  return path.reverse().flatMap(({ list, index }) => list.slice(index + 1));
}

/** Every step (and nested step) that can run after the step with this id, in order. */
function forwardSteps(definition, id) {
  const steps = [];
  walkSteps(continuationAfter(definition, id), (step) => steps.push(step));
  return steps;
}

/**
 * The human_review step an agent step hands the run to: its `escalateTo`, or the first one that
 * can run after it. Null when there is none (then onError human_review behaves like fail).
 */
export function escalationTarget(definition, step) {
  const forward = forwardSteps(definition, step.id).filter((s) => s?.type === 'human_review');
  if (step.escalateTo) return forward.find((s) => s.id === step.escalateTo) || null;
  return forward[0] || null;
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

function checkAgentStep(step, where) {
  const errors = [];
  const at = `${where} (${step.id})`;
  if (step.agent !== undefined || step.agentName !== undefined) {
    errors.push(`${at}: uses the removed agent registry ("agent"/"agentName"); agent steps now run an LLM with MCP tools. Generate the workflow again.`);
  }
  if (step.instructions !== undefined && typeof step.instructions !== 'string') errors.push(`${at}: instructions must be text`);
  if (step.tools !== undefined && !Array.isArray(step.tools)) {
    errors.push(`${at}: tools must be a list of {connection, mode, names}`);
  } else {
    const seen = new Set();
    (step.tools || []).forEach((t, i) => {
      if (!t || typeof t !== 'object' || typeof t.connection !== 'string' || !t.connection) {
        errors.push(`${at}: tools[${i}].connection is required`);
        return;
      }
      if (seen.has(t.connection)) errors.push(`${at}: connection "${t.connection}" is listed twice`);
      seen.add(t.connection);
      if (t.mode !== undefined && !TOOL_MODES.includes(t.mode)) errors.push(`${at}: tools[${i}].mode must be one of ${TOOL_MODES.join(', ')}`);
      if (t.names !== undefined && (!Array.isArray(t.names) || t.names.some((n) => typeof n !== 'string'))) errors.push(`${at}: tools[${i}].names must be a list of tool names`);
      if (t.mode === 'selected' && !(t.names || []).length) errors.push(`${at}: select at least one tool of "${t.connection}"`);
    });
  }
  const fields = step.output?.fields;
  if (step.output !== undefined && (typeof step.output !== 'object' || Array.isArray(step.output) || step.output === null)) {
    errors.push(`${at}: output must be {fields: {...}}`);
  } else if (fields !== undefined) {
    if (typeof fields !== 'object' || Array.isArray(fields) || fields === null) {
      errors.push(`${at}: output.fields must map field names to {type, description}`);
    } else {
      Object.entries(fields).forEach(([name, spec]) => {
        if (!ID.test(name)) errors.push(`${at}: output field "${name}": invalid name`);
        if (!OUTPUT_TYPES.includes(spec?.type)) errors.push(`${at}: output field "${name}": type must be one of ${OUTPUT_TYPES.join(', ')}`);
      });
    }
  }
  const range = (name, min, max) => {
    const value = step[name];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) errors.push(`${at}: ${name} must be a whole number from ${min} to ${max}`);
  };
  range('maxToolCalls', 0, 50);
  range('timeoutSeconds', 5, 900);
  if (step.onError !== undefined && !ON_ERROR.includes(step.onError)) errors.push(`${at}: onError must be one of ${ON_ERROR.join(', ')}`);
  return errors;
}

function checkStep(step, where, known) {
  const errors = [];
  const type = own(STEP_TYPES, step?.type);
  if (own(RETIRED_TYPES, step?.type)) {
    return [`${where}: "${step.type}" steps were replaced by ${RETIRED_TYPES[step.type]} (old definitions are migrated when they're loaded)`];
  }
  if (!type) return [`${where}: unknown step type "${step?.type}"`];
  if (step.needsConnection !== undefined) {
    if (!['agent', 'call_action'].includes(step.type)) errors.push(`${where} (${step.id}): only agent and call_action steps can wait for a connection`);
    else if (typeof step.needsConnection !== 'object' || step.needsConnection === null || typeof step.needsConnection.service !== 'string' || !step.needsConnection.service.trim()) {
      errors.push(`${where} (${step.id}): needsConnection must be {"service": "<name>"}`);
    }
  }
  // a placeholder has no connection yet
  const required = isPlaceholder(step) && step.type === 'call_action' ? [] : type.required;
  required.forEach((field) => {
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
      errors.push(...checkAgentStep(step, where));
      break;
    case 'call_action':
      if (step.input !== undefined && (typeof step.input !== 'object' || step.input === null || Array.isArray(step.input))) {
        errors.push(`${where} (${step.id}): input must map the action's parameters to values`);
      }
      if (step.onError !== undefined && !ON_ERROR.includes(step.onError)) errors.push(`${where} (${step.id}): onError must be one of ${ON_ERROR.join(', ')}`);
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
    case 'human_review': {
      const notify = step.notify && typeof step.notify === 'object' ? step.notify : {};
      const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
      if (!notify.connection) errors.push(`${where}: notify.connection is required`);
      if (notify.tool !== undefined && notify.action !== undefined) errors.push(`${where}: notify has either a tool (MCP) or an action (REST), not both`);
      else if (notify.tool === undefined && notify.action === undefined) {
        errors.push(`${where}: notify needs an action of a REST connector (e.g. send_email or post_message, with "input") or an MCP tool (with "arguments")`);
      }
      if (notify.tool !== undefined && (typeof notify.tool !== 'string' || !notify.tool)) errors.push(`${where}: notify.tool must be an MCP tool name`);
      if (notify.action !== undefined && (typeof notify.action !== 'string' || !notify.action)) errors.push(`${where}: notify.action must be an action name`);
      if (notify.arguments !== undefined && !isObject(notify.arguments)) errors.push(`${where}: notify.arguments must be an object`);
      if (notify.input !== undefined && !isObject(notify.input)) errors.push(`${where}: notify.input must be an object`);
      if (on !== undefined && (typeof on !== 'object' || Object.values(on).some((l) => !Array.isArray(l)))) {
        errors.push(`${where}: "on" must map decisions to lists of steps`);
      }
      if (otherwise !== undefined && !Array.isArray(otherwise)) errors.push(`${where}: "otherwise" must be a list of steps`);
      break;
    }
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
  // where agent steps hand the run to a person
  walkSteps(definition.steps, (step, { path }) => {
    if (!ESCALATING_STEPS.includes(step?.type) || typeof step.id !== 'string') return;
    const target = escalationTarget(definition, step);
    if (step.escalateTo !== undefined && !target) {
      stepErrors(step.id, [`${path} (${step.id}): escalateTo must be a human_review step that runs after this one`]);
    } else if (step.onError === 'human_review' && !target) {
      stepErrors(step.id, [`${path} (${step.id}): onError is human_review, but no human review step runs after this one`]);
    }
  });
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
 * Compares a definition's references with what's connected, discovered and mapped.
 * @param {Object} definition
 * @param {Object} available
 * @param {Array} available.connections - Connections ({id, name, type, connected, tools})
 * @param {Array} [available.formFields] - Field names of the form, when known
 * @param {Object} [available.llm] - LLM status ({configured, model}); agent steps need one
 * @returns {Array<{kind, id, name, ok, message, blocking?}>} blocking: false for warnings
 */
export function checkRequirements(definition, { connections = [], formFields, llm } = {}) {
  const refs = collectReferences(definition);
  const requirements = refs.placeholders.map(({ stepId, name, service }) => ({
    kind: 'placeholder',
    id: `placeholder:${stepId}`,
    stepId,
    name: service,
    ok: false,
    message: `"${name}" needs a connection to ${service}: connect it with MCP or a custom REST connector`,
  }));
  if (refs.agentSteps) {
    requirements.push({
      kind: 'llm',
      id: 'llm',
      name: 'LLM',
      ok: Boolean(llm?.configured),
      blocking: false,
      message: llm?.configured
        ? `Agent steps use ${llm.model}`
        : 'Agent steps require an LLM, and none is configured: they will hand runs to a person (or follow their onError setting)',
    });
  }
  refs.connections.forEach((id) => {
    const connection = connections.find((c) => c.id === id);
    let message = 'Connected';
    if (!connection) message = `Connection "${id}" doesn't exist`;
    else if (!connection.connected) message = 'No credential stored';
    requirements.push({
      kind: 'connection', id, name: connection?.name || id, ok: Boolean(connection?.connected), message,
    });
  });
  refs.tools.forEach(({
    stepId, connection: id, tool, filter, kind, input,
  }) => {
    const connection = connections.find((c) => c.id === id);
    if (!connection) return;
    let names = filter?.mode === 'all' ? [] : filter?.names || [];
    if (tool) names = [tool];
    if (kind === 'action' && connection.type !== 'rest') {
      requirements.push({
        kind: 'tool', id: `${stepId}:${id}`, name: `${connection.name} for ${stepId}`, ok: false, message: `"${connection.name}" isn't a custom REST connector, so it has no actions`,
      });
      return;
    }
    if (!['mcp', 'rest'].includes(connection.type)) {
      requirements.push({
        kind: 'tool', id: `${stepId}:${id}`, name: `${connection.name} for ${stepId}`, ok: false, message: `"${connection.name}" isn't an MCP server or REST connector, so it has no tools`,
      });
      return;
    }
    if (kind === 'action') {
      const action = (connection.actions || []).find((a) => a.name === tool);
      const unmapped = (action?.params || []).filter((p) => p.required && p.default === undefined && [undefined, null, ''].includes(input?.[p.name])).map((p) => p.name);
      let message = `Used by ${stepId}`;
      if (!action) message = `"${connection.name}" has no action "${tool}"`;
      else if (unmapped.length) message = `Map the inputs of ${tool}: ${unmapped.join(', ')}`;
      requirements.push({
        kind: 'tool', id: `${stepId}:${id}`, stepId, name: `${connection.name}: ${tool}`, ok: Boolean(action) && !unmapped.length, message,
      });
      return;
    }
    const known = (connection.type === 'rest' ? connection.actions : connection.tools || []).map((t) => t.name);
    const missing = connection.discoveredAt || connection.type === 'rest' ? names.filter((n) => !known.includes(n)) : [];
    if (filter?.mode === 'except') return;
    requirements.push({
      kind: 'tool',
      id: `${stepId}:${id}`,
      name: `${connection.name}: ${names.length ? names.join(', ') : 'all tools'}`,
      ok: !missing.length,
      message: missing.length ? `Not offered by the server: ${missing.join(', ')}` : `Used by ${stepId}`,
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
