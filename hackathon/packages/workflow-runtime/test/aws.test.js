import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAwsStores, createDynamoStore, siteOfHost, withSecretEnv,
} from '../src/aws/index.js';
import { createS3Blobs } from '../src/aws/s3.js';
import { createSecretsManagerStore } from '../src/aws/secrets-manager.js';
import { fakeDynamo, fakeS3, fakeSecretsManager } from './fake-aws.js';

const SITE = 'ravise5/forms-workflow';
const storeOn = (client, options = {}) => createDynamoStore({ client, site: SITE, ...options });

test('records land in the three tables with the agreed keys', async () => {
  const dynamo = fakeDynamo();
  const kv = storeOn(dynamo);
  await kv.put('automation:auto_1', { id: 'auto_1', name: 'Claims' });
  await kv.put('workflow:auto_1', { id: 'auto_1', version: 2, active: true });
  await kv.put('workflow-version:auto_1/2', { version: 2, definition: {} });
  await kv.create('submission:msg-1', { id: 'msg-1', createdAt: '2026-12-01T00:00:00Z' });
  await kv.create('exec:msg-1', { at: '2026-12-01T00:00:00Z' });
  await kv.put('run:msg-1', { id: 'msg-1', automationId: 'auto_1', startedAt: '2026-12-01T00:00:01Z' });
  await kv.put('resume:abc', { expiresAt: '2026-12-08T00:00:00Z' });
  await kv.put('connection:hubspot', { id: 'hubspot' });
  await kv.put('secret:sec_1', { id: 'sec_1' });
  await kv.put('table:policies', { key: 'policyNumber', rows: [] });
  const at = (table, pk, sk) => dynamo.item(table, pk, sk);
  assert.equal(at('forms-workflow-automations', 'AUTOMATION#auto_1', 'META').gsi1pk, `SITE#${SITE}`);
  assert.equal(at('forms-workflow-automations', 'AUTOMATION#auto_1', 'META').gsi1sk, 'AUTOMATION#auto_1');
  assert.ok(at('forms-workflow-automations', 'AUTOMATION#auto_1', 'ACTIVE'));
  assert.ok(at('forms-workflow-automations', 'AUTOMATION#auto_1', 'VERSION#000002'));
  const run = at('forms-workflow-runs', 'RUN#msg-1', 'RUN');
  assert.deepEqual([run.gsi1pk, run.gsi1sk, run.expiresAt], ['AUTOMATION#auto_1', '2026-12-01T00:00:01Z', Date.parse('2026-12-31T00:00:01Z') / 1000]);
  assert.equal(at('forms-workflow-runs', 'RUN#msg-1', 'SUBMISSION').expiresAt, Date.parse('2026-12-31T00:00:00Z') / 1000);
  assert.equal(at('forms-workflow-runs', 'RUN#msg-1', 'EXEC').expiresAt, Date.parse('2026-12-31T00:00:00Z') / 1000, 'claims expire too');
  assert.equal(at('forms-workflow-runs', 'RESUME#abc', 'RESUME').expiresAt, Date.parse('2026-12-09T00:00:00Z') / 1000, 'a day after the link expires');
  assert.ok(at('forms-workflow-connections', `SITE#${SITE}`, 'CONNECTION#hubspot'));
  assert.ok(at('forms-workflow-connections', `SITE#${SITE}`, 'SECRET#sec_1'));
  assert.ok(at('forms-workflow-connections', `SITE#${SITE}`, 'TABLE#policies'));
  assert.equal(at('forms-workflow-connections', `SITE#${SITE}`, 'CONNECTION#hubspot').expiresAt, undefined, 'configuration never expires');
  await assert.rejects(kv.get('nope:x'), /No table for "nope"/);
  assert.throws(() => storeOn(dynamo, { site: 'no-slash' }), /\{org\}\/\{site\}/);
});

