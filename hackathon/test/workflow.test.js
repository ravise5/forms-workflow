import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  checkExpression, evaluateCondition, render,
} from '../packages/workflow-runtime/src/expressions.js';
import {
  checkRequirements, escalationTarget, validateDefinition, validateDefinitionDetailed,
} from '../packages/workflow-runtime/src/definition.js';
import { generateFromTemplate } from '../gateway/generator/claim-triage.js';
import {
  DEMO_CONNECTIONS, DEMO_FORM, DEMO_PROMPT, HUBSPOT_CONNECTION,
} from '../gateway/generator/demo.js';
import { detectServices } from '../gateway/generator/services.js';
import { bindPlaceholder } from '../gateway/generator/bind.js';
import { checkGeneratedReferences } from '../gateway/generator/llm.js';

const CONNECTIONS = [{ id: 'slack', type: 'slack' }, { id: 'email', type: 'email' }, { id: 'salesforce', type: 'salesforce' }];
const claims = () => JSON.parse(readFileSync(new URL('../workflows/claims-triage.json', import.meta.url), 'utf8'));

test('templates keep raw values for whole expressions and interpolate otherwise', () => {
  const vars = { steps: { damage: { output: { estimate: 3400 } } }, review: { data: {} }, run: { number: 7 } };
  assert.equal(render('{{ steps.damage.output.estimate }}', vars), 3400);
  assert.equal(render('Claim #{{ run.number }}: {{ steps.damage.output.estimate | usd }}', vars), 'Claim #7: $3,400');
  assert.equal(render('{{ review.data.approvedAmount | default: steps.damage.output.estimate | minus: 500 | atLeast: 0 | usd }}', vars), '$2,900');
  assert.equal(render("{{ a | join: '\\n' }}", { a: ['x', 'y'] }), 'x\ny');
  assert.deepEqual(checkExpression('process.env.SECRET'), ['"process.env.SECRET" must start with one of submission, input, steps, review, run, escalation, link']);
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
    prompt: DEMO_PROMPT, form: DEMO_FORM, connections: DEMO_CONNECTIONS, reviewFormUrl: 'http://localhost:3001/hackathon/demo/review.html',
  });
  assert.deepEqual(definition, claims());
  assert.deepEqual(validateDefinition(definition), []);
  assert.equal(generatedBy.label, 'Rule-based template "Claim triage" (no AI)');
});

