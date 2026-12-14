import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkResolvedHost, checkTargetUrl } from '../packages/workflow-runtime/src/url-check.js';
import {
  actionTool, buildRequest, createTokenCache, credentialFromCurl, executeAction, fillInByDefault,
  parseCurl, parseCurlConnector, readAction, readRestConfig, shellWords,
} from '../packages/workflow-runtime/src/rest.js';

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

test('review fixes: credentials never leak through masking, errors, imports or settings', async () => {
  // an API key sent as the whole Authorization header is masked entirely
  const raw = connection({ auth: { type: 'api_key', in: 'header', name: 'Authorization' } });
  const { fetchImpl } = fakeFetch(() => Response.json({}));
  const sent = await executeAction({
    connection: raw, action: getPolicy, input: { policyNumber: 'P-1' }, secret: 'sk_live_SUPERSECRET123', checkUrl, fetchImpl,
  });
  assert.equal(sent.request.headers.authorization, '••••');
  assert.ok(!JSON.stringify(sent).includes('SUPERSECRET'));
  // a fetch error naming a header value doesn't carry the value
  const broken = await executeAction({
    connection: connection(),
    action: getPolicy,
    input: { policyNumber: 'P-1' },
    secret: 'sk_live_SECRET',
    checkUrl,
    fetchImpl: async () => { throw new TypeError('Headers.append: "sk_live_SECRET\nX" is an invalid header value.'); },
    wait: async () => {},
  });
  assert.equal(broken.error, 'invalid request header (check the credential and the headers)');
  assert.ok(!JSON.stringify(broken).includes('SECRET'));
  // credentials in a cURL query string, or typed into settings, are refused or left out
  const { action, notes } = parseCurl('curl "https://api.acme.test/v1/items?access_token=sk_live_abc&limit=5"', { baseUrl: 'https://api.acme.test/v1' });
  assert.deepEqual(action.query, { limit: '5' });
  assert.ok(notes.some((n) => /"access_token" looks like a credential/.test(n)));
  assert.throws(() => readAction({
    name: 'a', path: '/a', query: { api_key: 'abc' }, params: [],
  }), /looks like a credential/);
  assert.throws(() => readRestConfig({ baseUrl: 'https://api.test', defaultHeaders: { 'X-Api-Key': 'abc' } }), /looks like a credential/);
  // secret-looking query parameters are masked when shown
  const tokenQuery = readAction({
    name: 'search', path: '/search', query: { token: '{{token}}' }, params: [{ name: 'token' }],
  });
  const shown = await executeAction({
    connection: connection({ auth: { type: 'none' } }), action: tokenQuery, input: { token: 'tok-123' }, secret: null, checkUrl, fetchImpl,
  });
  assert.match(shown.request.url, /token=••••/);
});

test('review fixes: 3xx success codes, JSON inputs, private addresses after DNS', async () => {
  const seeOther = fakeFetch(() => new Response(null, { status: 303, headers: { location: '/claims/1' } }));
  const create = readAction({
    name: 'create', method: 'POST', path: '/claims', body: '{"tags": "{{tags}}"}', params: [{ name: 'tags', type: 'array' }], successStatus: [303],
  });
  const created = await executeAction({
    connection: connection(), action: create, input: { tags: '["water","urgent"]' }, secret: 'k', checkUrl, fetchImpl: seeOther.fetchImpl,
  });
  assert.deepEqual([created.ok, created.status], [true, 303], 'a declared 303 is a success');
  assert.deepEqual(JSON.parse(seeOther.calls[0].body), { tags: ['water', 'urgent'] }, 'JSON text for an array parameter');
  ['https://[::ffff:127.0.0.1]/v1', 'https://[::ffff:7f00:1]/', 'https://100.64.0.1/', 'https://[fe80::1]/'].forEach((url) => {
    assert.match(checkTargetUrl(url), /private address/, url);
  });
  assert.equal(checkTargetUrl('https://[::ffff:8.8.8.8]/'), null);
  const rebound = await executeAction({
    connection: connection(), action: getPolicy, input: { policyNumber: 'P-1' }, secret: 'k', checkUrl, checkHost: async () => 'target resolves to a private address', fetchImpl: seeOther.fetchImpl,
  }).catch((e) => e);
  assert.match(rebound.message, /private address/);
});

