/*
 * REST presets: Slack, Email and Salesforce as ready-made custom REST connectors (base URL, auth
 * and actions filled in). They replace the old fixed "app connections": the workflow steps that
 * used them (notify, create_record) are call_action steps on these actions now (see
 * packages/workflow-runtime/src/migrate.js). With MOCKS_URL set (the local demo), the presets point at the mocks;
 * otherwise at the real services, where the base URL may need your instance.
 *   slack       Slack Web API, Bearer bot token: post_message (chat.postMessage)
 *   email       an HTTP email API, Bearer API key: send_email
 *   salesforce  Salesforce REST API, Bearer access token: create_case, create_record
 */

const string = (name, description, required = true) => ({
  name, type: 'string', required, description,
});

export const PRESET_IDS = ['slack', 'email', 'salesforce'];

/** Where the mock services' credentials are kept, for the app's hints (MOCK_CREDENTIALS_IN in AWS). */
export function mockCredentialsIn(env = {}) {
  return env.MOCK_CREDENTIALS_IN || 'hackathon/.env';
}

/** The sender address of the email preset. */
export const EMAIL_FROM = 'claims@acme-insurance.example';

/**
 * @param {Object} [options] - email: {from, path} (the sender, and the send endpoint's path);
 *   slack: {channel} (a default channel, from an old connection)
 */
function actionsOf(id, { from = EMAIL_FROM, path = '/send', channel } = {}) {
  if (id === 'slack') {
    return [{
      name: 'post_message',
      description: 'Posts a message to a Slack channel. Slack mrkdwn: *bold*, and <https://…|label> for a link.',
      method: 'POST',
      path: '/chat.postMessage',
      body: { channel: '{{channel}}', text: '{{text}}' },
      params: [
        { ...string('channel', 'Channel name or ID, e.g. #claims-review'), ...(channel && { default: channel }) },
        string('text', 'Message text (mrkdwn); <url|label> adds a link'),
      ],
      response: { fields: { ts: 'ts', channel: 'channel' } },
    }];
  }
  if (id === 'email') {
    return [{
      name: 'send_email',
      description: `Sends a plain-text email from ${from}.`,
      method: 'POST',
      path,
      body: {
        from, to: '{{to}}', subject: '{{subject}}', text: '{{text}}',
      },
      params: [string('to', 'Recipient email address'), string('subject', 'Subject line'), string('text', 'Plain-text body', false)],
      response: { fields: { id: 'id' } },
    }];
  }
  return [
    {
      name: 'create_case',
      description: 'Creates a Case.',
      method: 'POST',
      path: '/sobjects/Case/',
      body: {
        Subject: '{{subject}}', Description: '{{description}}', Origin: '{{origin}}', Status: '{{status}}',
      },
      params: [
        string('subject', 'Case subject'),
        string('description', 'Case description', false),
        string('origin', 'Case origin, e.g. Web', false),
        string('status', 'Case status, e.g. New', false),
      ],
      response: { fields: { id: 'id' } },
    },
    {
      name: 'create_record',
      description: 'Creates a record of any sObject type with the given fields.',
      method: 'POST',
      path: '/sobjects/{{object}}/',
      // a whole placeholder: the fields object is the body
      body: '{{fields}}',
      params: [
        string('object', 'sObject API name, e.g. Case or Lead'),
        {
          name: 'fields', type: 'object', required: true, description: 'Field API names and values',
        },
      ],
      response: { fields: { id: 'id' } },
    },
  ];
}

/**
 * The presets, for the Connections screen and for seeding.
 * @param {Object} env - MOCKS_URL points them at the local mocks
 */
