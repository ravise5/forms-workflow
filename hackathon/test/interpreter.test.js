import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { server as acme } from '../agents/acme-fraud-check/mcp.js';
import { AgentError, createAgentRunner } from '../packages/workflow-runtime/src/agent.js';
import { resumeRun, startRun } from '../packages/workflow-runtime/src/interpreter.js';
import { createAssessor, estimateDamageByRules, RULE_TASKS } from '../packages/workflow-runtime/src/steps.js';
import { createLlm } from '../packages/workflow-runtime/src/llm.js';
import { createScriptedLlm } from '../scripts/scripted-llm.js';
import { RULE_ASSESS_TASKS } from '../packages/workflow-runtime/src/definition.js';

const definition = JSON.parse(readFileSync(new URL('../workflows/claims-triage.json', import.meta.url), 'utf8'));
const POLICIES = {
  'P-88231': {
    found: true, status: 'active', deductible: 500, vehicle: '2022 Honda Civic',
  },
  'P-10442': {
    found: true, status: 'active', deductible: 250, vehicle: '2019 Toyota RAV4',
  },
  'P-66666': {
    found: true, status: 'active', deductible: 1000, vehicle: '2021 Tesla Model 3',
  },
};

/** MCP tools of the Acme Fraud Check mock, called in-process. */
async function acmeTool(name, args) {
  const reply = await acme.handleRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  return { isError: reply.result.isError, result: reply.result.structuredContent ?? reply.result.content[0].text, durationMs: 3 };
}

