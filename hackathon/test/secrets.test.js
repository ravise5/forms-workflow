import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCryptoBox, generateKey, maskSecret } from '../packages/workflow-runtime/src/crypto-box.js';
import { createSecretStore } from '../packages/workflow-runtime/src/secrets.js';
import MemoryStore from '../packages/workflow-runtime/src/store.js';

test('encrypts with AES-GCM bound to the record', async () => {
  const box = await createCryptoBox(generateKey());
  const sealed = await box.encrypt('top secret', 'secret:a');
  assert.ok(!JSON.stringify(sealed).includes('top secret'));
  assert.equal(await box.decrypt(sealed, 'secret:a'), 'top secret');
  await assert.rejects(box.decrypt(sealed, 'secret:b'));
  await assert.rejects(createCryptoBox('c2hvcnQ='), /32 bytes/);
});

test('masks secrets without revealing short values', () => {
  assert.equal(maskSecret('sk-1234567890abcdef'), '••••••••cdef');
  assert.equal(maskSecret('short'), '••••••••');
  assert.equal(maskSecret('https://hooks.slack.com/services/T0/B0/abcdefgh12345678', { url: true }), 'https://hooks.slack.com/••••5678');
});

test('the secret store is write-only and encrypted at rest', async () => {
  const store = new MemoryStore();
  const secrets = await createSecretStore({ store, masterKey: generateKey() });
  const meta = await secrets.create({
    name: 'Agent key', kind: 'api-key', owner: { type: 'agent', id: 'agt_1' }, value: 'sk-live-0123456789abcdef', user: 'Raj',
  });
  assert.equal(meta.masked, '••••••••cdef');
  assert.ok(!JSON.stringify(meta).includes('sk-live'));
  assert.ok(!JSON.stringify(await secrets.list()).includes('sk-live'));
  assert.ok(!JSON.stringify(store.toJSON()).includes('sk-live'), 'never stored in plain text');
  assert.equal(await secrets.reveal(meta.id), 'sk-live-0123456789abcdef');
  const rotated = await secrets.rotate(meta.id, 'sk-live-new-9999999999999', 'Raj');
  assert.equal(rotated.masked, '••••••••9999');
  assert.equal(await secrets.reveal(meta.id), 'sk-live-new-9999999999999');
  await assert.rejects(createSecretStore({ store, masterKey: '' }), /SECRETS_MASTER_KEY/);
});
