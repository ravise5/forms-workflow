/*
 * Custom REST connectors: a connection an admin configures by hand (base URL, auth, default
 * headers, timeout) with actions they define (method, path with {{param}} placeholders, query,
 * headers, JSON body template, parameters, response mapping, success status codes). No AI is
 * involved: the same input always makes the same request.
 *
 * Actions run in `call_action` steps, and agent steps can use them as tools. The gateway makes
 * every request itself, with the stored credential:
 *   - requests stay on the base URL's origin and under its path (placeholder values are
 *     encoded, so they can't add segments or climb out with ..);
 *   - redirects aren't followed, private addresses are refused (checkUrl), responses are capped
 *     at 1 MB and requests time out;
 *   - retries (network errors, 429, 502-504) only for GET, PUT and DELETE, or when the action sends
 *     an idempotency header.
 * Pure functions, so they can be tested and reused by any runtime.
 */
import { HttpError, isPlainObject, sleep } from './http.js';

export const REST_AUTH_TYPES = ['none', 'api_key', 'bearer', 'basic', 'oauth2'];
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
export const PARAM_TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object'];
const IDEMPOTENT = ['GET', 'PUT', 'DELETE'];
const RETRY_STATUSES = [429, 502, 503, 504];
export const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_SHOWN = 20000;
const MAX_ACTIONS = 50;
const MAX_PARAMS = 30;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const PARAM = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const HEADER = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const QUERY_NAME = /^[A-Za-z0-9_.\-[\]]{1,64}$/;
const RESPONSE_PATH = /^(\$|\$?\.?[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+|\[\d+\])*)$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;
// headers the gateway sets, or that would carry a credential outside the auth setting
const RESERVED_HEADERS = new Set([
  'host', 'content-length', 'content-type', 'accept', 'authorization', 'proxy-authorization', 'cookie',
  'connection', 'transfer-encoding', 'x-adobe-forms-test',
]);
const SECRETISH = /authorization|api[-_]?key|token|secret|password|cookie|^key$|^sig(nature)?$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
export const TEST_HEADER = 'x-adobe-forms-test';

const bad = (message) => new HttpError(400, 'invalid_body', message);
const text = (value, max) => String(value ?? '').slice(0, max);

/* ---------- configuration ---------- */

