/*
 * Standard Webhooks (https://www.standardwebhooks.com) signing and verification.
 * Uses only Web Crypto so the same code runs in Node and in edge workers.
 *
 *   webhook-id:        unique message id (stable across retries)
 *   webhook-timestamp: unix seconds of the delivery attempt
 *   webhook-signature: v1,<base64 HMAC-SHA256(secret, `${id}.${timestamp}.${body}`)>
 *
 * Secrets use the Standard Webhooks format: `whsec_` + base64 key bytes.
 */
const encoder = new TextEncoder();
const SECRET_PREFIX = 'whsec_';

export class WebhookVerificationError extends Error {}

export function base64ToBytes(value) {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}

export function bytesToBase64(bytes) {
  let binary = '';
  new Uint8Array(bytes).forEach((b) => { binary += String.fromCharCode(b); });
  return btoa(binary);
}

export function isWebhookSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith(SECRET_PREFIX)) return false;
  try {
    return base64ToBytes(secret.slice(SECRET_PREFIX.length)).length > 0;
  } catch (e) {
    return false;
  }
}

export function generateSecret() {
  return `${SECRET_PREFIX}${bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))}`;
}

function importKey(secret, usage) {
  if (typeof secret !== 'string' || !secret.startsWith(SECRET_PREFIX)) {
    throw new Error('Webhook secrets must use the Standard Webhooks format "whsec_<base64>"');
  }
  return crypto.subtle.importKey(
    'raw',
    base64ToBytes(secret.slice(SECRET_PREFIX.length)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage],
  );
}

export async function sign(secret, { id, timestamp, body }) {
  const key = await importKey(secret, 'sign');
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${id}.${timestamp}.${body}`));
  return `v1,${bytesToBase64(mac)}`;
}

/**
 * Builds the signature headers for one delivery attempt.
 * @returns {Promise<Object>} webhook-id, webhook-timestamp and webhook-signature headers
 */
export async function signHeaders(secret, { id, body, now = Date.now() }) {
  const timestamp = Math.floor(now / 1000);
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': await sign(secret, { id, timestamp, body }),
  };
}

/**
 * Verifies a delivery. Throws WebhookVerificationError when the headers are missing,
 * the timestamp is outside the tolerance window or no signature matches.
 * @param {string} secret
 * @param {Headers|Object} headers - Fetch Headers or a plain (lower-case) header object
 * @param {string} body - Raw request body, exactly as received
 * @returns {Promise<{id: string, timestamp: number}>}
 */
export async function verify(secret, headers, body, options = {}) {
  const { toleranceSeconds = 300, now = Date.now() } = options;
  const get = (name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name]);
  const id = get('webhook-id');
  const timestamp = Number(get('webhook-timestamp'));
  const signatures = get('webhook-signature');
  if (!id || !signatures || !Number.isInteger(timestamp)) {
    throw new WebhookVerificationError('Missing or malformed webhook headers');
  }
  if (Math.abs(now / 1000 - timestamp) > toleranceSeconds) {
    throw new WebhookVerificationError('Webhook timestamp is outside the tolerance window');
  }
  const key = await importKey(secret, 'verify');
  const data = encoder.encode(`${id}.${timestamp}.${body}`);
  const candidates = signatures.split(' ')
    .filter((s) => s.startsWith('v1,'))
    .map((s) => s.slice(3));
  const results = await Promise.all(candidates.map(async (candidate) => {
    try {
      return await crypto.subtle.verify('HMAC', key, base64ToBytes(candidate), data);
    } catch (e) {
      return false;
    }
  }));
  if (!results.includes(true)) {
    throw new WebhookVerificationError('No matching webhook signature');
  }
  return { id, timestamp };
}
