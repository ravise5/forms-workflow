import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formDocument, readSheetForm } from '../../tools/form-automations/ew.js';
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

test('--sheet creates the claim form as a DA sheet, read by the app and FSS, and its page', async () => {
  const { fetchImpl, puts } = fakeDa();
  const results = await seed({
    ...options(fetchImpl), ref: 'agentic-forms', mode: 'fss', sheet: true,
  });
  const workbook = JSON.parse(puts.find((p) => p.path === '/forms/claim-sheet.json').html);
  assert.deepEqual(workbook[':names'], ['default', 'submit-action-workflow']);
  assert.deepEqual(workbook['submit-action-workflow'].data, [{ Id: '1', AutomationId: 'auto_claims_fnol' }]);
  const submit = workbook.default.data.find((row) => row.Type === 'submit');
  assert.equal(submit.Action, 'https://agentic-forms--site--org.aem.page/forms/claim-sheet.json');
  assert.ok(workbook.default.data.every((row) => Object.keys(row).length === 8), 'every row has every column');
  const form = readSheetForm(workbook);
  assert.equal(form.automationId, 'auto_claims_fnol');
  assert.deepEqual(form.fields.map((f) => f.name), ['fullName', 'email', 'policyNumber', 'incidentDate', 'description', 'photos']);
  assert.equal(form.fields.find((f) => f.name === 'photos').fieldType, 'file-input');
  const page = puts.find((p) => p.path === '/forms/claim-sheet-page.html').html;
  assert.match(page, /<div class="form"><div><div><a href="\/forms\/claim-sheet.json">/);
  assert.match(page, /<p>workflow-submit<\/p><\/div><div><p>fss<\/p>/);
  assert.deepEqual(results.slice(2).map((r) => [r.path, r.created, r.previewed]), [
    ['/forms/claim-sheet.json', true, true], ['/forms/claim-sheet-page', true, true],
  ]);

  // again: the sheet (maybe edited, or bound by the app) is kept; the page gets the mode's metadata
  const again = fakeDa({ '/forms/claim-sheet.json': '{"edited":true}', '/forms/claim-sheet-page.html': page });
  await seed({ ...options(again.fetchImpl), mode: 'gateway', sheet: true });
  assert.deepEqual(again.puts.map((p) => p.path), ['/forms/claim.html', '/forms/review.html', '/forms/claim-sheet-page.html']);
  assert.match(again.puts[2].html, /<p>workflow-gateway<\/p><\/div><div><p>http:\/\/localhost:8787\/adobe\/forms\/af\/<\/p>/);
});
