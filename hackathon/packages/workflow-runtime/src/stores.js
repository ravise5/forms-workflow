/*
 * Store bundles for the runtime: records (kv), connection credentials (secrets) and attachments
 * (blobs). Local implementations here; AWS ones (DynamoDB, Secrets Manager, S3) in aws/.
 *   memory  tests
 *   file    the laptop demo's .data/ folder: store.json, blobs/, secrets encrypted with a master key
 */
import { join } from 'node:path';
import FileStore from './file-store.js';
import { createSecretStore } from './secrets.js';
import MemoryStore from './store.js';

/**
 * @param {Object} options
 * @param {string} [options.dir] - Data folder; in memory when not given
 * @param {string} options.masterKey - 32 bytes, base64: encrypts the secrets at rest
 * @returns {Promise<{kv, secrets, blobs}>}
 */
export async function createLocalStores({ dir, masterKey, now } = {}) {
  const kv = dir ? new FileStore(dir) : new MemoryStore();
  return {
    kv,
    secrets: await createSecretStore({ store: kv, masterKey, now }),
    blobs: {
      put: (key, bytes, meta) => kv.putBlob(key, bytes, meta),
      get: (key) => kv.getBlob(key),
    },
  };
}

/** Data tables for lookup steps, from JSON files ({key, rows}) in a folder. */
export const tablesDir = (dir) => (name) => join(dir, `${name}.json`);
