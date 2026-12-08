import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { resumeRun, startRun } from '../engine/interpreter.js';
import { createAssessor, estimateDamageByRules } from '../engine/steps.js';
import { createLlm } from '../lib/llm.js';

const definition = JSON.parse(readFileSync(new URL('../workflows/claims-triage.json', import.meta.url), 'utf8'));
const POLICIES = {
  'P-88231': {
    found: true, status: 'active', deductible: 500, vehicle: '2022 Honda Civic',
  },
  'P-10442': {
    found: true, status: 'active', deductible: 250, vehicle: '2019 Toyota RAV4',
  },
};

function fakeDeps({
  fraud = {
    decision: 'low_risk', confidence: 0.91, summary: 'ok', nextAction: 'continue',
  }, assess,
} = {}) {
  const calls = {
    patches: [], notifications: [], records: [], links: [],
  };
  return {
    calls,
    deps: {
      updateSubmission: async (id, patch) => { calls.patches.push({ id, ...patch }); },
      createResumeLink: async (body) => {
        calls.links.push(body);
        return { url: `${body.formUrl}?resume=tok`, expiresAt: 'later' };
      },
      invokeAgent: async (agentId, request) => {
        calls.agentRequest = request;
        return fraud;
      },
      connectionAction: async (id, action, payload) => {
        (action === 'create_record' ? calls.records : calls.notifications).push({ id, action, ...payload });
        return { ok: true, id: 'rec_1' };
      },
      assess: assess || createAssessor({ llm: null }),
      lookup: async (table, key) => ({ output: POLICIES[key] || { found: false, status: 'not_found' }, source: { type: 'table', label: 'test table' } }),
    },
  };
}

const event = (data, extra = {}) => ({
  type: 'com.adobe.forms.submission.created',
  data: {
    submissionId: 'sub_1', form: { id: 'forms/claim' }, attachments: [], data, ...extra,
  },
});

const MAYA = {
  fullName: 'Maya', email: 'maya@example.com', policyNumber: 'P-88231', incidentDate: '2026-12-05', description: 'The rear bumper is dented and the tail light is cracked', photos: [{ name: 'a.svg', url: 'https://gw.test/a' }],
};

test('a large claim waits for a reviewer and finishes after the review', async () => {
  const { deps, calls } = fakeDeps();
  const run = {
    id: 'run_1', number: 1042, steps: [],
  };
  await startRun({
    definition, event: event(MAYA), run, deps,
  });
  assert.equal(run.status, 'waiting');
  assert.equal(calls.agentRequest.submission.data.amount, 3400);
  assert.deepEqual(calls.agentRequest.submission.attachments, [{ name: 'a.svg', url: 'https://gw.test/a' }]);
  assert.deepEqual(calls.patches.map((p) => p.status), ['PROCESSING', 'IN_REVIEW']);
  assert.equal(calls.links[0].prefill.assessmentSource, 'Rule-based estimator (no AI)');
  assert.equal(calls.links[0].prefill.reviewReasons, 'estimate $3,400 is $2,000 or more');
  assert.match(calls.notifications[0].text, /^\*Claim #1042 needs review\*: \$3,400, low risk/);
  assert.equal(run.steps.find((s) => s.stepId === 'damage').source.type, 'rules');

  const stored = JSON.parse(JSON.stringify(run));
  await resumeRun({
    run: stored,
    event: { type: 'com.adobe.forms.submission.resumed', data: { submissionId: 'sub_2', data: { decision: 'approve', approvedAmount: 3150 } } },
    deps,
  });
  assert.equal(stored.status, 'succeeded');
  assert.deepEqual(calls.patches.slice(2).map((p) => [p.id, p.status]), [['sub_2', 'COMPLETED'], ['sub_1', 'COMPLETED']]);
  // the trace says which way each branch went, and what each step got and produced
  const trace = (id) => stored.steps.filter((s) => s.stepId === id);
  const [route] = trace('route');
  assert.equal(route.branch, 'else');
  assert.deepEqual(route.input.checks.map((c) => [c.actual, c.ok]), [[3400, false], ['continue', true], ['active', true]]);
  assert.deepEqual(route.output, { result: false, reasons: ['estimate $3,400 is $2,000 or more'] });
  assert.equal(trace('damage')[0].output.estimate, 3400);
  assert.equal(trace('acme_fraud_check')[0].input.submission.data.amount, 3400);
  assert.deepEqual(trace('acme_fraud_check')[0].input.submission.attachments, ['a.svg']);
  const [sent, decided] = trace('review');
  assert.equal(sent.status, 'waiting');
  assert.equal(sent.output.link, 'http://localhost:3001/hackathon/demo/review.html?resume=••••', 'resume tokens stay out of the trace');
  assert.ok(!JSON.stringify(stored.steps).includes('resume=tok'));
  assert.deepEqual([decided.branch, decided.input.decision, typeof decided.waitedMs], ['on.approve', 'approve', 'number']);
  assert.ok(stored.steps.every((s) => s.status === 'waiting' || s.finishedAt));
  assert.equal(calls.patches[3].publicMessage, "Approved: $3,150 repair estimate. We'll pay $2,650 after your $500 deductible.");
  // the Salesforce case after the review step runs as part of the continuation
  assert.equal(calls.records[0].fields.Outcome__c, 'approve');
});

test('a small low-risk claim is approved without a review', async () => {
  const { deps, calls } = fakeDeps();
  const run = { id: 'run_2', number: 1043, steps: [] };
  await startRun({
    definition, event: event({ ...MAYA, policyNumber: 'P-10442', description: 'windshield chip' }), run, deps,
  });
  assert.equal(run.status, 'succeeded');
  assert.equal(calls.links.length, 0);
  assert.equal(calls.patches.at(-1).publicMessage, "Approved: we'll pay $200 after your $250 deductible.");
  assert.equal(calls.records[0].fields.Outcome__c, 'auto-approved');
});

test('a failing step fails the run', async () => {
  const { deps } = fakeDeps();
  deps.invokeAgent = async () => { throw new Error('agent down'); };
  const run = { id: 'run_3', number: 1, steps: [] };
  await startRun({
    definition, event: event(MAYA), run, deps,
  });
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'agent down');
  assert.equal(run.steps.at(-1).status, 'failed');
});

test('assess steps use the LLM when configured and say so', async () => {
  const llm = createLlm({
    LLM_BASE_URL: 'https://llm.test/v1', LLM_API_KEY: 'k', LLM_MODEL: 'model-x',
  }, {
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://llm.test/v1/chat/completions');
      assert.equal(init.headers.authorization, 'Bearer k');
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"estimate": 2800, "summary": "Bumper and light", "items": []}' } }] }));
    },
  });
  const result = await createAssessor({ llm })({ task: 'estimate_vehicle_damage', input: { description: 'x' } });
  assert.deepEqual(result.output, { estimate: 2800, summary: 'Bumper and light', items: [] });
  assert.equal(result.source.label, 'AI: model-x via llm.test, photos not sent');
  assert.equal(createLlm({}), null);
  await assert.rejects(createAssessor({ llm: null })({ task: 'summarize_letter', input: {} }), /no rule-based fallback/);
  assert.equal(estimateDamageByRules({ description: 'scratched door' }).estimate, 900);
});
