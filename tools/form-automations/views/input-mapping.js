// A step's inputs as choices (pure, no DOM): the form's fields by label, earlier steps' outputs,
// a typed value, or a template (Advanced). `{{ input.email }}` reads back as the Email field;
// anything the choices can't express stays a template, unchanged.
import { availablePaths, locate, updateStep } from './workflow-edit.js';

const TEMPLATE = /^\{\{\s*([A-Za-z_][\w-]*(?:\.[\w-]+)*)\s*\}\}$/;
// the workflow definition's rule for input names
const INPUT_NAME = /^[a-z][a-z0-9_]{0,40}$/i;
const EMAIL = /^[^@\s]+@[^@\s]+$/;
const PHONE = /^\+?[\d\s().-]{7,}$/;
// fields a recipient, a name or a phone number can't come from
const NOT_TEXT = ['checkbox', 'checkbox-group', 'radio-group', 'file-input', 'switch', 'toggle', 'panel', 'button', 'submit'];

const words = (text) => String(text || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  .split(/[^a-z0-9]+/)
  .filter(Boolean);
const compact = (text) => words(text).join('');

// about the submission itself, for references and subjects
const CONTEXT = [
  { label: 'Submission ID', path: 'submission.submissionId' },
  { label: 'Run number', path: 'run.number' },
];

/**
 * What a step input can be set to.
 * @param {Object} definition
 * @param {string} stepId - outputs of the steps before this one are offered
 * @param {Object} [options] - {formFields: [{name, label, fieldType}], connections}
 * @returns {{fields: Array<{label, field, path, fieldType}>, outputs: Array<{label, path}>,
 *   context: Array<{label, path}>}} a form field that isn't one of the workflow's inputs yet has
 *   `path: null` (added when chosen)
 */
export function inputChoices(definition, stepId, { formFields = null, connections = [] } = {}) {
  const inputs = definition?.inputs || {};
  const fields = [];
  const listed = new Set();
  (formFields || []).forEach((f) => {
    if (!f?.name) return;
    const input = Object.keys(inputs).find((n) => inputs[n]?.field === f.name)
      || (inputs[f.name] && !inputs[f.name].field ? f.name : null);
    if (input) listed.add(input);
    fields.push({
      label: f.label || f.name, field: f.name, path: input ? `input.${input}` : null, fieldType: f.fieldType,
    });
  });
  Object.entries(inputs).forEach(([name, spec]) => {
    if (!listed.has(name)) fields.push({ label: spec?.label || name, field: spec?.field || null, path: `input.${name}` });
  });
  const outputs = availablePaths(definition, stepId, connections)
    .filter((p) => !p.path.startsWith('input.'))
    .map(({ label, path }) => ({ label, path }));
  return { fields, outputs, context: CONTEXT };
}

/**
 * How a value shows: empty, one of the choices (`{{ path }}` alone), a typed value, or a
 * template the choices can't express (Advanced).
 * @returns {{mode: 'empty'|'choice'|'fixed'|'advanced', path?: string, text?: string}}
 */
export function readInput(value, choices, param = {}) {
  if (value === undefined || value === null || value === '') return { mode: 'empty' };
  if (typeof value === 'number' || typeof value === 'boolean') return { mode: 'fixed', text: String(value) };
  if (typeof value !== 'string') return { mode: 'advanced' };
  const match = TEMPLATE.exec(value.trim());
  if (match) {
    const all = [...choices.fields, ...choices.outputs, ...(choices.context || [])];
    const known = all.some((c) => c.path === match[1]);
    return known ? { mode: 'choice', path: match[1] } : { mode: 'advanced' };
  }
  if (value.includes('{{') || value.includes('{%') || ['array', 'object'].includes(param.type)) return { mode: 'advanced' };
  return { mode: 'fixed', text: value };
}

/** The value for a choice: `{{ path }}`. */
export const choiceValue = (path) => `{{ ${path} }}`;

/** A typed value, as the parameter's type: numbers and booleans aren't sent as text. */
export function fixedValue(text, param = {}) {
  const trimmed = String(text).trim();
  if (['number', 'integer'].includes(param.type) && trimmed !== '' && Number.isFinite(Number(trimmed))) return Number(trimmed);
  if (param.type === 'boolean' && ['true', 'false'].includes(trimmed)) return trimmed === 'true';
  return text;
}

/**
 * Adds a form field to the workflow's inputs (when a step uses a field the trigger doesn't pass
 * yet). Returns the definition unchanged when the field already is one.
 * @returns {{definition: Object, path: string}}
 */
export function withFieldInput(definition, { field, label }) {
  const inputs = definition.inputs || {};
  const existing = Object.keys(inputs).find((n) => inputs[n]?.field === field);
  if (existing) return { definition, path: `input.${existing}` };
  let base = String(field).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 36);
  if (!/^[a-z]/i.test(base)) base = `f_${base}`.slice(0, 36);
  let name = base;
  for (let n = 2; Object.hasOwn(inputs, name) || !INPUT_NAME.test(name); n += 1) name = `${base}${n}`;
  return {
    definition: {
      ...definition,
      inputs: { ...inputs, [name]: { field, label: label || field, required: false } },
    },
    path: `input.${name}`,
  };
}

