/* eslint-env mocha */
import assert from 'assert';
import { readFileSync } from 'fs';
import {
  assessLabel, layout, runOverlay, summarize, toolSummary,
} from '../../tools/form-automations/views/diagram.js';
import {
  allSteps, availablePaths, canMove, connectionsForService, countSteps, createStep,
  escalationTarget, insertStep, locate, moveStep, parseValue, placeholderSteps, removeStep, setPath,
  updateStep,
} from '../../tools/form-automations/views/workflow-edit.js';

const claims = () => JSON.parse(readFileSync(new URL('../../hackathon/workflows/claims-triage.json', import.meta.url), 'utf8'));
const ids = (list) => list.map((s) => s.id);

describe('Form Automations workflow editing', () => {
  describe('edit operations', () => {
    it('should move steps among siblings and return new definitions', () => {
      const before = claims();
      const after = moveStep(before, 'policy', -1);
      assert.deepEqual(ids(after.steps).slice(0, 3), ['start', 'policy', 'damage']);
      assert.deepEqual(ids(before.steps).slice(0, 3), ['start', 'damage', 'policy'], 'the input is unchanged');
    });

    it('should move a step out of a branch at either end of it', () => {
      const up = moveStep(claims(), 'approve_auto', -1);
      assert.deepEqual(ids(up.steps).slice(4, 6), ['approve_auto', 'route']);
      assert.deepEqual(ids(locate(up, 'route').step.then), ['email_auto']);
      const down = moveStep(claims(), 'email_auto', 1);
      assert.deepEqual(ids(down.steps).slice(4, 6), ['route', 'email_auto']);
    });

    it('should not move the first or last step of the main flow further', () => {
      assert.equal(moveStep(claims(), 'start', -1), null);
      assert.equal(canMove(claims(), 'start', -1), false);
      assert.equal(canMove(claims(), 'case', 1), false);
      assert.equal(canMove(claims(), 'review', -1), true);
    });

    it('should insert into a branch, creating it when it is missing', () => {
      const definition = claims();
      delete locate(definition, 'route').step.else;
      // "Send an email": a call_action on the Email preset's connector
      const step = createStep('send_email', definition, { connections: [{ id: 'mail', type: 'rest', preset: 'email' }] });
      const next = insertStep(definition, { owner: 'route', key: 'else' }, 0, step);
      assert.deepEqual(ids(locate(next, 'route').step.else), ['send_email']);
      assert.deepEqual([step.type, step.connection, step.action], ['call_action', 'mail', 'send_email']);
      assert.equal(step.input.to, '{{ input.email }}');
      assert.equal(createStep('create_case', definition).connection, 'salesforce', 'the preset id until one is connected');
    });

    it('should give new steps unique ids and working defaults', () => {
      const definition = claims();
      const decision = createStep('decision', definition, { before: 'route' });
      assert.equal(decision.id, 'decision');
      assert.deepEqual(decision.when.all[0], { path: 'steps.damage.output.estimate', op: 'lt', value: 1000 });
      const status = createStep('update_status', insertStep(definition, { owner: null, key: 'steps' }, 0, createStep('update_status', definition)));
      assert.equal(status.id, 'update_status_2');
    });

    it('should create agent steps that use an MCP connection and hand failures to a person', () => {
      const definition = claims();
      const agent = createStep('agent', definition, {
        connections: [{ id: 'slack', type: 'slack', name: 'Slack' }, { id: 'hubspot', type: 'mcp', name: 'HubSpot' }],
      });
      assert.equal(agent.id, 'hubspot');
      assert.deepEqual(agent.tools, [{ connection: 'hubspot', mode: 'all' }]);
      assert.equal(agent.onError, 'human_review');
      assert.ok(agent.instructions.includes('HubSpot'));
      assert.equal(agent.input.policyNumber, '{{ input.policyNumber }}');
      assert.ok(!('agent' in agent) && !('agentName' in agent), 'no registry fields');
      const bare = createStep('agent', definition, { connections: [] });
      assert.deepEqual([bare.id, bare.tools], ['agent', []]);
    });

    it('should create call_action steps for a REST connector action, inputs from the form', () => {
      const connections = [{
        id: 'pa',
        type: 'rest',
        name: 'Acme Policy Admin',
        actions: [{
          name: 'get_policy', method: 'GET', path: '/policies/{{policyNumber}}', params: [{ name: 'policyNumber', required: true }, { name: 'expand', required: false }], response: { fields: { status: 'status' } },
        }],
      }];
      const step = createStep('call_action', claims(), { connections });
      assert.deepEqual([step.id, step.connection, step.action, step.onError], ['get_policy', 'pa', 'get_policy', 'fail']);
      assert.deepEqual(step.input, { policyNumber: '{{ input.policyNumber }}', expand: '' });
      assert.equal(summarize(step, { connections }), 'GET /policies/{{policyNumber}}');
      const definition = insertStep(claims(), { owner: null, key: 'steps' }, 1, step);
      const paths = availablePaths(definition, 'route', connections).map((p) => p.path);
      assert.ok(paths.includes('steps.get_policy.output.httpStatus') && paths.includes('steps.get_policy.output.status'));
    });

    it('should list placeholder steps and the connections that could fill them', () => {
      const definition = claims();
      definition.steps.push({
        id: 'hubspot', type: 'agent', name: 'Add the customer to HubSpot', instructions: 'x', tools: [], needsConnection: { service: 'HubSpot' },
      });
      assert.deepEqual(placeholderSteps(definition).map((s) => s.id), ['hubspot']);
      const connections = [
        {
          id: 'hubspot', type: 'mcp', name: 'HubSpot', connected: true,
        },
        {
          id: 'hubspot-rest', type: 'rest', name: 'HubSpot REST', connected: false,
        },
        {
          id: 'slack', type: 'slack', name: 'Slack', connected: true,
        },
      ];
      assert.deepEqual(connectionsForService('HubSpot', connections).map((c) => c.id), ['hubspot'], 'connected MCP or REST only');
      assert.equal(summarize(definition.steps.at(-1)), 'Not connected: needs HubSpot');
      const model = layout(definition);
      assert.ok(model.nodes.find((n) => n.key === 'hubspot').h > model.nodes.find((n) => n.key === 'case').h, 'room for the connect links');
    });

    it('should find the review an agent step hands the run to', () => {
      const definition = claims();
      const fraud = locate(definition, 'acme_fraud_check').step;
      assert.equal(escalationTarget(definition, fraud).id, 'review');
      assert.equal(escalationTarget(definition, locate(definition, 'case').step), null, 'only reviews after the step');
      assert.equal(escalationTarget(definition, { ...fraud, escalateTo: 'nope' }), null);
    });

    it('should offer agent outputs, including declared fields, to later conditions', () => {
      const paths = availablePaths(claims(), 'route').map((p) => p.path);
      assert.ok(paths.includes('steps.acme_fraud_check.output.nextAction'));
      assert.ok(paths.includes('steps.acme_fraud_check.output.fields.riskScore'));
    });

    it('should remove a step with everything inside it', () => {
      const next = removeStep(claims(), 'route');
      assert.equal(countSteps(locate(claims(), 'route').step), 10);
      assert.equal(allSteps(next).length, allSteps(claims()).length - 10);
      assert.equal(locate(next, 'review'), null);
    });

    it('should update nested settings by path', () => {
      const next = updateStep(claims(), 'review', (s) => {
        setPath(s, 'notify.connection', 'email');
        setPath(s, 'labels.then', 'Fast track');
      });
      assert.equal(locate(next, 'review').step.notify.connection, 'email');
      assert.equal(locate(next, 'review').step.labels.then, 'Fast track');
    });

    it('should read typed condition values', () => {
      assert.strictEqual(parseValue('1,500'), 1500);
      assert.strictEqual(parseValue('true'), true);
      assert.strictEqual(parseValue('continue'), 'continue');
      assert.deepEqual(parseValue('a, b', 'in'), ['a', 'b']);
    });
  });

  describe('diagram layout', () => {
    it('should place every step between a trigger and an end, with labeled branches', () => {
      const model = layout(claims());
      assert.equal(model.nodes.length, allSteps(claims()).length + 2);
      assert.deepEqual(model.labels.filter((l) => l.owner === 'route').map((l) => l.text), ['Auto-approve', 'Needs adjuster']);
      assert.deepEqual(model.labels.filter((l) => l.owner === 'review').map((l) => l.text), ['Approve', 'Reject', 'Request more info']);
      const route = model.nodes.find((n) => n.key === 'route');
      const review = model.nodes.find((n) => n.key === 'review');
      assert.ok(review.y > route.y && review.x > route.x, 'the review hangs off the decision');
      assert.ok(model.edges.every((e) => e.d.startsWith('M')));
    });

    it('should make agent nodes taller for their tools', () => {
      const model = layout(claims());
      const agent = model.nodes.find((n) => n.key === 'acme_fraud_check');
      const policy = model.nodes.find((n) => n.key === 'policy');
      assert.ok(agent.h > policy.h);
      assert.ok(model.nodes.find((n) => n.key === 'route').y >= agent.y + agent.h);
      assert.deepEqual(
        toolSummary(agent.step, [{ id: 'acme-fraud-check', name: 'Acme Fraud Check' }]),
        [{
          id: 'acme-fraud-check', name: 'Acme Fraud Check', tools: 'check_claim_fraud, get_claim_history', short: '2 tools',
        }],
      );
    });

    it('should offer an insertion point in empty branches', () => {
      const definition = claims();
      locate(definition, 'route').step.then = [];
      const model = layout(definition);
      assert.ok(model.inserts.some((p) => p.list.owner === 'route' && p.list.key === 'then' && p.index === 0));
      assert.ok(model.edges.some((e) => e.kind === 'branch' && e.empty && e.key === 'then'));
    });
  });

  describe('assessment labels', () => {
    const llm = { configured: true, model: 'claude' };
    const damage = { task: 'estimate_vehicle_damage', mode: 'auto' };
    const letter = { task: 'summarize_letter', mode: 'auto' };

    it('should only promise a rules fallback for tasks that have rules', () => {
      assert.equal(assessLabel(damage, llm).text, 'AI: claude, rules if it fails');
      assert.equal(assessLabel(letter, llm).text, 'AI: claude');
      assert.equal(assessLabel({ ...damage, mode: 'llm' }, llm).text, 'AI only: claude');
    });

    it('should say rules (no AI) or that an LLM is needed when none is configured', () => {
      assert.deepEqual(assessLabel(damage, { configured: false }).text, 'rules (no AI)');
      assert.deepEqual(assessLabel(letter, null).kind, 'negative');
      assert.deepEqual(assessLabel({ ...letter, mode: 'rules' }, llm).text, 'no rule-based logic');
      assert.equal(assessLabel(letter, llm, ['summarize_letter']).text, 'AI: claude, rules if it fails');
    });
  });

  describe('run overlay', () => {
    const entry = (stepId, status, extra = {}) => ({
      stepId, status, name: stepId, ...extra,
    });

    it('should mark a waiting review and skip the branch not taken', () => {
      const { states } = runOverlay(claims(), {
        status: 'waiting',
        steps: [
          entry('start', 'ok'), entry('damage', 'ok'), entry('policy', 'ok'), entry('acme_fraud_check', 'ok'),
          entry('route', 'ok', { branch: 'else' }), entry('review', 'waiting'),
        ],
      });
      assert.equal(states.review.state, 'waiting');
      assert.equal(states.approve_auto.state, 'skipped');
      assert.equal(states.approve_review.state, 'pending');
      assert.equal(states.case.state, 'pending');
    });

    it('should follow the reviewer decision and infer branches for older runs', () => {
      const { states } = runOverlay(claims(), {
        status: 'succeeded',
        steps: [
          entry('start', 'ok'), entry('damage', 'ok'), entry('policy', 'ok'), entry('acme_fraud_check', 'ok'),
          entry('route', 'ok'), entry('review', 'waiting'),
          entry('review', 'ok', { name: 'Adjuster review: decision received' }),
          entry('approve_review', 'ok'), entry('email_approved', 'ok'), entry('case', 'ok'),
        ],
      });
      assert.equal(states.route.branch, 'else');
      assert.equal(states.review.branch, 'on.approve');
      assert.equal(states.review.state, 'done');
      assert.equal(states.reject_review.state, 'skipped');
      assert.equal(states.approve_auto.state, 'skipped');
    });

    it('should show an agent that handed the run to a person, and skip what it jumped over', () => {
      const escalation = {
        from: 'acme_fraud_check', fromName: 'Acme Fraud Check', to: 'review', cause: 'needs_human', reason: 'High risk',
      };
      const overlay = runOverlay(claims(), {
        status: 'waiting',
        steps: [
          entry('start', 'ok'), entry('damage', 'ok'), entry('policy', 'ok'),
          entry('acme_fraud_check', 'escalated', { escalation }), entry('review', 'waiting'),
        ],
      });
      const { states } = overlay;
      assert.equal(states.acme_fraud_check.state, 'escalated');
      assert.deepEqual([states.route.state, states.route.jumped], ['skipped', true]);
      assert.equal(states.approve_auto.state, 'skipped');
      assert.equal(states.review.state, 'waiting');
      assert.equal(states.case.state, 'pending');
      assert.deepEqual(overlay.escalations.map((e) => [e.from, e.to]), [['acme_fraud_check', 'review']]);
    });

    it('should skip the other branches around a review the agent jumped into', () => {
      const definition = {
        steps: [
          { id: 'a', type: 'agent' },
          {
            id: 'd', type: 'decision', then: [{ id: 'r', type: 'human_review', on: { approve: [{ id: 'ok', type: 'update_status' }] } }, { id: 'after_r', type: 'update_status' }], else: [{ id: 'e1', type: 'update_status' }],
          },
          { id: 'f', type: 'update_status' },
        ],
      };
      const { states } = runOverlay(definition, {
        status: 'succeeded',
        steps: [
          entry('a', 'escalated', { escalation: { from: 'a', to: 'r', cause: 'needs_human' } }),
          entry('r', 'waiting'), entry('r', 'ok', { branch: 'on.approve' }),
          entry('ok', 'ok'), entry('after_r', 'ok'), entry('f', 'ok'),
        ],
      });
      assert.deepEqual(
        ['a', 'd', 'r', 'ok', 'after_r', 'e1', 'f'].map((id) => states[id].state),
        ['escalated', 'skipped', 'done', 'done', 'done', 'skipped', 'done'],
      );
      assert.equal(states.e1.jumped, true);
    });

    it('should show an agent that failed but let the run continue', () => {
      const { states } = runOverlay(claims(), {
        status: 'succeeded',
        steps: [entry('start', 'ok'), entry('acme_fraud_check', 'error')],
      });
      assert.equal(states.acme_fraud_check.state, 'warning');
    });

    it('should show a failed step', () => {
      const { states } = runOverlay(claims(), { status: 'failed', steps: [entry('start', 'ok'), entry('damage', 'failed')] });
      assert.equal(states.damage.state, 'failed');
      assert.equal(states.policy.state, 'pending');
    });
  });
});
