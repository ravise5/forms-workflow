/*
 * Connections: shared, admin-connected credentials for third parties. Any automation can use them
 * by id. Credentials live in the secret store; workflows and engines never see them.
 * Two kinds:
 *   slack, email, salesforce  app APIs with fixed actions (notify, create_record); engines call
 *                             POST /connections/{id}/actions/{action}
 *   mcp                       an MCP server (Streamable HTTP) whose tools agent steps can use;
 *                             engines list and call its tools through
 *                             GET /connections/{id}/tools and POST /connections/{id}/tools/{tool}
 *   rest                      a custom REST connector (rest.js): base URL, auth and actions an
 *                             admin defines. call_action steps run an action
 *                             (POST /connections/{id}/actions/{action}); agent steps use the
 *                             actions as tools, through the same routes as MCP tools
 * The gateway adds the credential to every request.
 */
import { connectMcp } from '../lib/mcp-client.js';
import { own } from '../lib/own.js';
import { HttpError, iso, isPlainObject } from './http.js';
import {
  actionTool, createTokenCache, credentialFromCurl, curlOrigin, executeAction, parseCurl, parseCurlConnector, readAction,
  readActions, readRestConfig,
} from './rest.js';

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
    {
      type: 'rest',
      label: 'Custom REST connector',
      description: 'Any REST API: you define the actions. call_action steps run them; agent steps can use them as tools.',
      auth: ['none', 'api_key', 'bearer', 'basic', 'oauth2'],
    },
  ];
}

/** Which secret a REST connector's auth needs, and how it's shown. */
const REST_CREDENTIALS = {
  api_key: { kind: 'api-key', label: 'API key' },
  bearer: { kind: 'token', label: 'Bearer token' },
  basic: { kind: 'basic', label: 'User name and password' },
  oauth2: { kind: 'oauth-client', label: 'OAuth client ID and secret' },
};

function readRestCredential(auth, value) {
  const spec = own(REST_CREDENTIALS, auth.type);
  if (!spec) throw new HttpError(400, 'invalid_secret', 'This connector needs no credential (auth: none)');
  let values = value;
  if (['basic', 'oauth2'].includes(auth.type) && typeof value === 'string') {
    try {
      values = JSON.parse(value);
    } catch (e) {
      values = null;
    }
  }
  if (auth.type === 'basic') {
    if (!isPlainObject(values) || typeof values.username !== 'string' || !values.username.trim() || typeof values.password !== 'string' || !values.password) {
      throw new HttpError(400, 'invalid_secret', 'Give the user name and the password');
    }
    return { ...spec, value: JSON.stringify({ username: values.username.trim(), password: values.password }) };
  }
  if (auth.type === 'oauth2') {
    if (!isPlainObject(values) || typeof values.clientId !== 'string' || !values.clientId.trim() || typeof values.clientSecret !== 'string' || !values.clientSecret) {
      throw new HttpError(400, 'invalid_secret', 'Give the client ID and the client secret');
    }
    return { ...spec, value: JSON.stringify({ clientId: values.clientId.trim(), clientSecret: values.clientSecret }) };
  }
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'invalid_secret', `Paste the ${spec.label.toLowerCase()}`);
  // it's sent as a header or query value: no line breaks or other control characters
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value.trim())) throw new HttpError(400, 'invalid_secret', `The ${spec.label.toLowerCase()} can't contain line breaks or control characters`);
  return { ...spec, value: value.trim() };
}

/**
 * @param {Object} options
 * @param {Object} options.store
 * @param {Object} options.secrets - Secret store
 * @param {Function} options.checkUrl - Returns an error message for URLs that must not be called
 */
