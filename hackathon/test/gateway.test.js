import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGateway } from '../gateway/handler.js';
import MemoryStore from '../packages/workflow-runtime/src/store.js';
import { generateKey } from '../packages/workflow-runtime/src/crypto-box.js';
import { generateSecret, verify } from '../lib/webhooks.js';

const ENV = {
  GATEWAY_SIGNING_SECRET: 'test-signing-secret',
  GATEWAY_PUBLIC_URL: 'https://gw.test',
  HOOK_URL: 'https://engine.test/hook',
  HOOK_SECRET: generateSecret(),
  ENGINE_KEY: 'engine-key',
  DELIVERY_RETRY_BASE_MS: '1',
  SECRETS_MASTER_KEY: generateKey(),
};

const CONFIG = {
  automations: {
    auto_test: {
      org: 'acme',
      site: 'insurance',
      forms: ['/forms/claim'],
      target: { url: 'env:HOOK_URL' },
      secretRef: 'env:HOOK_SECRET',
      engineKeyRef: 'env:ENGINE_KEY',
    },
  },
};

const CLAIM_REF = btoa('/forms/claim.json');

async function setup({ respond = () => new Response('{"executionId":"exec_1"}', { status: 202 }), env = {} } = {}) {
  const deliveries = [];
  const pending = [];
  const store = new MemoryStore();
  const gateway = await createGateway({
    config: CONFIG,
    store,
    env: { ...ENV, ...env },
    fetchImpl: async (url, init) => {
      deliveries.push({ url, init });
      return respond(deliveries.length, init);
    },
    waitUntil: (promise) => pending.push(promise),
  });
  const call = (path, init) => gateway.handle(new Request(`https://gw.test/adobe/forms/af${path}`, init));
  const engine = (method, path, body) => call(path, {
    method, headers: { authorization: 'Bearer engine-key', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return {
    store, deliveries, call, engine, settle: () => Promise.all(pending.splice(0)),
  };
}

function claimBody() {
  const body = new FormData();
  body.append('data', JSON.stringify({
    policyNumber: 'P-88231',
    photos: [{
      name: 'bumper.png', size: 4, mediaType: 'image/png', data: '[object File]',
    }],
  }));
  body.append('submitMetadata', JSON.stringify({ lang: 'en' }));
  body.append('/photos/bumper.png', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }), 'bumper.png');
  return body;
}

async function submitClaim(ctx) {
  const response = await ctx.call(`/submit/${CLAIM_REF}?automationId=auto_test`, { method: 'POST', body: claimBody() });
  assert.equal(response.status, 201);
  const result = await response.json();
  await ctx.settle();
  return result;
}

test('delivers a signed CloudEvent with attachment URLs for a new submission', async () => {
  const ctx = await setup();
  const { submissionId, statusUrl } = await submitClaim(ctx);

  assert.equal(ctx.deliveries.length, 1);
  const { url, init } = ctx.deliveries[0];
  assert.equal(url, 'https://engine.test/hook');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.headers['idempotency-key'], submissionId);
  await verify(ENV.HOOK_SECRET, init.headers, init.body);
  const event = JSON.parse(init.body);
  assert.equal(event.specversion, '1.0');
  assert.equal(event.type, 'com.adobe.forms.submission.created');
  assert.equal(event.source, 'urn:adobe:forms:acme/insurance/forms/claim');
  assert.equal(event.subject, submissionId);
  assert.equal(init.headers['webhook-id'], event.id);
  assert.deepEqual(event.data.form, { id: 'forms/claim', locale: 'en' });
  assert.equal(event.data.correlation.resumeOf, null);
  const [attachment] = event.data.attachments;
  assert.deepEqual([attachment.field, attachment.name, attachment.size], ['photos', 'bumper.png', 4]);
  assert.equal(event.data.data.photos[0].url, attachment.url);

  const file = await ctx.call(new URL(attachment.url).pathname.replace('/adobe/forms/af', '') + new URL(attachment.url).search);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));

  const status = await (await ctx.call(new URL(statusUrl).pathname.replace('/adobe/forms/af', '') + new URL(statusUrl).search)).json();
  assert.equal(status.status, 'DELIVERED');
  assert.equal((await ctx.store.get(`submission:${submissionId}`)).executionRef, 'exec_1');
});