function readHeaders(headers, field, auth) {
  if (headers === undefined || headers === null) return {};
  if (!isPlainObject(headers)) throw bad(`${field} must map header names to values`);
  const entries = Object.entries(headers);
  if (entries.length > 20) throw bad(`${field}: at most 20 headers`);
  return Object.fromEntries(entries.map(([name, value]) => {
    const key = name.trim().toLowerCase();
    if (!HEADER.test(key) || RESERVED_HEADERS.has(key)) throw bad(`${field}: "${name}" can't be set here`);
    if (auth?.type === 'api_key' && auth.in === 'header' && key === auth.name) throw bad(`${field}: "${name}" is the API key header; the connector adds it`);
    if (typeof value !== 'string' || CONTROL.test(value) || value.length > 1000) throw bad(`${field}: "${name}" must be a single line of text`);
    // a credential written into the settings would be stored and shown in clear
    if (SECRETISH.test(key) && !/\{\{/.test(value)) throw bad(`${field}: "${name}" looks like a credential: set it under Authentication, where it's stored encrypted`);
    return [key, value];
  }));
}

/**
 * Validates a connector's settings.
 * @param {Object} body - {baseUrl, auth: {type, in?, name?, tokenUrl?, scope?, clientAuth?},
 *   defaultHeaders?, timeoutMs?}
 */
export function readRestConfig(body) {
  let base;
  try {
    base = new URL(body.baseUrl);
  } catch (e) {
    throw bad('baseUrl must be the http(s) URL of the API, e.g. https://api.example.com/v1');
  }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw bad('baseUrl must be an http(s) URL without a user name or password');
  }
  if (base.search || base.hash) throw bad('baseUrl can\'t have a query or a fragment; add query parameters to actions');
  const auth = isPlainObject(body.auth) ? body.auth : { type: 'none' };
  if (!REST_AUTH_TYPES.includes(auth.type)) throw bad(`auth.type must be one of ${REST_AUTH_TYPES.join(', ')}`);
  const readAuth = { type: auth.type };
  if (auth.type === 'api_key') {
    readAuth.in = auth.in === 'query' ? 'query' : 'header';
    readAuth.name = String(auth.name || (readAuth.in === 'query' ? 'api_key' : 'x-api-key')).trim();
    const valid = readAuth.in === 'query' ? QUERY_NAME.test(readAuth.name) : HEADER.test(readAuth.name)
      && !['host', 'content-length', 'content-type', 'cookie'].includes(readAuth.name.toLowerCase());
    if (!valid) throw bad(`auth.name must be a ${readAuth.in === 'query' ? 'query parameter' : 'header'} name`);
    if (readAuth.in === 'header') readAuth.name = readAuth.name.toLowerCase();
  }
  if (auth.type === 'oauth2') {
    let tokenUrl;
    try {
      tokenUrl = new URL(auth.tokenUrl);
    } catch (e) {
      throw bad('auth.tokenUrl must be the OAuth token endpoint URL');
    }
    if (!['http:', 'https:'].includes(tokenUrl.protocol)) throw bad('auth.tokenUrl must be an http(s) URL');
    Object.assign(readAuth, {
      grant: 'client_credentials',
      tokenUrl: tokenUrl.href,
      scope: text(auth.scope, 500).trim(),
      clientAuth: auth.clientAuth === 'body' ? 'body' : 'basic',
    });
  }
  const defaultHeaders = readHeaders(body.defaultHeaders, 'defaultHeaders', readAuth);
  if (Object.values(defaultHeaders).some((value) => /\{\{/.test(value))) throw bad('defaultHeaders can\'t use {{placeholders}}');
  const timeoutMs = body.timeoutMs === undefined || body.timeoutMs === null || body.timeoutMs === '' ? 10000 : Number(body.timeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) throw bad('timeoutMs must be a whole number from 1000 to 30000');
  return {
    baseUrl: base.href.replace(/\/+$/, ''), auth: readAuth, defaultHeaders, timeoutMs,
  };
}

/** Placeholder names used in a value (strings, arrays and objects). */
export function placeholders(value, found = new Set()) {
  if (typeof value === 'string') [...value.matchAll(PLACEHOLDER)].forEach(([, name]) => found.add(name));
  else if (Array.isArray(value)) value.forEach((v) => placeholders(v, found));
  else if (isPlainObject(value)) Object.entries(value).forEach(([k, v]) => { placeholders(k, found); placeholders(v, found); });
  return found;
}

/**
 * Validates an action.
 * @returns {Object} The normalized action
 */
export function readAction(body, { auth } = {}) {
  if (!isPlainObject(body)) throw bad('An action must be an object');
  const name = String(body.name || '').trim();
  if (!NAME.test(name)) throw bad('Action name: lowercase letters, digits and _, starting with a letter (e.g. get_policy)');
  const at = `Action "${name}"`;
  const method = String(body.method || 'GET').toUpperCase();
  if (!METHODS.includes(method)) throw bad(`${at}: method must be one of ${METHODS.join(', ')}`);
  const path = String(body.path || '').trim();
  if (!path.startsWith('/') || path.length > 500) throw bad(`${at}: path must start with / and be relative to the base URL`);
  if (/[?#\s\\]|:\/\/|\/\//.test(path)) throw bad(`${at}: put query parameters under "query"; the path can't contain ?, #, //, \\ or spaces`);
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) throw bad(`${at}: the path can't contain . or .. segments`);
  const query = isPlainObject(body.query) ? body.query : {};
  if (auth?.type === 'api_key' && auth.in === 'query' && Object.hasOwn(query, auth.name)) throw bad(`${at}: "${auth.name}" is the API key parameter; the connector adds it`);
  Object.entries(query).forEach(([key, value]) => {
    if (!QUERY_NAME.test(key)) throw bad(`${at}: "${key}" isn't a valid query parameter name`);
    if (typeof value !== 'string' || value.length > 1000) throw bad(`${at}: query "${key}" must be text`);
    if (SECRETISH.test(key) && !/\{\{/.test(value)) throw bad(`${at}: query "${key}" looks like a credential: set it under Authentication, where it's stored encrypted`);
  });
  const headers = readHeaders(body.headers, `${at}: headers`, auth);
  let requestBody = body.body;
  if (requestBody === '' || requestBody === null) requestBody = undefined;
  if (typeof requestBody === 'string') {
    try {
      requestBody = JSON.parse(requestBody);
    } catch (e) {
      throw bad(`${at}: the body must be JSON (with "{{param}}" placeholders in strings)`);
    }
  }
  if (requestBody !== undefined && method === 'GET') throw bad(`${at}: GET requests can't have a body`);
  if (requestBody !== undefined && JSON.stringify(requestBody).length > 20000) throw bad(`${at}: the body template is too large`);
  const params = Array.isArray(body.params) ? body.params : [];
  if (params.length > MAX_PARAMS) throw bad(`${at}: at most ${MAX_PARAMS} parameters`);
  const seen = new Set();
  const readParams = params.map((p) => {
    const paramName = String(p?.name || '').trim();
    if (!PARAM.test(paramName)) throw bad(`${at}: parameter "${paramName}" must be letters, digits or _`);
    if (seen.has(paramName)) throw bad(`${at}: parameter "${paramName}" is listed twice`);
    seen.add(paramName);
    const type = p.type || 'string';
    if (!PARAM_TYPES.includes(type)) throw bad(`${at}: parameter "${paramName}" type must be one of ${PARAM_TYPES.join(', ')}`);
    return {
      name: paramName, type, required: p.required !== false, description: text(p.description, 300),
    };
  });
  const used = placeholders([path, query, headers, requestBody ?? null]);
  const undeclared = [...used].filter((n) => !seen.has(n));
  if (undeclared.length) throw bad(`${at}: declare the parameter${undeclared.length > 1 ? 's' : ''} ${undeclared.join(', ')} (used as {{placeholders}})`);
  const fields = isPlainObject(body.response?.fields) ? body.response.fields : {};
  Object.entries(fields).forEach(([out, responsePath]) => {
    if (!PARAM.test(out) || out === 'httpStatus') throw bad(`${at}: response field "${out}" must be letters, digits or _ (and not httpStatus)`);
    if (typeof responsePath !== 'string' || !RESPONSE_PATH.test(responsePath.trim())) throw bad(`${at}: response field "${out}": the path must look like data.items[0].id`);
  });
  const success = Array.isArray(body.successStatus) ? body.successStatus.map(Number) : [];
  if (success.length > 20 || success.some((code) => !Number.isInteger(code) || code < 100 || code > 599)) throw bad(`${at}: success status codes must be HTTP status codes`);
  const idempotencyHeader = body.idempotencyHeader ? String(body.idempotencyHeader).trim().toLowerCase() : null;
  if (idempotencyHeader && (!HEADER.test(idempotencyHeader) || RESERVED_HEADERS.has(idempotencyHeader))) throw bad(`${at}: idempotencyHeader must be a header name, e.g. Idempotency-Key`);
  return {
    name,
    description: text(body.description, 500),
    method,
    path,
    query,
    headers,
    ...(requestBody !== undefined && { body: requestBody }),
    params: readParams,
    response: { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.trim()])) },
    successStatus: [...new Set(success)],
    idempotencyHeader,
  };
}

export function readActions(list, options) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_ACTIONS) throw bad(`actions must be a list of at most ${MAX_ACTIONS}`);
  const actions = list.map((a) => readAction(a, options));
  const names = actions.map((a) => a.name);
  const dupe = names.find((n, i) => names.indexOf(n) !== i);
  if (dupe) throw bad(`Two actions are named "${dupe}"`);
  return actions;
}

/** An action as an agent tool: name, description and a JSON schema built from its parameters. */
export function actionTool(action) {
  return {
    name: action.name,
    title: action.name.replace(/_/g, ' '),
    description: `${action.description ? `${action.description} ` : ''}(${action.method} ${action.path})`.slice(0, 1000),
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(action.params.map((p) => [p.name, {
        type: p.type, ...(p.description && { description: p.description }),
      }])),
      required: action.params.filter((p) => p.required).map((p) => p.name),
    },
  };
}

