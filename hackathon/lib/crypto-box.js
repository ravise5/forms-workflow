/*
 * Authenticated encryption for secrets at rest (AES-256-GCM, Web Crypto).
 * Keys are 32 random bytes, configured as base64 (e.g. SECRETS_MASTER_KEY).
 * The additional authenticated data binds a ciphertext to its record, so a ciphertext copied
 * to another record doesn't decrypt.
 */
import { base64ToBytes, bytesToBase64 } from './webhooks.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function generateKey() {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * @param {string} base64Key - 32 byte key, base64 encoded
 * @param {string} [keyId] - Identifies the key in stored records, for rotation
 */
export async function createCryptoBox(base64Key, keyId = 'k1') {
  let raw;
  try {
    raw = base64ToBytes(base64Key || '');
  } catch (e) {
    raw = new Uint8Array();
  }
  if (raw.length !== 32) {
    throw new Error('Encryption keys must be 32 bytes, base64 encoded');
  }
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    async encrypt(plaintext, aad) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
        key,
        encoder.encode(plaintext),
      );
      return {
        v: 1, kid: keyId, iv: bytesToBase64(iv), ct: bytesToBase64(ct),
      };
    },
    async decrypt(box, aad) {
      if (box?.v !== 1 || box.kid !== keyId) {
        throw new Error(`Cannot decrypt: unknown key "${box?.kid}"`);
      }
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(box.iv), additionalData: encoder.encode(aad) },
        key,
        base64ToBytes(box.ct),
      );
      return decoder.decode(pt);
    },
  };
}

/**
 * Masked representation of a secret: never more than the last 4 characters, and none for
 * short values. URLs keep their origin so people can tell them apart.
 */
export function maskSecret(value, { url = false } = {}) {
  const text = String(value ?? '');
  const tail = text.length >= 16 ? text.slice(-4) : '';
  if (url) {
    try {
      return `${new URL(text).origin}/••••${tail}`;
    } catch (e) {
      // not a URL; mask as plain text
    }
  }
  return `••••••••${tail}`;
}
