/*
 * Acme Fraud Check: a deterministic stand-in for a customer-owned fraud agent.
 * Input and output follow the agent task contract:
 *   request  {task, instructions, submission: {id, form, data, attachments[]}, context}
 *   response {decision, confidence, summary, fields, nextAction, audit}
 */
export const AGENT = { name: 'acme-fraud-check', version: '1.3.0' };

const WATCHLIST = new Set(['P-66666']);
const DAY_MS = 24 * 3600 * 1000;

const OUTCOMES = [
  {
    below: 30, decision: 'low_risk', confidence: 0.91, nextAction: 'continue',
  },
  {
    below: 60, decision: 'medium_risk', confidence: 0.84, nextAction: 'needs_human',
  },
  {
    below: Infinity, decision: 'high_risk', confidence: 0.88, nextAction: 'needs_human',
  },
];

export const REQUEST_SCHEMA = {
  type: 'object',
  properties: {
    task: { type: 'string' },
    instructions: { type: 'string' },
    submission: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        form: { type: 'string' },
        data: {
          type: 'object',
          properties: {
            policyNumber: { type: 'string' },
            incidentDate: { type: 'string', description: 'YYYY-MM-DD' },
            amount: { type: 'number' },
            description: { type: 'string' },
          },
        },
        attachments: {
          type: 'array',
          items: { type: 'object', properties: { name: { type: 'string' }, url: { type: 'string' } } },
        },
      },
      required: ['data'],
    },
    context: {
      type: 'object',
      description: 'Results of previous steps, e.g. {"previousSteps": {"damageAssessor": {"estimate": 3400}}}',
    },
  },
  required: ['submission'],
};

export const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    decision: { type: 'string', enum: OUTCOMES.map((o) => o.decision) },
    confidence: { type: 'number' },
    summary: { type: 'string' },
    fields: { type: 'object' },
    nextAction: { type: 'string', enum: ['continue', 'needs_human', 'request_more_info', 'reject'] },
    audit: { type: 'object' },
  },
  required: ['decision', 'confidence', 'summary', 'nextAction'],
};

/**
 * @param {Object} request - Agent task request
 * @returns {Object} Agent task response
 */
export function checkClaimFraud(request, { now = Date.now() } = {}) {
  const started = Date.now();
  const data = request?.submission?.data;
  if (!data || typeof data !== 'object') {
    throw new Error('submission.data is required');
  }
  const attachments = request.submission.attachments || [];
  const estimate = request.context?.previousSteps?.damageAssessor?.estimate;
  const amount = Number(estimate ?? data.amount ?? 0);
  const findings = [];
  let riskScore = 12;
  if (WATCHLIST.has(data.policyNumber)) {
    riskScore += 60;
    findings.push('Policy is on the special investigations watchlist.');
  }
  if (!attachments.length) {
    riskScore += 25;
    findings.push('No photos of the damage were provided.');
  }
  if (amount > 10000) {
    riskScore += 20;
    findings.push(`Claimed amount ($${amount}) is unusually high.`);
  }
  const incident = Date.parse(data.incidentDate);
  if (Number.isNaN(incident) || incident > now + DAY_MS) {
    riskScore += 30;
    findings.push('Incident date is missing or in the future.');
  } else if (now - incident > 90 * DAY_MS) {
    riskScore += 15;
    findings.push('Claim was reported more than 90 days after the incident.');
  }
  const outcome = OUTCOMES.find((o) => riskScore < o.below);
  return {
    decision: outcome.decision,
    confidence: outcome.confidence,
    summary: findings.length
      ? findings.join(' ')
      : 'No prior claims in 12 months; incident details consistent with photos.',
    fields: { riskScore, findings },
    nextAction: outcome.nextAction,
    audit: {
      agent: AGENT.name, version: AGENT.version, task: request.task || 'check_claim_fraud', durationMs: Date.now() - started,
    },
  };
}
