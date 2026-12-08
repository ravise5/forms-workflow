import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  checkExpression, evaluateCondition, render,
} from '../lib/expressions.js';
import {
  checkRequirements, resolveAgentPlaceholders, validateDefinition, validateDefinitionDetailed,
} from '../workflow/definition.js';
import { generateFromTemplate } from '../gateway/generator/claim-triage.js';
import { DEMO_FORM, DEMO_PROMPT, STATIC_AGENT } from '../gateway/generator/demo.js';

const CONNECTIONS = [{ id: 'slack', type: 'slack' }, { id: 'email', type: 'email' }, { id: 'salesforce', type: 'salesforce' }];
const claims = () => JSON.parse(readFileSync(new URL('../workflows/claims-triage.json', import.meta.url), 'utf8'));

test('templates keep raw values for whole expressions and interpolate otherwise', () => {
  const vars = { steps: { damage: { output: { estimate: 3400 } } }, review: { data: {} }, run: { number: 7 } };
  assert.equal(render('{{ steps.damage.output.estimate }}', vars), 3400);
  assert.equal(render('Claim #{{ run.number }}: {{ steps.damage.output.estimate | usd }}', vars), 'Claim #7: $3,400');
  assert.equal(render('{{ review.data.approvedAmount | default: steps.damage.output.estimate | minus: 500 | atLeast: 0 | usd }}', vars), '$2,900');
  assert.equal(render("{{ a | join: '\\n' }}", { a: ['x', 'y'] }), 'x\ny');
  assert.deepEqual(checkExpression('process.env.SECRET'), ['"process.env.SECRET" must start with one of submission, input, steps, review, run']);
  assert.match(checkExpression('steps.x | eval')[0], /Unknown filter/);
});

test('expressions only reach own data properties, never the prototype chain', () => {
  const vars = { submission: { data: { a: 1 } }, steps: {} };
  assert.match(checkExpression('submission.constructor.constructor')[0], /Invalid path/);
  assert.match(checkExpression("'x' | __defineGetter__: submission")[0], /Unknown filter/);
  assert.match(checkExpression("'x' | constructor")[0], /Unknown filter/);
  assert.throws(() => render('{{ submission.__proto__ }}', vars), /Invalid path/);
  assert.equal(render('{{ submission.data.toString }}', vars), undefined);
  assert.deepEqual(render("{{ submission.list | map: 'constructor' }}", { submission: { list: [{}] } }), [undefined]);

  // the exploit from the review: install Function as a filter getter, then call it
  const definition = claims();
  definition.steps.splice(1, 0, {
    id: 'd',
    type: 'decision',
    when: {
      all: [
        { path: 'submission.x', op: 'eq', value: "{{ 'undefined' | __defineGetter__: submission.constructor.constructor }}" },
        { path: 'submission.x', op: 'eq', value: "{{ 'usd' | __defineGetter__: submission.__lookupGetter__ }}" },
      ],
    },
    then: [],
  });
  const errors = validateDefinition(definition);
  assert.ok(errors.filter((e) => /Unknown filter "__defineGetter__"|Invalid path/.test(e)).length >= 2, errors.join('\n'));
});

test('conditions explain why they failed', () => {
  const vars = { steps: { damage: { output: { estimate: 3400 } }, fraud: { output: { nextAction: 'continue' } } } };
  const condition = {
    all: [
      {
        path: 'steps.damage.output.estimate', op: 'lt', value: 2000, reason: 'estimate {{ steps.damage.output.estimate | usd }} is too high',
      },
      { path: 'steps.fraud.output.nextAction', op: 'eq', value: 'continue' },
    ],
  };
  const { result, reasons, checks } = evaluateCondition(condition, vars);
  assert.deepEqual({ result, reasons }, { result: false, reasons: ['estimate $3,400 is too high'] });
  assert.deepEqual(checks.map(({ actual, ok }) => ({ actual, ok })), [{ actual: 3400, ok: false }, { actual: 'continue', ok: true }]);
});

test('the rule-based template reproduces the committed claims workflow', () => {
  const { definition, generatedBy } = generateFromTemplate({
    prompt: DEMO_PROMPT, form: DEMO_FORM, agents: [STATIC_AGENT], connections: CONNECTIONS, reviewFormUrl: 'http://localhost:3001/hackathon/demo/review.html',
  });
  assert.deepEqual(definition, claims());
  assert.deepEqual(validateDefinition(definition), []);
  assert.equal(generatedBy.label, 'Rule-based template "Claim triage" (no AI)');
});

