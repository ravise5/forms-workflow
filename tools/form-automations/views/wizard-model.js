// The New automation wizard's state, without the DOM: the three steps, the bottom bar's status
// line, which services a description names, the test sample and the test's one-line result.
import { connectionsForService, locate, placeholderSteps } from './workflow-edit.js';

export const STEPS = [
  ['describe', 'Describe'],
  ['review', 'Review'],
  ['test', 'Test and activate'],
];

// links into the six-step wizard (#new/<id>?step=…) keep working
const STEP_ALIASES = {
  form: 'describe', describe: 'describe', review: 'review', check: 'review', test: 'test', activate: 'test',
};

/** The step to open: a requested one (old names too), else where a saved automation left off. */
export function stepFor(requested, automation) {
  if (STEP_ALIASES[requested]) return STEP_ALIASES[requested];
  if (!automation) return 'describe';
  return automation.ready ? 'test' : 'review';
}

export const EXAMPLES = [
  ['Claim triage (demo)', 'When a claim comes in, use AI to assess the damage photos and check the policy. '
    + 'Run Acme Fraud Check. If the estimate is under $2,000 and low risk, auto-approve. '
    + 'Otherwise ask an adjuster in Slack to approve. Create a Salesforce case and email the customer a PDF.'],
  ['Confirm and record', 'When the form is submitted, mark it as received, create a Salesforce case and email the customer that we have it.'],
  ['Escalate large claims', 'When a claim comes in, use AI to assess the damage photos. '
    + 'If the estimate is over $5,000, ask an adjuster in Slack to approve. Otherwise auto-approve and email the customer.'],
];

/** The generator choices; `ai` is false for "rules only". */
export function generatorChoices(llm) {
  const configured = Boolean(llm?.configured);
  return [
    { value: 'auto', label: configured ? 'Automatic: AI, rules as fallback' : 'Automatic: rules (no LLM configured)', short: configured ? 'AI, rules as fallback' : 'Rules (no AI)' },
    { value: 'template', label: 'Rules only (no AI)', short: 'Rules only (no AI)' },
    {
      value: 'llm', label: configured ? 'AI only' : 'AI only (no LLM configured)', short: 'AI only', disabled: !configured,
    },
  ];
}

const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// "Slack: #claims-review (mock workspace)" → Slack; "Email MCP" → Email
const coreName = (name) => String(name || '').replace(/\s*\(.*\)\s*$/, '').replace(/:.*$/, '').replace(/\s+MCP$/i, '')
  .trim();

/**
 * Services a description names that have no connection yet: the app's suggestions ("Ready to
 * connect") and connections without a credential, in the order the description names them. A
 * hint before generating; the generator's own list decides which steps become placeholders.
 * @returns {string[]} display names
 */
export function mentionedServices(prompt, { suggestions = [], connections = [] } = {}) {
  const text = squash(prompt);
  if (!text) return [];
  const missing = connections.filter((c) => !c.connected).map((c) => c.name);
  const names = [...suggestions.map((s) => s.name), ...missing]
    .map(coreName).filter((n) => squash(n).length > 2);
  const seen = new Set();
  return names.filter((name) => {
    const key = squash(name);
    if (seen.has(key) || !text.includes(key)) return false;
    seen.add(key);
    return !connectionsForService(name, connections).length;
  }).sort((a, b) => text.indexOf(squash(a)) - text.indexOf(squash(b)));
}

/** Required workflow inputs that aren't mapped to a field of the form: [{input, label}]. */
export function unmappedRequired(definition, formFields) {
  const names = formFields ? new Set(formFields.map((f) => f.name)) : null;
  return Object.entries(definition?.inputs || {})
    .filter(([, spec]) => spec?.required && !(spec.field && (!names || names.has(spec.field))))
    .map(([input, spec]) => ({ input, label: spec.label || input }));
}

