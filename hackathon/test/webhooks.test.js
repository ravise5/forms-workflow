import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  generateSecret, sign, signHeaders, verify, WebhookVerificationError,
} from '../lib/webhooks.js';

test('signs with the Standard Webhooks reference vector', async () => {
  const signature = await sign('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', {
    id: 'msg_p5jXN8AQM9LWM0D4loKWxJek', timestamp: 1614265330, body: '{"test": 2432232314}',
  });
  assert.equal(signature, 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});

test('verifies its own signatures and rejects tampering', async () => {
  const secret = generateSecret();
  const body = '{"type":"com.adobe.forms.submission.created"}';
  const headers = await signHeaders(secret, { id: 'evt_1', body });
  assert.deepEqual(await verify(secret, headers, body), { id: 'evt_1', timestamp: Number(headers['webhook-timestamp']) });
  await assert.rejects(verify(secret, headers, `${body} `), WebhookVerificationError);
  await assert.rejects(verify(generateSecret(), headers, body), WebhookVerificationError);
});

test('accepts any of several signatures, e.g. during secret rotation', async () => {
  const [oldSecret, newSecret] = [generateSecret(), generateSecret()];
  const body = '{}';
  const headers = await signHeaders(newSecret, { id: 'evt_2', body });
  const oldSignature = (await signHeaders(oldSecret, { id: 'evt_2', body }))['webhook-signature'];
  headers['webhook-signature'] = `${oldSignature} ${headers['webhook-signature']}`;
  await verify(newSecret, headers, body);
});

test('rejects deliveries outside the timestamp tolerance', async () => {
  const secret = generateSecret();
  const headers = await signHeaders(secret, { id: 'evt_3', body: '{}', now: Date.now() - 10 * 60 * 1000 });
  await assert.rejects(verify(secret, headers, '{}'), /tolerance/);
});

test('requires Standard Webhooks formatted secrets', async () => {
  await assert.rejects(sign('plain-secret', { id: 'a', timestamp: 1, body: '' }), /whsec_/);
});