test('the template reports what it did and did not understand', () => {
  const { definition, sentences, notes } = generateFromTemplate({
    prompt: `${DEMO_PROMPT} Also send the customer a text message. Celebrate with cake.`,
    form: DEMO_FORM,
    agents: [],
    connections: CONNECTIONS,
    reviewFormUrl: 'https://site.test/review',
  });
  assert.ok(notes.some((n) => n.includes('Not handled by this template: "Celebrate with cake."')));
  assert.ok(notes.some((n) => /Text messages aren't supported/.test(n)));
  assert.ok(notes.some((n) => /or a call fails, it uses a rule-based estimator \(no AI\)/.test(n)));
  assert.deepEqual(sentences[1].matched, ['Agent: Acme Fraud Check (not registered yet)']);

  const requirements = checkRequirements(definition, { agents: [], connections: CONNECTIONS.map((c) => ({ ...c, connected: true })) });
  assert.deepEqual(requirements.filter((r) => !r.ok).map((r) => r.message), ['Agent "Acme Fraud Check" isn\'t registered']);
  const resolved = resolveAgentPlaceholders(definition, [{ id: 'agt_1', name: 'acme fraud check' }]);
  assert.equal(checkRequirements(resolved, { agents: [{ id: 'agt_1', name: 'Acme Fraud Check' }], connections: CONNECTIONS.map((c) => ({ ...c, connected: true })) })
    .every((r) => r.ok), true);
});

test('validation rejects unknown references and bad steps', () => {
  const definition = claims();
  definition.steps[0].status = 'DONE';
  definition.steps[1].input.description = '{{ input.nope }}';
  definition.steps.push({ id: 'start', type: 'teleport' });
  const errors = validateDefinition(definition);
  assert.ok(errors.some((e) => /status must be one of/.test(e)));
  assert.ok(errors.some((e) => /unknown input "nope"/.test(e)));
  assert.ok(errors.some((e) => /duplicate step id "start"/.test(e)));
  assert.ok(errors.some((e) => /unknown step type "teleport"/.test(e)));
});

function describeEdits() {
  const errorsFor = (definition) => validateDefinitionDetailed(definition);

  test('edits: moving a step after the steps that use its output is reported on those steps', () => {
    const definition = claims();
    const [damage] = definition.steps.splice(1, 1);
    definition.steps.splice(4, 0, damage); // after the decision that uses its estimate
    const errors = errorsFor(definition);
    const route = errors.filter((e) => e.stepId === 'route').map((e) => e.message);
    assert.ok(route.some((m) => /steps\[3\]\.when: uses step "damage" before it runs/.test(m)), route.join('\n'));
    assert.ok(errors.some((e) => e.stepId === 'acme_fraud_check' && /uses step "damage" before it runs/.test(e.message)));
    assert.ok(errors.some((e) => e.stepId === 'review' && /uses step "damage" before it runs/.test(e.message)));
    assert.ok(!errors.some((e) => e.stepId === 'damage'), 'the moved step itself is fine');
  });

  test('edits: each problem is reported once per step', () => {
    const definition = claims();
    definition.steps.splice(1, 1); // remove the assessment that several fields of a step use
    const errors = errorsFor(definition);
    const keys = errors.map((e) => `${e.stepId}|${e.message}`);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(errors.some((e) => e.stepId === 'review' && /unknown step "damage"/.test(e.message)));
  });

  test('edits: steps in a branch may use the step that owns the branch and earlier branches', () => {
    const definition = claims();
    const review = definition.steps.find((s) => s.id === 'route').else[0];
    review.on.approve[0].publicMessage = 'Reviewed via {{ steps.review.output.link }} after {{ steps.route.output.result }}';
    definition.steps.push({
      id: 'after', type: 'update_status', status: 'COMPLETED', publicMessage: '{{ steps.approve_auto.output.status | default: \'n/a\' }}',
    });
    assert.deepEqual(errorsFor(definition), []);
  });

  test('edits: a branch cannot use steps of another branch of the same step', () => {
    const definition = claims();
    const route = definition.steps.find((s) => s.id === 'route');
    route.else[0].on.reject[0].publicMessage = '{{ steps.approve_review.output.status }}';
    route.else[0].publicMessage = '{{ steps.approve_auto.output.status }}';
    route.else.push({
      id: 'check_auto', type: 'decision', when: { path: 'steps.email_auto.output.id', op: 'exists' }, then: [],
    });
    const errors = errorsFor(definition);
    assert.ok(errors.some((e) => e.stepId === 'reject_review' && /uses step "approve_review" before it runs/.test(e.message)));
    assert.ok(errors.some((e) => e.stepId === 'review' && /uses step "approve_auto" before it runs/.test(e.message)));
    assert.ok(errors.some((e) => e.stepId === 'check_auto' && /uses step "email_auto" before it runs/.test(e.message)));
  });

  test('edits: a step cannot use its own output or a later step', () => {
    const definition = claims();
    definition.steps[0].publicMessage = '{{ steps.start.output.x }} {{ steps.policy.output.status }}';
    const messages = errorsFor(definition).filter((e) => e.stepId === 'start').map((e) => e.message);
    assert.equal(messages.length, 2);
    assert.ok(messages.every((m) => /before it runs/.test(m)));
  });

  test('edits: decision conditions and branch labels are checked', () => {
    const definition = claims();
    const route = definition.steps.find((s) => s.id === 'route');
    route.when.all[0].path = 'steps.nope.output.estimate';
    route.when.all[1].op = 'approximately';
    route.labels = { then: 5 };
    const messages = errorsFor(definition).filter((e) => e.stepId === 'route').map((e) => e.message);
    assert.ok(messages.some((m) => /unknown step "nope"/.test(m)));
    assert.ok(messages.some((m) => /op/.test(m)));
    assert.ok(messages.some((m) => /labels must be/.test(m)));
  });

  test('edits: a renamed id that collides, and an empty workflow, are rejected', () => {
    const definition = claims();
    definition.steps[2].id = 'damage';
    assert.ok(errorsFor(definition).some((e) => e.stepId === 'damage' && /duplicate step id "damage"/.test(e.message)));
    assert.deepEqual(errorsFor({ ...claims(), steps: [] }).map((e) => [e.stepId, e.message]), [[null, 'steps must be a non-empty list']]);
  });
}

describeEdits();
