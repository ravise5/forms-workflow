/*
 * Connections: shared, admin-connected credentials for third parties. Any automation can use them
 * by id. Credentials live in the secret store; workflows and engines never see them.
 * Two kinds:
 *   slack, email, salesforce  app APIs with fixed actions (notify, create_record); engines call
 *                             POST /connections/{id}/actions/{action}
 *   mcp                       an MCP server (Streamable HTTP) whose tools agent steps can use;
 *                             engines list and call its tools through
 *                             GET /connections/{id}/tools and POST /connections/{id}/tools/{tool}
 * The gateway adds the credential to every request.
 */
import { connectMcp } from '../lib/mcp-client.js';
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

export const AUTH_TYPES = ['none', 'bearer', 'headers'];
const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,59}$/i;
// headers the gateway sets itself, or that would let a credential pose as something else
const RESERVED_HEADERS = new Set(['content-type', 'accept', 'host', 'content-length', 'mcp-session-id', 'mcp-protocol-version']);
const MAX_TOOLS = 100;
const MAX_RESULT = 20000;

const slug = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  .slice(0, 40);

/** Keeps what's useful about a tool, and bounds its size. */
function readTool(tool) {
  return {
    name: String(tool.name).slice(0, 120),
    title: tool.title ? String(tool.title).slice(0, 200) : null,
    description: String(tool.description || '').slice(0, 1000),
    inputSchema: isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
  };
}