/* ---------- requests ---------- */

/** Checks and converts input values to the declared parameter types. */
export function readInput(action, input = {}) {
  const values = {};
  const problems = [];
  const given = isPlainObject(input) ? input : {};
  action.params.forEach(({ name, type, required }) => {
    let value = Object.hasOwn(given, name) ? given[name] : undefined;
    if (value === undefined || value === null || value === '') {
      if (required) problems.push(`${name} is required`);
      return;
    }
    if ((type === 'number' || type === 'integer') && typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) value = Number(value);
    if (type === 'boolean' && (value === 'true' || value === 'false')) value = value === 'true';
    // lists and objects typed as text (e.g. in the step editor): JSON
    if (['array', 'object'].includes(type) && typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch (e) {
        // reported as the wrong type below
      }
    }
    const ok = {
      string: ['string', 'number', 'boolean'].includes(typeof value),
      number: typeof value === 'number' && Number.isFinite(value),
      integer: Number.isInteger(value),
      boolean: typeof value === 'boolean',
      array: Array.isArray(value),
      object: isPlainObject(value),
    }[type];
    if (!ok) {
      problems.push(`${name} must be ${type === 'integer' ? 'a whole number' : `a${/^[aeiou]/.test(type) ? 'n' : ''} ${type}`}`);
      return;
    }
    values[name] = type === 'string' ? String(value) : value;
  });
  return { values, problems };
}

