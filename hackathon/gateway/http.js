// HTTP and crypto helpers shared by the gateway modules. Web APIs only.
import { bytesToBase64 } from '../lib/webhooks.js';

const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const encoder = new TextEncoder();

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const iso = (ms) => new Date(ms).toISOString();
export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function base64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomId(prefix, length = 20) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return `${prefix}_${Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('')}`;
}

export function randomToken(bytes = 32) {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64Url(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

export async function sha256(message) {
  return base64Url(await crypto.subtle.digest('SHA-256', encoder.encode(message)));
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    // eslint-disable-next-line no-bitwise
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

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