test('rejects submissions for unknown automations or forms not connected to them', async () => {
  const ctx = await setup();
  let response = await ctx.call(`/submit/${CLAIM_REF}?automationId=nope`, { method: 'POST', body: claimBody() });
  assert.equal(response.status, 404);
  response = await ctx.call(`/submit/${btoa('/forms/other')}?automationId=auto_test`, { method: 'POST', body: claimBody() });
  assert.equal(response.status, 403);
});

test('retries server errors and fails fast on client errors', async () => {
  let ctx = await setup({ respond: (n) => new Response('', { status: n < 3 ? 503 : 202 }) });
  let { submissionId } = await submitClaim(ctx);
  assert.equal(ctx.deliveries.length, 3);
  assert.equal((await ctx.store.get(`submission:${submissionId}`)).status, 'DELIVERED');
  assert.equal(ctx.deliveries[0].init.headers['webhook-id'], ctx.deliveries[2].init.headers['webhook-id']);

  ctx = await setup({ respond: () => new Response('', { status: 404 }) });
  ({ submissionId } = await submitClaim(ctx));
  assert.equal(ctx.deliveries.length, 1);
  const record = await ctx.store.get(`submission:${submissionId}`);
  assert.equal(record.status, 'DELIVERY_FAILED');
  assert.equal(record.delivery.lastStatus, 404);
  assert.match(record.publicMessage, /couldn't start processing/);
});

test('does not follow redirects from the target', async () => {
  const ctx = await setup({ respond: () => new Response('', { status: 307, headers: { location: 'http://169.254.169.254/' } }) });
  const { submissionId } = await submitClaim(ctx);
  assert.equal(ctx.deliveries.length, 1);
  const record = await ctx.store.get(`submission:${submissionId}`);
  assert.equal(record.status, 'DELIVERY_FAILED');
  assert.match(record.delivery.lastError, /redirects are not followed/);
});

test('refuses non-HTTPS or private targets unless local targets are allowed', async () => {
  const ctx = await setup({ env: { HOOK_URL: 'http://127.0.0.1:8790/webhook' } });
  const { submissionId } = await submitClaim(ctx);
  assert.equal(ctx.deliveries.length, 0);
  assert.equal((await ctx.store.get(`submission:${submissionId}`)).status, 'DELIVERY_FAILED');
});

test('does not let a late delivery receipt overwrite a status set by the engine', async () => {
  const ctx = await setup({
    respond: async (n, init) => {
      const { subject } = JSON.parse(init.body);
      await ctx.engine('PATCH', `/submissions/${subject}`, { status: 'PROCESSING' });
      return new Response('', { status: 202 });
    },
  });
  const { submissionId } = await submitClaim(ctx);
  assert.equal((await ctx.store.get(`submission:${submissionId}`)).status, 'PROCESSING');
});

test('requires the automation engine key to update a submission', async () => {
  const ctx = await setup();
  const { submissionId } = await submitClaim(ctx);
  let response = await ctx.call(`/submissions/${submissionId}`, {
    method: 'PATCH', headers: { authorization: 'Bearer wrong' }, body: '{"status":"COMPLETED"}',
  });
  assert.equal(response.status, 401);
  response = await ctx.engine('PATCH', `/submissions/${submissionId}`, { status: 'DELIVERED' });
  assert.equal(response.status, 400);
  response = await ctx.engine('PATCH', `/submissions/${submissionId}`, {
    status: 'IN_REVIEW', publicMessage: 'In review', outputs: { estimate: 3400 },
  });
  const body = await response.json();
  assert.deepEqual([body.status, body.publicMessage, body.outputs.estimate], ['IN_REVIEW', 'In review', 3400]);
});

test('resume links prefill a form once and emit submission.resumed', async () => {
  const ctx = await setup();
  const claim = await submitClaim(ctx);
  const link = await (await ctx.engine('POST', '/resume-links', {
    submissionId: claim.submissionId, formUrl: 'https://site.test/review?x=1', prefill: { aiEstimate: 3400 },
  })).json();
  const token = new URL(link.url).searchParams.get('resume');
  assert.equal(token, link.token);

  const prefill = await (await ctx.call(`/resume/${token}`)).json();
  assert.deepEqual(prefill.data, { aiEstimate: 3400 });

  const review = new FormData();
  review.append('data', JSON.stringify({ decision: 'approve' }));
  const response = await ctx.call(`/submit/${btoa('/forms/review.json')}?resume=${token}`, { method: 'POST', body: review });
  assert.equal(response.status, 201);
  const resumed = await response.json();
  assert.equal(resumed.resumeOf, claim.submissionId);
  assert.match(resumed.statusUrl, new RegExp(`/submissions/${resumed.submissionId}/status`));
  await ctx.settle();

  const event = JSON.parse(ctx.deliveries[1].init.body);
  assert.equal(event.type, 'com.adobe.forms.submission.resumed');
  assert.deepEqual(event.data.correlation, { resumeOf: claim.submissionId, parentSubmissionId: null, executionRef: 'exec_1' });
  assert.equal((await ctx.call(`/resume/${token}`)).status, 410);
  const again = await ctx.call(`/submit/${btoa('/forms/review.json')}?resume=${token}`, { method: 'POST', body: review });
  assert.equal(again.status, 410);
});

test('releases the resume link when the resumed submission cannot be delivered', async () => {
  const ctx = await setup({ respond: (n) => new Response('', { status: n === 1 ? 202 : 400 }) });
  const claim = await submitClaim(ctx);
  const { token } = await (await ctx.engine('POST', '/resume-links', {
    submissionId: claim.submissionId, formUrl: 'https://site.test/review',
  })).json();
  const review = new FormData();
  review.append('data', JSON.stringify({ decision: 'approve' }));
  const resumed = await (await ctx.call(`/submit/${btoa('/forms/review')}?resume=${token}`, { method: 'POST', body: review })).json();
  await ctx.settle();
  assert.equal((await ctx.store.get(`submission:${resumed.submissionId}`)).status, 'DELIVERY_FAILED');
  assert.equal((await ctx.call(`/resume/${token}`)).status, 200, 'the reviewer can resend');
});

test('expired resume links are refused', async () => {
  let now = Date.now();
  const store = new MemoryStore();
  const gateway = await createGateway({
    config: CONFIG, store, env: ENV, now: () => now, fetchImpl: async () => new Response('', { status: 202 }),
  });
  const call = (path, init) => gateway.handle(new Request(`https://gw.test/adobe/forms/af${path}`, init));
  const { submissionId } = await (await call(`/submit/${CLAIM_REF}?automationId=auto_test`, { method: 'POST', body: claimBody() })).json();
  const { token } = await (await call('/resume-links', {
    method: 'POST',
    headers: { authorization: 'Bearer engine-key' },
    body: JSON.stringify({ submissionId, formUrl: 'https://site.test/review', expiresIn: 60 }),
  })).json();
  now += 61 * 1000;
  const response = await call(`/resume/${token}`);
  assert.equal(response.status, 410);
  assert.equal((await response.json()).error, 'resume_link_expired');
});

test('never accepts literal secrets in the automation config', async () => {
  const config = { automations: { a: { target: { url: 'https://x.test' }, secretRef: 'whsec_abc', engineKeyRef: 'env:K' } } };
  await assert.rejects(createGateway({ config, store: new MemoryStore(), env: ENV }), /must reference a secret/);
});

test('refuses to start with a webhook secret that is not in Standard Webhooks format', async () => {
  const env = { ...ENV, HOOK_SECRET: 'plain-shared-secret' };
  await assert.rejects(createGateway({ config: CONFIG, store: new MemoryStore(), env }), /whsec_/);
});
