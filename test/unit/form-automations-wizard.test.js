/* eslint-env mocha */
import assert from 'assert';
import { readFileSync } from 'fs';
import {
  formTarget, mentionedServices, optionsSummary, reviewStatus, sampleSummary, sampleValues,
  savedAgo, stepFor, testOutcome, unmappedRequired,
} from '../../tools/form-automations/views/wizard-model.js';

const claims = () => JSON.parse(readFileSync(new URL('../../hackathon/workflows/claims-triage.json', import.meta.url), 'utf8'));
const FIELDS = ['fullName', 'email', 'policyNumber', 'incidentDate', 'description', 'photos'].map((name) => ({ name, label: name }));
const OK = {
  valid: true, pending: false, errors: {}, general: [],
};

function withPlaceholder(definition) {
  const next = structuredClone(definition);
  next.steps.push({
    id: 'hubspot', name: 'Add the customer to HubSpot', type: 'agent', instructions: 'x', tools: [], needsConnection: { service: 'HubSpot', purpose: 'Add the customer to HubSpot.' },
  }, {
    id: 'hubspot_note', name: 'Note in HubSpot', type: 'agent', instructions: 'x', tools: [], needsConnection: { service: 'HubSpot' },
  }, {
    id: 'note', name: 'Add a note', type: 'call_action', connection: null, needsConnection: { service: 'Acme Policy Admin' },
  });
  return next;
}

