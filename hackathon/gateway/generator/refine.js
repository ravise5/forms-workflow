/*
 * Rule-based (no AI) refinement of an existing workflow with a follow-up instruction, such as
 * "auto-approve under $1,500 instead". It patches the current definition, so the author's own
 * edits are kept, and reports which sentences it understood. Anything it doesn't understand is
 * reported as "not handled"; nothing is guessed.
 */
import { walkSteps } from '../../packages/workflow-runtime/src/definition.js';
import { caseStep, crmStep, splitSentences } from './claim-triage.js';
import {
  presetConnection, presetOf, reviewMessage, reviewNotify,
} from './messages.js';

export const REFINER = {
  id: 'claim-triage-refiner',
  version: 1,
  label: 'Rule-based refiner (no AI)',
};

const NEGATIVE = /\b(don'?t|do not|no longer|never|remove|skip|drop|stop|without|no)\b/;
const AMOUNT = /\b(under|below|less than|up to|lower than|at most)\s*\$\s?([\d,]+(?:\.\d+)?)\s*(k\b)?/;
const REVIEW = /\b(adjusters?|reviewers?|approvers?|review requests?|reviews?|supervisors?|managers?)\b/;
const CHANNEL = /\b(?:in|via|by|on|over|through|using|to)\s+(e-?mail|slack)\b/;
const CUSTOMER = /\b(customer|claimant|policyholder|applicant)s?\b/;

const usd = (n) => `$${Number(n).toLocaleString('en-US')}`;

function leaves(condition) {
  if (!condition || typeof condition !== 'object') return [];
  const list = condition.all || condition.any;
  if (Array.isArray(list)) return list.flatMap(leaves);
  if (condition.not) return leaves(condition.not);
  return [condition];
}

function allSteps(definition) {
  const steps = [];
  walkSteps(definition.steps, (step) => steps.push(step));
  return steps;
}

/** Removes steps matching `test` anywhere in the definition; returns how many. */
function removeSteps(definition, test) {
  let removed = 0;
  const prune = (list) => list.filter((step) => {
    if (test(step)) {
      removed += 1;
      return false;
    }
    if (step.type === 'decision') {
      step.then = prune(step.then || []);
      if (step.else) step.else = prune(step.else);
    }
    if (step.type === 'human_review') {
      Object.keys(step.on || {}).forEach((key) => { step.on[key] = prune(step.on[key]); });
      if (step.otherwise) step.otherwise = prune(step.otherwise);
    }
    return true;
  });
  definition.steps = prune(definition.steps);
  return removed;
}

const RULES = [
  {
    // "auto-approve under $1,500 instead"
    test: (lower) => AMOUNT.exec(lower),
    apply(definition, match) {
      const amount = Number(match[2].replace(/,/g, '')) * (match[3] ? 1000 : 1);
      const targets = allSteps(definition).filter((s) => s.type === 'decision')
        .flatMap((s) => leaves(s.when))
        .filter((c) => ['lt', 'lte'].includes(c.op) && /\.(estimate|amount|total)$/.test(c.path || '') && typeof c.value === 'number');
      if (!targets.length) return { note: 'There is no amount threshold in this workflow to change.' };
      targets.forEach((c) => {
        const old = c.value;
        c.value = amount;
        if (typeof c.reason === 'string') c.reason = c.reason.split(usd(old)).join(usd(amount));
      });
      return { matched: `Amount threshold: ${usd(amount)}` };
    },
  },
  {
    // "send review requests by email instead of Slack"
    test: (lower) => REVIEW.test(lower) && !CUSTOMER.test(lower) && CHANNEL.exec(lower),
    apply(definition, match, { connections }) {
      const type = match[1].replace('-', '') === 'email' ? 'email' : 'slack';
      const reviews = allSteps(definition).filter((s) => s.type === 'human_review' && s.notify);
      if (!reviews.length) return { note: 'There is no human review step to change.' };
      const connection = presetConnection(connections, type);
      // the same request (subject, text, link) with the other preset's action
      reviews.forEach((s) => { s.notify = reviewNotify(type, connection, reviewMessage(s.notify)); });
      return { matched: `Review requests via ${type === 'email' ? 'email' : 'Slack'}` };
    },
  },
  {
    // "don't create a Salesforce case"
    test: (lower) => /\bsalesforce\b/.test(lower) && NEGATIVE.test(lower),
    apply(definition, match, { connections }) {
      const removed = removeSteps(definition, (s) => s.type === 'call_action' && presetOf(s.connection, connections) === 'salesforce');
      return removed ? { matched: 'No Salesforce case' } : { note: 'There is no Salesforce step to remove.' };
    },
  },
  {
    // "also create a Salesforce case"
    test: (lower) => /\bsalesforce\b/.test(lower) && !NEGATIVE.test(lower) && /\b(add|create|open|log|file|also)\b/.test(lower),
    apply(definition, match, { connections }) {
      if (allSteps(definition).some((s) => s.type === 'call_action' && presetOf(s.connection, connections) === 'salesforce')) {
        return { note: 'The workflow already creates a Salesforce record.' };
      }
      const ids = new Set(allSteps(definition).map((s) => s.id));
      const step = caseStep({
        connection: presetConnection(connections, 'salesforce'),
        assess: ids.has('damage'),
        firstAgent: allSteps(definition).find((s) => s.type === 'agent' && s.onError !== 'continue')?.id,
      });
      if (ids.has(step.id)) step.id = `case_${ids.size}`;
      definition.steps.push(step);
      return { matched: 'Salesforce case' };
    },
  },
  {
    // "add the customer to HubSpot": an agent step with the HubSpot MCP connection's contact tools
    test: (lower) => /\bhub ?spot\b/.test(lower) && !NEGATIVE.test(lower),
    apply(definition, match, { connections }) {
      const hubspot = connections.find((c) => ['mcp', 'rest'].includes(c.type) && c.connected && /hub-?spot/i.test(`${c.id} ${c.name}`));
      const steps = allSteps(definition);
      if (steps.some((s) => s.type === 'agent' && ((s.tools || []).some((t) => t.connection === hubspot?.id) || /hub ?spot/i.test(s.needsConnection?.service || '')))) {
        return { note: 'The workflow already uses HubSpot.' };
      }
      const ids = new Set(steps.map((s) => s.id));
      const stepId = ids.has('hubspot') ? `hubspot_${ids.size}` : 'hubspot';
      if (!hubspot) {
        // not connected: add the step as a placeholder, to connect in place
        definition.steps.push({
          ...crmStep({ stepId, name: 'Add the customer to HubSpot' }, []),
          needsConnection: { service: 'HubSpot', purpose: 'Add the customer to HubSpot.' },
        });
        return {
          matched: 'HubSpot contact (placeholder)',
          note: "HubSpot isn't connected: the step is a placeholder until you connect it with MCP or a custom REST connector.",
        };
      }
      const names = (hubspot.tools || []).map((t) => t.name).filter((n) => /contact/i.test(n));
      const step = crmStep(
        { stepId, name: 'Add the customer to HubSpot' },
        [{ connection: hubspot.id, mode: names.length ? 'selected' : 'all', ...(names.length && { names }) }],
      );
      definition.steps.push(step);
      return { matched: `HubSpot contact (agent step, ${hubspot.type === 'rest' ? 'REST actions' : 'MCP'})` };
    },
  },
  {
    // "stop emailing the customer"
    test: (lower) => /\b(e-?mails?|e-?mailing|notify|notifying|messages?)\b/.test(lower) && CUSTOMER.test(lower) && NEGATIVE.test(lower),
    apply(definition) {
      const removed = removeSteps(definition, (s) => s.type === 'call_action' && s.action === 'send_email' && /input\.email\b/.test(String(s.input?.to || '')));
      return removed ? { matched: `No customer emails (${removed} step${removed > 1 ? 's' : ''} removed)` } : { note: 'The workflow doesn\'t email the customer.' };
    },
  },
];

/**
 * @param {Object} definition - The current (valid) definition; not modified
 * @param {string} instruction
 * @param {Object} options - {connections}
 * @returns {{definition, refinedBy, sentences, notes}}
 */
export function refineWithRules(definition, instruction, { connections = [] } = {}) {
  const next = structuredClone(definition);
  const notes = [];
  const sentences = splitSentences(instruction).map((text) => {
    const lower = text.toLowerCase();
    const matched = [];
    const unsupported = [];
    RULES.forEach((rule) => {
      const match = rule.test(lower);
      if (!match) return;
      const outcome = rule.apply(next, match, { connections });
      if (outcome.matched) matched.push(outcome.matched);
      if (outcome.note) unsupported.push(outcome.note);
    });
    return { text, matched, unsupported };
  });
  sentences.filter((s) => !s.matched.length && !s.unsupported.length)
    .forEach((s) => notes.push(`Not handled by the rule-based refiner: "${s.text}"`));
  return {
    definition: next,
    refinedBy: {
      type: 'rules', id: REFINER.id, version: REFINER.version, label: REFINER.label,
    },
    sentences,
    notes,
  };
}
