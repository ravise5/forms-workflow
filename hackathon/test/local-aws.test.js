import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEdge, demoAutomation } from '../scripts/local-aws.js';

const b64 = (path) => Buffer.from(path).toString('base64');
const ORIGIN = 'https://agentic-forms--forms-workflow--ravise5.aem.page';

function edge() {
  const forwarded = [];
  const dropped = [];
  const handle = createEdge({
    collector: 'http://127.0.0.1:3106',
    dropFormCache: async (host, path) => { dropped.push(`${host}${path}`); },
    fetchImpl: async (url, init) => {
      forwarded.push({ url, headers: init.headers, body: init.body });
      return new Response('', { status: 201, headers: { 'x-message-id': 'msg-1', 'x-request-id': 'req-1' } });
    },
  });
  return { handle, forwarded, dropped };
}

test('the local edge answers preflights with CORS and Private Network Access for the site', async () => {
  const { handle } = edge();
  const preflight = await handle(new Request(`http://localhost:3100/adobe/forms/af/submit/${b64('/forms/claim')}`, {
    method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-private-network': 'true' },
  }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
  const other = await handle(new Request(`http://localhost:3100/adobe/forms/af/submit/${b64('/f')}`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }));
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await (await handle(new Request('http://localhost:3100/adobe/forms/af/submit'))).json(), { supported: ['spreadsheet', 'email', 'workflow'] });
});

test('the local edge forwards a submission like Fastly: decoded path, the form\'s host, x-message-id exposed', async () => {
  const { handle, forwarded, dropped } = edge();
  const form = new FormData();
  form.append('data', JSON.stringify({ fullName: 'Maya' }));
  form.append('/photos/a.svg', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'a.svg');
  const request = new Request(`http://localhost:3100/adobe/forms/af/submit/${b64('/forms/claim')}`, {
    method: 'POST', headers: { origin: ORIGIN, referer: `${ORIGIN}/forms/claim` }, body: form,
  });
  const response = await handle(request);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-message-id'), 'msg-1');
  assert.match(response.headers.get('access-control-expose-headers'), /x-message-id/);
  assert.equal(forwarded[0].url, 'http://127.0.0.1:3106/forms/claim');
  assert.equal(forwarded[0].headers['x-adobe-form-hostname'], 'agentic-forms--forms-workflow--ravise5.aem.page', 'from the Referer, as on Fastly');
  assert.match(forwarded[0].headers['content-type'], /^multipart\/form-data; ?boundary=/);
  assert.deepEqual(dropped, ['agentic-forms--forms-workflow--ravise5.aem.page/forms/claim'], 'the form is read again');
});

test('the local edge refuses what Fastly refuses', async () => {
  const { handle, forwarded } = edge();
  const post = (path, init = {}) => handle(new Request(`http://localhost:3100/adobe/forms/af/submit/${b64(path)}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-adobe-form-hostname': 'main--s--o.aem.page', ...init.headers }, body: '{"data":{"a":"b"}}',
  }));
  assert.equal((await post('/forms/../x')).status, 404);
  assert.equal((await post('/forms//x')).status, 400);
  assert.equal((await post('/forms/x', { headers: { 'x-adobe-form-hostname': 'https://x.test/' } })).status, 400);
  assert.equal((await handle(new Request('http://localhost:3100/other'))).status, 400);
  assert.equal(forwarded.length, 0);
});

test('the seeded demo automation sends reviews to the DA review form', () => {
  const record = demoAutomation({ reviewFormUrl: 'https://agentic-forms--forms-workflow--ravise5.aem.page/forms/review', now: new Date('2026-12-10T00:00:00Z') });
  const reviews = [];
  const visit = (steps) => steps.forEach((s) => {
    if (s.type === 'human_review') reviews.push(s.form);
    [s.then, s.else, s.otherwise, ...Object.values(s.on || {})].filter(Array.isArray).forEach(visit);
  });
  visit(record.definition.steps);
  assert.ok(reviews.length > 0);
  assert.ok(reviews.every((url) => url === 'https://agentic-forms--forms-workflow--ravise5.aem.page/forms/review'));
  assert.deepEqual([record.id, record.form.path, record.status], ['auto_claims_fnol', '/forms/claim', 'draft']);
  assert.ok(record.form.fields.some((f) => f.name === 'photos'));
});
