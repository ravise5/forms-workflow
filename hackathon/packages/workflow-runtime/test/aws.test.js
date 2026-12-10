import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAwsStores, recordTtl, withSecretEnv } from '../src/aws/index.js';
import { createDynamoKv } from '../src/aws/dynamodb.js';
import { createS3Blobs } from '../src/aws/s3.js';
import { createSecretsManagerStore } from '../src/aws/secrets-manager.js';
import { fakeDynamo, fakeS3, fakeSecretsManager } from './fake-aws.js';

const kvOn = (client, options = {}) => createDynamoKv({ client, tableName: 'forms-workflow', ...options });

test('DynamoDB records: get, put, conditional create, delete', async () => {
  const dynamo = fakeDynamo();
  const kv = kvOn(dynamo);
  assert.equal(await kv.get('submission:s1'), null);
  assert.equal(await kv.create('exec:s1', { at: 1 }), true);
  assert.equal(await kv.create('exec:s1', { at: 2 }), false, 'a second create of the same key fails');
  assert.deepEqual(await kv.get('exec:s1'), { at: 1 });
  await kv.put('submission:s1', { id: 's1', data: { n: 1.5, empty: '', nested: [null, true] } });
  await kv.put('submission:s1', { id: 's1', data: { n: 2 } });
  assert.deepEqual(await kv.get('submission:s1'), { id: 's1', data: { n: 2 } });
  assert.equal(dynamo.items.get('submission\u0000s1').version, 2, 'put keeps versions increasing');
  assert.equal(await kv.delete('submission:s1'), true);
  assert.equal(await kv.delete('submission:s1'), false);
  await assert.rejects(kv.get('nocolon'), /type:id/);
});

test('DynamoDB records: update retries when another writer got there first', async () => {
  const kv = kvOn(fakeDynamo());
  await kv.put('run:r1', { steps: [] });
  let calls = 0;
  const updated = await kv.update('run:r1', (run) => {
    calls += 1;
    // a concurrent writer changes the record between this read and the write
    if (calls === 1) kv.put('run:r1', { steps: ['other'] });
    return { ...run, steps: [...run.steps, 'mine'] };
  });
  assert.equal(calls, 2);
  assert.deepEqual(updated.steps, ['other', 'mine']);
  assert.deepEqual((await kv.get('run:r1')).steps, ['other', 'mine']);
  assert.equal(await kv.update('run:missing', () => ({})), null);
});

