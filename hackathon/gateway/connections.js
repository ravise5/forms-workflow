/*
 * Connections: shared, admin-connected credentials for third parties. Any automation can use them
 * by id. Credentials live in the secret store; workflows and engines never see them.
 * Two kinds:
 *   mcp                       an MCP server (Streamable HTTP) whose tools agent steps can use;
 *                             engines list and call its tools through
 *                             GET /connections/{id}/tools and POST /connections/{id}/tools/{tool}
 *   rest                      a custom REST connector (rest.js): base URL, auth and actions an
 *                             admin defines. call_action steps run an action
 *                             (POST /connections/{id}/actions/{action}); agent steps use the
 *                             actions as tools, through the same routes as MCP tools. Slack,
 *                             Email and Salesforce are REST presets (presets.js): `preset` names
 *                             the one a connector was made from.
 * The old app connections (types slack, email, salesforce) are migrated to the presets when the
 * gateway starts (migrateLegacy).
 * The gateway adds the credential to every request.
 */
import { connectMcp } from '../lib/mcp-client.js';
import { own } from '../lib/own.js';
import { HttpError, iso, isPlainObject } from './http.js';
import { PRESET_IDS, presetFor, presetFromLegacy } from './presets.js';
import {
  actionTool, createTokenCache, credentialFromCurl, curlOrigin, executeAction, parseCurl, parseCurlConnector, readAction,
  readActions, readRestConfig,
} from './rest.js';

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

// the old app connection types, migrated to REST presets
const LEGACY_TYPES = ['slack', 'email', 'salesforce'];

export function describeTypes() {
  return [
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
  store, secrets, checkUrl, env = {}, checkHost = async () => null, fetchImpl = (...args) => fetch(...args), now = () => Date.now(),
  tokens = createTokenCache({ now }),
}) {
  const key = (id) => `connection:${id}`;
  // connection id → the REST preset it was made from, for migrating old workflow steps
  const presets = new Map();

  async function present(record) {
    const credential = record.credentialId ? await secrets.get(record.credentialId) : null;
    const mcp = record.type === 'mcp';
    const rest = record.type === 'rest';
    let typeLabel = record.type;
    let credentialLabel = null;
    if (mcp) {
      typeLabel = 'MCP server';
      credentialLabel = { bearer: 'Bearer token', headers: 'Header values' }[record.auth?.type] || null;
    }
    if (rest) {
      typeLabel = record.preset ? 'REST API (preset)' : 'Custom REST connector';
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
  async function createRest(input, user) {
    let body = input;
    // a preset fills what isn't given: base URL, auth, actions, name
    if (body.preset !== undefined) {
      const preset = PRESET_IDS.includes(body.preset) && presetFor(body.preset, env);
      if (!preset) throw new HttpError(400, 'invalid_preset', `preset must be one of ${PRESET_IDS.join(', ')}`);
      body = {
        ...body,
        id: body.id ?? preset.id,
        name: body.name ?? preset.name,
        description: body.description ?? preset.description,
        baseUrl: body.baseUrl ?? preset.baseUrl,
        auth: body.auth ?? preset.auth,
        actions: body.actions ?? preset.actions,
        mock: body.mock ?? preset.mock,
      };
    }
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
      ...(body.preset && { preset: body.preset }),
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
    if (record.preset) presets.set(id, record.preset);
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
      if (LEGACY_TYPES.includes(body?.type)) {
        throw new HttpError(400, 'invalid_type', `"${body.type}" connections are REST presets now: POST {"type": "rest", "preset": "${body.type}", "credential": …}`);
      }
      throw new HttpError(400, 'invalid_type', 'type must be "mcp" or "rest"');
    },

    async setCredential(id, value, user) {
      const record = await load(id);
      if (record.type !== 'mcp' && record.type !== 'rest') throw new HttpError(400, 'invalid_type', `"${record.name}" can't take a credential`);
      const secret = record.type === 'mcp' ? await storeMcpCredential(record, value, user) : await storeRestCredential(record, value, user);
      // errors seen with the old credential no longer say anything
      return present(await store.update(key(id), (r) => ({
        ...r, credentialId: secret.id, connectedBy: user?.name || null, connectedAt: iso(now()), discoveryError: null, lastTest: null,
      })));
    },

    /**
     * Turns the old app connections (slack, email, salesforce) into REST presets, keeping their id,
     * name and, where it fits, their credential. Run when the gateway starts. A record that can't
     * be migrated is left as it is (and logged by the caller); the gateway still starts.
     * @returns {Promise<Array<{id, note?, error?}>>} What was migrated
     */
    async migrateLegacy() {
      const records = (await store.list('connection:')).filter((r) => LEGACY_TYPES.includes(r.type));
      const done = [];
      // one at a time: each writes the store and the secret store
      // eslint-disable-next-line no-restricted-syntax
      for (const record of records) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const secret = record.credentialId ? await secrets.reveal(record.credentialId) : null;
          let { settings, credential, note } = presetFromLegacy(record, secret, env);
          let config;
          try {
            config = readRestConfig(settings);
          } catch (e) {
            // a URL the REST connector refuses (e.g. with a query): the preset's defaults, no credential
            settings = presetFor(settings.preset, env);
            config = readRestConfig(settings);
            credential = null;
            note = `The old URL can't be a base URL (${e.message}): check it, then Connect.`;
          }
          const next = {
            id: record.id,
            type: 'rest',
            preset: settings.preset,
            name: record.name,
            description: settings.description,
            ...config,
            actions: readActions(settings.actions, { auth: config.auth }),
            mock: Boolean(record.mock),
            credentialId: null,
            lastTest: null,
            connectedBy: null,
            connectedAt: null,
            createdAt: record.createdAt,
            createdBy: record.createdBy || null,
            migratedFrom: record.type,
          };
          if (credential) {
            // eslint-disable-next-line no-await-in-loop
            next.credentialId = (await storeRestCredential(next, credential, { name: record.connectedBy })).id;
            Object.assign(next, { connectedBy: record.connectedBy, connectedAt: record.connectedAt });
          }
          // eslint-disable-next-line no-await-in-loop
          await store.put(key(record.id), next);
          // only now: the old secret (a webhook URL, a key) is gone once the new record is stored
          // eslint-disable-next-line no-await-in-loop
          if (record.credentialId) await secrets.delete(record.credentialId);
          presets.set(record.id, settings.preset);
          done.push({ id: record.id, ...(note && { note }) });
        } catch (e) {
          done.push({ id: record.id, error: e.message });
        }
      }
      return done;
    },

    /** The preset a connection was made from ('slack', 'email', 'salesforce'), or null. */
    presetOf(id) {
      return presets.get(id) ?? null;
    },

    /** Loads the preset index (call once at startup, after migrateLegacy). */
    async indexPresets() {
      presets.clear();
      (await store.list('connection:')).forEach((r) => {
        if (r.preset) presets.set(r.id, r.preset);
      });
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
      presets.delete(id);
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
        // remembered, so the Connections screen can say what's wrong
        await store.update(key(id), (r) => ({ ...r, discoveryError: { at: iso(now()), message: String(e.message).slice(0, 300) } }));
        if (e instanceof HttpError) throw e;
        throw new HttpError(502, 'discovery_failed', `Couldn't list the tools of "${record.name}": ${e.message}`);
      }
      return present(await store.update(key(id), (r) => ({
        ...r,
        server: { name: server.name || null, title: server.title || null, version: server.version || null },
        tools,
        discoveredAt: iso(now()),
        discoveryError: null,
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
