import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEdge } from '../lib/fss-edge.js';
import { createFunctionUrlHandler } from '../aws/forms-workflow-collector/function-url.js';

const ORIGIN = 'https://agentic-forms--forms-workflow--ravise5.aem.page';
const SITE = /^[a-z0-9-]+--forms-workflow--ravise5\.aem\.(page|live)$/;
const b64 = (path) => Buffer.from(path).toString('base64');

function setup({ answer = { statusCode: 201, headers: { 'x-message-id': 'msg-1' }, body: '' } } = {}) {
  const calls = [];
  const dropped = [];
  const handler = createFunctionUrlHandler({
    createEdge,
    inner: async (event) => { calls.push(event); return answer; },
    dropFormCache: async (host, path) => { dropped.push(`${host}${path}`); },
    allowHost: (host) => SITE.test(host),
    origins: [/^https:\/\/da\.live$/, /^https:\/\/[a-z0-9-]+\.aem\.(page|live)$/],
  });
  return { handler, calls, dropped };
}

// a Function URL event (payload format 2.0), as Lambda passes it
const urlEvent = (method, path, { headers = {}, body } = {}) => ({
  version: '2.0',
  rawPath: path,
  rawQueryString: '',
  headers,
  requestContext: { domainName: 'collector.lambda-url.ap-south-1.on.aws', http: { method, path } },
  ...(body !== undefined && { body: Buffer.from(body).toString('base64'), isBase64Encoded: true }),
});

test('the collector Function URL answers preflights for aem.page and da.live only', async () => {
  const { handler } = setup();
  const preflight = await handler(urlEvent('OPTIONS', `/adobe/forms/af/submit/${b64('/forms/claim.json')}`, { headers: { origin: ORIGIN } }), {});
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], ORIGIN);
  const local = await handler(urlEvent('OPTIONS', `/adobe/forms/af/submit/${b64('/f')}`, { headers: { origin: 'http://localhost:3000' } }), {});
  assert.equal(local.headers['access-control-allow-origin'], undefined);
});

test('it runs the collector with the decoded form path, the form\'s host and the body as sent', async () => {
  const { handler, calls, dropped } = setup();
  const body = '{"data":{"fullName":"Maya Lopez"}}';
  const result = await handler(urlEvent('POST', `/adobe/forms/af/submit/${b64('/forms/claim.json')}`, {
    headers: { origin: ORIGIN, referer: `${ORIGIN}/forms/claim`, 'content-type': 'application/json' }, body,
  }), { awsRequestId: 'r1' });
  assert.equal(result.statusCode, 201);
  assert.equal(result.headers['x-message-id'], 'msg-1');
  assert.equal(result.headers['access-control-allow-origin'], ORIGIN);
  assert.match(result.headers['access-control-expose-headers'], /x-message-id/);
  const [event] = calls;
  assert.deepEqual([event.rawPath, event.pathParameters.path], ['/forms/claim.json', 'forms/claim.json']);
  assert.equal(event.headers['x-adobe-form-hostname'], 'agentic-forms--forms-workflow--ravise5.aem.page');
  assert.equal(Buffer.from(event.body, 'base64').toString(), body);
  assert.equal(event.requestContext.http.method, 'POST');
  assert.deepEqual(dropped, ['agentic-forms--forms-workflow--ravise5.aem.page/forms/claim.json']);
});

test('it refuses other sites\' forms and bad paths without running the collector', async () => {
  const { handler, calls } = setup();
  const post = (path, host) => handler(urlEvent('POST', `/adobe/forms/af/submit/${b64(path)}`, {
    headers: { 'content-type': 'application/json', 'x-adobe-form-hostname': host }, body: '{"data":{"a":"b"}}',
  }), {});
  assert.equal((await post('/forms/claim.json', 'main--afb--adobe.aem.live')).statusCode, 403);
  assert.equal((await post('/forms/../x', 'main--forms-workflow--ravise5.aem.live')).statusCode, 404);
  assert.equal((await handler(urlEvent('GET', '/other'), {})).statusCode, 400);
  assert.equal(calls.length, 0);
});

test('a collector error comes back with its status and x-error', async () => {
  const { handler } = setup({
    answer: {
      statusCode: 400, headers: { 'x-error': 'Invalid action name' }, body: Buffer.from('Invalid action name').toString('base64'), isBase64Encoded: true,
    },
  });
  const result = await handler(urlEvent('POST', `/adobe/forms/af/submit/${b64('/forms/claim.json')}`, {
    headers: { 'content-type': 'application/json', 'x-adobe-form-hostname': 'main--forms-workflow--ravise5.aem.live' }, body: '{"data":{"a":"b"}}',
  }), {});
  assert.equal(result.statusCode, 400);
  assert.equal(result.headers['x-error'], 'Invalid action name');
  assert.equal(Buffer.from(result.body, 'base64').toString(), 'Invalid action name');
});