/** Truncates big tool results, so traces and model prompts stay bounded. */
export function boundResult(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if ((text || '').length <= MAX_RESULT) return value;
  return { truncated: true, text: text.slice(0, MAX_RESULT) };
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
  return [
    ...Object.entries(CONNECTION_TYPES).map(([type, t]) => ({
      type,
      label: t.label,
      description: t.description,
      credentialLabel: t.credential.label,
      config: t.config,
      actions: Object.keys(t.actions),
    })),
    {
      type: 'mcp',
      label: 'MCP server',
      description: 'Any MCP server (Streamable HTTP). Agent steps can use its tools.',
      auth: AUTH_TYPES,
    },
  ];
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
    const mcp = record.type === 'mcp';
    return {
      ...record,
      typeLabel: mcp ? 'MCP server' : own(CONNECTION_TYPES, record.type)?.label || record.type,
      credentialLabel: mcp ? { bearer: 'Bearer token', headers: 'Header values' }[record.auth?.type] || null : own(CONNECTION_TYPES, record.type)?.credential.label,
      connected: (mcp && record.auth?.type === 'none') || Boolean(credential),
      credential: credential && {
        id: credential.id, masked: credential.masked, updatedAt: credential.updatedAt, updatedBy: credential.updatedBy,
      },
    };
  }

  async function load(id, type) {
    const record = typeof id === 'string' ? await store.get(key(id)) : null;
    if (!record) throw new HttpError(404, 'connection_not_found', `Connection "${id}" not found`);
    if (type === 'mcp' && record.type !== 'mcp') throw new HttpError(400, 'not_mcp', `"${record.name}" isn't an MCP server`);
    return record;
  }

  function readUrl(value) {
    let url;
    try {
      url = new URL(value);
    } catch (e) {
      throw new HttpError(400, 'invalid_body', 'url must be the http(s) URL of an MCP server');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'invalid_body', 'url must be the http(s) URL of an MCP server');
    const blocked = checkUrl(url.href);
    if (blocked) throw new HttpError(400, 'blocked_target', `MCP server URL refused: ${blocked}`);
    return url.href;
  }

  function readAuth(auth = { type: 'none' }) {
    if (!isPlainObject(auth) || !AUTH_TYPES.includes(auth.type)) {
      throw new HttpError(400, 'invalid_body', `auth.type must be one of ${AUTH_TYPES.join(', ')}`);
    }
    if (auth.type !== 'headers') return { type: auth.type };
    const headers = Array.isArray(auth.headers) ? auth.headers.map((h) => String(h).toLowerCase()) : [];
    if (!headers.length || headers.some((h) => !HEADER_NAME.test(h) || RESERVED_HEADERS.has(h))) {
      throw new HttpError(400, 'invalid_body', 'auth.headers must list header names, e.g. ["x-api-key"]');
    }
    return { type: 'headers', headers: [...new Set(headers)] };
  }

  /** The secret for an MCP connection: a token, or a JSON object of header values. */
  function readMcpCredential(auth, value) {
    if (auth.type === 'bearer') {
      if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'invalid_secret', 'Paste the Bearer token');
      return { kind: 'token', label: 'Bearer token', value: value.trim() };
    }
    if (auth.type === 'headers') {
      let values = value;
      if (typeof value === 'string') {
        try {
          values = JSON.parse(value);
        } catch (e) {
          values = null;
        }
      }
      if (!isPlainObject(values)) throw new HttpError(400, 'invalid_secret', 'Give a value for each header');
      const normalized = Object.fromEntries(Object.entries(values).map(([k, v]) => [k.toLowerCase(), String(v ?? '').trim()]));
      const missing = auth.headers.filter((h) => !normalized[h]);
      if (missing.length) throw new HttpError(400, 'invalid_secret', `Give a value for ${missing.join(', ')}`);
      return {
        kind: 'headers', label: 'Custom headers', value: JSON.stringify(Object.fromEntries(auth.headers.map((h) => [h, normalized[h]]))),
      };
    }
    throw new HttpError(400, 'invalid_secret', 'This MCP server needs no credential (auth: none)');
  }

  async function storeMcpCredential(record, value, user) {
    const credential = readMcpCredential(record.auth, value);
    const existing = record.credentialId && await secrets.get(record.credentialId);
    if (existing && existing.kind === credential.kind) return secrets.rotate(record.credentialId, credential.value, user?.name);
    if (existing) await secrets.delete(record.credentialId);
    return secrets.create({
      name: `${record.name}: ${credential.label}`, kind: credential.kind, owner: { type: 'connection', id: record.id }, value: credential.value, user: user?.name,
    });
  }

  async function mcpSession(record) {
    const blocked = checkUrl(record.url);
    if (blocked) throw new HttpError(400, 'blocked_target', `MCP server URL refused: ${blocked}`);
    let headers = {};
    if (record.auth?.type !== 'none') {
      const secret = await secrets.reveal(record.credentialId);
      if (!secret) throw new HttpError(409, 'not_connected', `Connection "${record.name}" has no credential`);
      headers = record.auth.type === 'bearer' ? { authorization: `Bearer ${secret}` } : JSON.parse(secret);
    }
    return connectMcp(record.url, { headers, fetchImpl });
  }

  /** Runs `use(session)` in an MCP session, and ends the session afterwards. */
  async function withMcp(record, use) {
    const mcp = await mcpSession(record);
    try {
      return await use(mcp);
    } finally {
      await mcp.close();
    }
  }

  /**
   * Registers an MCP server.
   * @param {Object} body - {id?, name, description?, url, auth: {type, headers?}, credential?, mock?}
   */
  async function createMcp(body, user) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) {
      throw new HttpError(400, 'invalid_body', 'name is required (max 120 characters)');
    }
    const id = body.id === undefined ? slug(body.name) : body.id;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new HttpError(400, 'invalid_id', 'id must be lowercase letters, digits or -, starting with a letter');
    if (await store.get(key(id))) throw new HttpError(409, 'exists', `A connection with id "${id}" already exists`);
    const at = iso(now());
    const record = {
      id,
      type: 'mcp',
      name: body.name.trim(),
      description: String(body.description || '').slice(0, 500),
      transport: 'streamable-http',
      url: readUrl(body.url),
      auth: readAuth(body.auth),
      mock: Boolean(body.mock),
      credentialId: null,
      server: null,
      tools: [],
      discoveredAt: null,
      lastTest: null,
      connectedBy: null,
      connectedAt: null,
      createdAt: at,
      createdBy: user?.name || null,
    };
    if (record.auth.type === 'none' || body.credential) Object.assign(record, { connectedBy: user?.name || null, connectedAt: at });
    if (record.auth.type !== 'none' && body.credential) record.credentialId = (await storeMcpCredential(record, body.credential, user)).id;
    await store.put(key(id), record);
    return present(record);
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

    async create(body, user) {
      if (body?.type === 'mcp') return createMcp(body, user);
      const {
        id, type, name, config, mock = false, credential,
      } = body || {};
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
      const record = await load(id);
      if (record.type === 'mcp') {
        const secret = await storeMcpCredential(record, value, user);
        return present(await store.update(key(id), (r) => ({
          ...r, credentialId: secret.id, connectedBy: user?.name || null, connectedAt: iso(now()),
        })));
      }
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
      const record = await load(id);
      if (record.credentialId) await secrets.delete(record.credentialId);
      return present(await store.update(key(id), (r) => ({
        ...r, credentialId: null, connectedBy: null, connectedAt: null,
      })));
    },

    /** Edits an MCP connection: {name, description, url, auth, credential}. */
    async update(id, body, user) {
      const record = await load(id, 'mcp');
      const changes = {};
      if (body.name !== undefined) {
        if (typeof body.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'invalid_body', 'name is required');
        changes.name = body.name.trim().slice(0, 120);
      }
      if (body.description !== undefined) changes.description = String(body.description).slice(0, 500);
      if (body.url !== undefined) changes.url = readUrl(body.url);
      if (body.auth !== undefined) changes.auth = readAuth(body.auth);
      let { credentialId } = record;
      const authChanged = changes.auth && JSON.stringify(changes.auth) !== JSON.stringify(record.auth);
      // the credential was given for that server: never send it to another one
      const urlChanged = changes.url && new URL(changes.url).origin !== new URL(record.url).origin;
      const dropped = (authChanged || urlChanged) && credentialId;
      if (dropped) {
        await secrets.delete(credentialId);
        credentialId = null;
      }
      const next = {
        ...record,
        ...changes,
        credentialId,
        ...(dropped && { connectedBy: null, connectedAt: null }),
        // tools discovered on another server don't apply
        ...(urlChanged && { tools: [], discoveredAt: null, server: null }),
      };
      if (body.credential) {
        next.credentialId = (await storeMcpCredential(next, body.credential, user)).id;
        Object.assign(next, { connectedBy: user?.name || null, connectedAt: iso(now()) });
      }
      return present(await store.update(key(id), () => next));
    },

    async remove(id) {
      const record = await load(id);
      if (record.credentialId) await secrets.delete(record.credentialId);
      await store.delete(key(id));
      return { deleted: true };
    },

    /** Connects to an MCP server, lists its tools and remembers them. */
    async discover(id) {
      const record = await load(id, 'mcp');
      let server;
      let tools;
      try {
        await withMcp(record, async (mcp) => {
          server = mcp.serverInfo;
          tools = (await mcp.listTools()).slice(0, MAX_TOOLS).map(readTool);
        });
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(502, 'discovery_failed', `Couldn't list the tools of "${record.name}": ${e.message}`);
      }
      return present(await store.update(key(id), (r) => ({
        ...r,
        server: { name: server.name || null, title: server.title || null, version: server.version || null },
        tools,
        discoveredAt: iso(now()),
      })));
    },

    /** An MCP connection's tools, discovering them on first use. */
    async listTools(id) {
      const record = await load(id, 'mcp');
      if (record.discoveredAt) return record.tools;
      return (await api.discover(id)).tools;
    },

    /**
     * Calls an MCP tool with the stored credential. Tool errors are returned (isError), not thrown.
     * @param {Object} [options] - {test: marks the call as part of a test run (MCP _meta)}
     * @returns {Promise<{isError: boolean, result, durationMs: number}>}
     */
    async callTool(id, tool, args, { test = false } = {}) {
      const record = await load(id, 'mcp');
      if (typeof tool !== 'string' || !tool) throw new HttpError(400, 'invalid_body', 'tool is required');
      if (args !== undefined && args !== null && !isPlainObject(args)) throw new HttpError(400, 'invalid_body', 'arguments must be an object');
      const started = now();
      let outcome;
      try {
        outcome = await withMcp(record, (mcp) => mcp.callTool(tool, args || {}, { meta: test ? { 'com.adobe.forms/test': true } : undefined }));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(502, 'tool_call_failed', `${record.name}: ${e.message}`);
      }
      return { isError: outcome.isError, result: boundResult(outcome.result), durationMs: now() - started };
    },

    /** Test call from the app; remembers the outcome. */
    async test(id, tool, args) {
      let outcome;
      let lastTest;
      try {
        outcome = await api.callTool(id, tool, args);
        lastTest = {
          at: iso(now()), ok: !outcome.isError, tool, durationMs: outcome.durationMs,
        };
      } catch (e) {
        lastTest = {
          at: iso(now()), ok: false, tool, error: e.message,
        };
        await store.update(key(id), (r) => ({ ...r, lastTest }));
        throw e;
      }
      await store.update(key(id), (r) => ({ ...r, lastTest }));
      return { ...outcome, connection: await api.get(id) };
    },

    /**
     * Runs an action with the stored credential.
     * @param {string} id
     * @param {string} action - e.g. notify, create_record
     * @param {Object} input
     * @param {Object} [options] - {test: prefix messages with [TEST]}
     */
    async perform(id, action, input, { test = false } = {}) {
      const record = await load(id);
      if (record.type === 'mcp') throw new HttpError(400, 'unsupported_action', `"${record.name}" is an MCP server: use an agent step to call its tools`);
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

/** Whether a tool filter ({mode: all | selected | except, names}) lets a tool through. */
export function toolAllowed(filter, name) {
  const names = Array.isArray(filter?.names) ? filter.names : [];
  if (filter?.mode === 'selected') return names.includes(name);
  if (filter?.mode === 'except') return !names.includes(name);
  return true;
}
