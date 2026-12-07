/*
 * Deterministic stand-ins for the workflow's own steps. In a real engine the damage assessor is
 * a vision LLM call and the policy lookup a sheet/CRM query.
 */
const PARTS = [
  { pattern: /bumper/, label: 'rear bumper dent', cost: 2200 },
  { pattern: /tail ?light/, label: 'cracked tail light', cost: 1200 },
  { pattern: /windshield|windscreen/, label: 'windshield chip', cost: 450 },
  { pattern: /mirror/, label: 'broken side mirror', cost: 350 },
  { pattern: /door/, label: 'scratched door', cost: 900 },
];

const POLICIES = {
  'P-88231': {
    holder: 'Maya Lopez', status: 'active', deductible: 500, vehicle: '2022 Honda Civic',
  },
  'P-10442': {
    holder: 'Sam Lee', status: 'active', deductible: 250, vehicle: '2019 Toyota RAV4',
  },
  'P-66666': {
    holder: 'Alex Kim', status: 'active', deductible: 1000, vehicle: '2021 Tesla Model 3',
  },
  'P-30017': {
    holder: 'Jordan Diaz', status: 'lapsed', deductible: 500, vehicle: '2015 Ford Focus',
  },
};

export function formatUsd(amount) {
  return `$${Number(amount || 0).toLocaleString('en-US')}`;
}

export function assessDamage(data, attachments = []) {
  const text = String(data?.description || '').toLowerCase();
  const found = PARTS.filter(({ pattern }) => pattern.test(text));
  const items = (found.length ? found : [{ label: 'minor body damage', cost: 800 }])
    .map(({ label, cost }) => ({ damage: label, cost }));
  const estimate = items.reduce((sum, item) => sum + item.cost, 0);
  const parts = items.map(({ damage }) => damage).join(' + ');
  return {
    estimate,
    items,
    summary: `${parts[0].toUpperCase()}${parts.slice(1)}. Est. ${formatUsd(estimate)}.`,
    photosReviewed: attachments.length,
    confidence: 0.87,
    model: 'mock-vision-1',
  };
}

export function lookupPolicy(policyNumber) {
  const policy = POLICIES[String(policyNumber || '').trim().toUpperCase()];
  return policy
    ? { policyNumber, found: true, ...policy }
    : {
      policyNumber, found: false, status: 'not_found', deductible: 0,
    };
}