describe('Form Automations: the New automation wizard', () => {
  describe('Steps', () => {
    it('should open the three steps, and map the old six-step links to them', () => {
      assert.equal(stepFor(null, null), 'describe');
      assert.deepEqual(['form', 'describe', 'review', 'check', 'test', 'activate'].map((s) => stepFor(s)), ['describe', 'describe', 'review', 'review', 'test', 'test']);
      assert.equal(stepFor(null, { ready: false }), 'review');
      assert.equal(stepFor(null, { ready: true }), 'test');
      assert.equal(stepFor('bogus', { ready: true }), 'test');
    });
  });

  describe('Status line', () => {
    it('should say ready when the workflow is valid, connected and mapped', () => {
      const status = reviewStatus({
        definition: claims(), validation: OK, formFields: FIELDS, llm: { configured: true },
      });
      assert.deepEqual([status.kind, status.text, status.blocking, status.warning], ['ready', 'Ready to test', false, null]);
    });

    it('should put validation problems first, then placeholders by service, then unmapped inputs', () => {
      const definition = withPlaceholder(claims());
      const invalid = reviewStatus({
        definition,
        validation: {
          valid: false, pending: false, errors: { route: ['uses step "damage" before it runs'] }, general: [],
        },
        formFields: FIELDS,
      });
      assert.deepEqual([invalid.kind, invalid.text, invalid.stepId], ['invalid', '1 problem to fix', 'route']);
      const waiting = reviewStatus({ definition, validation: OK, formFields: FIELDS });
      assert.equal(waiting.text, '3 steps need a connection');
      assert.deepEqual(waiting.groups.map((g) => [g.service, g.steps.length]), [['HubSpot', 2], ['Acme Policy Admin', 1]]);
      assert.equal(waiting.stepId, 'hubspot');
      const unmapped = claims();
      unmapped.inputs.policyNumber.field = null;
      const status = reviewStatus({ definition: unmapped, validation: OK, formFields: FIELDS });
      assert.deepEqual([status.kind, status.text], ['unmapped', `${unmapped.inputs.policyNumber.label} isn't mapped to a form field`]);
    });

    it('should use the gateway\'s requirements for connections and tools, and only warn without an LLM', () => {
      const requirements = [
        {
          kind: 'llm', ok: false, blocking: false, name: 'LLM',
        },
        {
          kind: 'tool', ok: false, name: 'Acme Fraud Check: check_claim_fraud', message: 'Not offered by the server: check_claim_fraud',
        },
      ];
      const blocked = reviewStatus({
        definition: claims(), validation: OK, formFields: FIELDS, requirements,
      });
      assert.deepEqual([blocked.kind, blocked.text], ['requirement', 'Acme Fraud Check: check_claim_fraud: Not offered by the server: check_claim_fraud']);
      const inputs = reviewStatus({
        definition: claims(),
        validation: OK,
        formFields: FIELDS,
        requirements: [{
          kind: 'tool', ok: false, stepId: 'case', name: 'Resend: create_email', message: 'Map the inputs of create_email: to, subject',
        }],
      });
      assert.match(inputs.text, /^“.+” needs values for to, subject$/);
      assert.equal(inputs.stepId, 'case');
      const ready = reviewStatus({
        definition: claims(), validation: OK, formFields: FIELDS, llm: { configured: false },
      });
      assert.deepEqual([ready.kind, ready.warning], ['ready', 'No LLM: agent steps hand runs to a person']);
    });

    it('should list required inputs mapped to fields the form doesn\'t have', () => {
      const definition = claims();
      definition.inputs.email.field = 'contactEmail';
      assert.deepEqual(unmappedRequired(definition, FIELDS).map((u) => u.input), ['email']);
    });
  });

  describe('Services in the description', () => {
    const suggestions = [{ name: 'HubSpot' }, { name: 'Slack MCP' }, { name: 'Acme Policy Admin' }, { name: 'Slack: #claims-review (mock workspace)' }];
    const connections = [{
      id: 'slack', name: 'Slack: #claims-review (mock workspace)', type: 'rest', connected: true,
    }];

    it('should name the services mentioned that have no connection, once each', () => {
      assert.deepEqual(mentionedServices('Ask an adjuster in Slack. Add the customer to HubSpot, then add a note in Acme Policy Admin. HubSpot again.', { suggestions, connections }), ['HubSpot', 'Acme Policy Admin']);
      assert.deepEqual(mentionedServices('Note it in Acme Policy Admin, then add the customer to HubSpot.', { suggestions, connections }), ['Acme Policy Admin', 'HubSpot'], 'in the description\'s order');
      assert.deepEqual(mentionedServices('Email the customer.', { suggestions, connections }), []);
      assert.deepEqual(mentionedServices('', { suggestions, connections }), []);
    });
  });

  describe('Test sample and result', () => {
    it('should prefill the mapped fields and summarize the sample in one line', () => {
      const values = sampleValues(claims(), 'scratch');
      assert.equal(values.fullName, 'Maya Lopez');
      assert.match(values.description, /small scratch/);
      assert.equal(sampleSummary({
        fullName: 'Maya Lopez', email: 'maya@example.com', policyNumber: 'P-88231', incidentDate: '2026-12-11',
      }, 2), 'Maya Lopez · P-88231 · 2 photos');
    });

    it('should call a run that waits at a review passed, and say where a failed run stopped', () => {
      const definition = claims();
      const waiting = testOutcome({
        status: 'waiting', waitingFor: { name: 'Adjuster review' }, steps: [{ stepId: 'start', status: 'ok', durationMs: 400 }, { stepId: 'damage', status: 'ok', durationMs: 5000 }, { stepId: 'review', status: 'waiting' }],
      }, definition);
      assert.deepEqual([waiting.state, waiting.detail], ['passed', 'ran until “Adjuster review” · 5.4 s']);
      const failed = testOutcome({ status: 'failed', error: 'HTTP 401', steps: [{ stepId: 'case', status: 'failed', name: 'Create a Salesforce case' }] }, definition);
      assert.equal(failed.state, 'failed');
      assert.match(failed.detail, /^at “.+”: HTTP 401$/);
      assert.equal(failed.failedStep, 'case');
      assert.equal(testOutcome({ status: 'running', steps: [] }, definition).state, 'running');
    });
  });

  describe('The form today', () => {
    const automations = [{ id: 'auto_old', name: 'Report a car claim: confirm and record', status: 'active' }];

    it('should name the automation activating replaces', () => {
      assert.equal(formTarget({ actionName: 'workflow', automationId: 'auto_old' }, automations, 'auto_new').text, 'Submits to “Report a car claim: confirm and record” (active) today: activating this one replaces it.');
      assert.equal(formTarget({ automationId: 'auto_new' }, automations, 'auto_new').kind, 'same');
      assert.equal(formTarget({ actionName: 'spreadsheet' }, automations).kind, 'action');
      assert.equal(formTarget({}, automations).kind, 'none');
    });

    it('should summarize the options and when the draft was saved', () => {
      assert.equal(optionsSummary({ generator: 'auto', llm: { configured: true }, reviewForm: 'Claim review' }), 'AI, rules as fallback · reviews in Claim review');
      assert.equal(optionsSummary({ generator: 'auto', llm: { configured: false } }), 'Rules (no AI)');
      const now = Date.parse('2026-12-11T10:00:00Z');
      assert.equal(savedAgo('2026-12-11T09:59:50Z', now), 'just now');
      assert.equal(savedAgo('2026-12-11T09:55:00Z', now), '5 min ago');
    });
  });
});
