/*
 * Rule-based (no AI) generator for the "Claim triage" template.
 * Extracts slots from a plain-language description with keyword rules, reports which sentences
 * it understood, and builds a forms-workflow/v1 definition. It never invents steps it can't run:
 * anything it doesn't understand is reported back as "not handled". A service without a
 * connection still gets its step, as a placeholder (`needsConnection`) where the description puts
 * it; the workflow can be saved but not tested or activated until the placeholder is connected.
 * Third parties reached through MCP connections get agent steps (an LLM with those tools). Custom
 * REST connectors give deterministic call_action steps when a sentence names one of their actions
 * (e.g. "add a note to the claim in Acme Policy Admin"); the policy check uses a REST connector's
 * policy action when one is connected, instead of the mock policy table.
 */
import { SCHEMA } from '../../packages/workflow-runtime/src/definition.js';
import {
  emailStep, presetConnection, reviewNotify,
} from './messages.js';
import { detectServices } from './services.js';

export const TEMPLATE = {
  id: 'claim-triage',
  version: 1,
  name: 'Claim triage',
  label: 'Rule-based template "Claim triage" (no AI)',
};

export const INPUTS = {
  fullName: { label: 'Customer name', hints: ['fullname', 'name', 'customer', 'claimant'], types: ['text-input'] },
  email: { label: 'Customer email', hints: ['email', 'mail'], types: ['email'] },
  policyNumber: { label: 'Policy number', hints: ['policy'], types: ['text-input'] },
  incidentDate: { label: 'Incident date', hints: ['incident', 'date', 'when'], types: ['date-input'] },
  description: { label: 'What happened', hints: ['description', 'happened', 'details', 'what'], types: ['multiline-input'] },
  photos: { label: 'Damage photos', hints: ['photo', 'image', 'picture', 'upload', 'attachment'], types: ['file-input'] },
};

const NOT_AGENTS = new Set(['ai', 'llm', 'gpt', 'slack', 'salesforce', 'teams', 'email', 'otherwise']);
// services the template's own steps handle (review requests, emails, the case)
const BUILT_IN = new Set(['slack', 'salesforce']);

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'agent';
const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** A connected MCP server (or REST connector) named like `name`; agent steps can use its tools. */
function mcpNamed(name, connections) {
  const key = squash(name);
  const named = (c) => [squash(c.name), squash(c.id)].some((n) => n && (n.includes(key) || key.includes(n)));
  return connections.find((c) => c.type === 'mcp' && c.connected && named(c))
    || connections.find((c) => c.type === 'rest' && c.connected && named(c));
}

const ACTION_VERBS = new Set(['get', 'create', 'add', 'update', 'delete', 'list', 'post', 'put', 'send', 'find', 'search', 'fetch', 'by', 'to', 'for', 'of']);

/** The one action of a REST connector whose name the sentence mentions ("note" → create_note). */
export function actionForSentence(connection, sentence) {
  // the connector's own name ("Acme Policy Admin") says where, not what
  const lower = String(sentence || '').toLowerCase().split(String(connection.name || '').toLowerCase()).join(' ');
  const scored = (connection.actions || []).map((action) => ({
    action,
    hits: action.name.split('_').filter((w) => w && !ACTION_VERBS.has(w)).filter((w) => new RegExp(`\\b${w}(e?s)?\\b`).test(lower)).length,
  })).filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits);
  if (!scored.length || (scored[1] && scored[1].hits === scored[0].hits)) return null;
  return scored[0].action;
}

/** A REST connector's GET action for a policy, if it has one. */
function policyAction(connection) {
  return (connection.actions || []).find((a) => a.method === 'GET' && /polic/i.test(`${a.name} ${a.path}`)) || null;
}

/**
 * Input for a call_action step: each parameter from the form, the run or earlier steps, by name.
 * Parameters it can't place are left empty (the wizard asks to map them).
 */
