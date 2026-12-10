import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { refineWithRules } from '../gateway/generator/refine.js';
import { validateDefinition } from '../packages/workflow-runtime/src/definition.js';
import { describeDiff, diffDefinitions } from '../packages/workflow-runtime/src/diff.js';

const claims = () => JSON.parse(readFileSync(new URL('../workflows/claims-triage.json', import.meta.url), 'utf8'));
// the REST presets, under other ids
const CONNECTIONS = [{ id: 'slack', type: 'rest', preset: 'slack' }, { id: 'mail', type: 'rest', preset: 'email' }, { id: 'sf', type: 'rest', preset: 'salesforce' }];

test('the diff reports changed settings, moves, additions and removals by step', () => {
  const before = claims();
  const after = claims();
  const route = after.steps.find((s) => s.id === 'route');
  route.when.all[0].value = 1500;
  [after.steps[1], after.steps[2]] = [after.steps[2], after.steps[1]];
  route.then.push({
    id: 'thanks', type: 'call_action', connection: 'email', action: 'send_email', input: { to: '{{ input.email }}', subject: 'Thanks' },
  });
  after.steps = after.steps.filter((s) => s.id !== 'case');
  const { steps, general } = diffDefinitions(before, after);
  const byId = Object.fromEntries(steps.map((s) => [s.stepId, s]));
  assert.deepEqual(byId.route.kinds, ['changed']);
  assert.deepEqual(byId.route.settings, [{ path: 'when.all[0].value', before: '2000', after: '1500' }]);
  const moved = steps.filter((s) => s.kinds.includes('moved')).map((s) => s.stepId);
  assert.equal(moved.length, 1, 'only one of two swapped steps counts as moved');
  assert.ok(['damage', 'policy'].includes(moved[0]));
  assert.equal(steps.length, 4);
  assert.deepEqual([byId.thanks.kinds, byId.thanks.to], [['added'], 'route.then']);
  assert.deepEqual([byId.case.kinds, byId.case.from], [['removed'], 'steps']);
  assert.deepEqual(general, []);
  assert.ok(describeDiff({ steps, general }).includes('Auto-approve? (route): changed (when.all[0].value: 2000 → 1500)'));
  assert.deepEqual(diffDefinitions(before, claims()), { steps: [], general: [] });
});

test('the diff notices a step moving into another branch', () => {
  const before = claims();
  const after = claims();
  const [policy] = after.steps.splice(2, 1);
  after.steps.find((s) => s.id === 'route').then.unshift(policy);
  const policyChange = diffDefinitions(before, after).steps.find((s) => s.stepId === 'policy');
  assert.deepEqual([policyChange.kinds, policyChange.from, policyChange.to], [['moved'], 'steps', 'route.then']);
});

test('the rule-based refiner changes the threshold and the review channel, keeping other edits', () => {
  const definition = claims();
  definition.steps[0].publicMessage = 'Edited by hand';
  const result = refineWithRules(definition, 'Auto-approve under $1,500 instead. Send review requests by email instead of Slack.', { connections: CONNECTIONS });
  assert.equal(result.refinedBy.type, 'rules');
  assert.equal(result.refinedBy.label, 'Rule-based refiner (no AI)');
  const route = result.definition.steps.find((s) => s.id === 'route');
  assert.equal(route.when.all[0].value, 1500);
  assert.match(route.when.all[0].reason, /is \$1,500 or more$/);
  const { notify } = route.else[0];
  assert.deepEqual([notify.connection, notify.action, notify.input.to], ['mail', 'send_email', 'adjusters@acme-insurance.example']);
  assert.match(notify.input.subject, /^\*?Claim #\{\{ run\.number \}\} needs review/);
  assert.match(notify.input.text, /needs review.*\n\nReview claim: \{\{ link\.url \}\}$/s, 'the same request, with the link');
  const back = refineWithRules(result.definition, 'Send review requests in Slack.', { connections: CONNECTIONS });
  const slack = back.definition.steps.find((s) => s.id === 'route').else[0].notify;
  assert.deepEqual([slack.connection, slack.action, slack.input.channel], ['slack', 'post_message', '#claims-review']);
  assert.match(slack.input.text, /\n<\{\{ link\.url \}\}\|Review claim>$/);
  assert.equal(slack.input.text.match(/link\.url/g).length, 1, 'the link is added once');
  assert.equal(result.definition.steps[0].publicMessage, 'Edited by hand');
  assert.deepEqual(result.sentences.map((s) => s.matched), [['Amount threshold: $1,500'], ['Review requests via email']]);
  assert.deepEqual(result.notes, []);
  assert.deepEqual(validateDefinition(result.definition), []);
  assert.equal(definition.steps.find((s) => s.id === 'route').when.all[0].value, 2000, 'the input is not modified');
});

test('the rule-based refiner removes and adds the Salesforce case and customer emails', () => {
  const noCase = refineWithRules(claims(), "Don't create a Salesforce case. Stop emailing the customer.", { connections: CONNECTIONS });
  const ids = (d) => JSON.stringify(d).match(/"id":"[a-z_]+"/g);
  assert.ok(!ids(noCase.definition).includes('"id":"case"'));
  assert.ok(!/"id":"email_/.test(JSON.stringify(noCase.definition)));
  assert.deepEqual(validateDefinition(noCase.definition), []);
  const withCase = refineWithRules(noCase.definition, 'Also create a Salesforce case.', { connections: CONNECTIONS });
  const added = withCase.definition.steps.at(-1);
  assert.deepEqual([added.id, added.type, added.connection, added.action, added.input.object], ['case', 'call_action', 'sf', 'create_record', 'Case']);
  assert.deepEqual(validateDefinition(withCase.definition), []);
});

test('the rule-based refiner says what it did not understand and changes nothing', () => {
  const result = refineWithRules(claims(), 'Make it faster. Celebrate with cake.', { connections: CONNECTIONS });
  assert.deepEqual(diffDefinitions(claims(), result.definition), { steps: [], general: [] });
  assert.deepEqual(result.notes, [
    'Not handled by the rule-based refiner: "Make it faster."',
    'Not handled by the rule-based refiner: "Celebrate with cake."',
  ]);
  const noThreshold = refineWithRules({ ...claims(), steps: claims().steps.slice(0, 1) }, 'Auto-approve under $900.', { connections: CONNECTIONS });
  assert.deepEqual(noThreshold.sentences[0].unsupported, ['There is no amount threshold in this workflow to change.']);
});

test('a service that isn\'t connected becomes a placeholder step, not a dropped step', () => {
  const { definition, sentences } = refineWithRules(claims(), 'Add the customer to HubSpot.', { connections: CONNECTIONS });
  const hubspot = definition.steps.at(-1);
  assert.deepEqual([hubspot.id, hubspot.type, hubspot.tools, hubspot.needsConnection.service], ['hubspot', 'agent', [], 'HubSpot']);
  assert.match(sentences[0].unsupported[0], /placeholder until you connect it/);
  assert.deepEqual(validateDefinition(definition), []);
  const again = refineWithRules(definition, 'Add the customer to HubSpot.', { connections: CONNECTIONS });
  assert.equal(again.definition.steps.length, definition.steps.length, 'not added twice');
});