export function restPresets(env = {}) {
  const mocks = (env.MOCKS_URL || '').replace(/\/$/, '');
  const where = mockCredentialsIn(env);
  return [
    {
      id: 'slack',
      preset: 'slack',
      type: 'rest',
      name: mocks ? 'Slack: #claims-review (mock workspace)' : 'Slack',
      description: 'Posts messages with the Slack Web API (chat.postMessage) and a bot token.',
      baseUrl: mocks ? `${mocks}/slack/api` : 'https://slack.com/api',
      auth: { type: 'bearer' },
      actions: actionsOf('slack'),
      mock: Boolean(mocks),
      credentialHint: mocks ? `MOCK_SLACK_WEBHOOK_TOKEN in ${where}` : 'A bot token (xoxb-…) with chat:write',
    },
    {
      id: 'email',
      preset: 'email',
      type: 'rest',
      name: mocks ? 'Email (mock email service)' : 'Email',
      description: 'Sends email through an HTTP email API with a Bearer API key.',
      baseUrl: mocks ? `${mocks}/email/v1` : 'https://email.example.com/v1',
      auth: { type: 'bearer' },
      actions: actionsOf('email'),
      mock: Boolean(mocks),
      credentialHint: mocks ? `MOCK_EMAIL_API_KEY in ${where}` : 'Your email API key',
    },
    {
      id: 'salesforce',
      preset: 'salesforce',
      type: 'rest',
      name: mocks ? 'Salesforce (mock org)' : 'Salesforce',
      description: 'Creates cases and records with the Salesforce REST API and an access token.',
      baseUrl: mocks ? `${mocks}/salesforce/services/data/v60.0` : 'https://your-instance.my.salesforce.com/services/data/v60.0',
      auth: { type: 'bearer' },
      actions: actionsOf('salesforce'),
      mock: Boolean(mocks),
      credentialHint: mocks ? `MOCK_SALESFORCE_TOKEN in ${where}` : 'An OAuth access token',
    },
  ];
}

/** One preset's connector settings, or null. */
export function presetFor(id, env, options) {
  const found = restPresets(env).find((p) => p.preset === id);
  if (!found) return null;
  return options ? { ...found, actions: actionsOf(id, options) } : found;
}

/**
 * Settings for an old app connection record (type slack, email or salesforce), as a REST preset:
 * {settings, credential: {value} | null, note}. Slack's incoming webhook URL can't become a bot
 * token, except for the local mock's, whose last path segment is the mock token.
 */
export function presetFromLegacy(record, secret, env = {}) {
  if (record.type === 'email') {
    // the old connector posted to apiUrl itself: its last segment becomes the action's path
    let base = null;
    let path = '/send';
    try {
      const url = new URL(String(record.config?.apiUrl || ''));
      const segments = url.pathname.replace(/\/+$/, '').split('/');
      path = `/${segments.pop() || ''}`;
      base = `${url.origin}${segments.join('/')}`;
    } catch (e) {
      // not a URL: the preset's defaults, without the credential
    }
    const preset = presetFor('email', env, { from: record.config?.from || EMAIL_FROM, path });
    return base
      ? { settings: { ...preset, baseUrl: base }, credential: secret || null }
      : { settings: presetFor('email', env), credential: null, note: 'The old API URL wasn\'t usable: check the base URL, then Connect.' };
  }
  if (record.type === 'salesforce') {
    const instance = String(record.config?.instanceUrl || '').replace(/\/$/, '');
    const preset = presetFor('salesforce', env);
    return {
      settings: { ...preset, baseUrl: instance ? `${instance}/services/data/v${record.config?.apiVersion || '60.0'}` : preset.baseUrl },
      credential: secret || null,
    };
  }
  // the old connection's channel becomes the default channel of post_message
  const channel = record.config?.channel || null;
  const preset = channel ? presetFor('slack', env, { channel }) : presetFor('slack', env);
  try {
    const url = new URL(secret || '');
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'slack' && parts[1] === 'services' && parts.length === 5) {
      return { settings: { ...preset, baseUrl: `${url.origin}/slack/api` }, credential: parts[4] };
    }
  } catch (e) {
    // not a URL
  }
  return {
    settings: preset,
    credential: null,
    note: 'Slack incoming webhooks became the Slack Web API: add a bot token (Connect).',
  };
}