test('the template reports what it did and did not understand', () => {
  const { definition, sentences, notes } = generateFromTemplate({
    prompt: `${DEMO_PROMPT} Also send the customer a text message. Celebrate with cake.`,
    form: DEMO_FORM,
    connections: CONNECTIONS,
    reviewFormUrl: 'https://site.test/review',
  });
  assert.ok(notes.some((n) => n.includes('Not handled by this template: "Celebrate with cake."')));
  assert.ok(notes.some((n) => /Text messages aren't supported/.test(n)));
  assert.ok(notes.some((n) => /or a call fails, it uses a rule-based estimator \(no AI\)/.test(n)));
  // no Acme connection: a placeholder step where the check belongs, and the sentence says so
  assert.deepEqual(sentences[1].matched, []);
  assert.deepEqual(sentences[1].unsupported, ["Acme Fraud Check isn't connected: its step is a placeholder until you connect it with MCP or a custom REST connector."]);
  const placeholder = definition.steps.find((s) => s.type === 'agent');
  assert.deepEqual([placeholder.id, placeholder.tools, placeholder.needsConnection], ['acme_fraud_check', [], { service: 'Acme Fraud Check', purpose: 'Run Acme Fraud Check.' }]);
  assert.ok(definition.steps.indexOf(placeholder) < definition.steps.findIndex((s) => s.id === 'route'), 'before the decision');
  assert.deepEqual(validateDefinition(definition), [], 'drafts with placeholders validate');
});

test('agent steps get the tools of the MCP connections the description names', () => {
  const prompt = `${DEMO_PROMPT} Add the customer to HubSpot.`;
  const before = generateFromTemplate({
    prompt, form: DEMO_FORM, connections: DEMO_CONNECTIONS, reviewFormUrl: 'https://site.test/review',
  });
  assert.equal(before.sentences.at(-1).unsupported[0], "HubSpot isn't connected: its step is a placeholder until you connect it with MCP or a custom REST connector.");
  assert.deepEqual(before.definition.steps.at(-1).needsConnection, { service: 'HubSpot', purpose: 'Add the customer to HubSpot.' });
  assert.deepEqual(detectServices(prompt, DEMO_CONNECTIONS).map((s) => [s.name, s.connected, s.mcp]), [
    ['Slack', true, false], ['Salesforce', true, false], ['HubSpot', false, false], ['Acme Fraud Check', true, true],
  ]);
  const after = generateFromTemplate({
    prompt, form: DEMO_FORM, connections: [...DEMO_CONNECTIONS, HUBSPOT_CONNECTION], reviewFormUrl: 'https://site.test/review',
  });
  const hubspot = after.definition.steps.at(-1);
  assert.deepEqual([hubspot.type, hubspot.name, hubspot.onError], ['agent', 'Add the customer to HubSpot', 'continue']);
  assert.deepEqual(hubspot.tools, [{ connection: 'hubspot', mode: 'selected', names: ['search_contacts', 'create_contact'] }]);
  assert.deepEqual(validateDefinition(after.definition), []);
  assert.equal(escalationTarget(after.definition, hubspot), null, 'nothing to hand to after the review');
  assert.equal(escalationTarget(after.definition, after.definition.steps.find((s) => s.id === 'acme_fraud_check')).id, 'review');

  const requirements = checkRequirements(after.definition, { connections: [...DEMO_CONNECTIONS, { ...HUBSPOT_CONNECTION, discoveredAt: 'x' }], llm: { configured: false } });
  assert.deepEqual(requirements.filter((r) => !r.ok).map((r) => [r.kind, r.blocking]), [['llm', false]]);
  const gone = checkRequirements(after.definition, { connections: DEMO_CONNECTIONS, llm: { configured: true, model: 'm' } });
  assert.deepEqual(gone.filter((r) => !r.ok).map((r) => r.message), ['Connection "hubspot" doesn\'t exist']);
});

test('without a review step, generated agent checks stop the run instead of handing it to no one', () => {
  ['Run Acme Fraud Check on every claim.', 'Estimate the damage from the photos. Check for fraud. Email the customer.',
    'Check for fraud and auto-approve claims under $2,000 when low risk.'].forEach((prompt) => {
    const { definition } = generateFromTemplate({ prompt, form: DEMO_FORM, connections: DEMO_CONNECTIONS });
    assert.deepEqual(validateDefinition(definition), [], prompt);
    const agent = definition.steps.find((x) => x.type === 'agent');
    assert.equal(agent.onError, 'fail', prompt);
  });
});

test('agent steps are validated: instructions, tools, output fields, limits, escalation', () => {
  const definition = claims();
  const fraud = definition.steps.find((s) => s.id === 'acme_fraud_check');
  Object.assign(fraud, {
    instructions: '', tools: [{ connection: 'a', mode: 'selected' }, { connection: 'a' }], output: { fields: { 'bad name': { type: 'money' } } }, maxToolCalls: 99,
  });
  definition.steps.push({
    id: 'late', type: 'agent', instructions: 'x', onError: 'human_review', escalateTo: 'nope',
  }, {
    id: 'old', type: 'agent', agent: 'agt_1', task: 'check', instructions: 'x',
  });
  const messages = validateDefinitionDetailed(definition).map((e) => `${e.stepId}: ${e.message.replace(/^[^:]*: /, '')}`);
  ['acme_fraud_check: "instructions" is required', 'acme_fraud_check: select at least one tool of "a"', 'acme_fraud_check: connection "a" is listed twice',
    'acme_fraud_check: output field "bad name": invalid name', 'acme_fraud_check: maxToolCalls must be a whole number from 0 to 50',
    'late: escalateTo must be a human_review step that runs after this one', 'old: uses the removed agent registry']
    .forEach((expected) => assert.ok(messages.some((m) => m.includes(expected.replace(/^[^:]*: /, '')) && m.startsWith(expected.split(':')[0])), `${expected}\n${messages.join('\n')}`));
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

test('placeholders are connected in place: MCP tools, or a REST action as a call_action step', () => {
  const policyAdmin = {
    id: 'acme-policy-admin',
    type: 'rest',
    name: 'Acme Policy Admin',
    connected: true,
    actions: [
      {
        name: 'get_policy', method: 'GET', path: '/policies/{{policyNumber}}', params: [{ name: 'policyNumber', required: true }],
      },
      {
        name: 'create_note', method: 'POST', path: '/claims/{{claimId}}/notes', params: [{ name: 'claimId', required: true }, { name: 'text', required: true }, { name: 'priority', required: true }],
      },
    ],
  };
  const { definition } = generateFromTemplate({
    prompt: `${DEMO_PROMPT} Add the customer to HubSpot. Add a note to the claim in Acme Policy Admin.`, form: DEMO_FORM, connections: DEMO_CONNECTIONS, reviewFormUrl: 'https://site.test/review',
  });
  const before = JSON.stringify(definition);
  const hubspot = bindPlaceholder(definition, 'hubspot', HUBSPOT_CONNECTION);
  assert.equal(JSON.stringify(definition), before, 'pure');
  assert.deepEqual([hubspot.step.type, hubspot.step.tools[0].connection, hubspot.step.needsConnection], ['agent', 'hubspot', undefined]);
  assert.equal(hubspot.step.onError, 'continue', 'its settings are kept');
  const note = bindPlaceholder(hubspot.definition, 'acme_policy_admin', policyAdmin);
  assert.deepEqual([note.step.type, note.step.action, note.step.input.claimId, note.step.input.priority], ['call_action', 'create_note', '{{ submission.submissionId }}', '']);
  assert.match(note.step.input.text, /review\.data\.decision/, 'after the review: the outcome');
  assert.deepEqual(validateDefinition(note.definition), []);
  const requirements = checkRequirements(note.definition, {
    connections: [...DEMO_CONNECTIONS, { ...HUBSPOT_CONNECTION, discoveredAt: 'x' }, policyAdmin], llm: { configured: true, model: 'm' },
  });
  assert.deepEqual(requirements.filter((r) => !r.ok).map((r) => r.message), ['Map the inputs of create_note: priority'], 'only the input it couldn\'t map');
  assert.throws(() => bindPlaceholder(note.definition, 'acme_policy_admin', policyAdmin), /already connected/);
  // an LLM's placeholder isn't an unknown connection
  assert.deepEqual(checkGeneratedReferences(definition, { connections: DEMO_CONNECTIONS, form: DEMO_FORM }), []);
});

test('definitions written for the old app connections are migrated to call_action on the REST presets', async () => {
  const { migrateDefinition } = await import('../packages/workflow-runtime/src/migrate.js');
  const legacy = {
    schema: 'forms-workflow/v1',
    name: 'Old',
    inputs: { email: { field: 'email' } },
    steps: [
      {
        id: 'review',
        type: 'human_review',
        name: 'Review',
        form: 'https://site.test/review',
        notify: {
          connection: 'slack', to: 'Adjusters', subject: 'Claim', text: '*Claim* needs review', linkText: 'Review claim',
        },
        on: {
          approve: [{
            id: 'mail', type: 'notify', name: 'Email', connection: 'email', to: '{{ input.email }}', subject: 'Approved', text: 'Hi',
          }],
        },
      },
      {
        id: 'case', type: 'create_record', name: 'Case', connection: 'salesforce', object: 'Case', fields: { Subject: 'S' },
      },
      {
        id: 'ping', type: 'notify', connection: 'slack', text: 'Done', link: 'https://x.test', linkText: 'Open',
      },
    ],
  };
  assert.match(validateDefinition(legacy).join('\n'), /"create_record" steps were replaced by call_action with the Salesforce preset/);
  const { definition, migrated } = migrateDefinition(legacy);
  assert.deepEqual(migrated, ['review', 'mail', 'case', 'ping']);
  assert.deepEqual(validateDefinition(definition), []);
  const [review, kase, ping] = definition.steps;
  assert.deepEqual(review.notify, { connection: 'slack', action: 'post_message', input: { text: '*Claim* needs review\n<{{ link.url }}|Review claim>' } });
  assert.deepEqual(review.on.approve[0], {
    id: 'mail', name: 'Email', type: 'call_action', connection: 'email', action: 'send_email', input: { to: '{{ input.email }}', subject: 'Approved', text: 'Hi' },
  });
  assert.deepEqual([kase.type, kase.action, kase.input], ['call_action', 'create_record', { object: 'Case', fields: { Subject: 'S' } }]);
  assert.deepEqual(ping.input, { text: 'Done\n<https://x.test|Open>' });
  assert.equal(legacy.steps[1].type, 'create_record', 'the input is not changed');
  assert.equal(migrateDefinition(definition).definition, definition, 'a current definition is returned as is');
});