export function createConnections({
  store, secrets, checkUrl, checkHost = async () => null, fetchImpl = (...args) => fetch(...args), now = () => Date.now(),
  tokens = createTokenCache({ now }),
}) {
  const key = (id) => `connection:${id}`;

  async function present(record) {
    const credential = record.credentialId ? await secrets.get(record.credentialId) : null;
    const mcp = record.type === 'mcp';
    const rest = record.type === 'rest';
    let typeLabel = own(CONNECTION_TYPES, record.type)?.label || record.type;
    let credentialLabel = own(CONNECTION_TYPES, record.type)?.credential.label;
    if (mcp) {
      typeLabel = 'MCP server';
      credentialLabel = { bearer: 'Bearer token', headers: 'Header values' }[record.auth?.type] || null;
    }
    if (rest) {
      typeLabel = 'Custom REST connector';
      credentialLabel = own(REST_CREDENTIALS, record.auth?.type)?.label || null;
    }
    return {
      ...record,
      typeLabel,
      credentialLabel,
      // REST actions as agent tools (name, description, JSON schema from the parameters)
      ...(rest && { tools: (record.actions || []).map(actionTool) }),
      connected: ((mcp || rest) && record.auth?.type === 'none') || Boolean(credential),
      credential: credential && {
        id: credential.id, masked: credential.masked, updatedAt: credential.updatedAt, updatedBy: credential.updatedBy,
      },
    };
  }

  async function load(id, type) {
    const record = typeof id === 'string' ? await store.get(key(id)) : null;
    if (!record) throw new HttpError(404, 'connection_not_found', `Connection "${id}" not found`);
    if (type === 'mcp' && record.type !== 'mcp') throw new HttpError(400, 'not_mcp', `"${record.name}" isn't an MCP server`);
    if (type === 'rest' && record.type !== 'rest') throw new HttpError(400, 'not_rest', `"${record.name}" isn't a custom REST connector`);
    return record;
  }

  async function storeRestCredential(record, value, user) {
    const credential = readRestCredential(record.auth, value);
    const existing = record.credentialId && await secrets.get(record.credentialId);
    if (existing && existing.kind === credential.kind) return secrets.rotate(record.credentialId, credential.value, user?.name);
    if (existing) await secrets.delete(record.credentialId);
    return secrets.create({
      name: `${record.name}: ${credential.label}`, kind: credential.kind, owner: { type: 'connection', id: record.id }, value: credential.value, user: user?.name,
    });
  }

  function readRestSettings(body, current = {}) {
    const config = readRestConfig({
      baseUrl: body.baseUrl ?? current.baseUrl,
      auth: body.auth ?? current.auth,
      defaultHeaders: body.defaultHeaders ?? current.defaultHeaders,
      timeoutMs: body.timeoutMs ?? current.timeoutMs,
    });
    const blocked = checkUrl(config.baseUrl) || (config.auth.tokenUrl && checkUrl(config.auth.tokenUrl));
    if (blocked) throw new HttpError(400, 'blocked_target', `URL refused: ${blocked}`);
    return config;
  }

  /**
   * Creates a custom REST connector.
   * @param {Object} body - {id?, name, description?, baseUrl, auth, defaultHeaders?, timeoutMs?,
   *   actions?, credential?, mock?, curl?: {command, storeCredential}}. With `curl` and
   *   storeCredential: true, the credential is taken from the command (the user agreed to store
   *   it); it's never put in the action, returned or logged.
   */
  async function createRest(body, user) {
    if (body.curl !== undefined) {
      if (!isPlainObject(body.curl) || typeof body.curl.command !== 'string') throw new HttpError(400, 'invalid_body', 'curl must be {command, storeCredential}');
      if (body.curl.storeCredential === true && !body.credential) {
        const { auth, baseUrl } = readRestConfig({ baseUrl: body.baseUrl, auth: body.auth });
        // a credential only ever goes back to the host it was written for
        if (curlOrigin(body.curl.command) !== new URL(baseUrl).origin) {
          throw new HttpError(400, 'invalid_secret', `The credential in the cURL command is for ${curlOrigin(body.curl.command)}, not ${new URL(baseUrl).origin}: it wasn't stored`);
        }
        const found = auth.type === 'none' ? null : credentialFromCurl(body.curl.command, auth);
        if (!found) throw new HttpError(400, 'invalid_secret', 'No credential for this sign-in type was found in the cURL command');
        return createRest({ ...body, curl: undefined, credential: found }, user);
      }
    }
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) {
      throw new HttpError(400, 'invalid_body', 'name is required (max 120 characters)');
    }
    const id = body.id === undefined || body.id === '' ? slug(body.name) : body.id;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new HttpError(400, 'invalid_id', 'id must be lowercase letters, digits or -, starting with a letter');
    if (await store.get(key(id))) throw new HttpError(409, 'exists', `A connection with id "${id}" already exists`);
    const config = readRestSettings(body);
    const at = iso(now());
    const record = {
      id,
      type: 'rest',
      name: body.name.trim(),
      description: String(body.description || '').slice(0, 500),
      ...config,
      actions: readActions(body.actions, { auth: config.auth }),
      mock: Boolean(body.mock),
      credentialId: null,
      lastTest: null,
      connectedBy: null,
      connectedAt: null,
      createdAt: at,
      createdBy: user?.name || null,
    };
    if (record.auth.type === 'none' || body.credential) Object.assign(record, { connectedBy: user?.name || null, connectedAt: at });
    if (record.auth.type !== 'none' && body.credential) record.credentialId = (await storeRestCredential(record, body.credential, user)).id;
    await store.put(key(id), record);
    return present(record);
  }

  async function updateRest(record, body, user) {
    const changes = {};
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'invalid_body', 'name is required');
      changes.name = body.name.trim().slice(0, 120);
    }
    if (body.description !== undefined) changes.description = String(body.description).slice(0, 500);
    if (['baseUrl', 'auth', 'defaultHeaders', 'timeoutMs'].some((k) => body[k] !== undefined)) Object.assign(changes, readRestSettings(body, record));
    if (body.actions !== undefined) changes.actions = readActions(body.actions, { auth: changes.auth || record.auth });
    else if (changes.auth) readActions(record.actions, { auth: changes.auth });
    let { credentialId } = record;
    // the credential was given for that server and that kind of auth: never send it elsewhere
    const moved = (changes.baseUrl && new URL(changes.baseUrl).origin !== new URL(record.baseUrl).origin)
      || (changes.auth && JSON.stringify(changes.auth) !== JSON.stringify(record.auth));
    const dropped = moved && credentialId;
    if (dropped) {
      await secrets.delete(credentialId);
      credentialId = null;
    }
    const next = {
      ...record, ...changes, credentialId, ...(dropped && { connectedBy: null, connectedAt: null }),
    };
    if (body.credential) {
      next.credentialId = (await storeRestCredential(next, body.credential, user)).id;
      Object.assign(next, { connectedBy: user?.name || null, connectedAt: iso(now()) });
    }
    return present(await store.update(key(record.id), () => next));
  }

  /** Runs a REST action with the stored credential: {ok, status, output, error, request (masked), response, durationMs}. */
  async function runRest(record, actionName, input, { test = false, idempotencyKey } = {}) {
    const action = (record.actions || []).find((a) => a.name === actionName);
    if (!action) throw new HttpError(404, 'action_not_found', `"${record.name}" has no action "${actionName}"`);
    const credential = record.credentialId ? await secrets.get(record.credentialId) : null;
    const secret = record.auth.type === 'none' ? null : await secrets.reveal(record.credentialId);
    return executeAction({
      connection: record,
      action,
      input,
      secret,
      secretVersion: credential?.updatedAt || '',
      checkUrl,
      checkHost,
      fetchImpl,
      tokens,
      idempotencyKey,
      test,
      now,
    });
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
    const blocked = checkUrl(record.url) || await checkHost(new URL(record.url).hostname);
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
      if (body?.type === 'rest') return createRest(body, user);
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
      if (record.type === 'mcp' || record.type === 'rest') {
        const secret = record.type === 'mcp' ? await storeMcpCredential(record, value, user) : await storeRestCredential(record, value, user);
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

    /**
     * Edits an MCP connection ({name, description, url, auth, credential}) or a REST connector
     * ({name, description, baseUrl, auth, defaultHeaders, timeoutMs, actions, credential}).
     */
    async update(id, body, user) {
      const found = await load(id);
      if (found.type === 'rest') return updateRest(found, body || {}, user);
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
      const found = await load(id);
      // a REST connector's actions are defined in the app, not discovered
      if (found.type === 'rest') return present(found);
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

    /** An MCP connection's tools (discovered on first use), or a REST connector's actions as tools. */
    async listTools(id) {
      const record = await load(id);
      if (record.type === 'rest') return (record.actions || []).map(actionTool);
      if (record.type !== 'mcp') throw new HttpError(400, 'not_mcp', `"${record.name}" has no tools`);
      if (record.discoveredAt) return record.tools;
      return (await api.discover(id)).tools;
    },

    /** Saves one REST action (adds it, or replaces the one with that name, or `previous`). */
    async saveAction(id, body, { previous } = {}) {
      const record = await load(id, 'rest');
      const action = readAction(body, { auth: record.auth });
      const replaced = previous || action.name;
      const others = (record.actions || []).filter((a) => a.name !== replaced);
      if (others.some((a) => a.name === action.name)) throw new HttpError(409, 'exists', `There's already an action "${action.name}"`);
      const index = (record.actions || []).findIndex((a) => a.name === replaced);
      const actions = [...others];
      actions.splice(index < 0 ? actions.length : index, 0, action);
      return present(await store.update(key(id), (r) => ({ ...r, actions: readActions(actions, { auth: r.auth }) })));
    },

    async removeAction(id, name) {
      const record = await load(id, 'rest');
      if (!(record.actions || []).some((a) => a.name === name)) throw new HttpError(404, 'action_not_found', `No action "${name}"`);
      return present(await store.update(key(id), (r) => ({ ...r, actions: r.actions.filter((a) => a.name !== name) })));
    },

    /** A new connector from a cURL command: settings, first action, the credential found (masked only). */
    async importCurlConnector(command) {
      if (typeof command !== 'string' || !command.trim() || command.length > 20000) throw new HttpError(400, 'invalid_body', 'Paste a cURL command');
      const draft = parseCurlConnector(command);
      const blocked = checkUrl(draft.connector.baseUrl);
      if (blocked) draft.notes.unshift(`The base URL would be refused: ${blocked}`);
      const id = slug(draft.connector.name);
      return { ...draft, connector: { ...draft.connector, id: (await store.get(key(id))) ? '' : id } };
    },

    /** Reads a cURL command into an action draft (parsing only). */
    async importCurl(id, command) {
      const record = await load(id, 'rest');
      if (typeof command !== 'string' || !command.trim() || command.length > 20000) throw new HttpError(400, 'invalid_body', 'Paste a cURL command');
      return parseCurl(command, { baseUrl: record.baseUrl, auth: record.auth });
    },

    /**
     * Runs a REST action for a workflow step.
     * @returns {Promise<Object>} See rest.js executeAction
     */
    async runAction(id, actionName, input, options = {}) {
      return runRest(await load(id, 'rest'), actionName, input, options);
    },

    /**
     * Calls an MCP tool with the stored credential. Tool errors are returned (isError), not thrown.
     * @param {Object} [options] - {test: marks the call as part of a test run (MCP _meta)}
     * @returns {Promise<{isError: boolean, result, durationMs: number}>}
     */
    async callTool(id, tool, args, { test = false, idempotencyKey } = {}) {
      const found = await load(id);
      if (found.type === 'rest') {
        // an agent's tool call: HTTP failures are the tool's answer, so the agent can react
        if (args !== undefined && args !== null && !isPlainObject(args)) throw new HttpError(400, 'invalid_body', 'arguments must be an object');
        const outcome = await runRest(found, tool, args || {}, { test, idempotencyKey });
        return {
          isError: !outcome.ok,
          result: outcome.ok ? outcome.output : { error: outcome.error, status: outcome.status, body: outcome.response?.body ?? null },
          durationMs: outcome.durationMs,
          http: { method: outcome.request.method, url: outcome.request.url, status: outcome.status },
        };
      }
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

    /** Test call from the app; remembers the outcome. REST: the exact request (masked) and the response. */
    async test(id, tool, args) {
      const found = await load(id);
      if (found.type === 'rest') {
        let result;
        try {
          result = await runRest(found, tool, args || {}, { test: true });
        } catch (e) {
          await store.update(key(id), (r) => ({
            ...r,
            lastTest: {
              at: iso(now()), ok: false, tool, error: e.message,
            },
          }));
          throw e;
        }
        await store.update(key(id), (r) => ({
          ...r,
          lastTest: {
            at: iso(now()),
            ok: result.ok,
            tool,
            status: result.status,
            durationMs: result.durationMs,
            ...(result.error && { error: result.error }),
          },
        }));
        return { ...result, isError: !result.ok, connection: await api.get(id) };
      }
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
      if (record.type === 'rest') throw new HttpError(400, 'unsupported_action', `"${record.name}" is a custom REST connector: use a call_action step`);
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