test('host names are checked after DNS', async () => {
  assert.equal(await checkResolvedHost('api.acme.test', async () => ['93.184.216.34']), null);
  assert.match(await checkResolvedHost('rebind.test', async () => ['93.184.216.34', '10.0.0.7']), /private address/);
  assert.match(await checkResolvedHost('nowhere.test', async () => { throw new Error('ENOTFOUND'); }), /can't resolve/);
  assert.equal(await checkResolvedHost('api.acme.test', undefined), null, 'no resolver: name checks only');
});

const MAILTRAP = 'curl -X POST https://sandbox.api.mailtrap.io/api/send/12345 -H \'Authorization: Bearer abc\' -H \'Content-Type: application/json\' --data-raw \'{"from":{"email":"hello@example.com","name":"Mailtrap Test"},"to":[{"email":"to@example.com"}],"subject":"You are awesome!","text":"Congrats"}\'';
const RESEND = 'curl -X POST https://api.resend.com/emails -H \'Authorization: Bearer re_xxx\' -H \'Content-Type: application/json\' -d \'{"from":"Acme <onboarding@resend.dev>","to":["delivered@resend.dev"],"subject":"hello","text":"hi"}\'';
const TWILIO = 'curl -X POST "https://api.twilio.com/2010-04-01/Accounts/AC0123456789/Messages.json" --data-urlencode "Body=Hi there + welcome" --data-urlencode "From=+15017122661" -d "To=%2B15558675310" -u AC0123456789:twilio_auth_token_1';

test('a new connector from real-world cURL commands: base URL, sign-in type, credential found (masked only)', () => {
  const mailtrap = parseCurlConnector(MAILTRAP);
  assert.deepEqual(mailtrap.connector, { name: 'Mailtrap', baseUrl: 'https://sandbox.api.mailtrap.io/api', auth: { type: 'bearer' } });
  assert.deepEqual(mailtrap.credential, { found: true, label: 'Bearer token (from the Authorization header)', masked: '••••••••' });
  assert.deepEqual([mailtrap.action.method, mailtrap.action.path, mailtrap.action.bodyEncoding], ['POST', '/send/12345', 'json']);
  assert.deepEqual(mailtrap.action.body, {
    from: { email: 'hello@example.com', name: 'Mailtrap Test' }, to: [{ email: '{{toEmail}}' }], subject: '{{subject}}', text: '{{text}}',
  }, 'recipients and content are filled in per automation; the sender stays fixed');
  assert.deepEqual(mailtrap.action.params.map((p) => [p.name, p.example]), [['toEmail', 'to@example.com'], ['subject', 'You are awesome!'], ['text', 'Congrats']]);
  assert.ok(!JSON.stringify(mailtrap).includes('Bearer abc'), 'the token is not in the draft');

  const resend = parseCurlConnector(RESEND);
  assert.deepEqual([resend.connector.name, resend.connector.baseUrl, resend.connector.auth.type], ['Resend', 'https://api.resend.com', 'bearer']);
  assert.deepEqual([resend.action.name, resend.action.path, resend.action.body.to], ['create_email', '/emails', ['{{to}}']]);
  assert.ok(!JSON.stringify(resend).includes('re_xxx'));
  assert.equal(credentialFromCurl(RESEND, { type: 'bearer' }), 're_xxx');

  const twilio = parseCurlConnector(TWILIO);
  assert.deepEqual(twilio.connector, { name: 'Twilio', baseUrl: 'https://api.twilio.com/2010-04-01', auth: { type: 'basic' } });
  assert.deepEqual(twilio.credential, { found: true, label: 'User name and password (from -u)', masked: 'AC0123456789 / ••••' });
  assert.deepEqual(twilio.action.params.map((p) => [p.name, p.example]), [['body', 'Hi there + welcome'], ['to', '+15558675310']], 'the account id in the path and From stay fixed');
  assert.deepEqual([twilio.action.path, twilio.action.bodyEncoding], ['/Accounts/AC0123456789/Messages.json', 'form']);
  assert.deepEqual(twilio.action.body, { Body: '{{body}}', From: '+15017122661', To: '{{to}}' }, 'form data stays form data');
  assert.ok(!JSON.stringify(twilio).includes('twilio_auth_token_1'));
  assert.deepEqual(credentialFromCurl(TWILIO, { type: 'basic' }), { username: 'AC0123456789', password: 'twilio_auth_token_1' });

  const keyed = parseCurlConnector("curl 'https://api.example.com/v2/items?api_key=k-123&limit=5' -H 'X-Tenant: acme'");
  assert.deepEqual(keyed.connector.auth, { type: 'api_key', in: 'query', name: 'api_key' });
  assert.deepEqual(keyed.action.query, { limit: '5' });
  const header = parseCurlConnector("curl https://api.example.com/v1/things -H 'x-api-key: k-456'");
  assert.deepEqual([header.connector.baseUrl, header.connector.auth], ['https://api.example.com/v1', { type: 'api_key', in: 'header', name: 'x-api-key' }]);
  assert.deepEqual(parseCurlConnector('curl https://api.example.com/v1/things -H "Authorization: Bearer $TOKEN"').credential, { found: false }, 'a placeholder isn\'t a credential');
  assert.throws(() => parseCurlConnector('curl https://<subdomain>.zendesk.com/api/v2/tickets.json'), (e) => e.status === 400 && /isn't a URL/.test(e.message));
});

test('credentials in -G data and in the body are left out of imported actions, and masked like stored secrets', () => {
  const NEWS = 'curl https://newsapi.org/v2/everything -G -d q=Apple -d apiKey=REALKEY1234567890';
  const news = parseCurlConnector(NEWS);
  assert.deepEqual([news.connector.auth, news.credential.found, news.action.query], [{ type: 'api_key', in: 'query', name: 'apiKey' }, true, { q: 'Apple' }]);
  assert.equal(credentialFromCurl(NEWS, news.connector.auth), 'REALKEY1234567890');
  assert.ok(!JSON.stringify(news).includes('REALKEY1234567890'));
  const vonage = parseCurlConnector('curl -X POST https://rest.nexmo.com/sms/json -d from=Acme -d text=hi -d api_key=abcd1234 -d api_secret=s3cr3tvalue');
  assert.deepEqual(vonage.action.body, { from: 'Acme', text: '{{text}}' });
  assert.ok(vonage.notes.some((n) => /"api_secret" looks like a credential/.test(n)));
  const mandrill = parseCurlConnector('curl -X POST https://mandrillapp.com/api/1.0/messages/send -d \'{"key": "md-secret", "message": {"text": "hi", "to": [{"email": "a@b.c"}]}}\'');
  assert.deepEqual(mandrill.action.body, { message: { text: '{{messageText}}', to: [{ email: '{{toEmail}}' }] } });
  const freshdesk = parseCurlConnector('curl -u abcdEFGH1234ijklMNOP:X https://acme.freshdesk.com/api/v2/tickets');
  assert.equal(freshdesk.credential.masked, '••••••••MNOP / ••••', 'a key used as the user name is masked');
  assert.ok(!JSON.stringify(freshdesk).includes('abcdEFGH'));
  // saved actions: no fixed credentials in the body, no examples for credential-like parameters
  const base = { name: 'send', method: 'POST', path: '/send' };
  assert.throws(() => readAction({ ...base, body: { auth: { password: 'hunter2' } } }), /"auth.password" looks like a credential/);
  assert.equal(readAction({ ...base, body: { password: '{{password}}' }, params: [{ name: 'password', example: 'hunter2' }] }).params[0].example, undefined);
  assert.deepEqual(readAction({ ...base, body: { fields: { project: { key: 'PROJ' } } } }).body, { fields: { project: { key: 'PROJ' } } }, 'a nested "key" is data');
});

test('form-encoded actions send application/x-www-form-urlencoded', async () => {
  const { action } = parseCurl(TWILIO, { baseUrl: 'https://api.twilio.com/2010-04-01', auth: { type: 'basic' } });
  const twilio = readAction(action, { auth: { type: 'basic' } });
  const request = buildRequest(readRestConfig({ baseUrl: 'https://api.twilio.com/2010-04-01', auth: { type: 'basic' } }), twilio, { body: 'Hi there + welcome', to: '+15558675310' });
  assert.equal(request.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(request.body, 'Body=Hi+there+%2B+welcome&From=%2B15017122661&To=%2B15558675310');
  assert.throws(() => readAction({ ...action, body: { nested: { a: 1 } }, params: [] }), /form-encoded body/);
  const withExample = readAction({
    name: 'send', method: 'POST', path: '/send', body: '{"to": "{{to}}"}', params: [{ name: 'to', example: 'to@example.com' }],
  });
  assert.deepEqual(actionTool(withExample).inputSchema.properties.to, { type: 'string', examples: ['to@example.com'] });
});

test('a parameter default is used when a step gives no value, and agents may leave it out', () => {
  const action = readAction({
    name: 'post_message',
    method: 'POST',
    path: '/chat.postMessage',
    body: { channel: '{{channel}}', text: '{{text}}' },
    params: [{ name: 'channel', required: true, default: '#claims-review' }, { name: 'text', required: true }, { name: 'token', required: false, default: 'nope' }],
  });
  const config = readRestConfig({ baseUrl: 'https://slack.test/api', auth: { type: 'bearer' } });
  assert.deepEqual(buildRequest(config, action, { text: 'Hi' }).sentBody, { channel: '#claims-review', text: 'Hi' });
  assert.deepEqual(buildRequest(config, action, { text: 'Hi', channel: '#other' }).sentBody, { channel: '#other', text: 'Hi' });
  assert.deepEqual(actionTool(action).inputSchema.required, ['text']);
  assert.equal(action.params[2].default, undefined, 'no defaults for credential-like parameters');
});

// Resend's own sample (resend.com/docs), as its docs and "Copy as cURL (bash)" write it: $'…'
const RESEND_DOCS = `curl -X POST 'https://api.resend.com/emails' \\
     -H 'Authorization: Bearer re_xxxxxxxxx' \\
     -H 'Content-Type: application/json' \\
     -d $'{
  "from": "Acme <onboarding@resend.dev>",
  "to": ["delivered@resend.dev"],
  "subject": "hello world",
  "html": "<p>it works!</p>"
}'`;

test('cURL commands: bash ANSI-C quoting ($\'…\') with its escapes', () => {
  assert.deepEqual(shellWords("curl -d $'{\\n  \"a\": \"it\\'s\",\\t\"b\": \"caf\\u00e9 \\x41\\101\"}' -H $\"X-A: b\""), [
    'curl', '-d', '{\n  "a": "it\'s",\t"b": "café AA"}', '-H', 'X-A: b',
  ]);
  assert.deepEqual(shellWords("$'a\\\\b\\\"c' $'\\U0001F600' $'\\q'"), ['a\\b"c', '😀', '\\q'], 'backslash, double quote, a code point; unknown escapes stay');
  assert.deepEqual(shellWords("x$'y'z 'plain $x'"), ['xyz', 'plain $x'], 'joined with what\'s around it; $ in single quotes is text');
  assert.throws(() => shellWords("curl -d $'{\"a\": 1}"), /unclosed quote/);
});

test('Resend\'s sample: every value is read; recipients, subject and content are filled in per automation', () => {
  const draft = parseCurlConnector(RESEND_DOCS);
  assert.deepEqual(draft.connector, { name: 'Resend', baseUrl: 'https://api.resend.com', auth: { type: 'bearer' } });
  assert.deepEqual(draft.credential, { found: true, label: 'Bearer token (from the Authorization header)', masked: '••••••••' });
  assert.deepEqual([draft.action.name, draft.action.method, draft.action.path, draft.action.bodyEncoding], ['create_email', 'POST', '/emails', 'json']);
  assert.deepEqual(draft.action.body, {
    from: 'Acme <onboarding@resend.dev>', to: ['{{to}}'], subject: '{{subject}}', html: '{{html}}',
  });
  assert.deepEqual(draft.action.params, [
    {
      name: 'to', type: 'string', required: true, description: '', example: 'delivered@resend.dev',
    },
    {
      name: 'subject', type: 'string', required: true, description: '', example: 'hello world',
    },
    {
      name: 'html', type: 'string', required: true, description: '', example: '<p>it works!</p>',
    },
  ]);
  assert.ok(!draft.notes.some((n) => /neither JSON nor form fields/.test(n)), 'the body was imported');
  assert.ok(!JSON.stringify(draft).includes('re_xxxxxxxxx'));
  assert.equal(credentialFromCurl(RESEND_DOCS, { type: 'bearer' }), 're_xxxxxxxxx');
  // a saved action takes it as it is, and a step's values fill it in
  const action = readAction(draft.action, { auth: { type: 'bearer' } });
  const request = buildRequest(readRestConfig({ baseUrl: 'https://api.resend.com', auth: { type: 'bearer' } }), action, {
    to: 'maya@example.com', subject: 'Claim received', html: '<p>Thanks</p>',
  });
  assert.deepEqual(JSON.parse(request.body), {
    from: 'Acme <onboarding@resend.dev>', to: ['maya@example.com'], subject: 'Claim received', html: '<p>Thanks</p>',
  });
  assert.deepEqual(actionTool(action).inputSchema.required, ['to', 'subject', 'html']);
});

test('which values are filled in per automation by default', () => {
  [['to', 0], ['to', 0, 'email'], ['subject'], ['html'], ['Body'], ['message', 'text'], ['personalizations', 0, 'to', 0, 'email']]
    .forEach((path) => assert.equal(fillInByDefault(path), true, JSON.stringify(path)));
  [['from'], ['from', 'email'], ['reply_to'], ['limit'], ['type'], ['currency'], ['from', 'name']]
    .forEach((path) => assert.equal(fillInByDefault(path), false, JSON.stringify(path)));
});
