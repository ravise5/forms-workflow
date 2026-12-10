/*
 * Connection credentials in AWS Secrets Manager, with the secret store interface of secrets.js
 * (create, rotate, reveal, get, list, delete). Each credential is one secret, named
 * `{prefix}{id}`; its metadata (name, kind, owner, masked value, who changed it) is a
 * `secret:{id}` record in the record store, so listing never reads secret values.
 * reveal() caches values for a minute, so a run's tool calls don't each read Secrets Manager.
 */
import {
  CreateSecretCommand, DeleteSecretCommand, GetSecretValueCommand, PutSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import { own } from '../own.js';
import { maskCredential, SECRET_KINDS } from '../secrets.js';
import {
  HttpError, iso, randomId,
} from '../util.js';

const MAX_LENGTH = 8192;
const CACHE_MS = 60 * 1000;

/**
 * @param {Object} options
 * @param {Object} options.client - SecretsManagerClient
 * @param {Object} options.kv - Record store, for the metadata
 * @param {string} [options.prefix] - Secret name prefix, e.g. "forms-workflow/dev/"
 * @param {string} [options.kmsKeyId] - KMS key for new secrets (default: the account's aws/secretsmanager key)
 */
export function createSecretsManagerStore({
  client, kv, prefix = 'forms-workflow/', kmsKeyId, now = () => Date.now(),
}) {
  const key = (id) => `secret:${id}`;
  const cache = new Map();

  function check(value, kind) {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_LENGTH) {
      throw new HttpError(400, 'invalid_secret', `The secret must be a non-empty string of at most ${MAX_LENGTH} characters`);
    }
    if (!own(SECRET_KINDS, kind)) throw new HttpError(400, 'invalid_secret', `Unknown secret kind "${kind}"`);
    return value.trim();
  }

  return {
    async create({
      name, kind, owner, value, user,
    }) {
      const plain = check(value, kind);
      const id = randomId('sec', 16);
      const at = iso(now());
      const secretName = `${prefix}${id}`;
      await client.send(new CreateSecretCommand({
        Name: secretName,
        SecretString: plain,
        Description: String(name || '').slice(0, 2048),
        ...(kmsKeyId && { KmsKeyId: kmsKeyId }),
        Tags: [{ Key: 'owner', Value: `${owner?.type || 'unknown'}:${owner?.id || ''}`.slice(0, 256) }],
      }));
      const record = {
        id, name, kind, owner, secretName, masked: maskCredential(plain, kind), createdAt: at, updatedAt: at, updatedBy: user || null,
      };
      await kv.put(key(id), record);
      cache.set(id, { value: plain, until: now() + CACHE_MS });
      return record;
    },

    async rotate(id, value, user) {
      const existing = await kv.get(key(id));
      if (!existing) throw new HttpError(404, 'secret_not_found', 'Secret not found');
      const plain = check(value, existing.kind);
      await client.send(new PutSecretValueCommand({ SecretId: existing.secretName, SecretString: plain }));
      cache.set(id, { value: plain, until: now() + CACHE_MS });
      return kv.update(key(id), (r) => ({
        ...r, masked: maskCredential(plain, r.kind), updatedAt: iso(now()), updatedBy: user || null,
      }));
    },

    async reveal(id) {
      const cached = id && cache.get(id);
      if (cached && cached.until > now()) return cached.value;
      const record = id && await kv.get(key(id));
      if (!record) return null;
      const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: record.secretName }));
      cache.set(id, { value: SecretString, until: now() + CACHE_MS });
      return SecretString;
    },

    async get(id) {
      return (id && await kv.get(key(id))) || null;
    },

    async list() {
      return (await kv.list('secret:')).sort((a, b) => a.name.localeCompare(b.name));
    },

    async delete(id) {
      const record = await kv.get(key(id));
      if (!record) return false;
      cache.delete(id);
      await client.send(new DeleteSecretCommand({ SecretId: record.secretName, RecoveryWindowInDays: 7 }));
      return kv.delete(key(id));
    },
  };
}

/**
 * Reads environment values kept in Secrets Manager: for each `NAME_SECRET_ID` set in env, sets
 * NAME to that secret's value (e.g. LLM_API_KEY_SECRET_ID → LLM_API_KEY, the Bedrock API key).
 * @returns {Promise<Object>} A copy of env with the values filled in
 */
export async function withSecretEnv(env, client) {
  const names = Object.keys(env).filter((name) => name.endsWith('_SECRET_ID') && env[name]);
  const values = await Promise.all(names.map(async (name) => {
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: env[name] }));
    return [name.slice(0, -'_SECRET_ID'.length), SecretString];
  }));
  return { ...env, ...Object.fromEntries(values) };
}
