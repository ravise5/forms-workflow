import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTargetUrl } from '../gateway/config.js';
import {
  actionTool, buildRequest, createTokenCache, executeAction, parseCurl, readAction, readRestConfig,
} from '../gateway/rest.js';

const checkUrl = (url) => checkTargetUrl(url, { allowLocal: false });
const connection = (overrides = {}) => ({
  id: 'pa', name: 'Policy Admin', ...readRestConfig({ baseUrl: 'https://api.acme.test/v1', auth: { type: 'api_key', in: 'header', name: 'X-Api-Key' }, ...overrides }),
});
const getPolicy = readAction({
  name: 'get_policy',
  method: 'GET',
  path: '/policies/{{policyNumber}}',
  query: { expand: '{{expand}}' },
  params: [{ name: 'policyNumber', type: 'string' }, { name: 'expand', type: 'string', required: false }],
  response: { fields: { status: 'status', deductible: 'terms.deductible', firstDriver: 'drivers[0].name' } },
});

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, ...init });
    return handler(url, init, calls.length);
  };
  return { calls, fetchImpl };
}

test('actions are validated: paths stay relative, placeholders are declared, credentials stay out', () => {
  const bad = (action, pattern) => assert.throws(() => readAction({ name: 'a', params: [], ...action }, { auth: { type: 'api_key', in: 'query', name: 'key' } }), pattern);
  bad({ path: 'https://evil.test/x' }, /must start with \//);
  bad({ path: '/a/../b' }, /\. or \.\./);
  bad({ path: '//evil.test/x' }, /can't contain/);
  bad({ path: '/a?x=1' }, /query parameters under "query"/);
  bad({ path: '/a/{{id}}' }, /declare the parameter id/);
  bad({ path: '/a', headers: { Authorization: 'Bearer x' } }, /can't be set here/);
  bad({ path: '/a', query: { key: 'x' } }, /API key parameter/);
  bad({ path: '/a', method: 'GET', body: '{"a":1}' }, /GET requests can't have a body/);
  bad({ path: '/a', response: { fields: { x: 'a;b' } } }, /path must look like/);
  assert.throws(() => readRestConfig({ baseUrl: 'https://u:p@api.test' }), /without a user name/);
  assert.deepEqual(actionTool(getPolicy).inputSchema, {
    type: 'object', properties: { policyNumber: { type: 'string' }, expand: { type: 'string' } }, required: ['policyNumber'],
  });
});

test('requests stay under the base URL: placeholder values are encoded, never path segments', () => {
  const request = buildRequest(connection(), getPolicy, { policyNumber: 'P-1/../../admin?x=1#y' });
  assert.equal(request.url.href, 'https://api.acme.test/v1/policies/P-1%2F..%2F..%2Fadmin%3Fx%3D1%23y');
  assert.throws(() => buildRequest(connection(), getPolicy, { policyNumber: '..' }), /can't be "\.\."/);
  assert.throws(() => buildRequest(connection(), getPolicy, {}), /policyNumber is required/);
  const note = readAction({
    name: 'add_note',
    method: 'POST',
    path: '/claims/{{claimId}}/notes',
    body: '{"text": "{{text}}", "amount": "{{amount}}", "tags": ["{{tag}}"], "line": "Claim {{claimId}}: {{text}}"}',
    params: [{ name: 'claimId' }, { name: 'text' }, { name: 'amount', type: 'number' }, { name: 'tag', required: false }],
  });
  const post = buildRequest(connection(), note, { claimId: 'C 1', text: 'Hi', amount: '12.5' });
  assert.equal(post.url.pathname, '/v1/claims/C%201/notes');
  assert.deepEqual(post.sentBody, {
    text: 'Hi', amount: 12.5, tags: [], line: 'Claim C 1: Hi',
  }, 'whole placeholders keep their type; missing optional values are left out');
  assert.equal(post.headers['content-type'], 'application/json');
});

test('runs an action with the API key, maps the response and masks the credential', async () => {
  const { calls, fetchImpl } = fakeFetch(() => Response.json({ status: 'active', terms: { deductible: 500 }, drivers: [{ name: 'Maya' }] }));
  const result = await executeAction({
    connection: connection(), action: getPolicy, input: { policyNumber: 'P-88231', expand: 'terms' }, secret: 'key-123', checkUrl, fetchImpl, test: true,
  });
  assert.equal(calls[0].url, 'https://api.acme.test/v1/policies/P-88231?expand=terms');
  assert.equal(calls[0].headers['x-api-key'], 'key-123');
  assert.equal(calls[0].headers['x-adobe-forms-test'], 'true');
  assert.equal(calls[0].redirect, 'manual');
  assert.deepEqual(result.output, {
    httpStatus: 200, status: 'active', deductible: 500, firstDriver: 'Maya',
  });
  assert.equal(result.request.headers['x-api-key'], '••••');
  assert.ok(!JSON.stringify(result).includes('key-123'));

  const query = connection({ auth: { type: 'api_key', in: 'query', name: 'key' } });
  const viaQuery = fakeFetch(() => Response.json({}));
  const masked = await executeAction({
    connection: query, action: getPolicy, input: { policyNumber: 'P-1' }, secret: 'key-123', checkUrl, fetchImpl: viaQuery.fetchImpl,
  });
  assert.match(viaQuery.calls[0].url, /key=key-123/);
  assert.match(masked.request.url, /key=••••/);
  assert.ok(!JSON.stringify(masked).includes('key-123'));
});

test('basic auth, success codes, redirects, private targets and big responses', async () => {
  const basic = connection({ auth: { type: 'basic' } });
  const { calls, fetchImpl } = fakeFetch(() => Response.json({ error: 'policy_not_found' }, { status: 404 }));
  const notFound = await executeAction({
    connection: basic, action: getPolicy, input: { policyNumber: 'P-0' }, secret: JSON.stringify({ username: 'u', password: 'p' }), checkUrl, fetchImpl,
  });
  assert.equal(calls[0].headers.authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
  assert.deepEqual([notFound.ok, notFound.error, notFound.request.headers.authorization], [false, 'HTTP 404', 'Basic ••••']);
  const tolerant = { ...getPolicy, successStatus: [200, 404] };
  const ok404 = await executeAction({
    connection: basic, action: tolerant, input: { policyNumber: 'P-0' }, secret: JSON.stringify({ username: 'u', password: 'p' }), checkUrl, fetchImpl,
  });
  assert.deepEqual([ok404.ok, ok404.output.httpStatus, ok404.output.status], [true, 404, null]);

  const redirect = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://evil.test/' } }));
  const moved = await executeAction({
    connection: connection(), action: getPolicy, input: { policyNumber: 'P-1' }, secret: 'k', checkUrl, fetchImpl: redirect.fetchImpl,
  });
  assert.match(moved.error, /redirects aren't followed/);
  assert.equal(redirect.calls.length, 1);

  await assert.rejects(executeAction({
    connection: { ...connection(), baseUrl: 'https://10.0.0.5/v1' }, action: getPolicy, input: { policyNumber: 'P-1' }, secret: 'k', checkUrl, fetchImpl,
  }), /private address/);

  const huge = fakeFetch(() => new Response('x'.repeat(1024 * 1024 + 10)));
  const tooBig = await executeAction({
    connection: connection(), action: getPolicy, input: { policyNumber: 'P-1' }, secret: 'k', checkUrl, fetchImpl: huge.fetchImpl,
  });
  assert.match(tooBig.error, /larger than 1024 kB/);
});

test('retries only idempotent requests, or ones with an idempotency key', async () => {
  const flaky = () => fakeFetch((url, init, n) => (n < 3 ? new Response('busy', { status: 503 }) : Response.json({ ok: true })));
  const wait = async () => {};
  const get = flaky();
  const got = await executeAction({
    connection: connection(), action: getPolicy, input: { policyNumber: 'P-1' }, secret: 'k', checkUrl, fetchImpl: get.fetchImpl, wait,
  });
  assert.deepEqual([got.ok, got.attempts], [true, 3]);

  const create = readAction({
    name: 'create', method: 'POST', path: '/claims', body: '{"a": 1}', params: [],
  });
  const post = flaky();
  const once = await executeAction({
    connection: connection(), action: create, input: {}, secret: 'k', checkUrl, fetchImpl: post.fetchImpl, wait,
  });
  assert.deepEqual([once.ok, once.attempts, post.calls.length], [false, 1, 1]);

  const keyed = flaky();
  const retried = await executeAction({
    connection: connection(), action: { ...create, idempotencyHeader: 'idempotency-key' }, input: {}, secret: 'k', checkUrl, fetchImpl: keyed.fetchImpl, wait, idempotencyKey: 'sub_1:step',
  });
  assert.equal(retried.ok, true);
  assert.deepEqual(keyed.calls.map((c) => c.headers['idempotency-key']), ['sub_1:step', 'sub_1:step', 'sub_1:step']);
});

test('OAuth client credentials: the token is cached, and refreshed once after a 401', async () => {
  const oauth = connection({
    auth: {
      type: 'oauth2', tokenUrl: 'https://login.acme.test/token', scope: 'policies.read', clientAuth: 'basic',
    },
  });
  let issued = 0;
  let revoked = false;
  const { calls, fetchImpl } = fakeFetch((url, init) => {
    if (url === 'https://login.acme.test/token') {
      issued += 1;
      assert.match(init.body, /grant_type=client_credentials&scope=policies.read/);
      assert.equal(init.headers.authorization, `Basic ${Buffer.from('cid:csecret').toString('base64')}`);
      return Response.json({ access_token: `tok-${issued}`, expires_in: 3600 });
    }
    if (revoked && init.headers.authorization === 'Bearer tok-1') return new Response('', { status: 401 });
    return Response.json({ status: 'active' });
  });
  const tokens = createTokenCache();
  const secret = JSON.stringify({ clientId: 'cid', clientSecret: 'csecret' });
  const run = () => executeAction({
    connection: oauth, action: getPolicy, input: { policyNumber: 'P-1' }, secret, secretVersion: 'v1', checkUrl, fetchImpl, tokens,
  });
  await run();
  const second = await run();
  assert.equal(issued, 1, 'the token is reused');
  assert.equal(second.request.headers.authorization, 'Bearer ••••');
  revoked = true;
  const third = await run();
  assert.deepEqual([third.ok, issued], [true, 2]);
  assert.ok(!JSON.stringify([second, third]).includes('csecret') && !JSON.stringify(third).includes('tok-2'));
  assert.equal(calls.filter((c) => c.url.includes('/policies/')).length, 4);
});

test('imports an action from a cURL command, without the credential', () => {
  const { action, notes } = parseCurl(`curl -X POST 'https://api.acme.test/v1/claims/{claimId}/notes?notify=true' \\
    -H 'x-api-key: abc' -H "Content-Type: application/json" -H 'X-Request-Source: forms' \\
    -d '{"text": "{text}", "author": "Forms", "amount": {{amount}}}'`, {
    baseUrl: 'https://api.acme.test/v1', auth: { type: 'api_key', in: 'header', name: 'x-api-key' },
  });
  assert.deepEqual([action.name, action.method, action.path], ['create_note', 'POST', '/claims/{{claimId}}/notes']);
  assert.deepEqual(action.query, { notify: 'true' });
  assert.deepEqual(action.headers, { 'x-request-source': 'forms' });
  assert.deepEqual(action.body, { text: '{{text}}', author: 'Forms', amount: '{{amount}}' });
  assert.deepEqual(action.params.map((p) => p.name).sort(), ['amount', 'claimId', 'text']);
  assert.ok(notes.some((n) => /x-api-key header was left out/.test(n)));
  assert.doesNotThrow(() => readAction(action, { auth: { type: 'api_key', in: 'header', name: 'x-api-key' } }));
  const get = parseCurl('curl https://api.acme.test/v1/policies/:policyNumber -u user:pass', { baseUrl: 'https://api.acme.test/v1' });
  assert.deepEqual([get.action.name, get.action.method, get.action.path], ['get_policy', 'GET', '/policies/{{policyNumber}}']);
  assert.ok(get.notes.some((n) => /Basic auth/.test(n)));
});