/** Placeholder steps by the service they wait for: [{service, steps: [{id, name}]}]. */
export function placeholderGroups(definition) {
  const groups = new Map();
  placeholderSteps(definition).forEach((s) => {
    const { service } = s.needsConnection;
    if (!groups.has(service)) groups.set(service, { service, steps: [] });
    groups.get(service).steps.push({ id: s.id, name: s.name || s.id });
  });
  return [...groups.values()];
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * The Review step's status line: the first kind of problem, with a count, or ready.
 * @param {Object} options
 * @param {Object} options.definition
 * @param {Object} options.validation - {valid, pending, failed, errors: {stepId: [message]},
 *   general}
 * @param {Array} [options.formFields]
 * @param {Array} [options.requirements] - the gateway's, for the saved definition only
 * @param {Object} [options.llm] - session.llm
 * @returns {{kind, text, blocking, stepId?, groups?, inputs?, warning?}}
 */
export function reviewStatus({
  definition, validation = {}, formFields, requirements = null, llm,
}) {
  const errors = Object.entries(validation.errors || {});
  const count = errors.reduce((n, [, list]) => n + list.length, 0)
    + (validation.general || []).length;
  const agents = JSON.stringify(definition?.steps || []).includes('"type":"agent"');
  const warning = agents && !llm?.configured ? 'No LLM: agent steps hand runs to a person' : null;
  if (!validation.pending && validation.valid === false && count) {
    const [first] = errors;
    return {
      kind: 'invalid', text: `${plural(count, 'problem', 'problems')} to fix`, blocking: true, stepId: first?.[0] || null, message: first?.[1][0] || validation.general?.[0],
    };
  }
  const groups = placeholderGroups(definition);
  if (groups.length) {
    const steps = groups.reduce((n, g) => n + g.steps.length, 0);
    return {
      kind: 'placeholder', text: `${plural(steps, 'step needs', 'steps need')} a connection`, blocking: true, groups, stepId: groups[0].steps[0].id,
    };
  }
  const unmapped = unmappedRequired(definition, formFields);
  if (unmapped.length) {
    return {
      kind: 'unmapped',
      text: unmapped.length === 1 ? `${unmapped[0].label} isn't mapped to a form field` : `${unmapped.length} required inputs aren't mapped to form fields`,
      blocking: true,
      inputs: unmapped,
    };
  }
  const open = (requirements || []).filter((r) => !r.ok && r.blocking !== false && !['placeholder', 'field'].includes(r.kind));
  if (open.length) {
    const [first] = open;
    // an action's inputs to fill in: say which step, not which connector
    const inputs = /^Map the inputs of [^:]+: (.+)$/.exec(first.message || '');
    const step = first.stepId && locate(definition, first.stepId)?.step;
    const what = inputs && step ? `“${step.name || step.id}” needs values for ${inputs[1]}` : `${first.name}: ${first.message}`;
    return {
      kind: 'requirement',
      text: open.length === 1 ? what : `${what} (and ${open.length - 1} more)`,
      blocking: true,
      requirement: first,
      stepId: first.stepId || null,
    };
  }
  if (validation.pending) {
    return {
      kind: 'checking', text: 'Checking the workflow…', blocking: false, warning,
    };
  }
  return {
    kind: 'ready', text: 'Ready to test', blocking: false, warning,
  };
}

/* ---------- the test sample ---------- */

const SAMPLE_VALUES = {
  fullName: 'Maya Lopez',
  email: 'maya@example.com',
  policyNumber: 'P-88231',
  incidentDate: () => new Date().toISOString().slice(0, 10),
  description: 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.',
};

export const SCENARIOS = [
  ['rear-ended', 'Rear-ended: bumper and tail light', 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.'],
  ['scratch', 'Small scratch in a parking lot', 'A small scratch on the rear bumper from a shopping cart in a parking lot.'],
  ['severe', 'Severe: the car can\'t be driven', 'Hit at an intersection. The front end is crushed, the airbags went off and the car had to be towed.'],
];

/** Sample values by form field, for the workflow inputs the demo knows ({field: value}). */
export function sampleValues(definition, scenario) {
  const description = SCENARIOS.find(([id]) => id === scenario)?.[2];
  return Object.fromEntries(Object.entries(definition?.inputs || {})
    .filter(([name, spec]) => spec?.field && SAMPLE_VALUES[name])
    .map(([name, spec]) => {
      let value = typeof SAMPLE_VALUES[name] === 'function' ? SAMPLE_VALUES[name]() : SAMPLE_VALUES[name];
      if (name === 'description' && description) value = description;
      return [spec.field, value];
    }));
}

/** "Maya Lopez · P-88231 · Rear-ended… · 2 photos": the sample in one line. */
export function sampleSummary(values, photos = 0) {
  const parts = Object.values(values || {})
    .filter((v) => typeof v === 'string' && v.trim() && !/^[^@\s]+@[^@\s]+$/.test(v) && !/^\d{4}-\d{2}-\d{2}$/.test(v));
  if (photos) parts.push(plural(photos, 'photo', 'photos'));
  return parts.join(' · ') || 'No sample values';
}

/* ---------- the test result ---------- */

export function formatSeconds(ms) {
  if (!(ms >= 0)) return '';
  return ms < 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

/**
 * A test run in one line. Waiting at a person's review counts as passed: a test stops there.
 * @param {Object} engineRun - {status, steps, waitingFor, error}
 * @param {Object} definition
 * @returns {{state: 'running'|'passed'|'failed', headline, detail, failedStep?}}
 */
export function testOutcome(engineRun, definition) {
  if (!engineRun || engineRun.status === 'running') return { state: 'running', headline: 'Running the test', detail: '' };
  const steps = engineRun.steps || [];
  const ran = steps.filter((s) => ['ok', 'done', 'succeeded', 'escalated', 'warning'].includes(s.status)).length;
  const took = formatSeconds(steps.reduce((ms, s) => ms + (s.status === 'waiting' ? 0 : s.durationMs || 0), 0));
  if (engineRun.status === 'failed') {
    const failed = [...steps].reverse().find((s) => s.status === 'failed');
    const name = failed
      ? locate(definition, failed.stepId)?.step?.name || failed.name || failed.stepId : null;
    return {
      state: 'failed',
      headline: 'Test failed',
      detail: [name ? `at “${name}”` : null, engineRun.error || failed?.detail || null].filter(Boolean).join(': '),
      failedStep: failed?.stepId || null,
    };
  }
  const where = engineRun.status === 'waiting'
    ? `ran until “${engineRun.waitingFor?.name || 'a review'}”`
    : `completed, ${plural(ran, 'step', 'steps')}`;
  return { state: 'passed', headline: 'Test passed', detail: [where, took].filter(Boolean).join(' · ') };
}

/* ---------- the form's automation today ---------- */

/**
 * What the form submits to today, for the selected form row, the bar and the confirmation.
 * @param {Object} form - {actionName, automationId, title}
 * @param {Array} automations - the Automations list ({id, name, status})
 * @param {string} [currentId] - the automation being set up
 * @returns {{kind: 'none'|'same'|'replaces'|'action', name?, status?, text}}
 */
export function formTarget(form, automations = [], currentId = null) {
  if (form?.automationId && form.automationId === currentId) return { kind: 'same', text: 'Submits to this automation.' };
  if (form?.automationId) {
    const other = automations.find((a) => a.id === form.automationId);
    const name = other?.name || form.automationId;
    const status = other?.status || null;
    return {
      kind: 'replaces', name, status, text: `Submits to “${name}”${status ? ` (${status})` : ''} today: activating this one replaces it.`,
    };
  }
  if (form?.actionName && form.actionName !== 'workflow') {
    return { kind: 'action', name: form.actionName, text: `Submits with “${form.actionName}” today: activating switches it to this automation.` };
  }
  return { kind: 'none', text: 'Doesn\'t submit to an automation yet.' };
}

/** "just now", "2 min ago", "1 h ago". */
export function savedAgo(at, now = Date.now()) {
  const ms = now - Date.parse(at);
  if (!(ms >= 0) || ms < 45000) return 'just now';
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} min ago`;
  return `${Math.round(min / 60)} h ago`;
}

/** The generator settings as one line, for the closed Options summary. */
export function optionsSummary({ generator = 'auto', llm, reviewForm }) {
  const choices = generatorChoices(llm);
  const choice = choices.find((c) => c.value === generator) || choices[0];
  return [choice.short, reviewForm ? `reviews in ${reviewForm}` : null].filter(Boolean).join(' · ');
}
