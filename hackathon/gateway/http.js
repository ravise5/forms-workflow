// HTTP helpers for the gateway modules. Web APIs only. The generic helpers (errors, ids, hashing)
// are the runtime package's, re-exported here.
import { HttpError, isPlainObject } from '../packages/workflow-runtime/src/util.js';

export {
  base64Url, HttpError, hmac, iso, isPlainObject, randomId, randomToken, safeEqual, sha256, sleep,
} from '../packages/workflow-runtime/src/util.js';

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
}

export async function readJson(request) {
  try {
    const body = await request.json();
    if (!isPlainObject(body)) throw new Error('not an object');
    return body;
  } catch (e) {
    throw new HttpError(400, 'invalid_body', 'Expected a JSON object');
  }
}

export function bearerToken(request) {
  const header = request.headers.get('authorization') || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * CORS_ALLOWED_ORIGINS: comma-separated origins. `*` alone allows any origin. A `*` host label
 * matches one label and a `*` port matches any port: `https://*.aem.page`, `http://localhost:*`.
 */
export function parseOrigins(value) {
  const entries = String(value || '').split(',').map((o) => o.trim().replace(/\/$/, '').toLowerCase()).filter(Boolean);
  const patterns = entries.filter((o) => o !== '*').map((origin) => {
    const [, scheme = '', host = '', port] = origin.match(/^([a-z][a-z0-9+.-]*:\/\/)?([^:/]+)(?::(\d+|\*))?$/) || [];
    const hostPattern = host.split('.').map((label) => (label === '*' ? '[a-z0-9-]+' : escapeRegExp(label))).join('\\.');
    let portPattern = '';
    if (port === '*') portPattern = '(?::\\d+)?';
    else if (port) portPattern = `:${port}`;
    return host ? new RegExp(`^${escapeRegExp(scheme)}${hostPattern}${portPattern}$`) : null;
  }).filter(Boolean);
  return {
    any: entries.includes('*'),
    allows: (origin) => patterns.some((pattern) => pattern.test(String(origin).toLowerCase())),
  };
}

/** Reads a short required string field. */
export function requireString(body, field, { max = 500, optional = false } = {}) {
  const value = body[field];
  if (value === undefined || value === null || value === '') {
    if (optional) return undefined;
    throw new HttpError(400, 'invalid_body', `"${field}" is required`);
  }
  if (typeof value !== 'string' || value.length > max) {
    throw new HttpError(400, 'invalid_body', `"${field}" must be a string of at most ${max} characters`);
  }
  return value.trim();
}
