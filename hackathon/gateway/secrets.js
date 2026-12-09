/*
 * Write-only secret store. Values are encrypted at rest with AES-256-GCM using
 * SECRETS_MASTER_KEY, bound to their record id. The admin API only ever returns metadata and a
 * masked value; reveal() is for the gateway itself, when it calls a third party.
 */
import { createCryptoBox, maskSecret } from '../lib/crypto-box.js';
import { own } from '../lib/own.js';
import { HttpError, iso, randomId } from './http.js';

export const SECRET_KINDS = {
  'api-key': { label: 'API key' },
  token: { label: 'Access token' },
  'webhook-url': { label: 'Webhook URL', url: true },
  'webhook-secret': { label: 'Webhook signing secret' },
  'engine-key': { label: 'Engine API key' },
  'target-url': { label: 'Engine webhook URL', url: true },
  // a JSON object of header values; masked as the header names
  headers: { label: 'Custom headers', headers: true },
  // JSON objects; masked as the field shown (a user name or client id) and ••••
  basic: { label: 'User name and password', show: 'username' },
  'oauth-client': { label: 'OAuth client credentials', show: 'clientId' },
};

/** How a stored secret is shown: never in full. */
export function maskCredential(plain, kind) {
  if (SECRET_KINDS[kind].show) {
    try {
      const parsed = JSON.parse(plain);
      const shown = String(parsed[SECRET_KINDS[kind].show] ?? '');
      // `-u APIKEY:X` (Freshdesk, BambooHR, Toggl): the user name is the secret
      if (kind === 'basic' && String(parsed.password ?? '').length <= 1) return `${maskSecret(shown)} / ••••`;
      return `${shown.length > 12 ? `${shown.slice(0, 4)}…${shown.slice(-4)}` : shown} / ••••`;
    } catch (e) {
      return '••••••••';
    }
  }
  if (SECRET_KINDS[kind].headers) {
    try {
      return Object.keys(JSON.parse(plain)).map((name) => `${name}: ••••`).join(', ');
    } catch (e) {
      return '••••••••';
    }
  }
  return maskSecret(plain, { url: SECRET_KINDS[kind].url });
}

const MAX_LENGTH = 8192;

export async function createSecretStore({ store, masterKey, now = () => Date.now() }) {
  if (!masterKey) throw new Error('SECRETS_MASTER_KEY is required');
  const box = await createCryptoBox(masterKey, 'gw-1');
  const key = (id) => `secret:${id}`;

  const metadata = ({ enc, ...meta }) => meta;

  function check(value, kind) {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_LENGTH) {
      throw new HttpError(400, 'invalid_secret', `The secret must be a non-empty string of at most ${MAX_LENGTH} characters`);
    }
    if (!own(SECRET_KINDS, kind)) throw new HttpError(400, 'invalid_secret', `Unknown secret kind "${kind}"`);
    return value.trim();
  }

  return {
    /**
     * @param {Object} secret
     * @param {string} secret.name - What the secret is for, shown in the UI
     * @param {string} secret.kind - See SECRET_KINDS
     * @param {Object} secret.owner - {type: 'connection'|'agent'|'automation', id}
     * @param {string} secret.value
     * @param {string} [secret.user] - Who stored it
     * @returns {Promise<Object>} Metadata, never the value
     */
    async create({
      name, kind, owner, value, user,
    }) {
      const plain = check(value, kind);
      const id = randomId('sec', 16);
      const at = iso(now());
      const record = {
        id,
        name,
        kind,
        owner,
        masked: maskCredential(plain, kind),
        createdAt: at,
        updatedAt: at,
        updatedBy: user || null,
        enc: await box.encrypt(plain, key(id)),
      };
      await store.put(key(id), record);
      return metadata(record);
    },

    async rotate(id, value, user) {
      const existing = await store.get(key(id));
      if (!existing) throw new HttpError(404, 'secret_not_found', 'Secret not found');
      const plain = check(value, existing.kind);
      const enc = await box.encrypt(plain, key(id));
      const updated = await store.update(key(id), (r) => ({
        ...r,
        enc,
        masked: maskCredential(plain, r.kind),
        updatedAt: iso(now()),
        updatedBy: user || null,
      }));
      return metadata(updated);
    },

    async reveal(id) {
      const record = id && await store.get(key(id));
      if (!record) return null;
      return box.decrypt(record.enc, key(id));
    },

    async get(id) {
      const record = id && await store.get(key(id));
      return record ? metadata(record) : null;
    },

    async list() {
      return (await store.list('secret:')).map(metadata).sort((a, b) => a.name.localeCompare(b.name));
    },

    async delete(id) {
      return store.delete(key(id));
    },
  };
}