/** Fills {{param}} placeholders: a whole-value placeholder keeps the value's type. */
export function renderTemplate(value, values) {
  if (typeof value === 'string') {
    const whole = WHOLE_PLACEHOLDER.exec(value);
    if (whole) return values[whole[1]];
    return value.replace(PLACEHOLDER, (_, name) => {
      const v = values[name];
      if (v === undefined || v === null) return '';
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => renderTemplate(v, values)).filter((v) => v !== undefined);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [renderTemplate(k, values), renderTemplate(v, values)])
      .filter(([, v]) => v !== undefined));
  }
  return value;
}

function encodeSegment(value, name) {
  const s = typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  // "." and ".." would climb the path even when percent-encoded
  if (!s || s === '.' || s === '..') throw bad(`${name} can't be "${s}" in the path`);
  return encodeURIComponent(s);
}

/**
 * The request an action makes, without credentials.
 * @returns {{method, url: URL, headers: Object, body: string|undefined, sentBody: *}}
 */
export function buildRequest(connection, action, input) {
  const { values, problems } = readInput(action, input);
  if (problems.length) throw bad(`${action.name}: ${problems.join('; ')}`);
  const base = new URL(connection.baseUrl);
  const path = action.path.replace(PLACEHOLDER, (_, name) => encodeSegment(values[name], name));
  const url = new URL(`${base.href.replace(/\/+$/, '')}${path}`);
  const basePath = base.pathname.replace(/\/+$/, '');
  if (url.origin !== base.origin || (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))) {
    throw bad(`${action.name}: the request would leave ${connection.baseUrl}`);
  }
  Object.entries(action.query || {}).forEach(([key, template]) => {
    const value = renderTemplate(template, values);
    if (value === undefined || value === null || value === '') return;
    (Array.isArray(value) ? value : [value]).forEach((v) => url.searchParams.append(key, typeof v === 'object' ? JSON.stringify(v) : String(v)));
  });
  const headers = { accept: 'application/json', ...connection.defaultHeaders };
  Object.entries(action.headers || {}).forEach(([key, template]) => {
    const value = renderTemplate(template, values);
    if (value === undefined || value === null || value === '') return;
    const line = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (/[\r\n]/.test(line)) throw bad(`${action.name}: header "${key}" can't contain line breaks`);
    headers[key] = line;
  });
  let sentBody;
  if (action.body !== undefined) {
    sentBody = renderTemplate(action.body, values);
    headers['content-type'] = 'application/json';
  }
  return {
    method: action.method, url, headers, body: sentBody === undefined ? undefined : JSON.stringify(sentBody), sentBody,
  };
}

/** Picks a value from a parsed response: "data.items[0].id", or "$" for the whole body. */
export function pick(value, path) {
  if (path === '$') return value;
  const parts = path.replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  return parts.reduce((current, key) => {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    return current[key];
  }, value);
}

const bounded = (value) => {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  if ((s || '').length <= MAX_SHOWN) return value;
  return { truncated: true, text: s.slice(0, MAX_SHOWN) };
};

/** The action's output: the mapped fields (or the body's fields) plus httpStatus. */
export function mapResponse(action, status, body) {
  const fields = Object.entries(action.response?.fields || {});
  if (fields.length) return { httpStatus: status, ...Object.fromEntries(fields.map(([k, p]) => [k, pick(body, p) ?? null])) };
  if (isPlainObject(body)) return { httpStatus: status, ...bounded(body) };
  return { httpStatus: status, body: bounded(body ?? null) };
}

async function readLimited(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      // eslint-disable-next-line no-await-in-loop
      await reader.cancel();
      throw Object.assign(new Error(`the response is larger than ${Math.round(limit / 1024)} kB`), { tooLarge: true });
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
}