const RECIPIENT = ['to', 'recipient', 'recipients', 'cc', 'bcc'];
const KINDS = [
  {
    // to, toEmail, recipient, email, customerEmail: the form's email field
    param: (p) => words(p.name).includes('email')
      || (RECIPIENT.includes(compact(p.name))
        && (p.example === undefined || EMAIL.test(String(p.example)))),
    field: (f) => `${compact(f.field)} ${compact(f.label)}`.includes('email'),
  },
  {
    param: (p) => words(p.name).some((w) => ['phone', 'mobile', 'sms'].includes(w))
      || (RECIPIENT.includes(compact(p.name)) && PHONE.test(String(p.example ?? ''))),
    field: (f) => [...words(f.field), ...words(f.label)].some((w) => ['phone', 'mobile', 'tel', 'telephone'].includes(w)),
  },
  {
    param: (p) => ['name', 'fullname', 'customername', 'contactname', 'toname', 'recipientname'].includes(compact(p.name)),
    field: (f) => [compact(f.field), compact(f.label)].some((n) => ['name', 'fullname', 'yourname', 'customername'].includes(n)),
  },
  {
    param: (p) => ['firstname', 'givenname'].includes(compact(p.name)),
    field: (f) => [compact(f.field), compact(f.label)].some((n) => ['firstname', 'givenname'].includes(n)),
  },
  {
    param: (p) => ['lastname', 'surname', 'familyname'].includes(compact(p.name)),
    field: (f) => [compact(f.field), compact(f.label)].some((n) => ['lastname', 'surname', 'familyname'].includes(n)),
  },
];

/**
 * Form fields that obviously match each empty input, by name: `to` or `email` → the email field,
 * `name` → the full name, `policyNumber` → the field of that name. Only inputs with exactly one
 * match; values already set are never touched.
 * @param {Array} params - [{name, type, example}]
 * @param {Object} values - the step's current inputs
 * @param {Object} choices - from inputChoices()
 * @returns {Object<string, {label, field, path}>} input name → the field
 */
export function autoMatches(params, values, choices) {
  const fields = choices.fields.filter((f) => !NOT_TEXT.includes(f.fieldType));
  return Object.fromEntries((params || []).flatMap((p) => {
    if (!p?.name || !['', undefined, null].includes(values?.[p.name])) return [];
    const kind = KINDS.find((k) => k.param(p));
    const same = compact(p.name);
    const found = kind ? fields.filter(kind.field)
      : fields.filter((f) => same.length > 2
        && [compact(f.field), compact(f.label), compact(f.path?.slice(6))].includes(same));
    return found.length === 1 ? [[p.name, found[0]]] : [];
  }));
}

/**
 * Fills the obvious inputs of a step that was just bound to an action (see autoMatches).
 * @param {Object} definition
 * @param {string} stepId
 * @param {Object} options - {params, formFields, connections, at: 'input'}
 * @returns {{definition: Object, mapped: Object<string, string>}} input name → field label
 */
export function autoMapStep(definition, stepId, {
  params, formFields, connections, at = 'input',
}) {
  const step = locate(definition, stepId)?.step;
  if (!step) return { definition, mapped: {} };
  const choices = inputChoices(definition, stepId, { formFields, connections });
  const matches = autoMatches(params, step[at], choices);
  let next = definition;
  const values = {};
  Object.entries(matches).forEach(([name, choice]) => {
    let { path } = choice;
    if (!path) ({ definition: next, path } = withFieldInput(next, choice));
    values[name] = choiceValue(path);
  });
  if (!Object.keys(values).length) return { definition, mapped: {} };
  next = updateStep(next, stepId, (s) => {
    s[at] = { ...(s[at] || {}), ...values };
  });
  const mapped = Object.fromEntries(Object.entries(matches).map(([n, c]) => [n, c.label]));
  return { definition: next, mapped };
}

/** The parameters of the action a call_action step uses. */
export function actionParams(connections, step) {
  const connection = (connections || []).find((c) => c.id === step?.connection);
  return (connection?.actions || []).find((a) => a.name === step?.action)?.params || [];
}
