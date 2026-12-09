/*
 * Messages and records the generators add, as call_action steps on the REST presets
 * (gateway/presets.js): customer emails, review requests (Slack or email) and the Salesforce case.
 * No AI: fixed templates with workflow expressions.
 */

export const REVIEW_CHANNEL = '#claims-review';
export const ADJUSTERS_EMAIL = 'adjusters@acme-insurance.example';

/** The connection made from a preset (or with that id), else the preset's id as a reference. */
export function presetConnection(connections, preset) {
  return (connections.find((c) => c.preset === preset) || connections.find((c) => c.id === preset))?.id || preset;
}

/** Which preset a connection id stands for: 'slack', 'email', 'salesforce' or null. */
export function presetOf(connectionId, connections = []) {
  const found = connections.find((c) => c.id === connectionId);
  if (found?.preset) return found.preset;
  return ['slack', 'email', 'salesforce'].find((p) => connectionId === p) || null;
}

/** A call_action step that emails someone. */
export function emailStep({
  id, name = 'Email the customer', connection, to = '{{ input.email }}', subject, text,
}) {
  return {
    id, type: 'call_action', name, connection, action: 'send_email', input: { to, subject, text },
  };
}

/**
 * A human_review step's notify: the review request with the link, in Slack or by email.
 * @param {string} kind - 'slack' or 'email'
 */
export function reviewNotify(kind, connection, { subject, text, linkText = 'Review claim' }) {
  if (kind === 'email') {
    return {
      connection,
      action: 'send_email',
      input: { to: ADJUSTERS_EMAIL, subject, text: `${text}\n\n${linkText}: {{ link.url }}` },
    };
  }
  return {
    connection,
    action: 'post_message',
    input: { channel: REVIEW_CHANNEL, text: `${text}\n<{{ link.url }}|${linkText}>` },
  };
}

/** The subject and text of a review request, from a notify made by reviewNotify(). */
export function reviewMessage(notify) {
  const input = notify?.input || {};
  const text = String(input.text || '')
    .replace(/\n<\{\{ link\.url \}\}\|[^>]*>$/, '')
    .replace(/\n\n[^\n]*: \{\{ link\.url \}\}$/, '');
  return { subject: input.subject || String(text).split('\n')[0].replace(/\*/g, ''), text };
}