export function actionInput(action, { assess = false, after = false } = {}) {
  const outcome = "{{ review.data.decision | default: 'auto-approved' }}";
  const sources = [
    [/^(policy(number|no|id)?)$/, '{{ input.policyNumber }}'],
    [/^(email|e?mailaddress|customeremail)$/, '{{ input.email }}'],
    [/^(name|fullname|customer|customername|claimant|claimantname)$/, '{{ input.fullName }}'],
    [/^(incidentdate|date|lossdate)$/, '{{ input.incidentDate }}'],
    [/^(description|details|whathappened)$/, '{{ input.description }}'],
    [/^(claimid|claim|claimnumber|claimreference|reference|submissionid|id)$/, '{{ submission.submissionId }}'],
    [/^(amount|estimate|claimamount)$/, assess ? '{{ steps.damage.output.estimate }}' : ''],
    [/^(decision|outcome|result)$/, after ? outcome : ''],
    [/^(text|note|message|body|comment|summary)$/, `Claim #{{ run.number }} from the web form${after ? `: ${outcome}` : ''}.${
      assess ? ' Estimate {{ steps.damage.output.estimate | usd }}.' : ''}`],
    [/^(author|source|createdby)$/, 'AEM Forms workflow'],
  ];
  return Object.fromEntries((action.params || []).map((p) => {
    const found = sources.find(([pattern]) => pattern.test(p.name.toLowerCase().replace(/[^a-z0-9]/g, '')));
    return [p.name, found ? found[1] : ''];
  }));
}

/** Tool names of a connection matching a pattern; all of them (null) when none match. */
function toolsMatching(connection, pattern) {
  const names = (connection.tools || []).map((t) => t.name).filter((n) => pattern.test(n));
  return names.length ? names : null;
}

/**
 * Maps template inputs to form fields by name, label and field type.
 * @param {Array<{name, label, fieldType}>} fields
 * @returns {Object<string, string|null>} input name → field name
 */
export function autoMapFields(fields = []) {
  const used = new Set();
  const mapping = {};
  Object.entries(INPUTS).forEach(([input, { hints, types }]) => {
    let best = null;
    let bestScore = 25;
    fields.filter((f) => !used.has(f.name)).forEach((field) => {
      const name = String(field.name || '').toLowerCase();
      const label = String(field.label || '').toLowerCase();
      let score = name === input.toLowerCase() ? 100 : 0;
      hints.forEach((hint) => {
        if (name.includes(hint)) score += 30;
        if (label.includes(hint)) score += 20;
      });
      if (types.includes(field.fieldType)) score += 15;
      if (score > bestScore) {
        best = field.name;
        bestScore = score;
      }
    });
    mapping[input] = best;
    if (best) used.add(best);
  });
  return mapping;
}

const RULES = [
  { slot: 'trigger', label: 'Runs when the form is submitted', test: /\b(when|whenever|each time|every time|once)\b.*\b(comes in|submitted|received|arrives|filed)\b/ },
  { slot: 'assess', label: 'Damage assessment of the description and photos', test: /\b(assess|estimate|analy[sz]e|evaluate|look at)\b.*\b(damage|photos?|images?)\b|\b(damage|photos?)\b.*\b(assess|estimate)/ },
  { slot: 'aiMentioned', test: /\b(ai|llm|gpt|machine learning|artificial intelligence)\b/ },
  { slot: 'policyLookup', label: 'Policy lookup', test: /\b(check|verify|look ?up|validate|confirm)\b.*\bpolic(y|ies)\b|\bpolicy (check|lookup|status)\b/ },
  { slot: 'threshold', label: 'Amount threshold', test: /\b(under|below|less than|up to|lower than)\s*\$\s?([\d,]+(?:\.\d+)?)\s*(k\b)?/ },
  { slot: 'lowRisk', label: 'Requires a low-risk result from the agents', test: /\blow[- ]risk\b|\bno fraud\b|\bnot (?:fraud|risky)\b/ },
  { slot: 'autoApprove', label: 'Auto-approve', test: /\bauto-?approv|\bapprove (?:it )?automatically|\bautomatically approve/ },
  { slot: 'review', label: 'Human review', test: /\b(ask|send|route|escalate|assign|have)\b.*\b(adjuster|reviewer|approver|manager|underwriter|supervisor|human)s?\b/ },
  { slot: 'slack', label: 'Review requests in Slack', test: /\bslack\b/ },
  { slot: 'salesforce', label: 'Salesforce case', test: /\bsalesforce\b.*\b(case|record|ticket)\b|\b(case|record)\b.*\bsalesforce\b/ },
  { slot: 'emailCustomer', label: 'Email the customer', test: /\b(e-?mail|notify|tell|inform)\b.*\b(customer|claimant|applicant|policyholder|user)\b/ },
  { slot: 'fraud', test: /\bfraud\b/ },
  { slot: 'hubspot', test: /\bhub ?spot\b/ },
];