function parseBody(raw, contentType) {
  if (!raw) return null;
  if (/json/i.test(contentType || '') || /^\s*[[{]/.test(raw)) {
    try {
      return JSON.parse(raw);
    } catch (e) {
      // not JSON after all
    }
  }
  return raw;
}

/** What to show of a request: credentials replaced with ••••. */
function maskedRequest(request, auth) {
  const url = new URL(request.url);
  [...new Set(url.searchParams.keys())].forEach((key) => {
    if ((auth.type === 'api_key' && auth.in === 'query' && key === auth.name) || SECRETISH.test(key)) url.searchParams.set(key, '••••');
  });
  const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => {
    // the configured key header first: its value may have no scheme word to keep
    if (auth.type === 'api_key' && auth.in === 'header' && k === auth.name) return [k, '••••'];
    if (k === 'authorization' && ['bearer', 'basic', 'oauth2'].includes(auth.type)) return [k, `${String(v).split(' ')[0]} ••••`];
    if (k === 'authorization' || SECRETISH.test(k)) return [k, '••••'];
    return [k, v];
  }));
  return {
    method: request.method, url: decodeURI(url.href), headers, ...(request.sentBody !== undefined && { body: request.sentBody }),
  };
}

/** A fetch failure, without the request's header values (which can carry the credential). */
function networkError(e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'no answer in time';
  if (/header/i.test(e.message)) return 'invalid request header (check the credential and the headers)';
  const code = e.cause?.code;
  return code ? `network error (${code})` : 'network error';
}

/** Caches OAuth client-credentials tokens per connection and credential version. */
export function createTokenCache({ now = () => Date.now() } = {}) {
  const tokens = new Map();
  return {
    async get({
      connection, credential, version, fetchImpl, checkUrl, checkHost = async () => null,
    }) {
      const { auth } = connection;
      const key = `${connection.id}\n${version}\n${auth.tokenUrl}\n${auth.scope}`;
      const cached = tokens.get(key);
      if (cached && cached.expiresAt - 30000 > now()) return { token: cached.token, key, cached: true };
      const blocked = checkUrl(auth.tokenUrl) || await checkHost(new URL(auth.tokenUrl).hostname);
      if (blocked) throw new HttpError(400, 'blocked_target', `Token URL refused: ${blocked}`);
      const form = new URLSearchParams({ grant_type: 'client_credentials' });
      if (auth.scope) form.set('scope', auth.scope);
      const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
      if (auth.clientAuth === 'body') {
        form.set('client_id', credential.clientId);
        form.set('client_secret', credential.clientSecret);
      } else {
        headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(credential.clientId)}:${encodeURIComponent(credential.clientSecret)}`).toString('base64')}`;
      }
      let response;
      try {
        response = await fetchImpl(auth.tokenUrl, {
          method: 'POST', headers, body: form.toString(), redirect: 'manual', signal: AbortSignal.timeout(connection.timeoutMs || 10000),
        });
      } catch (e) {
        throw new HttpError(502, 'oauth_failed', `The token request failed: ${networkError(e)}`);
      }
      const raw = await readLimited(response, 64 * 1024).catch(() => '');
      if (!response.ok) throw new HttpError(502, 'oauth_failed', `The token request failed: HTTP ${response.status}`);
      const body = parseBody(raw, response.headers.get('content-type'));
      if (!isPlainObject(body) || typeof body.access_token !== 'string' || !body.access_token || CONTROL.test(body.access_token)) {
        throw new HttpError(502, 'oauth_failed', 'The token response has no access_token');
      }
      const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) * 1000 : 300000;
      tokens.set(key, { token: body.access_token, expiresAt: now() + ttl });
      return { token: body.access_token, key, cached: false };
    },
    invalidate(key) {
      tokens.delete(key);
    },
  };
}

function backoff(attempt, response) {
  const retryAfter = Number(response?.headers.get('retry-after'));
  const ms = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 250 * 2 ** attempt;
  return Math.min(ms, 2000);
}

/**
 * Runs an action with the stored credential.
 * @param {Object} options
 * @param {Object} options.connection - The connector record ({id, baseUrl, auth, defaultHeaders, timeoutMs})
 * @param {Object} options.action
 * @param {Object} options.input - Parameter values
 * @param {string|null} options.secret - The revealed credential (a string, or JSON for basic/oauth2)
 * @param {string} [options.secretVersion] - Changes when the credential changes (token cache)
 * @param {Function} options.checkUrl - Returns why a URL must not be called, or null
 * @param {Object} [options.tokens] - createTokenCache()
 * @param {string} [options.idempotencyKey] - Sent in the action's idempotency header
 * @param {boolean} [options.test] - Adds X-Adobe-Forms-Test: true
 * @returns {Promise<{ok, status, output, error, request, response, durationMs, attempts}>}
 */
