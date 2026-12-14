/* eslint-env mocha */
import assert from 'assert';
import { readFileSync } from 'fs';
import {
  autoMapStep, autoMatches, choiceValue, fixedValue, inputChoices, readInput, withFieldInput,
} from '../../tools/form-automations/views/input-mapping.js';

const claims = () => JSON.parse(readFileSync(new URL('../../hackathon/workflows/claims-triage.json', import.meta.url), 'utf8'));
const FIELDS = [
  { name: 'fullName', label: 'Full name', fieldType: 'text-input' },
  { name: 'email', label: 'Email', fieldType: 'email' },
  { name: 'policyNumber', label: 'Policy number', fieldType: 'text-input' },
  { name: 'phone', label: 'Phone', fieldType: 'telephone-input' },
  { name: 'marketing', label: 'Email me offers', fieldType: 'checkbox' },
];
// Resend's create_email, as the cURL import makes it
const RESEND = [
  {
    name: 'to', type: 'string', required: true, example: 'delivered@resend.dev',
  },
  {
    name: 'subject', type: 'string', required: true, example: 'hello world',
  },
  {
    name: 'html', type: 'string', required: true, example: '<p>it works!</p>',
  },
];
const withMailStep = (input = { to: '', subject: '', html: '' }) => {
  const definition = claims();
  definition.steps.push({
    id: 'mail', type: 'call_action', name: 'Email the claimant', connection: 'resend', action: 'create_email', input,
  });
  return definition;
};