const UNSUPPORTED = [
  { test: /\bpdf\b/, message: "PDF attachments aren't supported yet; the customer email is sent without a PDF." },
  { test: /\b(sms|text message)\b/, message: "Text messages aren't supported; there's no SMS connection." },
  { test: /\b(microsoft )?teams\b/, message: "Microsoft Teams isn't a connection type yet; use Slack or email." },
];

export function splitSentences(prompt) {
  return String(prompt || '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Reads slots from the description.
 * @returns {{slots: Object, sentences: Array, notes: string[]}}
 */
export function extractSlots(prompt, { connections = [] } = {}) {
  const slots = {
    agents: [], actions: [], missing: [], extra: [],
  };
  // the insurer's own policy system, if it's connected as a REST connector
  const restPolicy = connections.filter((c) => c.type === 'rest' && c.connected)
    .map((c) => ({ connection: c, action: policyAction(c) })).find((x) => x.action);
  const addAgent = (agent) => {
    const key = (a) => a.connection || `placeholder:${squash(a.service)}`;
    if (slots.agents.some((a) => key(a) === key(agent))) return false;
    slots.agents.push(agent);
    return true;
  };
  const notes = [];
  const sentences = splitSentences(prompt).map((text) => {
    const lower = text.toLowerCase();
    const matched = [];
    const unsupported = [];
    RULES.forEach(({ slot, label, test }) => {
      const m = test.exec(lower);
      if (!m) return;
      if (slot === 'threshold') {
        slots.threshold = Number(m[2].replace(/,/g, '')) * (m[3] ? 1000 : 1);
        matched.push(`${label}: $${slots.threshold.toLocaleString('en-US')}`);
      } else {
        slots[slot] = true;
        if (slot === 'policyLookup' && restPolicy) {
          slots.policyRest = { connection: restPolicy.connection.id, name: restPolicy.connection.name, action: restPolicy.action };
          matched.push(`Policy lookup in ${restPolicy.connection.name} (REST: ${restPolicy.action.name})`);
        } else if (label) matched.push(label);
      }
    });
    // a placeholder step, so the workflow keeps its shape until the service is connected
    const notConnected = (name, agent) => {
      if (!slots.missing.includes(name)) slots.missing.push(name);
      addAgent({
        stepId: slug(name), name, sentence: text, ...agent, connection: null, names: null, placeholder: true, service: name,
      });
      unsupported.push(`${name} isn't connected: its step is a placeholder until you connect it with MCP or a custom REST connector.`);
    };
    // "Run Acme Fraud Check": an agent step with that MCP connection's tools
    const named = /\b(?:[Rr]un|[Cc]all|[Uu]se|[Aa]sk|[Cc]heck with)\s+(?:the\s+|our\s+)?((?:[A-Z][\w-]*\s?){1,4})/g;
    [...text.matchAll(named)].forEach(([, raw]) => {
      const name = raw.trim();
      if (NOT_AGENTS.has(name.toLowerCase()) || BUILT_IN.has(name.toLowerCase())) return;
      const connection = mcpNamed(name, connections);
      if (!connection) {
        notConnected(name, { kind: 'check' });
        return;
      }
      const tools = toolsMatching(connection, /fraud|history|risk|check/i);
      if (addAgent({
        kind: 'check', stepId: slug(name), name, connection: connection.id, names: tools,
      })) matched.push(`Agent: ${name} (MCP, ${tools ? tools.join(', ') : 'all tools'})`);
    });
    // "check for fraud": an MCP connection with a fraud tool
    if (/\bfraud\b/.test(lower) && !slots.agents.some((a) => a.kind === 'check')) {
      const connection = connections.find((c) => c.type === 'mcp' && c.connected && (c.tools || []).some((t) => /fraud/i.test(t.name)));
      if (connection) {
        const tools = toolsMatching(connection, /fraud|history/i);
        if (addAgent({
          kind: 'check', stepId: slug(connection.name), name: connection.name, connection: connection.id, names: tools,
        })) matched.push(`Agent: ${connection.name} (MCP, ${tools ? tools.join(', ') : 'all tools'})`);
      }
    }
    // "add the customer to HubSpot"
    if (/\bhub ?spot\b/.test(lower)) {
      const connection = mcpNamed('HubSpot', connections);
      if (!connection) notConnected('HubSpot', { kind: 'crm', stepId: 'hubspot', name: 'Add the customer to HubSpot' });
      else if (addAgent({
        kind: 'crm', stepId: 'hubspot', name: 'Add the customer to HubSpot', connection: connection.id, names: toolsMatching(connection, /contact/i),
      })) matched.push(`Agent: HubSpot (MCP, ${toolsMatching(connection, /contact/i)?.join(', ') || 'all tools'})`);
    }
    // any other named service: an agent step with its MCP tools and this sentence as instructions
    detectServices(text, connections).filter((svc) => !BUILT_IN.has(svc.name.toLowerCase()) && !/hub ?spot/i.test(svc.name)
      && !slots.agents.some((a) => squash(a.name) === squash(svc.name)) && !slots.missing.includes(svc.name))
      .forEach((svc) => {
        const connection = mcpNamed(svc.name, connections);
        if (!connection) {
          notConnected(svc.name, { kind: 'task', name: text.replace(/[.!?]+$/, '').slice(0, 80) });
          return;
        }
        if (connection.type === 'rest') {
          const action = actionForSentence(connection, text);
          // "check the policy in Acme Policy Admin" is the policy lookup above
          if (action && slots.policyRest?.connection === connection.id && action.name === slots.policyRest.action.name) return;
          if (action && !slots.actions.some((a) => a.connection === connection.id && a.action.name === action.name)) {
            slots.actions.push({
              stepId: slug(`${connection.name} ${action.name}`), name: `${action.name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())} in ${connection.name}`, connection: connection.id, action,
            });
            matched.push(`${connection.name} (REST: ${action.method} ${action.path})`);
            return;
          }
        }
        if (addAgent({
          kind: 'task', stepId: slug(svc.name), name: svc.name, connection: connection.id, names: null, sentence: text,
        })) matched.push(`Agent: ${svc.name} (${connection.type === 'rest' ? 'REST actions as tools' : 'MCP, all tools'})`);
      });
    UNSUPPORTED.forEach(({ test, message }) => {
      if (test.test(lower)) unsupported.push(message);
    });
    return { text, matched, unsupported };
  });
  sentences.flatMap((s) => s.unsupported).forEach((n) => notes.push(n));
  if (slots.aiMentioned && slots.assess) {
    notes.push('You asked for AI. The damage assessment uses the configured LLM provider at run time; '
      + 'when none is configured, or a call fails, it uses a rule-based estimator (no AI), and each run says which one ran.');
  }
  if (slots.threshold && !slots.assess) {
    notes.push('The amount threshold needs an estimate, so a damage assessment step was added.');
    slots.assess = true;
  }
  return { slots, sentences, notes };
}

const usd = (expr) => `{{ ${expr} | usd }}`;

/** The "Create Salesforce case" step: the Salesforce preset's create_record action (no AI). */
export function caseStep({ connection, assess, firstAgent }) {
  return {
    id: 'case',
    type: 'call_action',
    name: 'Create Salesforce case',
    connection,
    action: 'create_record',
    input: {
      object: 'Case',
      fields: {
        Subject: 'Auto claim #{{ run.number }}: {{ input.fullName }}',
        Description: '{{ input.description }}',
        Origin: 'Web form',
        Status: 'New',
        Outcome__c: "{{ review.data.decision | default: 'auto-approved' }}",
        Policy_Number__c: '{{ input.policyNumber }}',
        ...(assess ? { Estimate__c: '{{ steps.damage.output.estimate }}' } : {}),
        ...(firstAgent ? { Fraud_Risk__c: `{{ steps.${firstAgent}.output.decision }}` } : {}),
      },
    },
  };
}

/** Agent step that keeps the customer in a CRM (HubSpot) up to date. */
export function crmStep(agent, tools) {
  return {
    id: agent.stepId,
    type: 'agent',
    name: agent.name,
    instructions: 'Make sure the customer is a contact in the CRM: search for their email first. If there is no contact, '
      + 'create one with their name and email (lifecycle stage "customer") and a note with the claim number and outcome. '
      + "Don't create duplicates.",
    input: {
      fullName: '{{ input.fullName }}',
      email: '{{ input.email }}',
      claim: '#{{ run.number }}',
      outcome: "{{ review.data.decision | default: 'auto-approved' }}",
    },
    tools,
    output: {
      fields: {
        contactId: { type: 'string', description: 'The contact\'s id' },
        created: { type: 'boolean', description: 'Whether a new contact was created' },
      },
    },
    maxToolCalls: 4,
    timeoutSeconds: 120,
    onError: 'continue',
  };
}

/**
 * Builds the claim triage definition from slots.
 * @param {Object} slots
 * @param {Object} options
 * @param {Object} options.mapping - input → form field
 * @param {string} options.reviewFormUrl - Page hosting the review form
 * @param {Object} options.connections - Connection ids to use: {review, email, records}
 */
export function buildDefinition(slots, {
  name = 'Claim triage', mapping = {}, reviewFormUrl, connections = {},
} = {}) {
  const reviewConnection = slots.slack || !connections.email ? connections.review : connections.email;
  // checks run before the decision; other agent steps (CRM, other services) at the end
  const agents = slots.agents.filter((a) => a.kind === 'check');
  const later = slots.agents.filter((a) => a.kind !== 'check');
  const deductible = slots.policyLookup ? 'steps.policy.output.deductible' : '0';
  const inputs = Object.fromEntries(Object.entries(INPUTS).map(([key, { label }]) => [key, {
    field: mapping[key] ?? null,
    label,
    required: (key === 'description' && slots.assess)
      || (key === 'policyNumber' && Boolean(slots.policyLookup))
      || (key === 'email' && Boolean(slots.emailCustomer)),
  }]));

  const steps = [{
    id: 'start',
    type: 'update_status',
    name: 'Mark as processing',
    status: 'PROCESSING',
    publicMessage: slots.assess ? "We're checking your claim and photos." : "We're checking your claim.",
  }];
  if (slots.assess) {
    steps.push({
      id: 'damage',
      type: 'ai_assess',
      name: 'Damage assessment',
      task: 'estimate_vehicle_damage',
      mode: 'auto',
      instructions: 'Estimate the repair cost of the vehicle damage described by the customer and shown in the photos. '
        + 'Return estimate (USD number), summary (one sentence) and items (part, damage, cost).',
      input: { description: '{{ input.description }}' },
      attachments: '{{ input.photos }}',
    });
  }
  if (slots.policyLookup && slots.policyRest) {
    // the policy system's REST API; a missing policy (e.g. HTTP 404) means "not found", not a failed run
    steps.push({
      id: 'policy',
      type: 'call_action',
      name: `Policy lookup in ${slots.policyRest.name}`,
      connection: slots.policyRest.connection,
      action: slots.policyRest.action.name,
      input: actionInput(slots.policyRest.action, { assess: slots.assess }),
      onError: 'continue',
    });
  } else if (slots.policyLookup) {
    steps.push({
      id: 'policy', type: 'lookup', name: 'Policy lookup', table: 'policies', key: '{{ input.policyNumber }}',
    });
  }
  const tools = (agent) => (agent.placeholder ? [] : [{ connection: agent.connection, mode: agent.names ? 'selected' : 'all', ...(agent.names && { names: agent.names }) }]);
  // a step for a service that isn't connected yet: same shape, no tools, marked
  const placeholder = (agent, step) => (agent.placeholder
    ? { ...step, needsConnection: { service: agent.service, purpose: agent.sentence } } : step);
  agents.forEach((agent) => {
    steps.push(placeholder(agent, {
      id: agent.stepId,
      type: 'agent',
      name: agent.name,
      instructions: `Check this auto insurance claim for fraud with ${agent.name}. Use the fraud check tool with the policy number, `
        + 'incident date, claimed amount and number of photos, and look at the claim history if a tool offers it. '
        + 'Report the fraud check\'s decision (e.g. low_risk), confidence and findings; don\'t change its verdict. '
        + 'Use nextAction "continue" for low risk and "needs_human" otherwise.',
      input: {
        policyNumber: '{{ input.policyNumber }}',
        incidentDate: '{{ input.incidentDate }}',
        amount: slots.assess ? '{{ steps.damage.output.estimate }}' : null,
        photoCount: '{{ input.photos | count }}',
        description: '{{ input.description }}',
      },
      tools: tools(agent),
      output: {
        fields: {
          riskScore: { type: 'number', description: 'Risk score from the fraud check' },
          findings: { type: 'array', description: 'Findings from the fraud check' },
        },
      },
      maxToolCalls: 4,
      timeoutSeconds: 120,
      // without a review step there's no one to hand the claim to: stop rather than guess
      onError: slots.review ? 'human_review' : 'fail',
    }));
  });

  const payout = `{{ steps.damage.output.estimate | minus: ${deductible} | atLeast: 0 | usd }}`;
  const customerEmail = (id, subject, text) => emailStep({
    id, connection: connections.email, subject, text,
  });
  const approveAuto = [{
    id: 'approve_auto',
    type: 'update_status',
    name: 'Approve automatically',
    status: 'COMPLETED',
    publicMessage: slots.policyLookup && slots.assess
      ? `Approved: we'll pay ${payout} after your ${usd(deductible)} deductible.`
      : 'Approved: we will contact you about the payment.',
    outputs: { decision: { outcome: 'approved', by: 'auto', approvedAmount: slots.assess ? '{{ steps.damage.output.estimate }}' : null } },
  }];
  if (slots.emailCustomer) {
    approveAuto.push(customerEmail('email_auto', 'Claim #{{ run.number }} approved', slots.assess
      ? `Hi {{ input.fullName }}, your claim is approved. We'll pay ${payout} for your repair.`
      : 'Hi {{ input.fullName }}, your claim is approved.'));
  }

  const amount = slots.assess ? 'review.data.approvedAmount | default: steps.damage.output.estimate' : 'review.data.approvedAmount';
  const approved = `{{ ${amount} }}`;
  const reviewPayout = `{{ ${amount} | minus: ${deductible} | atLeast: 0 | usd }}`;
  const firstAgent = agents[0]?.stepId;
  const summaryLines = [
    `*Claim #{{ run.number }} needs review*: ${slots.assess ? usd('steps.damage.output.estimate') : 'no estimate'}${firstAgent ? `, {{ steps.${firstAgent}.output.decision | replace: '_', ' ' }}` : ''}`,
    slots.assess ? 'Estimate: {{ steps.damage.output.summary }} ({{ steps.damage.source.label }})' : null,
    ...agents.map((a) => `${a.name}: {{ steps.${a.stepId}.output.summary | default: 'not checked' }}`),
    slots.autoApprove || agents.length ? 'Why: {{ escalation.reason | default: steps.route.output.reasons | join: \'; \' }}' : null,
  ].filter(Boolean);

  const review = {
    id: 'review',
    type: 'human_review',
    name: 'Adjuster review',
    assignee: 'Adjuster',
    form: reviewFormUrl,
    prefill: {
      claimReference: '#{{ run.number }} ({{ submission.submissionId }})',
      claimantName: '{{ input.fullName }}',
      email: '{{ input.email }}',
      policyNumber: '{{ input.policyNumber }}',
      policySummary: slots.policyLookup
        ? "{{ steps.policy.output.status | default: 'not found' }}, {{ steps.policy.output.vehicle | default: 'unknown vehicle' }}, {{ steps.policy.output.deductible | usd }} deductible"
        : 'Not checked',
      incidentDate: '{{ input.incidentDate }}',
      description: '{{ input.description }}',
      assessmentSummary: slots.assess ? '{{ steps.damage.output.summary }}' : 'Not assessed',
      assessmentEstimate: slots.assess ? '{{ steps.damage.output.estimate }}' : null,
      assessmentSource: slots.assess ? '{{ steps.damage.source.label }}' : 'Not assessed',
      fraudSummary: firstAgent
        ? `{{ steps.${firstAgent}.output.decision | default: 'not checked' }} (confidence {{ steps.${firstAgent}.output.confidence | default: '-' }}): `
          + `{{ steps.${firstAgent}.output.summary | default: escalation.reason }}`
        : 'No agent checks',
      reviewReasons: slots.autoApprove || agents.length
        ? "{{ escalation.reason | default: steps.route.output.reasons | join: '\\n' | default: 'All claims are reviewed' }}"
        : 'All claims are reviewed',
      photoLinks: "{{ input.photos | map: 'url' | join: '\\n' }}",
      approvedAmount: slots.assess ? '{{ steps.damage.output.estimate }}' : null,
    },
    publicMessage: 'An adjuster is reviewing your claim. We will update you here.',
    notify: reviewNotify(reviewConnection === connections.review ? 'slack' : 'email', reviewConnection, {
      subject: `Claim #{{ run.number }} needs review: ${slots.assess ? usd('steps.damage.output.estimate') : 'no estimate'}${firstAgent ? `, {{ steps.${firstAgent}.output.decision | replace: '_', ' ' }}` : ''}`,
      text: summaryLines.join('\n'),
    }),
    decisionField: 'decision',
    ackMessage: 'Decision recorded.',
    on: {
      approve: [
        {
          id: 'approve_review',
          type: 'update_status',
          name: 'Approve',
          status: 'COMPLETED',
          publicMessage: slots.policyLookup
            ? `Approved: ${usd(amount)} repair estimate. We'll pay ${reviewPayout} after your ${usd(deductible)} deductible.`
            : `Approved: ${usd(amount)} repair estimate.`,
          outputs: {
            decision: {
              outcome: 'approved', by: 'adjuster', approvedAmount: approved, notes: '{{ review.data.adjusterNotes }}',
            },
          },
        },
        ...(slots.emailCustomer ? [customerEmail('email_approved', 'Claim #{{ run.number }} approved', `Hi {{ input.fullName }}, your claim is approved. We'll pay ${reviewPayout} for your repair.`)] : []),
      ],
      reject: [
        {
          id: 'reject_review',
          type: 'update_status',
          name: 'Reject',
          status: 'REJECTED',
          publicMessage: 'Your claim was not approved. We have emailed you the details.',
          outputs: { decision: { outcome: 'rejected', by: 'adjuster', notes: '{{ review.data.adjusterNotes }}' } },
        },
        ...(slots.emailCustomer ? [customerEmail('email_rejected', 'Claim #{{ run.number }} update', "{{ review.data.adjusterNotes | default: 'Your claim was not approved.' }}")] : []),
      ],
      request_more_info: [
        {
          id: 'more_info',
          type: 'update_status',
          name: 'Ask for more information',
          status: 'AWAITING_INPUT',
          publicMessage: 'We need a bit more information. Please check your email.',
          outputs: { decision: { outcome: 'more_info_requested', by: 'adjuster', notes: '{{ review.data.adjusterNotes }}' } },
        },
        ...(slots.emailCustomer ? [customerEmail('email_more_info', 'Claim #{{ run.number }}: we need more information', '{{ review.data.adjusterNotes }}')] : []),
      ],
    },
  };

  const conditions = [
    slots.assess && slots.threshold ? {
      path: 'steps.damage.output.estimate',
      op: 'lt',
      value: slots.threshold,
      reason: `estimate ${usd('steps.damage.output.estimate')} is $${slots.threshold.toLocaleString('en-US')} or more`,
    } : null,
    ...(slots.lowRisk ? agents.map((a) => ({
      path: `steps.${a.stepId}.output.nextAction`, op: 'eq', value: 'continue', reason: `${a.name}: {{ steps.${a.stepId}.output.decision | replace: '_', ' ' }}`,
    })) : []),
    slots.policyLookup ? {
      path: 'steps.policy.output.status', op: 'eq', value: 'active', reason: "policy {{ steps.policy.output.status | default: 'not found' | replace: '_', ' ' }}",
    } : null,
  ].filter(Boolean);

  const fallback = [{
    id: 'manual', type: 'update_status', name: 'Hand over to the team', status: 'IN_REVIEW', publicMessage: 'Our team will review your claim and contact you.',
  }];
  if (slots.autoApprove && conditions.length) {
    steps.push({
      id: 'route',
      type: 'decision',
      name: 'Auto-approve?',
      labels: { then: 'Auto-approve', else: slots.review ? 'Needs adjuster' : 'Hand over' },
      when: { all: conditions },
      then: approveAuto,
      else: slots.review ? [review] : fallback,
    });
  } else if (slots.review) {
    steps.push(review);
  } else {
    steps.push(...fallback);
  }
  if (slots.salesforce) steps.push(caseStep({ connection: connections.records, assess: slots.assess, firstAgent }));
  slots.actions.forEach((call) => steps.push({
    id: call.stepId,
    type: 'call_action',
    name: call.name,
    connection: call.connection,
    action: call.action.name,
    input: actionInput(call.action, { assess: slots.assess, after: true }),
    // after the decision there's no one to hand a failure to: record it and finish the run
    onError: 'continue',
  }));
  later.forEach((agent) => steps.push(placeholder(agent, agent.kind === 'crm' ? crmStep(agent, tools(agent)) : {
    id: agent.stepId,
    type: 'agent',
    name: agent.name,
    instructions: `${agent.sentence} Use the ${agent.name} tools. Claim #{{ run.number }}.`,
    input: {
      customer: '{{ input.fullName }}', email: '{{ input.email }}', policyNumber: '{{ input.policyNumber }}', outcome: "{{ review.data.decision | default: 'auto-approved' }}",
    },
    tools: tools(agent),
    maxToolCalls: 6,
    timeoutSeconds: 120,
    onError: 'continue',
  })));

  return {
    schema: SCHEMA,
    name,
    description: 'Triage a claim: assess it, check it with agents, auto-approve small low-risk claims and send the rest to a human reviewer.',
    inputs,
    steps,
  };
}

/**
 * Runs the template.
 * @param {Object} request
 * @param {string} request.prompt
 * @param {Object} request.form - {path, title, fields: [{name, label, fieldType}]}
 * @param {Array} request.connections - Connections ({id, type, name, connected, tools})
 * @param {string} request.reviewFormUrl
 */
export function generateFromTemplate({
  prompt, form = {}, connections = [], reviewFormUrl,
}) {
  const { slots, sentences, notes } = extractSlots(prompt, { connections });
  const byPreset = (preset) => presetConnection(connections, preset);
  if (slots.review && !reviewFormUrl) notes.push('Set the review form page before activating.');
  const mapping = autoMapFields(form.fields);
  const definition = buildDefinition(slots, {
    name: form.title ? `${form.title}: triage` : 'Claim triage',
    mapping,
    reviewFormUrl: reviewFormUrl || null,
    connections: { review: byPreset('slack'), email: byPreset('email'), records: byPreset('salesforce') },
  });
  const unhandled = sentences.filter((s) => !s.matched.length && !s.unsupported.length).map((s) => s.text);
  unhandled.forEach((text) => notes.push(`Not handled by this template: "${text}"`));
  return {
    definition,
    generatedBy: {
      type: 'template', id: TEMPLATE.id, version: TEMPLATE.version, label: TEMPLATE.label,
    },
    sentences,
    notes,
  };
}
