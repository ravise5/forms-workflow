/*
 * Acme Fraud Check: deterministic stand-in for the insurer's own claims systems, exposed as MCP
 * tools (see mcp.js). No AI.
 *   check_claim_fraud  fraud risk for a claim
 *   get_claim_history  earlier claims on a policy
 *   get_policy         policy status, deductible and vehicle (mock policy table)
 */
import { readFileSync } from 'node:fs';

export const SERVER = { name: 'acme-fraud-check', title: 'Acme Fraud Check', version: '2.0.0' };

const POLICIES = JSON.parse(readFileSync(new URL('../../demo/data/policies.json', import.meta.url), 'utf8'));
const WATCHLIST = new Set(['P-66666']);
const DAY_MS = 24 * 3600 * 1000;

const HISTORY = {
  'P-88231': [],
  'P-10442': [{
    date: '2025-03-14', type: 'glass', amount: 380, status: 'paid',
  }],
  'P-66666': [
    {
      date: '2026-02-02', type: 'collision', amount: 7400, status: 'paid',
    },
    {
      date: '2026-08-19', type: 'theft', amount: 12800, status: 'under investigation',
    },
  ],
  'P-30017': [],
};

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

const normalize = (policyNumber) => String(policyNumber ?? '').trim().toUpperCase();

export function getPolicy({ policyNumber }) {
  const row = POLICIES.rows.find((r) => r.policyNumber === normalize(policyNumber));
  return row ? { found: true, ...row } : { found: false, policyNumber: normalize(policyNumber), status: 'not_found' };
}

export function getClaimHistory({ policyNumber }, { now = Date.now() } = {}) {
  const claims = HISTORY[normalize(policyNumber)] || [];
  const recent = claims.filter((c) => now - Date.parse(c.date) < 365 * DAY_MS);
  return { policyNumber: normalize(policyNumber), claims, claimsLast12Months: recent.length };
}

/**
 * @param {Object} claim - {policyNumber, incidentDate (YYYY-MM-DD), amount, photoCount, description}
 * @returns {{decision, confidence, riskScore, findings, nextAction, summary}}
 */
export function checkClaimFraud(claim, { now = Date.now() } = {}) {
  if (!claim?.policyNumber) throw new Error('policyNumber is required');
  const amount = Number(claim.amount ?? 0);
  const findings = [];
  let riskScore = 12;
  if (WATCHLIST.has(normalize(claim.policyNumber))) {
    riskScore += 60;
    findings.push('Policy is on the special investigations watchlist.');
  }
  if (claim.photoCount !== undefined && Number(claim.photoCount) === 0) {
    riskScore += 25;
    findings.push('No photos of the damage were provided.');
  }
  if (amount > 10000) {
    riskScore += 20;
    findings.push(`Claimed amount ($${amount}) is unusually high.`);
  }
  const incident = Date.parse(claim.incidentDate);
  if (Number.isNaN(incident) || incident > now + DAY_MS) {
    riskScore += 30;
    findings.push('Incident date is missing or in the future.');
  } else if (now - incident > 90 * DAY_MS) {
    riskScore += 15;
    findings.push('Claim was reported more than 90 days after the incident.');
  }
  const recent = getClaimHistory(claim, { now }).claimsLast12Months;
  if (recent >= 2) {
    riskScore += 20;
    findings.push(`${recent} claims in the last 12 months.`);
  }
  const outcome = OUTCOMES.find((o) => riskScore < o.below);
  return {
    decision: outcome.decision,
    confidence: outcome.confidence,
    riskScore,
    findings,
    nextAction: outcome.nextAction,
    summary: findings.length
      ? findings.join(' ')
      : 'No prior claims in 12 months; incident details consistent with the report.',
  };
}
