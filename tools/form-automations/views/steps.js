// Renders a forms-workflow/v1 definition as a readable, nested step list.
import { badge, h } from '../dom.js';

const TYPE_LABELS = {
  update_status: 'Status',
  ai_assess: 'Assess',
  lookup: 'Lookup',
  agent: 'Agent',
  decision: 'Decision',
  human_review: 'Human review',
  notify: 'Notify',
  create_record: 'Record',
};

const OPERATORS = {
  eq: '=', neq: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥', in: 'in', notIn: 'not in', exists: 'is set', notExists: 'is not set',
};

// Shows template expressions compactly:
// "{{ steps.damage.output.estimate | usd }}" → "‹damage estimate›"
export function readable(text) {
  return String(text ?? '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, (m, expr) => {
    const path = expr.split('|')[0].trim().split('.');
    const meaningful = path[0] === 'steps' ? [path[1], path[path.length - 1]] : path.slice(1);
    return `‹${meaningful.join(' ')}›`;
  });
}

function describeCondition(condition) {
  if (condition.all) return condition.all.map(describeCondition).join(' and ');
  if (condition.any) return `(${condition.any.map(describeCondition).join(' or ')})`;
  if (condition.not) return `not ${describeCondition(condition.not)}`;
  const path = condition.path.split('.');
  const subject = path[0] === 'steps' ? `${path[1]} ${path[path.length - 1]}` : path.slice(1).join(' ');
  const value = condition.value === undefined ? '' : ` ${JSON.stringify(condition.value)}`;
  return `${subject} ${OPERATORS[condition.op] || condition.op}${value}`;
}

function assessBadge(llm) {
  return llm?.configured
    ? badge(`AI: ${llm.model}`, 'ai', 'Uses the configured LLM provider')
    : badge('Rule-based fallback (no AI)', 'rules', 'No LLM provider is configured, so this step uses rule-based logic');
}

function describe(step, { llm, agents = [], connections = [] }) {
  const connectionName = (id) => connections.find((c) => c.id === id)?.name || id;
  switch (step.type) {
    case 'update_status':
      return [`Set status ${step.status}`, step.publicMessage ? `: "${readable(step.publicMessage)}"` : ''];
    case 'ai_assess':
      return [`Task ${step.task}`, ' ', assessBadge(llm)];
    case 'lookup':
      return [`Look up ${readable(step.key)} in "${step.table}" `, badge('mock data', 'neutral')];
    case 'agent': {
      const agent = agents.find((a) => a.id === step.agent);
      if (!step.agent) return [badge(`${step.agentName} isn't registered`, 'negative')];
      return [`Calls ${agent?.name || step.agentName || step.agent}`, step.task ? ` (tool ${step.task})` : ''];
    }
    case 'decision':
      return [`If ${describeCondition(step.when)}`];
    case 'human_review':
      return [`Sends ${step.assignee || 'a reviewer'} a prefilled review form via ${connectionName(step.notify?.connection)}, then waits for the decision`];
    case 'notify':
      return [`${connectionName(step.connection)}: ${readable(step.subject || step.text)}`];
    case 'create_record':
      return [`Create ${step.object} in ${connectionName(step.connection)}`];
    default:
      return [step.type];
  }
}

function branch(label, steps, options) {
  if (!steps?.length) return null;
  return h('div', { class: 'fa-branch' }, h('div', { class: 'fa-branch-label' }, label), renderSteps(steps, options)); // eslint-disable-line no-use-before-define
}

/**
 * @param {Array} steps
 * @param {Object} options - {llm, agents, connections}
 */
export function renderSteps(steps, options = {}) {
  return h('ol', { class: 'fa-steps' }, (steps || []).map((step) => h(
    'li',
    { class: `fa-step fa-step-${step.type.replace(/_/g, '-')}`, dataset: { stepId: step.id } },
    h(
      'div',
      { class: 'fa-step-head' },
      h('span', { class: 'fa-step-type' }, TYPE_LABELS[step.type] || step.type),
      h('strong', {}, step.name || step.id),
    ),
    h('div', { class: 'fa-step-detail' }, describe(step, options)),
    step.type === 'decision' ? [branch('Yes', step.then, options), branch('No', step.else, options)] : null,
    step.type === 'human_review' ? [
      ...Object.entries(step.on || {}).map(([decision, list]) => branch(`Reviewer chose "${decision}"`, list, options)),
      branch('Anything else', step.otherwise, options),
    ] : null,
  )));
}
