import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formDocument, readSheetForm } from '../../tools/form-automations/ew.js';
import {
  formSheet, DA_FORMS, linkPage, readFormLink, seed,
} from '../scripts/da-seed.js';

/** A stand-in for the DA source API and admin.hlx.page: documents by path, admin calls. */
function fakeDa(documents = {}) {
  const puts = [];
  const admin = [];
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const [, action] = pathname.split('/');
    if (action === 'preview' || action === 'live') {
      admin.push(`${action} ${pathname.replace(/^\/\w+\/org\/site\/main/, '')}`);
      return new Response(null, { status: 200 });
    }
    const path = pathname.replace(/^\/source\/org\/site/, '');
    if (init.method === 'PUT') {
      const text = await init.body.get('data').text();
      puts.push({ path, text });
      // eslint-disable-next-line no-param-reassign
      documents[path] = text;
      return new Response(null, { status: 201 });
    }
    return documents[path] ? new Response(documents[path], { status: 200 }) : new Response(null, { status: 404 });
  };
  return { fetchImpl, puts, admin };
}

const options = (fetchImpl) => ({
  org: 'org', site: 'site', token: 't', ref: 'agentic-forms', fetchImpl, daAdmin: 'https://da.test', aemAdmin: 'https://aem.test',
});

const inlinePage = formDocument({
  id: 'x', items: [], properties: { 'fd:submit': { actionName: 'workflow', workflow: { automationId: 'auto_bound_by_app' } } },
}, { title: 'Report a car claim', 'workflow-submit': 'fss' });

test('creates the forms as published sheets and pages that only link them', async () => {
  const { fetchImpl, puts, admin } = fakeDa();
  const results = await seed(options(fetchImpl));
  assert.deepEqual(puts.map((p) => p.path), ['/forms/claim.json', '/forms/claim.html', '/forms/review.json', '/forms/review.html']);
  assert.deepEqual(admin, [
    'preview /forms/claim.json', 'live /forms/claim.json', 'preview /forms/claim',
    'preview /forms/review.json', 'live /forms/review.json', 'preview /forms/review',
  ]);
  assert.deepEqual(results.map((r) => [r.path, r.created, r.previewed, r.published]), [
    ['/forms/claim.json', true, true, true], ['/forms/claim', true, true, undefined],
    ['/forms/review.json', true, true, true], ['/forms/review', true, true, undefined],
  ]);

  const claim = JSON.parse(puts[0].text);
  assert.deepEqual(claim[':names'], ['default', 'submit-action-workflow', 'workflow-labels']);
  assert.deepEqual(claim['submit-action-workflow'].data, [{ Id: '1', AutomationId: 'auto_claims_fnol' }]);
  assert.deepEqual(claim['workflow-labels'].data, [{ Step: 'processing', Label: 'Automated review' }, { Step: 'completed', Label: 'Approved' }]);
  assert.equal(claim.default.data.find((row) => row.Type === 'submit').Action, '/forms/claim.json');
  assert.ok(claim.default.data.every((row) => Object.keys(row).length === Object.keys(claim.default.data[0]).length), 'every row has every column');
  assert.deepEqual(readSheetForm(claim).fields.map((f) => f.name), ['fullName', 'email', 'policyNumber', 'incidentDate', 'description', 'photos']);

  const review = JSON.parse(puts[2].text);
  assert.deepEqual(review['submit-action-workflow'].data, [{ Id: '1', ResumeOnly: 'x' }]);
  const form = readSheetForm(review);
  assert.equal(form.resumeOnly, true);
  assert.ok(form.fields.some((f) => f.name === 'decision' && f.fieldType === 'radio-group'));

  const page = puts[1].text;
  assert.equal(readFormLink(page), '/forms/claim.json');
  assert.doesNotMatch(page, /metadata|<pre>|<code>/, 'no inline JSON, no page metadata');
});

test('keeps an old page with the form inline unless --force, and the new sheet keeps its automation', async () => {
  const kept = fakeDa({ '/forms/claim.html': inlinePage });
  const logs = [];
  const results = await seed({ ...options(kept.fetchImpl), log: (line) => logs.push(line) });
  assert.deepEqual(kept.puts.map((p) => p.path), ['/forms/claim.json', '/forms/review.json', '/forms/review.html']);
  assert.deepEqual(JSON.parse(kept.puts[0].text)['submit-action-workflow'].data, [{ Id: '1', AutomationId: 'auto_bound_by_app' }]);
  assert.equal(results.find((r) => r.path === '/forms/claim').kept, true);
  assert.ok(logs.some((l) => /\/forms\/claim: already in DA with the form JSON inline, kept \(use --force/.test(l)), logs.join('\n'));

  const migrated = fakeDa({ '/forms/claim.html': inlinePage });
  const forced = await seed({ ...options(migrated.fetchImpl), force: true });
  assert.equal(readFormLink(migrated.puts.find((p) => p.path === '/forms/claim.html').text), '/forms/claim.json');
  assert.equal(forced.find((r) => r.path === '/forms/claim').migrated, true);
});

test('keeps existing sheets and pages that link them; finds links on aem.page hosts', async () => {
  const bound = formSheet(DA_FORMS[0], { automationId: 'auto_other' });
  const { fetchImpl, puts, admin } = fakeDa({
    '/forms/claim.json': JSON.stringify(bound),
    '/forms/claim.html': linkPage('/forms/claim.json'),
    '/forms/review.json': JSON.stringify(formSheet(DA_FORMS[1])),
    '/forms/review.html': linkPage('https://main--site--org.aem.page/forms/review.json'),
  });
  await seed(options(fetchImpl));
  assert.deepEqual(puts, []);
  assert.equal(admin.filter((a) => a.startsWith('live')).length, 2, 'the sheets are published again');
  assert.equal(readFormLink(linkPage('https://elsewhere.example/forms/x.json')), null);
  assert.equal(formSheet(DA_FORMS[1], { automationId: 'a' })['submit-action-workflow'].data[0].ResumeOnly, 'x', 'a review form names no automation');
});
