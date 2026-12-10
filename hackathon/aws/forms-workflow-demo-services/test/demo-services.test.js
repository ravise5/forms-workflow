import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  functionUrlHandler, loadSettings, toRequest, toResult,
} from '../src/function-url.js';
import { createMocksHandle, MOCK_SETTINGS } from '../src/mocks.js';
import { createFraudHandle } from '../src/acme-fraud.js';

const SETTINGS = Object.fromEntries(MOCK_SETTINGS.map((name) => [name, `${name.toLowerCase()}-value`]));

/** A Function URL event (payload format 2.0). */
const event = (method, path, {
  query = '', headers = {}, body, base64 = false,
} = {}) => ({
  version: '2.0',
  rawPath: path,
  rawQueryString: query,
  headers: { host: 'abc123.lambda-url.ap-south-1.on.aws', ...headers },
  requestContext: { domainName: 'abc123.lambda-url.ap-south-1.on.aws', http: { method } },
  ...(body !== undefined && { body: base64 ? Buffer.from(body).toString('base64') : body, isBase64Encoded: base64 }),
});

const parse = (result) => JSON.parse(result.body);

test('Function URL events become requests: method, URL, headers, cookies, base64 bodies', async () => {
  const request = toRequest({
    ...event('POST', '/slack/mcp', {
      query: 'a=1&b=2', headers: { 'content-type': 'application/json' }, body: '{"x":1}', base64: true,
    }),
    cookies: ['s=1', 't=2'],
  });
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://abc123.lambda-url.ap-south-1.on.aws/slack/mcp?a=1&b=2');
  assert.equal(request.headers.get('cookie'), 's=1; t=2');
  assert.deepEqual(await request.json(), { x: 1 });
  assert.equal(toRequest(event('GET', '/', { body: 'ignored' })).body, null);
});

test('responses become results: text as is, binary as base64, cookies apart', async () => {
  const json = await toResult(Response.json({ ok: true }, { status: 201, headers: { 'set-cookie': 'a=1' } }));
  assert.deepEqual([json.statusCode, json.body, json.isBase64Encoded, json.cookies], [201, '{"ok":true}', false, ['a=1']]);
  assert.equal(json.headers['set-cookie'], undefined);
  const image = await toResult(new Response(new Uint8Array([0x89, 0x50]), { headers: { 'content-type': 'image/png' } }));
  assert.deepEqual([image.body, image.isBase64Encoded], [Buffer.from([0x89, 0x50]).toString('base64'), true]);
  assert.equal((await toResult(new Response(null, { status: 202 }))).body, '');
});

test('the mock apps over a Function URL: preset APIs check the mock credentials, the inbox shows calls', async () => {
  const handler = functionUrlHandler(async () => createMocksHandle(SETTINGS));
  const post = (token) => handler(event('POST', '/slack/api/chat.postMessage', {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: '#claims-review', text: 'Please review claim CLM-1041' }),
  }));
  assert.equal((await post('wrong')).statusCode, 401);
  const sent = await post(SETTINGS.MOCK_SLACK_WEBHOOK_TOKEN);
  assert.deepEqual([sent.statusCode, parse(sent).ok], [200, true]);
  const { slack } = parse(await handler(event('GET', '/api/messages')));
  assert.equal(slack[0].text, 'Please review claim CLM-1041');
  const page = await handler(event('GET', '/'));
  assert.match(page.headers['content-type'], /text\/html/);
  const policy = await handler(event('GET', '/policy-admin/v1/policies/P-88231', { headers: { 'x-api-key': SETTINGS.MOCK_POLICY_ADMIN_KEY } }));
  assert.equal(policy.statusCode, 200, 'the policy table is packaged with the function');
});

test('Acme Fraud Check over a Function URL: MCP with the API key, the demo claim is low risk', async () => {
  const handler = functionUrlHandler(async () => createFraudHandle({ ACME_FRAUD_API_KEY: 'acme-key-123' }));
  const call = (token) => handler(event('POST', '/mcp', {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'check_claim_fraud',
        arguments: {
          policyNumber: 'P-88231', incidentDate: new Date().toISOString().slice(0, 10), amount: 3400, photoCount: 2,
        },
      },
    }),
  }));
  assert.equal((await call('nope')).statusCode, 401);
  const { result } = parse(await call('acme-key-123'));
  assert.deepEqual([result.structuredContent.decision, result.structuredContent.confidence], ['low_risk', 0.91]);
  assert.equal((await handler(event('GET', '/health'))).statusCode, 200);
});

test('settings: the mock credentials come from the DEMO_SECRET_ID secret; missing ones fail closed', async () => {
  const read = [];
  const settings = await loadSettings({ DEMO_SECRET_ID: '/helix-deploy/vega/forms-workflow-demo', AWS_REGION: 'ap-south-1' }, {
    getSecret: async (id) => {
      read.push(id);
      return JSON.stringify({ ACME_FRAUD_API_KEY: 'from-secret' });
    },
  });
  assert.deepEqual([read, settings.ACME_FRAUD_API_KEY, settings.AWS_REGION], [['/helix-deploy/vega/forms-workflow-demo'], 'from-secret', 'ap-south-1']);
  assert.deepEqual(await loadSettings({ A: '1' }), { A: '1' });

  let attempts = 0;
  const handler = functionUrlHandler(async () => {
    attempts += 1;
    return createFraudHandle(attempts === 1 ? {} : { ACME_FRAUD_API_KEY: 'k' });
  });
  const failed = await handler(event('GET', '/health'));
  assert.deepEqual([failed.statusCode, parse(failed)], [500, { error: 'internal_error' }]);
  assert.equal((await handler(event('GET', '/health'))).statusCode, 200, 'a failed start is retried by the next call');
  assert.equal(attempts, 2);
});
