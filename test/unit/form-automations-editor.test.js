/* eslint-env mocha */
import assert from 'assert';
import { readFileSync } from 'fs';
import { assessLabel, layout, runOverlay } from '../../tools/form-automations/views/diagram.js';
import {
  allSteps, canMove, countSteps, createStep, insertStep, locate, moveStep, parseValue, removeStep,
  setPath, updateStep,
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
      const step = createStep('notify', definition, { connections: [{ id: 'mail', type: 'email' }] });
      const next = insertStep(definition, { owner: 'route', key: 'else' }, 0, step);
      assert.deepEqual(ids(locate(next, 'route').step.else), ['notify']);
      assert.equal(step.connection, 'mail');
      assert.equal(step.to, '{{ input.email }}');
    });

    it('should give new steps unique ids and working defaults', () => {
      const definition = claims();
      const decision = createStep('decision', definition, { before: 'route' });
      assert.equal(decision.id, 'decision');
      assert.deepEqual(decision.when.all[0], { path: 'steps.damage.output.estimate', op: 'lt', value: 1000 });
      const status = createStep('update_status', insertStep(definition, { owner: null, key: 'steps' }, 0, createStep('update_status', definition)));
      assert.equal(status.id, 'update_status_2');
      const agent = createStep('agent', definition, { agents: [{ id: 'agt_1', name: 'Acme Fraud Check', tool: 'check_claim_fraud' }] });
      assert.deepEqual([agent.id, agent.agent, agent.task], ['acme_fraud_check_2', 'agt_1', 'check_claim_fraud']);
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

    it('should show a failed step', () => {
      const { states } = runOverlay(claims(), { status: 'failed', steps: [entry('start', 'ok'), entry('damage', 'failed')] });
      assert.equal(states.damage.state, 'failed');
      assert.equal(states.policy.state, 'pending');
    });
  });
});