export async function executeAction({
  connection, action, input, secret, secretVersion = '', checkUrl, checkHost = async () => null,
  fetchImpl = (...args) => fetch(...args), tokens = createTokenCache(), idempotencyKey, test = false,
  now = () => Date.now(), wait = sleep,
}) {
  const started = now();
  const request = buildRequest(connection, action, input);
  const blocked = checkUrl(request.url.href) || await checkHost(request.url.hostname);
  if (blocked) throw new HttpError(400, 'blocked_target', `Request refused: ${blocked}`);
  const { auth } = connection;
  if (auth.type !== 'none' && !secret) throw new HttpError(409, 'not_connected', `Connection "${connection.name}" has no credential`);
  let tokenKey = null;
  const applyAuth = async () => {
    if (auth.type === 'api_key' && auth.in === 'header') request.headers[auth.name] = secret;
    if (auth.type === 'api_key' && auth.in === 'query') request.url.searchParams.set(auth.name, secret);
    if (auth.type === 'bearer') request.headers.authorization = `Bearer ${secret}`;
    if (auth.type === 'basic') {
      const { username, password } = JSON.parse(secret);
      request.headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    }
    if (auth.type === 'oauth2') {
      const got = await tokens.get({
        connection, credential: JSON.parse(secret), version: secretVersion, fetchImpl, checkUrl, checkHost,
      });
      tokenKey = got.key;
      request.headers.authorization = `Bearer ${got.token}`;
    }
  };
  await applyAuth();
  if (action.idempotencyHeader) request.headers[action.idempotencyHeader] = idempotencyKey || `test-${started}`;
  if (test) request.headers[TEST_HEADER] = 'true';
  const retryable = IDEMPOTENT.includes(action.method) || Boolean(action.idempotencyHeader);
  const maxAttempts = retryable ? 3 : 1;
  let attempts = 0;
  let response;
  let raw;
  let refreshed = false;
  let failure = null;
  while (attempts < maxAttempts) {
    attempts += 1;
    failure = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      response = await fetchImpl(request.url.href, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(connection.timeoutMs || 10000),
      });
      // eslint-disable-next-line no-await-in-loop
      raw = await readLimited(response, MAX_RESPONSE_BYTES);
    } catch (e) {
      if (e.tooLarge) {
        failure = e.message;
        break;
      }
      failure = e.name === 'TimeoutError' || e.name === 'AbortError' ? `no answer within ${connection.timeoutMs / 1000} s` : networkError(e);
      response = null;
    }
    if (response?.status === 401 && auth.type === 'oauth2' && !refreshed) {
      // the token may have been revoked: get a new one once
      refreshed = true;
      tokens.invalidate(tokenKey);
      // eslint-disable-next-line no-await-in-loop
      await applyAuth();
      attempts -= 1;
    } else if (attempts < maxAttempts && (failure || RETRY_STATUSES.includes(response?.status))) {
      // eslint-disable-next-line no-await-in-loop
      await wait(backoff(attempts - 1, response));
    } else {
      break;
    }
  }
  const shown = maskedRequest(request, auth);
  const durationMs = now() - started;
  if (failure && !response) {
    return {
      ok: false, status: null, output: null, error: failure, request: shown, response: null, durationMs, attempts,
    };
  }
  if (failure) {
    return {
      ok: false,
      status: response.status,
      output: null,
      error: failure,
      request: shown,
      response: { status: response.status },
      durationMs,
      attempts,
    };
  }
  const contentType = response.headers.get('content-type') || '';
  const body = parseBody(raw, contentType);
  const redirected = response.status >= 300 && response.status < 400;
  const success = action.successStatus?.length
    ? action.successStatus.includes(response.status)
    : response.status >= 200 && response.status < 300;
  let error = null;
  if (!success) error = redirected ? `HTTP ${response.status}: redirects aren't followed` : `HTTP ${response.status}`;
  return {
    ok: !error,
    status: response.status,
    output: error ? null : mapResponse(action, response.status, body),
    error,
    request: shown,
    response: { status: response.status, contentType: contentType.split(';')[0] || null, body: bounded(body) },
    durationMs,
    attempts,
  };
}