test('DynamoDB records: list reads every page of a record type', async () => {
  const kv = kvOn(fakeDynamo({ pageSize: 2 }));
  await Promise.all(['a', 'b', 'c', 'd', 'e'].map((id) => kv.put(`connection:${id}`, { id })));
  await kv.put('secret:x', { id: 'x' });
  assert.deepEqual((await kv.list('connection:')).map((c) => c.id), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual((await kv.list('connection:c')).map((c) => c.id), ['c']);
});

test('DynamoDB records: records with form data expire (TTL attribute)', async () => {
  const dynamo = fakeDynamo();
  const kv = kvOn(dynamo, { ttl: recordTtl(30) });
  await kv.create('submission:s1', { createdAt: '2026-12-01T00:00:00Z' });
  await kv.put('resume:h1', { expiresAt: '2026-12-08T00:00:00Z' });
  await kv.put('connection:c1', { id: 'c1' });
  assert.equal(dynamo.items.get('submission\u0000s1').expiresAt, Date.parse('2026-12-31T00:00:00Z') / 1000);
  assert.equal(dynamo.items.get('resume\u0000h1').expiresAt, Date.parse('2026-12-09T00:00:00Z') / 1000);
  assert.equal(dynamo.items.get('connection\u0000c1').expiresAt, undefined, 'configuration never expires');
});

test('S3 attachments: put, get, presigned URLs', async () => {
  const s3 = fakeS3();
  const blobs = createS3Blobs({
    client: s3, bucket: 'b', prefix: 'fw/', presign: async (client, command, { expiresIn }) => `https://s3.test/${command.input.Key}?expires=${expiresIn}`,
  });
  await blobs.put('attachment:sub_1/att_1', new TextEncoder().encode('png'), { name: 'Bumper photo é.png', contentType: 'image/png', size: 3 });
  assert.ok(s3.objects.has('fw/attachment/sub_1/att_1'));
  const blob = await blobs.get('attachment:sub_1/att_1');
  assert.deepEqual([new TextDecoder().decode(blob.bytes), blob.meta.name, blob.meta.contentType], ['png', 'Bumper photo é.png', 'image/png']);
  assert.equal(await blobs.get('attachment:nope'), null);
  assert.equal(await blobs.url('attachment:sub_1/att_1', { expiresIn: 600 }), 'https://s3.test/fw/attachment/sub_1/att_1?expires=600');
  assert.equal(await blobs.url(null, { s3Key: 'uploads/x.png' }), 'https://s3.test/uploads/x.png?expires=3600');
});

test('Secrets Manager credentials: write-only metadata, cached reveal, rotate, delete', async () => {
  const sm = fakeSecretsManager();
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const kv = kvOn(fakeDynamo());
  const secrets = createSecretsManagerStore({
    client: sm, kv, prefix: 'forms-workflow/dev/', now: () => clock,
  });
  const created = await secrets.create({
    name: 'HubSpot: Bearer token', kind: 'token', owner: { type: 'connection', id: 'hubspot' }, value: 'pat-na1-0123456789abcdef', user: 'Raj',
  });
  assert.equal(created.masked, '••••••••cdef');
  assert.equal(JSON.stringify(await kv.get(`secret:${created.id}`)).includes('pat-na1'), false, 'the value is never in the record store');
  assert.equal(sm.secrets.get(`forms-workflow/dev/${created.id}`), 'pat-na1-0123456789abcdef');
  assert.equal((await secrets.list())[0].name, 'HubSpot: Bearer token');

  const fresh = createSecretsManagerStore({
    client: sm, kv, prefix: 'forms-workflow/dev/', now: () => clock,
  });
  assert.equal(await fresh.reveal(created.id), 'pat-na1-0123456789abcdef');
  const reads = sm.calls.filter((c) => c === 'GetSecretValueCommand').length;
  await fresh.reveal(created.id);
  assert.equal(sm.calls.filter((c) => c === 'GetSecretValueCommand').length, reads, 'cached for a minute');
  clock += 61000;
  await fresh.reveal(created.id);
  assert.equal(sm.calls.filter((c) => c === 'GetSecretValueCommand').length, reads + 1);

  const rotated = await secrets.rotate(created.id, 'pat-na1-new-value-99999', 'Ana');
  assert.deepEqual([rotated.updatedBy, await secrets.reveal(created.id)], ['Ana', 'pat-na1-new-value-99999']);
  await assert.rejects(secrets.create({
    name: 'x', kind: 'nope', owner: {}, value: 'v',
  }), /Unknown secret kind/);
  assert.equal(await secrets.delete(created.id), true);
  assert.equal(await secrets.reveal(created.id), null);
  assert.equal(sm.secrets.size, 0);
});

test('environment values from Secrets Manager (the Bedrock API key)', async () => {
  const sm = fakeSecretsManager({ 'forms-workflow/dev/bedrock-api-key': 'bedrock-key-value' });
  const env = await withSecretEnv({ LLM_API_KEY_SECRET_ID: 'forms-workflow/dev/bedrock-api-key', LLM_MODEL: 'anthropic.claude-opus-5-5' }, sm);
  assert.deepEqual([env.LLM_API_KEY, env.LLM_MODEL], ['bedrock-key-value', 'anthropic.claude-opus-5-5']);
});

test('createAwsStores wires DynamoDB, S3 and Secrets Manager', async () => {
  const clients = { dynamodb: fakeDynamo(), s3: fakeS3(), secretsManager: fakeSecretsManager() };
  const stores = createAwsStores({ WORKFLOW_TABLE: 't', ATTACHMENTS_BUCKET: 'b', AWS_REGION: 'ap-south-1' }, clients);
  await stores.kv.putBlob('attachment:s/a', new Uint8Array([1, 2]), { name: 'a.bin', contentType: 'application/octet-stream' });
  assert.ok(clients.s3.objects.has('forms-workflow/attachment/s/a'));
  assert.deepEqual([...(await stores.kv.getBlob('attachment:s/a')).bytes], [1, 2]);
  assert.throws(() => createAwsStores({}), /WORKFLOW_TABLE/);
});