test('get, put, conditional create, delete', async () => {
  const dynamo = fakeDynamo();
  const kv = storeOn(dynamo);
  assert.equal(await kv.get('submission:s1'), null);
  assert.equal(await kv.create('exec:s1', { at: 1 }), true);
  assert.equal(await kv.create('exec:s1', { at: 2 }), false, 'a second create of the same key fails');
  assert.deepEqual(await kv.get('exec:s1'), { at: 1 });
  await kv.put('submission:s1', { id: 's1', data: { n: 1.5, empty: '', nested: [null, true] } });
  await kv.put('submission:s1', { id: 's1', data: { n: 2 } });
  assert.deepEqual(await kv.get('submission:s1'), { id: 's1', data: { n: 2 } });
  assert.equal(dynamo.item('forms-workflow-runs', 'RUN#s1', 'SUBMISSION').version, 2, 'put keeps versions increasing');
  assert.equal(await kv.delete('submission:s1'), true);
  assert.equal(await kv.delete('submission:s1'), false);
  await assert.rejects(kv.get('nocolon'), /type:id/);
});

test('update retries when another writer got there first', async () => {
  const kv = storeOn(fakeDynamo());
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

test('run numbers: concurrent increments are atomic', async () => {
  const kv = storeOn(fakeDynamo({ latencyMs: 10 }));
  const numbers = await Promise.all(Array.from({ length: 40 }, () => kv.increment('counter:runs', 1041)));
  assert.deepEqual([...numbers].sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => 1042 + i));
  assert.deepEqual(await kv.get('counter:runs'), { value: 1081 });
});

test('listing: site partition, gsi1 for automations and runs (newest first, limit), scan otherwise', async () => {
  const kv = storeOn(fakeDynamo({ pageSize: 2 }));
  await Promise.all(['a', 'b', 'c', 'd', 'e'].map((id) => kv.put(`connection:${id}`, { id })));
  await kv.put('secret:x', { id: 'x' });
  assert.deepEqual((await kv.list('connection:')).map((c) => c.id), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual((await kv.list('connection:c')).map((c) => c.id), ['c']);
  await Promise.all(['auto_1', 'auto_2'].map((id) => kv.put(`automation:${id}`, { id })));
  assert.deepEqual((await kv.list('automation:')).map((a) => a.id), ['auto_1', 'auto_2']);
  await Promise.all([1, 2, 3, 4].map((n) => kv.put(`run:m${n}`, {
    id: `m${n}`, automationId: n < 4 ? 'auto_1' : 'auto_2', startedAt: `2026-12-0${n}T00:00:00Z`,
  })));
  assert.deepEqual((await kv.list('run:', { automationId: 'auto_1' })).map((r) => r.id), ['m3', 'm2', 'm1']);
  assert.deepEqual((await kv.list('run:', { automationId: 'auto_1', limit: 2 })).map((r) => r.id), ['m3', 'm2']);
  assert.equal((await kv.list('run:')).length, 4, 'all runs: a scan');
});

test('connections belong to their site', async () => {
  const dynamo = fakeDynamo();
  await storeOn(dynamo).put('connection:slack', { id: 'slack', name: 'Ravise Slack' });
  const acme = storeOn(dynamo, { site: 'acme/insurance' });
  assert.equal(await acme.get('connection:slack'), null);
  assert.deepEqual(await acme.list('connection:'), []);
  assert.deepEqual(
    [siteOfHost('agentic-forms--forms-workflow--ravise5.aem.page'), siteOfHost('main--Site--Org.aem.live'), siteOfHost('www.example.com')],
    ['ravise5/forms-workflow', 'org/site', null],
  );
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

test('Secrets Manager: one secret per connection, write-only metadata, rotation and deletion apply at once', async () => {
  const sm = fakeSecretsManager();
  let clock = Date.parse('2026-12-10T00:00:00Z');
  const kv = storeOn(fakeDynamo());
  const options = {
    client: sm, kv, site: SITE, now: () => clock,
  };
  const api = createSecretsManagerStore(options);
  const worker = createSecretsManagerStore(options);
  const created = await api.create({
    name: 'HubSpot: Bearer token', kind: 'token', owner: { type: 'connection', id: 'hubspot' }, value: 'pat-na1-0123456789abcdef', user: 'Raj',
  });
  const name = `/helix-deploy/vega/forms-workflow/connections/${SITE}/hubspot`;
  assert.equal(created.secretName, name);
  assert.equal(sm.secrets.get(name), 'pat-na1-0123456789abcdef');
  assert.equal(created.masked, '••••••••cdef');
  assert.equal(JSON.stringify(await kv.get(`secret:${created.id}`)).includes('pat-na1'), false, 'the value is never in the record store');
  assert.equal((await api.list())[0].name, 'HubSpot: Bearer token');

  assert.equal(await worker.reveal(created.id), 'pat-na1-0123456789abcdef');
  const reads = () => sm.calls.filter((c) => c === 'GetSecretValueCommand').length;
  const before = reads();
  await worker.reveal(created.id);
  assert.equal(reads(), before, 'cached while the credential is unchanged');
  clock += 1000;
  await api.rotate(created.id, 'pat-na1-new-value-99999', 'Ana');
  assert.equal(await worker.reveal(created.id), 'pat-na1-new-value-99999', 'another instance sees the rotation at once');
  await api.delete(created.id);
  assert.equal(await worker.reveal(created.id), null, 'and the deletion');

  // the connection gets a credential again: the deleted secret is restored with the new value
  const again = await api.create({
    name: 'HubSpot: Bearer token', kind: 'token', owner: { type: 'connection', id: 'hubspot' }, value: 'pat-na1-third-value-777',
  });
  assert.deepEqual([again.secretName, await worker.reveal(again.id)], [name, 'pat-na1-third-value-777']);
  assert.ok(sm.calls.includes('RestoreSecretCommand'));
  // replaced by a newer credential, then the older one deleted: the shared secret stays
  const replacement = await api.create({
    name: 'HubSpot: Bearer token', kind: 'token', owner: { type: 'connection', id: 'hubspot' }, value: 'pat-na1-fourth-value-88',
  });
  const deletes = () => sm.calls.filter((c) => c === 'DeleteSecretCommand').length;
  const deletesBefore = deletes();
  await api.delete(again.id);
  assert.equal(deletes(), deletesBefore, 'still used by the newer credential');
  assert.equal(await worker.reveal(replacement.id), 'pat-na1-fourth-value-88');
  await api.delete(replacement.id);
  assert.equal(deletes(), deletesBefore + 1, 'deleted with the last credential that uses it');
  const other = await api.create({
    name: 'x', kind: 'webhook-secret', owner: { type: 'automation', id: 'auto_1' }, value: 'whsec_abc123456789',
  });
  assert.equal(other.secretName, `/helix-deploy/vega/forms-workflow/secrets/${SITE}/${other.id}`);
  await assert.rejects(api.create({
    name: 'x', kind: 'nope', owner: {}, value: 'v',
  }), /Unknown secret kind/);
});

test('environment values from Secrets Manager (*_SECRET_ID)', async () => {
  const sm = fakeSecretsManager({ 'some/secret': 'bedrock-key-value' });
  const env = await withSecretEnv({ LLM_API_KEY_SECRET_ID: 'some/secret', LLM_MODEL: 'anthropic.claude-opus-5-5' }, sm);
  assert.deepEqual([env.LLM_API_KEY, env.LLM_MODEL], ['bedrock-key-value', 'anthropic.claude-opus-5-5']);
});

test('createAwsStores wires DynamoDB, S3 and Secrets Manager for a site', async () => {
  const clients = { dynamodb: fakeDynamo(), s3: fakeS3(), secretsManager: fakeSecretsManager() };
  const stores = createAwsStores({ ATTACHMENTS_BUCKET: 'b', WORKFLOW_SITE: SITE, AWS_REGION: 'ap-south-1' }, { clients });
  assert.equal(stores.site, SITE);
  await stores.kv.putBlob('attachment:s/a', new Uint8Array([1, 2]), { name: 'a.bin', contentType: 'application/octet-stream' });
  assert.ok(clients.s3.objects.has('attachments/attachment/s/a'));
  assert.deepEqual([...(await stores.kv.getBlob('attachment:s/a')).bytes], [1, 2]);
  const custom = createAwsStores({ WORKFLOW_RUNS_TABLE: 'runs-test' }, { clients, site: 'acme/insurance' });
  await custom.kv.put('run:x', { id: 'x' });
  assert.ok(clients.dynamodb.item('runs-test', 'RUN#x', 'RUN'));
  assert.throws(() => createAwsStores({}, { clients }), /site/);
});