/* ---------- Import from cURL (parsing only) ---------- */

/** Splits a shell command line into words (quotes, escapes and line continuations). */
export function shellWords(input) {
  const words = [];
  let word = '';
  let inWord = false;
  let quote = null;
  const src = String(input).replace(/\\\r?\n/g, ' ');
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && ['"', '\\', '$', '`'].includes(src[i + 1])) {
        word += src[i + 1];
        i += 1;
      } else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === '\\' && i + 1 < src.length) {
      word += src[i + 1];
      i += 1;
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (quote) throw bad('The cURL command has an unclosed quote');
  if (inWord) words.push(word);
  return words;
}

const singular = (word) => {
  if (/ies$/.test(word)) return word.replace(/ies$/, 'y');
  if (/(ses|xes)$/.test(word)) return word.slice(0, -2);
  return word.replace(/s$/, '');
};

function unmarkPlaceholders(value, mark, unmark) {
  return unmark(String(value).replace(/\{\{\s*([A-Za-z_]\w*)\s*\}\}|\{([A-Za-z_]\w*)\}/g, (...m) => mark(m[1] || m[2])));
}

/**
 * Reads a cURL command into an action draft. Placeholders in the command ({name}, {{name}},
 * :name path segments) become parameters; credentials are left out (the connector adds them).
 * @returns {{action: Object, notes: string[]}}
 */
