/*
 * Connections: shared, admin-connected credentials for third-party apps. Any automation can
 * use them by id. Credentials live in the secret store; workflows (and engines) never see them:
 * engine steps call POST /connections/{id}/actions/{action} and the gateway makes the request.
 */
import { own } from '../lib/own.js';
import { HttpError, iso, isPlainObject } from './http.js';

const sanitize = (text, max = 4000) => String(text ?? '').slice(0, max);

async function post(url, { headers = {}, body, fetchImpl }) {
  const response = await fetchImpl(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new HttpError(502, 'connection_failed', `The app answered HTTP ${response.status}`);
  try {
    return JSON.parse(text);
  } catch (e) {
    return { response: text.slice(0, 200) };
  }
}

export const CONNECTION_TYPES = {
  slack: {
    label: 'Slack',
    description: 'Posts messages through a Slack incoming webhook.',
    credential: { kind: 'webhook-url', label: 'Incoming webhook URL' },
    config: [{ name: 'channel', label: 'Channel', required: false }],
    actions: {
      async notify({ secret, input, fetchImpl }) {
        const text = sanitize(input.text || input.subject);
        if (!text) throw new HttpError(400, 'invalid_body', 'text is required');
        const blocks = [{ type: 'section', text: { type: 'mrkdwn', text } }];
        if (input.link) {
          blocks.push({
            type: 'actions',
            elements: [{
              type: 'button', text: { type: 'plain_text', text: sanitize(input.linkText || 'Open', 75) }, url: input.link, style: 'primary',
            }],
          });
        }
        await post(secret, { body: { text, blocks }, fetchImpl });
        return { ok: true };
      },
    },
    urls: ({ secret }) => [secret],
  },
  email: {
    label: 'Email',
    description: 'Sends email through an HTTP email API (Bearer API key).',
    credential: { kind: 'api-key', label: 'API key' },
    config: [
      { name: 'apiUrl', label: 'Send endpoint URL', required: true },
      { name: 'from', label: 'From address', required: true },
    ],
    actions: {
      async notify({
        config, secret, input, fetchImpl,
      }) {
        if (!input.to || !input.subject) throw new HttpError(400, 'invalid_body', 'to and subject are required');
        const result = await post(config.apiUrl, {
          headers: { authorization: `Bearer ${secret}` },
          body: {
            from: config.from, to: sanitize(input.to, 320), subject: sanitize(input.subject, 300), text: sanitize(input.text),
          },
          fetchImpl,
        });
        return { ok: true, id: result.id || null };
      },
    },
    urls: ({ config }) => [config.apiUrl],
  },
  salesforce: {
    label: 'Salesforce',
    description: 'Creates records with the Salesforce REST API (OAuth access token).',
    credential: { kind: 'token', label: 'Access token' },
    config: [
      { name: 'instanceUrl', label: 'Instance URL', required: true },
      { name: 'apiVersion', label: 'API version', required: false },
    ],
    actions: {
      async create_record({
        config, secret, input, fetchImpl,
      }) {
        if (!/^[A-Za-z][\w]{0,80}$/.test(input.object || '')) throw new HttpError(400, 'invalid_body', 'object must be an sObject name');
        if (!isPlainObject(input.fields)) throw new HttpError(400, 'invalid_body', 'fields must be an object');
        const base = config.instanceUrl.replace(/\/$/, '');
        const result = await post(`${base}/services/data/v${config.apiVersion || '60.0'}/sobjects/${input.object}/`, {
          headers: { authorization: `Bearer ${secret}` }, body: input.fields, fetchImpl,
        });
        return { ok: Boolean(result.success), id: result.id || null };
      },
    },
    urls: ({ config }) => [config.instanceUrl],
  },
};

export function describeTypes() {
  return Object.entries(CONNECTION_TYPES).map(([type, t]) => ({
    type,
    label: t.label,
    description: t.description,
    credentialLabel: t.credential.label,
    config: t.config,
    actions: Object.keys(t.actions),
  }));
}

/**
 * @param {Object} options
 * @param {Object} options.store
 * @param {Object} options.secrets - Secret store
 * @param {Function} options.checkUrl - Returns an error message for URLs that must not be called
 */
export function createConnections({
  store, secrets, checkUrl, fetchImpl = (...args) => fetch(...args), now = () => Date.now(),
}) {
  const key = (id) => `connection:${id}`;

  async function present(record) {
    const credential = record.credentialId ? await secrets.get(record.credentialId) : null;
    return {
      ...record,
      typeLabel: own(CONNECTION_TYPES, record.type)?.label || record.type,
      credentialLabel: own(CONNECTION_TYPES, record.type)?.credential.label,
      connected: Boolean(credential),
      credential: credential && {
        id: credential.id, masked: credential.masked, updatedAt: credential.updatedAt, updatedBy: credential.updatedBy,
      },
    };
  }

  function readConfig(type, config = {}) {
    if (!isPlainObject(config)) throw new HttpError(400, 'invalid_body', 'config must be an object');
    return Object.fromEntries(CONNECTION_TYPES[type].config.map(({ name, label, required }) => {
      const value = config[name];
      if (required && (typeof value !== 'string' || !value.trim())) throw new HttpError(400, 'invalid_body', `${label} is required`);
      if (value !== undefined && typeof value !== 'string') throw new HttpError(400, 'invalid_body', `${label} must be text`);
      return [name, value?.trim()];
    }).filter(([, v]) => v !== undefined));
  }

  const api = {
    async list() {
      const records = await store.list('connection:');
      return Promise.all(records.sort((a, b) => a.name.localeCompare(b.name)).map(present));
    },

    async get(id) {
      const record = await store.get(key(id));
      return record ? present(record) : null;
    },

    async create({
      id, type, name, config, mock = false, credential,
    }, user) {
      if (!own(CONNECTION_TYPES, type)) throw new HttpError(400, 'invalid_type', `Unknown connection type "${type}"`);
      if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new HttpError(400, 'invalid_id', 'id must be lowercase letters, digits or -');
      if (await store.get(key(id))) throw new HttpError(409, 'exists', `Connection "${id}" already exists`);
      if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'invalid_body', 'name is required');
      const at = iso(now());
      const record = {
        id,
        type,
        name: name.trim().slice(0, 120),
        config: readConfig(type, config),
        mock: Boolean(mock),
        credentialId: null,
        connectedBy: null,
        connectedAt: null,
        createdAt: at,
        createdBy: user?.name || null,
      };
      await store.put(key(id), record);
      if (credential) return api.setCredential(id, credential, user);
      return present(record);
    },

    async setCredential(id, value, user) {
      const record = await store.get(key(id));
      if (!record) throw new HttpError(404, 'connection_not_found', 'Connection not found');
      const { credential } = own(CONNECTION_TYPES, record.type);
      const secret = record.credentialId && await secrets.get(record.credentialId)
        ? await secrets.rotate(record.credentialId, value, user?.name)
        : await secrets.create({
          name: `${record.name}: ${credential.label}`, kind: credential.kind, owner: { type: 'connection', id }, value, user: user?.name,
        });
      const updated = await store.update(key(id), (r) => ({
        ...r, credentialId: secret.id, connectedBy: user?.name || null, connectedAt: iso(now()),
      }));
      return present(updated);
    },

    async removeCredential(id) {
      const record = await store.get(key(id));
      if (!record) throw new HttpError(404, 'connection_not_found', 'Connection not found');
      if (record.credentialId) await secrets.delete(record.credentialId);
      return present(await store.update(key(id), (r) => ({
        ...r, credentialId: null, connectedBy: null, connectedAt: null,
      })));
    },

    /**
     * Runs an action with the stored credential.
     * @param {string} id
     * @param {string} action - e.g. notify, create_record
     * @param {Object} input
     * @param {Object} [options] - {test: prefix messages with [TEST]}
     */
    async perform(id, action, input, { test = false } = {}) {
      const record = await store.get(key(id));
      if (!record) throw new HttpError(404, 'connection_not_found', `Connection "${id}" not found`);
      const type = own(CONNECTION_TYPES, record.type);
      const run = own(type.actions, action);
      if (!run) throw new HttpError(400, 'unsupported_action', `${type.label} connections don't support "${action}"`);
      const secret = await secrets.reveal(record.credentialId);
      if (!secret) throw new HttpError(409, 'not_connected', `Connection "${record.name}" has no credential`);
      const blocked = type.urls({ config: record.config, secret }).map(checkUrl).find(Boolean);
      if (blocked) throw new HttpError(400, 'blocked_target', `Connection target refused: ${blocked}`);
      const prefixed = { ...input };
      if (test) {
        ['subject', 'text'].forEach((field) => {
          if (prefixed[field]) prefixed[field] = `[TEST] ${prefixed[field]}`;
        });
        if (prefixed.fields?.Subject) prefixed.fields = { ...prefixed.fields, Subject: `[TEST] ${prefixed.fields.Subject}` };
      }
      return run({
        config: record.config, secret, input: prefixed, fetchImpl,
      });
    },
  };
  return api;
}
