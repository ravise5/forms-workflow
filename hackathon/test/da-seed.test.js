import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formDocument } from '../../tools/form-automations/ew.js';
import { readDefinition, seed, submitMetadata } from '../scripts/da-seed.js';

/** A stand-in for the DA source and preview APIs: documents by path. */
function fakeDa(documents = {}) {
  const puts = [];
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (pathname.startsWith('/preview/')) return new Response(null, { status: 200 });
    const path = pathname.replace(/^\/source\/org\/site/, '');
    if (init.method === 'PUT') {
      const html = await init.body.get('data').text();
      puts.push({ path, html });
      // eslint-disable-next-line no-param-reassign
      documents[path] = html;
      return new Response(null, { status: 201 });
    }
    return documents[path] ? new Response(documents[path], { status: 200 }) : new Response(null, { status: 404 });
  };
  return { fetchImpl, puts };
}

const bound = formDocument({
  id: 'x', items: [], properties: { 'fd:submit': { actionName: 'workflow', workflow: { automationId: 'auto_bound_by_app' } } },
}, { title: 'Report a car claim', 'workflow-gateway': 'http://localhost:8787/adobe/forms/af/' });

const options = (fetchImpl) => ({
  org: 'org', site: 'site', token: 't', fetchImpl, daAdmin: 'https://da.test', aemAdmin: 'https://aem.test',
});

test('--mode fss sets the FSS metadata on existing forms and keeps their definition', async () => {
  const { fetchImpl, puts } = fakeDa({ '/forms/claim.html': bound });
  const results = await seed({ ...options(fetchImpl), mode: 'fss' });
  const claim = puts.find((p) => p.path === '/forms/claim.html');
  assert.equal(readDefinition(claim.html).properties['fd:submit'].workflow.automationId, 'auto_bound_by_app');
  assert.match(claim.html, /<p>workflow-submit<\/p><\/div><div><p>fss<\/p>/);
  assert.match(claim.html, /<p>workflow-collector<\/p><\/div><div><p>http:\/\/localhost:3100\/adobe\/forms\/af\/<\/p>/);
  assert.match(claim.html, /<p>workflow-gateway<\/p><\/div><div><p>http:\/\/localhost:3103\/adobe\/forms\/af\/<\/p>/);
  assert.deepEqual(results.map((r) => [r.path, r.created, Boolean(r.metadataOnly)]), [['/forms/claim', false, true], ['/forms/review', true, false]]);
});

test('without --mode existing forms are kept; --force replaces them; gateway mode reverts', async () => {
  const kept = fakeDa({ '/forms/claim.html': bound, '/forms/review.html': bound });
  await seed({ ...options(kept.fetchImpl), gateway: 'http://localhost:8787/adobe/forms/af/' });
  assert.equal(kept.puts.length, 0);
  const forced = fakeDa({ '/forms/claim.html': bound });
  await seed({ ...options(forced.fetchImpl), mode: 'fss', force: true });
  assert.equal(readDefinition(forced.puts[0].html).properties['fd:submit'].workflow.automationId, 'auto_claims_fnol');
  assert.deepEqual(submitMetadata('gateway', {}), { 'workflow-gateway': 'http://localhost:8787/adobe/forms/af/' });
  assert.throws(() => submitMetadata('lambda', {}), /--mode must be gateway or fss/);
});