export function parseCurl(command, { baseUrl, auth = { type: 'none' } } = {}) {
  const words = shellWords(command);
  if (words[0] === 'curl') words.shift();
  const notes = [];
  let method = null;
  let rawUrl = null;
  const headerLines = [];
  const data = [];
  let get = false;
  let json = false;
  const FLAGS = new Set(['-s', '-S', '-L', '-i', '-k', '-v', '-f', '-g', '--silent', '--show-error', '--location', '--insecure',
    '--verbose', '--fail', '--compressed', '--include', '--globoff', '-sS', '-Ss', '-sL', '-Ls', '-sSL', '-fsSL']);
  const TAKES_VALUE = new Set(['-o', '--output', '--connect-timeout', '-m', '--max-time', '-A', '--user-agent', '-e', '--referer']);
  for (let i = 0; i < words.length; i += 1) {
    let w = words[i];
    let value;
    const eq = /^(--[a-z-]+)=(.*)$/s.exec(w);
    if (eq) [, w, value] = eq;
    const next = () => {
      if (value !== undefined) return value;
      i += 1;
      if (i >= words.length) throw bad(`${w} needs a value`);
      return words[i];
    };
    if (/^-X./.test(w)) {
      method = w.slice(2).toUpperCase();
    } else if (/^-H./.test(w)) {
      headerLines.push(w.slice(2));
    } else if (w === '-X' || w === '--request') {
      method = next().toUpperCase();
    } else if (w === '-H' || w === '--header') {
      headerLines.push(next());
    } else if (['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode'].includes(w)) {
      data.push(next());
    } else if (w === '--json') {
      data.push(next());
      json = true;
    } else if (w === '-u' || w === '--user') {
      next();
      notes.push('The user name and password (-u) were left out: set Basic auth on the connector instead.');
    } else if (w === '--url') {
      rawUrl = next();
    } else if (w === '-G' || w === '--get') {
      get = true;
    } else if (w === '-I' || w === '--head') {
      notes.push('HEAD requests aren\'t supported; the action uses GET.');
    } else if (TAKES_VALUE.has(w)) {
      next();
    } else if (FLAGS.has(w)) {
      // output options: nothing to keep
    } else if (w.startsWith('-')) {
      notes.push(`Ignored the option ${w}.`);
    } else if (!rawUrl) {
      rawUrl = w;
    } else {
      notes.push(`Ignored "${w}".`);
    }
  }
  if (!rawUrl) throw bad('No URL found in the cURL command');
  // placeholders → markers that survive URL parsing
  const names = [];
  const mark = (name) => {
    if (!names.includes(name)) names.push(name);
    return `__p${names.indexOf(name)}__`;
  };
  const marked = rawUrl
    .replace(
      /\{\{\s*([A-Za-z_]\w*)\s*\}\}|\{([A-Za-z_]\w*)\}|%7B%7B([A-Za-z_]\w*)%7D%7D|%7B([A-Za-z_]\w*)%7D/gi,
      (...m) => mark(m[1] || m[2] || m[3] || m[4]),
    )
    .replace(/\/:([A-Za-z_]\w*)(?=\/|\?|#|$)/g, (_, name) => `/${mark(name)}`);
  const unmark = (s) => String(s).replace(/__p(\d+)__/g, (_, i) => `{{${names[Number(i)]}}}`);
  let url;
  try {
    url = new URL(marked);
  } catch (e) {
    throw bad(`"${rawUrl}" isn't a URL`);
  }
  let path = url.pathname;
  if (baseUrl) {
    const base = new URL(baseUrl);
    const basePath = base.pathname.replace(/\/+$/, '');
    if (url.origin === base.origin && (path === basePath || path.startsWith(`${basePath}/`) || !basePath)) {
      path = path.slice(basePath.length) || '/';
    } else {
      notes.push(`The URL isn't under the connector's base URL (${baseUrl}); its path was kept as is. Check it.`);
    }
  }
  path = unmark(decodeURIComponent(path));
  const query = {};
  url.searchParams.forEach((v, k) => {
    if (auth.type === 'api_key' && auth.in === 'query' && k === auth.name) {
      notes.push(`The API key parameter "${k}" was left out: the connector adds it.`);
      return;
    }
    if (SECRETISH.test(k) && !/__p\d+__/.test(v)) {
      notes.push(`The query parameter "${k}" looks like a credential and was left out: set it under the connector's Authentication.`);
      return;
    }
    query[unmark(k)] = unmark(v);
  });
  const headers = {};
  headerLines.forEach((line) => {
    const at = line.indexOf(':');
    if (at < 1) return;
    const name = line.slice(0, at).trim().toLowerCase();
    const value = unmarkPlaceholders(line.slice(at + 1).trim(), mark, unmark);
    if (name === 'content-type' || name === 'accept') return;
    if (name === 'authorization' || name === 'cookie' || SECRETISH.test(name)
      || (auth.type === 'api_key' && auth.in === 'header' && name === auth.name)) {
      notes.push(`The ${name} header was left out: the connector adds the credential.`);
      return;
    }
    if (['host', 'content-length', 'user-agent', 'connection'].includes(name)) return;
    headers[name] = value;
  });
  let body;
  if (data.length && get) {
    new URLSearchParams(data.join('&')).forEach((v, k) => { query[k] = unmarkPlaceholders(v, mark, unmark); });
  } else if (data.length) {
    const rawBody = data.join('&');
    // {{name}} and {name} as bare JSON values: quote them so the JSON parses
    const quoted = rawBody
      .replace(/:\s*\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, ': "{{$1}}"')
      .replace(/:\s*\{([A-Za-z_]\w*)\}(?=\s*[,}\]])/g, ': "{{$1}}"')
      .replace(/"\{([A-Za-z_]\w*)\}"/g, '"{{$1}}"');
    try {
      body = JSON.parse(quoted);
    } catch (e) {
      if (!json && /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(rawBody)) {
        body = {};
        new URLSearchParams(rawBody).forEach((v, k) => { body[k] = unmarkPlaceholders(v, mark, unmark); });
        notes.push('The form-encoded data was turned into a JSON body; check that the API accepts JSON.');
      } else {
        notes.push('The data isn\'t JSON, so no body was imported. Write the JSON body template by hand.');
      }
    }
  }
  const used = placeholders([path, query, headers, body ?? null]);
  const verb = {
    GET: 'get', POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete',
  };
  let finalMethod = data.length && !get ? 'POST' : 'GET';
  if (METHODS.includes(method)) finalMethod = method;
  if (method && !METHODS.includes(method)) notes.push(`${method} isn't supported; the action uses ${finalMethod}.`);
  const segments = path.split('/').filter(Boolean);
  const lastStatic = [...segments].reverse().find((s) => !/\{\{/.test(s)) || 'resource';
  const noun = singular(lastStatic.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')) || 'resource';
  return {
    action: {
      name: `${verb[finalMethod]}_${noun}`.slice(0, 64),
      description: '',
      method: finalMethod,
      path,
      query,
      headers,
      ...(body !== undefined && { body }),
      params: [...used].map((name) => ({
        name, type: 'string', required: true, description: '',
      })),
      response: { fields: {} },
      successStatus: [],
      idempotencyHeader: null,
    },
    notes,
  };
}
