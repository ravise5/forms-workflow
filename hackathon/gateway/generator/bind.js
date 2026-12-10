/*
 * Binds a placeholder step (`needsConnection`) to a connection that was added after the workflow
 * was generated, in place: no regeneration, and the rest of the workflow (including edits) is
 * kept. Deterministic (keyword rules, no AI):
 *   - an MCP server: an agent step with the tools whose names match what the step is for (all of
 *     them when none match);
 *   - a REST connector with one action that matches the step's sentence ("add a note …" →
 *     create_note): a call_action step, its inputs mapped by parameter name; otherwise an agent
 *     step with the connector's actions as tools.
 * Inputs it can't map are left empty; the workflow's requirements ask for them.
 */
import { isPlaceholder, walkSteps } from '../../packages/workflow-runtime/src/definition.js';
import { HttpError } from '../http.js';
import { actionForSentence, actionInput } from './claim-triage.js';

const GENERIC = new Set(['get', 'list', 'the', 'and', 'for', 'with', 'from', 'tool', 'tools', 'api', 'v1', 'v2']);

const stem = (word) => word.toLowerCase().replace(/(ies)$/, 'y').replace(/(es|s)$/, '');

/** Tool names whose words appear in the text (all of them: null). */
function toolsFor(text, tools) {
  const words = new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)
    .map(stem));
  const picked = tools.filter((t) => t.name.split(/[_\-.]/).filter((w) => w && !GENERIC.has(w.toLowerCase()))
    .some((w) => words.has(stem(w))))
    .map((t) => t.name);
  return picked.length && picked.length < tools.length ? picked : null;
}

function locate(definition, id) {
  let found = null;
  walkSteps(definition.steps, (step) => {
    if (step?.id === id) found = step;
  });
  return found;
}

/** Whether a human review runs before this step (so the review's decision is known). */
function afterReview(definition, id) {
  const order = [];
  walkSteps(definition.steps, (step) => order.push(step));
  const index = order.findIndex((s) => s.id === id);
  return order.slice(0, index).some((s) => s.type === 'human_review');
}

/**
 * @param {Object} definition
 * @param {string} stepId - The placeholder
 * @param {Object} connection - {id, type: mcp|rest, name, connected, tools, actions}
 * @returns {{definition, step, summary: string}}
 */
export function bindPlaceholder(definition, stepId, connection) {
  const next = structuredClone(definition);
  const step = locate(next, stepId);
  if (!step) throw new HttpError(404, 'step_not_found', `No step "${stepId}"`);
  if (!isPlaceholder(step)) throw new HttpError(400, 'not_placeholder', `"${step.name || stepId}" is already connected`);
  if (!connection || !['mcp', 'rest'].includes(connection.type)) {
    throw new HttpError(400, 'invalid_connection', 'Connect it with an MCP server or a custom REST connector');
  }
  const { service, purpose } = step.needsConnection;
  const text = [purpose, step.name, step.instructions].filter(Boolean).join(' ');
  const keep = {
    id: step.id, name: step.name, ...(step.escalateTo && { escalateTo: step.escalateTo }),
  };
  const assess = Boolean(locate(next, 'damage'));
  let bound;
  let summary;
  const action = connection.type === 'rest' ? actionForSentence(connection, purpose || step.name || '') : null;
  if (action) {
    bound = {
      ...keep,
      type: 'call_action',
      connection: connection.id,
      action: action.name,
      input: actionInput(action, { assess, after: afterReview(next, step.id) }),
      onError: ['fail', 'continue', 'human_review'].includes(step.onError) ? step.onError : 'fail',
    };
    summary = `${connection.name}: ${action.method} ${action.path} (call_action, no AI)`;
  } else {
    const tools = connection.type === 'rest'
      ? (connection.actions || []).map((a) => ({ name: a.name }))
      : connection.tools || [];
    const names = toolsFor(text, tools);
    const fallbackInstructions = `${purpose || step.name} Use the ${connection.name} tools.`;
    bound = {
      ...(step.type === 'agent' ? step : {}),
      ...keep,
      type: 'agent',
      instructions: step.type === 'agent' && step.instructions ? step.instructions : fallbackInstructions,
      input: step.type === 'agent' && step.input ? step.input : {
        customer: '{{ input.fullName }}', email: '{{ input.email }}', policyNumber: '{{ input.policyNumber }}',
      },
      tools: [{ connection: connection.id, mode: names ? 'selected' : 'all', ...(names && { names }) }],
      onError: step.onError || 'human_review',
    };
    delete bound.needsConnection;
    delete bound.connection;
    delete bound.action;
    summary = `${connection.name}: ${names ? names.join(', ') : 'all tools'} (agent step${connection.type === 'rest' ? ', REST actions as tools' : ''})`;
  }
  Object.keys(step).forEach((k) => delete step[k]);
  Object.assign(step, bound);
  return { definition: next, step, summary: `Connected "${step.name || step.id}" (${service}) to ${summary}` };
}
