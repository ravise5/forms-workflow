/*
 * Migrates definitions written for the old app connections. `notify` and `create_record` steps,
 * and human_review notifications in the old {to, subject, text, linkText} form, become call_action
 * steps (and {action, input} notifications) on the REST presets (gateway/presets.js):
 *   notify (email)       → call_action send_email {to, subject, text}
 *   notify (Slack)       → call_action post_message {text}
 *   create_record        → call_action create_record {object, fields}
 *   human_review notify  → {connection, action: send_email | post_message, input}, with the
 *                          review link ({{ link.url }}) in the text
 * The gateway migrates definitions when it loads or receives them, and the engine migrates steps
 * of runs that started before, so old automations keep running. Pure: the input isn't changed.
 */
import { childLists } from './definition.js';

const LEGACY_TYPES = ['notify', 'create_record'];

const EMAIL_ADDRESS = /^[^@\s{}]+@[^@\s{}]+\.[^@\s{}]+$/;

/**
 * Email or Slack. The gateway knows which preset each connection is (`presetOf`); without it (the
 * engine, for runs already under way) the connection id or the recipient decides.
 */
function isEmail(n, presetOf) {
  const preset = presetOf?.(n.connection);
  if (preset) return preset === 'email';
  return /e-?mail|smtp|sendgrid|mailgun|postmark|resend/i.test(String(n.connection || ''))
    || EMAIL_ADDRESS.test(String(n.to || '').trim()) || /input\.email\b/.test(String(n.to || ''));
}

const join = (...parts) => parts.filter((p) => p !== undefined && p !== null && p !== '').join('');

/** {action, input} for an old {connection, to, subject, text, link?, linkText?} message. */
function message(n, link, presetOf) {
  const label = n.linkText || 'Open';
  if (isEmail(n, presetOf)) {
    return {
      action: 'send_email',
      input: {
        to: n.to,
        subject: n.subject,
        text: join(n.text, link ? `\n\n${label}: ${link}` : ''),
      },
    };
  }
  return {
    action: 'post_message',
    input: {
      ...(n.channel && { channel: n.channel }),
      text: join(n.text || n.subject, link ? `\n<${link}|${label}>` : ''),
    },
  };
}

const clean = (input) => Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** Whether a step uses the old app connection form. */
export function isLegacyStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (LEGACY_TYPES.includes(step.type)) return true;
  return step.type === 'human_review' && Boolean(step.notify) && typeof step.notify === 'object'
    && step.notify.tool === undefined && step.notify.action === undefined && Boolean(step.notify.connection);
}

/**
 * The step in today's form (a new object), or the step itself when it's current.
 * @param {Object} [options] - {presetOf(connectionId) → 'slack' | 'email' | 'salesforce' | null}
 */
export function migrateStep(step, { presetOf } = {}) {
  if (!isLegacyStep(step)) return step;
  if (step.type === 'create_record') {
    const {
      object, fields, connection, type, ...rest
    } = step;
    return {
      ...rest, type: 'call_action', connection, action: 'create_record', input: { object, fields },
    };
  }
  if (step.type === 'notify') {
    const {
      connection, to, subject, text, link, linkText, channel, type, ...rest
    } = step;
    const { action, input } = message({
      connection, to, subject, text, linkText, channel,
    }, link, presetOf);
    return {
      ...rest, type: 'call_action', connection, action, input: clean(input),
    };
  }
  const { notify } = step;
  const { action, input } = message(notify, '{{ link.url }}', presetOf);
  return { ...step, notify: { connection: notify.connection, action, input: clean(input) } };
}

/**
 * @param {Object} [options] - {presetOf}, see migrateStep
 * @returns {{definition: Object, migrated: string[]}} The definition in today's form (a copy) and
 *   the ids of the steps that changed
 */
export function migrateDefinition(definition, options = {}) {
  if (!definition || typeof definition !== 'object' || !Array.isArray(definition.steps)) return { definition, migrated: [] };
  const copy = structuredClone(definition);
  const migrated = [];
  const visit = (list) => {
    list.forEach((step, i) => {
      if (isLegacyStep(step)) {
        migrated.push(step.id);
        list[i] = migrateStep(step, options);
      }
      childLists(list[i] || {}).forEach(([, children]) => {
        if (Array.isArray(children)) visit(children);
      });
    });
  };
  visit(copy.steps);
  return { definition: migrated.length ? copy : definition, migrated };
}

/** The definition in today's form (unchanged when it already is). */
export const migrated = (definition, options) => migrateDefinition(definition, options).definition;