describe('Form Automations: step inputs from form fields', () => {
  describe('Choices', () => {
    it('should list the form\'s fields by label, then earlier outputs and the submission', () => {
      const choices = inputChoices(withMailStep(), 'mail', { formFields: FIELDS });
      assert.deepStrictEqual(choices.fields.slice(0, 4).map((f) => [f.label, f.path]), [
        ['Full name', 'input.fullName'], ['Email', 'input.email'], ['Policy number', 'input.policyNumber'],
        ['Phone', null],
      ], 'a field the workflow doesn\'t take yet is added when picked');
      assert.ok(choices.outputs.some((o) => o.path === 'steps.damage.output.estimate'));
      assert.deepStrictEqual(choices.context.map((c) => c.path), ['submission.submissionId', 'run.number']);
      const first = inputChoices(withMailStep(), claims().steps[0].id, { formFields: FIELDS });
      assert.strictEqual(first.outputs.length, 0, 'only steps before this one');
    });

    it('should fall back to the workflow\'s inputs without the form', () => {
      const { fields } = inputChoices(withMailStep(), 'mail');
      assert.deepStrictEqual(fields.find((f) => f.path === 'input.email'), { label: 'Customer email', field: 'email', path: 'input.email' });
    });
  });

  describe('Template ↔ choice round-trip', () => {
    const choices = inputChoices(withMailStep(), 'mail', { formFields: FIELDS });

    it('should read a lone {{ path }} as its choice and write it back the same', () => {
      ['{{ input.email }}', '{{input.email}}', ' {{  input.email }} '].forEach((value) => {
        assert.deepStrictEqual(readInput(value, choices), { mode: 'choice', path: 'input.email' }, value);
      });
      assert.strictEqual(choiceValue(readInput('{{ input.email }}', choices).path), '{{ input.email }}');
      assert.deepStrictEqual(readInput('{{ submission.submissionId }}', choices), { mode: 'choice', path: 'submission.submissionId' });
    });

    it('should keep anything a choice can\'t express as a template (Advanced), unchanged', () => {
      [
        'Claim #{{ run.number }} received',
        "{{ input.fullName | default: 'there' }}",
        '{{ steps.unknown.output.x }}',
        '{% if input.email %}x{% endif %}',
        { email: '{{ input.email }}' },
        ['a'],
      ].forEach((value) => assert.deepStrictEqual(readInput(value, choices), { mode: 'advanced' }, JSON.stringify(value)));
      assert.deepStrictEqual(readInput('a@b.c', choices, { type: 'array' }), { mode: 'advanced' }, 'lists are JSON');
    });

    it('should read plain values as typed, and type them back as the parameter\'s type', () => {
      assert.deepStrictEqual(readInput('Acme <claims@acme.test>', choices), { mode: 'fixed', text: 'Acme <claims@acme.test>' });
      assert.deepStrictEqual(readInput(5, choices), { mode: 'fixed', text: '5' });
      assert.deepStrictEqual(readInput('', choices), { mode: 'empty' });
      assert.deepStrictEqual(readInput(undefined, choices), { mode: 'empty' });
      assert.strictEqual(fixedValue('42', { type: 'integer' }), 42);
      assert.strictEqual(fixedValue('true', { type: 'boolean' }), true);
      assert.strictEqual(fixedValue('42', { type: 'string' }), '42');
      assert.strictEqual(fixedValue('n/a', { type: 'number' }), 'n/a');
    });

    it('should add a picked field to the workflow\'s inputs once, with a valid name', () => {
      const definition = withMailStep();
      const added = withFieldInput(definition, { field: 'phone', label: 'Phone' });
      assert.strictEqual(added.path, 'input.phone');
      assert.deepStrictEqual(added.definition.inputs.phone, { field: 'phone', label: 'Phone', required: false });
      assert.strictEqual(definition.inputs.phone, undefined, 'the definition isn\'t changed in place');
      assert.strictEqual(withFieldInput(added.definition, { field: 'phone' }).definition, added.definition);
      assert.strictEqual(withFieldInput(definition, { field: 'e-mail 2' }).path, 'input.e_mail_2');
      assert.strictEqual(withFieldInput(definition, { field: '1st' }).path, 'input.f_1st');
      const taken = { ...definition, inputs: { ...definition.inputs, phone: { field: 'mobile' } } };
      assert.strictEqual(withFieldInput(taken, { field: 'phone' }).path, 'input.phone2');
    });
  });

  describe('Auto-map by name', () => {
    const choices = inputChoices(withMailStep(), 'mail', { formFields: FIELDS });

    it('should map a recipient to the one email field and leave content empty', () => {
      const matches = autoMatches(RESEND, { to: '', subject: '', html: '' }, choices);
      assert.deepStrictEqual(Object.keys(matches), ['to']);
      assert.strictEqual(matches.to.path, 'input.email', 'the consent checkbox isn\'t a candidate');
    });

    it('should never overwrite a value', () => {
      assert.deepStrictEqual(autoMatches(RESEND, { to: 'ana@acme.test' }, choices), {});
      assert.deepStrictEqual(autoMatches(RESEND, { to: '{{ input.fullName }}' }, choices), {});
    });

    it('should map names and phone numbers, and fields of the same name', () => {
      const matches = autoMatches([
        { name: 'name' }, { name: 'To', example: '+15551234567' }, { name: 'policy_number' }, { name: 'firstName' },
      ], {}, choices);
      const fields = Object.fromEntries(Object.entries(matches).map(([k, v]) => [k, v.field]));
      assert.deepStrictEqual(fields, {
        name: 'fullName', To: 'phone', policy_number: 'policyNumber',
      }, 'no first name field: left empty');
    });

    it('should leave an input empty when more than one field matches', () => {
      const two = inputChoices(withMailStep(), 'mail', {
        formFields: [...FIELDS, { name: 'workEmail', label: 'Work email', fieldType: 'email' }],
      });
      assert.deepStrictEqual(autoMatches(RESEND, {}, two), {});
    });

    it('should fill the step and add a field the workflow didn\'t take yet', () => {
      const { definition, mapped } = autoMapStep(withMailStep(), 'mail', { params: RESEND, formFields: FIELDS });
      assert.deepStrictEqual(definition.steps.at(-1).input, { to: '{{ input.email }}', subject: '', html: '' });
      assert.deepStrictEqual(mapped, { to: 'Email' });
      const sms = autoMapStep(withMailStep({ To: '' }), 'mail', { params: [{ name: 'To', example: '+15551234567' }], formFields: FIELDS });
      assert.strictEqual(sms.definition.steps.at(-1).input.To, '{{ input.phone }}');
      assert.deepStrictEqual(sms.definition.inputs.phone, { field: 'phone', label: 'Phone', required: false });
      const none = withMailStep({ to: 'ana@acme.test' });
      assert.strictEqual(autoMapStep(none, 'mail', { params: RESEND, formFields: FIELDS }).definition, none);
    });
  });
});