function fakeDeps({ llm = createScriptedLlm(), assess } = {}) {
  const calls = {
    patches: [], notifications: [], records: [], links: [], tools: [],
  };
  return {
    calls,
    deps: {
      updateSubmission: async (id, patch) => { calls.patches.push({ id, ...patch }); },
      createResumeLink: async (body) => {
        calls.links.push(body);
        return { url: `${body.formUrl}?resume=tok`, expiresAt: 'later' };
      },
      // REST actions (the Slack, Email and Salesforce presets): messages and records
      callAction: async (id, action, input, { stepId } = {}) => {
        (action.startsWith('create_') ? calls.records : calls.notifications).push({
          id, action, stepId, ...input,
        });
        return {
          ok: true,
          status: 200,
          output: { id: 'rec_1', httpStatus: 200 },
          request: { method: 'POST', url: `https://${id}.test/${action}`, headers: {} },
          response: { status: 200, body: { id: 'rec_1' } },
          durationMs: 1,
        };
      },
      listTools: async (connection) => {
        assert.equal(connection, 'acme-fraud-check');
        return acme.tools;
      },
      callTool: async (connection, tool, args, { stepId } = {}) => {
        calls.tools.push({
          connection, tool, args, stepId,
        });
        return acmeTool(tool, args);
      },
      runAgent: createAgentRunner({ llm }),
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

const resumed = (data) => ({ type: 'com.adobe.forms.submission.resumed', data: { submissionId: 'sub_2', data } });

const MAYA = {
  fullName: 'Maya', email: 'maya@example.com', policyNumber: 'P-88231', incidentDate: new Date().toISOString().slice(0, 10), description: 'The rear bumper is dented and the tail light is cracked', photos: [{ name: 'a.svg', url: 'https://gw.test/a' }],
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
  // the agent step called the Acme MCP tools it may use, with the estimate as the amount
  assert.deepEqual(calls.tools.map((c) => [c.connection, c.tool, c.stepId]), [
    ['acme-fraud-check', 'check_claim_fraud', 'acme_fraud_check'], ['acme-fraud-check', 'get_claim_history', 'acme_fraud_check'],
  ]);
  assert.equal(calls.tools[0].args.amount, 3400);
  assert.equal(calls.tools[0].args.photoCount, 1);
  const fraud = run.steps.find((s) => s.stepId === 'acme_fraud_check');
  assert.deepEqual([fraud.status, fraud.output.decision, fraud.output.confidence, fraud.output.nextAction], ['ok', 'low_risk', 0.91, 'continue']);
  assert.equal(fraud.source.label, 'AI: scripted-test-llm via scripted.test');
  assert.deepEqual(fraud.toolCalls.map((c) => [c.tool, c.status, typeof c.durationMs]), [['check_claim_fraud', 'ok', 'number'], ['get_claim_history', 'ok', 'number']]);
  assert.equal(fraud.llm.turns, 2);
  assert.deepEqual(fraud.input.tools, [{ connection: 'acme-fraud-check', mode: 'selected', names: ['check_claim_fraud', 'get_claim_history'] }]);
  assert.deepEqual(calls.patches.map((p) => p.status), ['PROCESSING', 'IN_REVIEW']);
  assert.equal(calls.links[0].prefill.assessmentSource, 'Rule-based estimator (no AI)');
  assert.equal(calls.links[0].prefill.reviewReasons, 'estimate $3,400 is $2,000 or more');
  assert.match(calls.links[0].prefill.fraudSummary, /^low_risk \(confidence 0.91\)/);
  assert.match(calls.notifications[0].text, /^\*Claim #1042 needs review\*: \$3,400, low risk/);
  assert.equal(run.steps.find((s) => s.stepId === 'damage').source.type, 'rules');

  const stored = JSON.parse(JSON.stringify(run));
  await resumeRun({
    run: stored, event: resumed({ decision: 'approve', approvedAmount: 3150 }), deps, definition,
  });
  assert.equal(stored.status, 'succeeded');
  assert.deepEqual(calls.patches.slice(2).map((p) => [p.id, p.status]), [['sub_2', 'COMPLETED'], ['sub_1', 'COMPLETED']]);
  assert.equal(calls.patches[3].publicMessage, "Approved: $3,150 repair estimate. We'll pay $2,650 after your $500 deductible.");
  // the trace says which way each branch went, and what each step got and produced
  const trace = (id) => stored.steps.filter((s) => s.stepId === id);
  const [route] = trace('route');
  assert.equal(route.branch, 'else');
  assert.deepEqual(route.input.checks.map((c) => [c.actual, c.ok]), [[3400, false], ['continue', true], ['active', true]]);
  assert.deepEqual(route.output, { result: false, reasons: ['estimate $3,400 is $2,000 or more'] });
  assert.equal(trace('damage')[0].output.estimate, 3400);
  const [sent, decided] = trace('review');
  assert.equal(sent.status, 'waiting');
  assert.equal(sent.output.link, 'http://localhost:3001/hackathon/demo/review.html?resume=••••', 'resume tokens stay out of the trace');
  assert.ok(!JSON.stringify(stored.steps).includes('resume=tok'));
  assert.deepEqual([decided.branch, decided.input.decision, typeof decided.waitedMs], ['on.approve', 'approve', 'number']);
  assert.ok(stored.steps.every((s) => s.status === 'waiting' || s.finishedAt));
  // the Salesforce case after the review step runs as part of the continuation
  assert.equal(calls.records[0].fields.Outcome__c, 'approve');
  assert.equal(calls.records[0].fields.Fraud_Risk__c, 'low_risk');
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

test('an agent step that says needs_human hands the run to the review, skipping the decision', async () => {
  const { deps, calls } = fakeDeps();
  const run = { id: 'run_4', number: 1044, steps: [] };
  await startRun({
    definition, event: event({ ...MAYA, policyNumber: 'P-66666', description: 'windshield chip' }), run, deps,
  });
  assert.equal(run.status, 'waiting');
  const fraud = run.steps.find((s) => s.stepId === 'acme_fraud_check');
  assert.equal(fraud.status, 'escalated');
  assert.deepEqual([fraud.escalation.to, fraud.escalation.cause], ['review', 'needs_human']);
  assert.ok(!run.steps.some((s) => s.stepId === 'route'), 'the auto-approve decision is skipped');
  assert.match(calls.links[0].prefill.reviewReasons, /watchlist/);
  assert.match(calls.notifications[0].text, /Why: Policy is on the special investigations watchlist/);
  await resumeRun({
    run, event: resumed({ decision: 'reject', adjusterNotes: 'Referred to investigations.' }), deps, definition,
  });
  assert.equal(run.status, 'succeeded');
  assert.equal(calls.records[0].fields.Outcome__c, 'reject', 'the steps after the decision still run');
});

test('only the review an agent handed the run to gets its reason', async () => {
  const twoReviews = {
    schema: 'forms-workflow/v1',
    name: 'Two reviews',
    inputs: { policyNumber: { field: 'policyNumber' } },
    steps: [
      {
        id: 'check', type: 'agent', name: 'Check', instructions: 'Check the claim.', input: { policyNumber: '{{ input.policyNumber }}' }, tools: [{ connection: 'acme-fraud-check', mode: 'selected', names: ['check_claim_fraud'] }],
      },
      ...['first', 'second'].map((id) => ({
        id,
        type: 'human_review',
        name: id,
        form: 'https://site.test/review',
        prefill: { why: "{{ escalation.reason | default: 'routine' }}" },
        notify: { connection: 'slack', action: 'post_message', input: { text: 'Review <{{ link.url }}|Open>' } },
        on: { approve: [] },
      })),
    ],
  };
  const { deps, calls } = fakeDeps();
  const run = { id: 'run_8', number: 1, steps: [] };
  await startRun({
    definition: twoReviews, event: event({ policyNumber: 'P-66666' }), run, deps,
  });
  assert.match(calls.links[0].prefill.why, /watchlist/);
  await resumeRun({
    run, event: resumed({ decision: 'approve' }), deps, definition: twoReviews,
  });
  assert.equal(calls.links[1].prefill.why, 'routine');
  assert.ok(!run.steps.find((x) => x.stepId === 'second' && x.status === 'waiting').input.escalation);
});

test('call_action steps call a REST action deterministically, and follow onError when it fails', async () => {
  const withPolicyAdmin = structuredClone(definition);
  const index = withPolicyAdmin.steps.findIndex((x) => x.id === 'policy');
  withPolicyAdmin.steps[index] = {
    id: 'policy', type: 'call_action', name: 'Policy lookup in Acme Policy Admin', connection: 'acme-policy-admin', action: 'get_policy', input: { policyNumber: '{{ input.policyNumber }}' }, onError: 'continue',
  };
  const { deps, calls } = fakeDeps();
  calls.actions = [];
  const answers = { 'P-10442': { status: 200, body: POLICIES['P-10442'] }, 'P-0': { status: 503 } };
  const presets = deps.callAction;
  deps.callAction = async (connection, action, input, { stepId }) => {
    // emails, review requests and the case: the presets' fake
    if (action !== 'get_policy') return presets(connection, action, input, { stepId });
    calls.actions.push({
      connection, action, input, stepId,
    });
    const answer = answers[input.policyNumber];
    const request = {
      method: 'GET', url: `https://pa.test/v1/policies/${input.policyNumber}`, headers: { 'x-api-key': '••••' },
    };
    return answer.status === 200
      ? {
        ok: true, status: 200, output: { httpStatus: 200, ...answer.body }, request, response: { status: 200 }, durationMs: 4, attempts: 1,
      }
      : {
        ok: false, status: answer.status, output: null, error: `HTTP ${answer.status}`, request, response: { status: answer.status }, durationMs: 4, attempts: 3,
      };
  };
  const run = { id: 'run_9', number: 1, steps: [] };
  await startRun({
    definition: withPolicyAdmin, event: event({ ...MAYA, policyNumber: 'P-10442', description: 'windshield chip' }), run, deps,
  });
  assert.equal(run.status, 'succeeded', 'the policy from the REST API lets the small claim through');
  const entry = run.steps.find((x) => x.stepId === 'policy');
  assert.deepEqual([entry.status, entry.detail, entry.http.status, entry.http.headers['x-api-key']], ['ok', 'GET /v1/policies/P-10442 → 200', 200, '••••']);
  assert.deepEqual(calls.actions[0], {
    connection: 'acme-policy-admin', action: 'get_policy', input: { policyNumber: 'P-10442' }, stepId: 'policy',
  });

  const down = { id: 'run_10', number: 2, steps: [] };
  await startRun({
    definition: withPolicyAdmin, event: event({ ...MAYA, policyNumber: 'P-0', description: 'windshield chip' }), run: down, deps,
  });
  const failed = down.steps.find((x) => x.stepId === 'policy');
  assert.deepEqual([failed.status, failed.error.reason, failed.http.attempts], ['error', 'HTTP 503', 3]);
  assert.equal(down.status, 'waiting', 'onError continue: the decision sees no policy and asks a person');

  withPolicyAdmin.steps[index].onError = 'human_review';
  const handed = { id: 'run_11', number: 3, steps: [] };
  await startRun({
    definition: withPolicyAdmin, event: event({ ...MAYA, policyNumber: 'P-0', description: 'windshield chip' }), run: handed, deps,
  });
  assert.deepEqual(handed.steps.find((x) => x.stepId === 'policy').escalation, {
    from: 'policy', fromName: 'Policy lookup in Acme Policy Admin', to: 'review', cause: 'error', reason: 'Policy lookup in Acme Policy Admin failed: HTTP 503',
  });

  delete withPolicyAdmin.steps[index].onError;
  const stopped = { id: 'run_12', number: 4, steps: [] };
  await startRun({
    definition: withPolicyAdmin, event: event({ ...MAYA, policyNumber: 'P-0', description: 'windshield chip' }), run: stopped, deps,
  });
  assert.deepEqual([stopped.status, stopped.error], ['failed', 'Policy lookup in Acme Policy Admin failed: HTTP 503'], 'onError defaults to fail');
});

test('without an LLM, agent steps hand the run to a person and say why', async () => {
  const { deps, calls } = fakeDeps({ llm: null });
  const run = { id: 'run_5', number: 1045, steps: [] };
  await startRun({
    definition, event: event({ ...MAYA, policyNumber: 'P-10442', description: 'windshield chip' }), run, deps,
  });
  assert.equal(run.status, 'waiting', 'a small claim that would be auto-approved goes to a person');
  const fraud = run.steps.find((s) => s.stepId === 'acme_fraud_check');
  assert.deepEqual([fraud.status, fraud.error.reason, fraud.source.label], ['escalated', 'no LLM', 'No LLM configured']);
  assert.equal(calls.tools.length, 0);
  assert.equal(calls.links[0].prefill.reviewReasons, "Acme Fraud Check couldn't run: no LLM is configured");
  assert.match(calls.links[0].prefill.fraudSummary, /^not checked \(confidence -\): Acme Fraud Check couldn't run/);
});

test('onError fail and continue', async () => {
  const failing = structuredClone(definition);
  failing.steps.find((s) => s.id === 'acme_fraud_check').onError = 'fail';
  const { deps } = fakeDeps();
  deps.runAgent = async () => { throw new AgentError('LLM request failed: HTTP 500', { reason: 'HTTP 500' }); };
  const run = { id: 'run_3', number: 1, steps: [] };
  await startRun({
    definition: failing, event: event(MAYA), run, deps,
  });
  assert.equal(run.status, 'failed');
  assert.equal(run.error, "Acme Fraud Check couldn't run: HTTP 500: LLM request failed: HTTP 500");
  assert.deepEqual([run.steps.at(-1).status, run.steps.at(-1).error.reason], ['failed', 'HTTP 500']);

  failing.steps.find((s) => s.id === 'acme_fraud_check').onError = 'continue';
  const next = { id: 'run_6', number: 2, steps: [] };
  await startRun({
    definition: failing, event: event({ ...MAYA, policyNumber: 'P-10442', description: 'windshield chip' }), run: next, deps,
  });
  assert.equal(next.steps.find((s) => s.stepId === 'acme_fraud_check').status, 'error');
  assert.equal(next.steps.find((s) => s.stepId === 'route').branch, 'else', 'a check that didn\'t run doesn\'t count as low risk');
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

function failingLlm(status = 400) {
  const calls = [];
  return {
    calls,
    llm: createLlm({
      LLM_BASE_URL: 'https://llm.test/v1', LLM_API_KEY: 'k', LLM_MODEL: 'model-x', LLM_API: 'anthropic-messages',
    }, {
      fetchImpl: async (url, init) => {
        calls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ error: { message: 'model not available' } }), { status });
      },
    }),
  };
}

test('a failed LLM call falls back to the rule-based logic and says so', async () => {
  const { llm } = failingLlm(400);
  const logged = [];
  const assess = createAssessor({ llm, log: (message) => logged.push(message) });
  const result = await assess({ task: 'estimate_vehicle_damage', input: { description: 'dented bumper' }, mode: 'auto' });
  assert.equal(result.output.estimate, 2200);
  assert.equal(result.source.type, 'rules');
  assert.equal(result.source.label, 'LLM failed (HTTP 400) → Rule-based estimator (no AI)');
  assert.deepEqual(
    { ...result.source.fallback, message: undefined },
    {
      from: 'llm', model: 'model-x', host: 'llm.test', reason: 'HTTP 400', message: undefined,
    },
  );
  assert.match(result.source.fallback.message, /model not available/);
  assert.match(logged[0], /LLM failed \(HTTP 400\), used the rule-based logic/);

  // "AI only" and tasks without rules don't fall back
  await assert.rejects(assess({ task: 'estimate_vehicle_damage', input: {}, mode: 'llm' }), /HTTP 400/);
  await assert.rejects(assess({ task: 'summarize_letter', input: {}, mode: 'auto' }), /HTTP 400/);

  // an answer that doesn't fit the task is a failure too
  const wrong = createLlm({ LLM_BASE_URL: 'https://llm.test/v1', LLM_API_KEY: 'k', LLM_MODEL: 'model-x' }, {
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"price": "a lot"}' } }] })),
  });
  const fallback = await createAssessor({ llm: wrong })({ task: 'estimate_vehicle_damage', input: { description: 'door' } });
  assert.equal(fallback.source.label, 'LLM failed (invalid output) → Rule-based estimator (no AI)');
  assert.deepEqual(Object.keys(RULE_TASKS), RULE_ASSESS_TASKS, 'the app is told which tasks have rules');
});

test('a run whose LLM call fails still reaches the reviewer, with the fallback on the trace and the review form', async () => {
  const { llm } = failingLlm(503);
  const { deps, calls } = fakeDeps({ assess: createAssessor({ llm }) });
  const run = { id: 'run_9', number: 1050, steps: [] };
  await startRun({
    definition, event: event(MAYA), run, deps,
  });
  assert.equal(run.status, 'waiting');
  const damage = run.steps.find((s) => s.stepId === 'damage');
  assert.equal(damage.status, 'ok');
  assert.equal(damage.source.label, 'LLM failed (HTTP 503) → Rule-based estimator (no AI)');
  assert.equal(calls.links[0].prefill.assessmentSource, 'LLM failed (HTTP 503) → Rule-based estimator (no AI)');
  assert.equal(calls.links[0].prefill.assessmentEstimate, 3400);
});

test('runs that started with the old app connection steps send through the REST presets', async () => {
  const legacy = {
    schema: 'forms-workflow/v1',
    name: 'Old',
    inputs: { email: { field: 'email' } },
    steps: [
      {
        id: 'mail', type: 'notify', connection: 'email', to: '{{ input.email }}', subject: 'Received', text: 'Thanks',
      },
      {
        id: 'case', type: 'create_record', connection: 'salesforce', object: 'Case', fields: { Subject: 'Claim {{ run.number }}' },
      },
      {
        id: 'review', type: 'human_review', form: 'https://site.test/review', notify: { connection: 'slack', text: 'Please review' }, on: { approve: [] },
      },
    ],
  };
  const { deps, calls } = fakeDeps();
  const run = { id: 'run_old', number: 7, steps: [] };
  await startRun({
    definition: legacy, event: event({ email: 'maya@example.com' }), run, deps,
  });
  assert.equal(run.status, 'waiting');
  assert.deepEqual(calls.notifications.map((n) => [n.id, n.action, n.to || null, n.text]), [
    ['email', 'send_email', 'maya@example.com', 'Thanks'],
    ['slack', 'post_message', null, 'Please review\n<https://site.test/review?resume=tok|Open>'],
  ]);
  assert.deepEqual([calls.records[0].action, calls.records[0].object, calls.records[0].fields], ['create_record', 'Case', { Subject: 'Claim 7' }]);
  assert.deepEqual(run.steps.map((s) => [s.stepId, s.type]), [['mail', 'call_action'], ['case', 'call_action'], ['review', 'human_review']]);
});
