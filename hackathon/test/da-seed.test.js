import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSheetForm } from '../../tools/form-automations/ew.js';
import { claimForm, PHOTO_LINKS_RULE, reviewForm } from '../scripts/da-forms.js';
import {
  formPage, formSheet, DA_FORMS, linkPage, plan, readDefinition, readFormLink, seed,
} from '../scripts/da-seed.js';

/**
 * A stand-in for the DA source API and admin.hlx.page: documents by path, admin calls, what's
 * live, and (optionally) admin.hlx.page refusing to remove a preview while its source exists.
 */
function fakeDa(documents = {}, { live = [] } = {}) {
  const puts = [];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const { pathname } = new URL(url);
    const [, action] = pathname.split('/');
    if (['preview', 'live', 'status'].includes(action)) {
      const path = pathname.replace(/^\/\w+\/org\/site\/main/, '');
      if (action === 'status') return Response.json({ live: { status: live.includes(path) ? 200 : 404 } });
      calls.push(`${method} ${action} ${path}`);
      const source = path.endsWith('.json') ? path : `${path}.html`;
      // as admin.hlx.page: no unpublishing or unpreviewing while the source exists
      if (method === 'DELETE' && documents[source]) return new Response(null, { status: 403, headers: { 'x-error': '[admin] delete not allowed while source exists.' } });
      return new Response(null, { status: 200 });
    }
    const path = pathname.replace(/^\/source\/org\/site/, '');
    if (method === 'PUT') {
      const text = await init.body.get('data').text();
      puts.push({ path, text });
      // eslint-disable-next-line no-param-reassign
      documents[path] = text;
      return new Response(null, { status: 201 });
    }
    if (method === 'DELETE') {
      calls.push(`DELETE source ${path}`);
      // eslint-disable-next-line no-param-reassign
      delete documents[path];
      return new Response(null, { status: 204 });
    }
    return documents[path] ? new Response(documents[path], { status: 200 }) : new Response(null, { status: 404 });
  };
  return {
    fetchImpl, puts, calls, documents,
  };
}

const options = (fetchImpl) => ({
  org: 'org', site: 'site', token: 't', ref: 'agentic-forms', fetchImpl, daAdmin: 'https://da.test', aemAdmin: 'https://aem.test',
});

test('creates the forms as documents with the form JSON inline, in the shape DA authors use', async () => {
  const { fetchImpl, puts, calls } = fakeDa();
  const { documents, removed } = await seed(options(fetchImpl));
  assert.deepEqual(puts.map((p) => p.path), ['/forms/claim.html', '/forms/review.html']);
  assert.deepEqual(calls, ['POST preview /forms/claim', 'POST preview /forms/review'], 'nothing was live: previewed only');
  assert.deepEqual(documents.map((d) => [d.path, d.created, d.previewed, d.published, d.automationId]), [
    ['/forms/claim', true, true, false, 'auto_claims_fnol'], ['/forms/review', true, true, false, null],
  ]);
  assert.deepEqual(removed, []);

  const claim = readDefinition(puts[0].text);
  assert.deepEqual(Object.keys(claim), ['adaptiveform', 'metadata', 'title', 'action', 'thankYouMsg', 'items', 'properties']);
  assert.deepEqual(claim.properties, { 'fd:submit': { actionName: 'workflow', workflow: { automationId: 'auto_claims_fnol', statusLabels: { processing: 'Automated review', completed: 'Approved' } } } });
  assert.deepEqual(claim.items.filter((i) => i.type).map((i) => i.name), ['fullName', 'email', 'policyNumber', 'incidentDate', 'description', 'photos']);
  assert.deepEqual(claim.items.at(-1), {
    visible: true, enabled: true, id: 'submit', name: 'submit', fieldType: 'button', buttonType: 'submit', label: { value: 'Submit claim' }, events: { click: 'submitForm()' }, properties: { colspan: '12' },
  });
  assert.match(puts[0].text, /<div class="form"><div><div><pre><code>\{\n {2}"adaptiveform"/, 'indented, as authors write it');
  assert.doesNotMatch(puts[0].text, /metadata"?>|<a href/, 'no page metadata, no link to a sheet');

  // the review form: what the sheet couldn't express
  const review = readDefinition(puts[1].text);
  assert.deepEqual(review.properties, { 'fd:submit': { actionName: 'workflow', workflow: { resumeOnly: true, statusLabels: { completed: 'Decision recorded' } } } });
  const by = (name) => review.items.find((i) => i.name === name);
  assert.deepEqual(review.items.filter((i) => i.richText).map((i) => i.value), ['<h1>Claim review</h1>', '<h2>The claim</h2>', '<h2>Photos</h2>', '<p>No photos were added.</p>', '<h2>Automated findings</h2>', '<h2>Your decision</h2>']);
  assert.deepEqual([by('photoLinks').visible, by('photoGallery').rules.value], [false, PHOTO_LINKS_RULE]);
  assert.deepEqual([by('assessmentEstimate').displayFormat, by('approvedAmount').displayFormat], ['currency/USD', 'currency/USD']);
  assert.deepEqual(by('decision').enum, ['approve', 'reject', 'request_more_info']);
});

test('migrates the sheet layout with --force: keeps the sheet\'s automation, publishes, then removes the sheets', async () => {
  const da = fakeDa({
    '/forms/claim.json': JSON.stringify(formSheet(DA_FORMS[0], { automationId: 'auto_bound_by_app' })),
    '/forms/claim.html': linkPage('/forms/claim.json'),
    '/forms/review.json': JSON.stringify(formSheet(DA_FORMS[1])),
    '/forms/review.html': linkPage('/forms/review.json'),
    '/forms/claim-sheet.json': JSON.stringify(formSheet(DA_FORMS[0])),
    '/forms/claim-sheet-page.html': linkPage('/forms/claim-sheet.json'),
  }, { live: ['/forms/claim.json', '/forms/review.json'] });
  const logs = [];
  const { documents, removed } = await seed({
    ...options(da.fetchImpl), force: true, removeSheets: true, log: (line) => logs.push(line),
  });
  assert.deepEqual(documents.map((d) => [d.path, d.migrated, d.published, d.automationId]), [
    ['/forms/claim', true, true, 'auto_bound_by_app'], ['/forms/review', true, true, null],
  ]);
  assert.equal(readDefinition(da.documents['/forms/claim.html']).properties['fd:submit'].workflow.automationId, 'auto_bound_by_app');
  assert.equal(readFormLink(da.documents['/forms/claim.html']), null);
  assert.deepEqual(removed.map((r) => [r.path, r.inDa, r.deleted, r.unpublished, r.unpreviewed, r.error]), [
    ['/forms/claim.json', true, true, true, true, undefined],
    ['/forms/review.json', true, true, true, true, undefined],
    ['/forms/claim-sheet.json', true, true, true, true, undefined],
    ['/forms/claim-sheet-page', true, true, true, true, undefined],
  ]);
  assert.deepEqual(Object.keys(da.documents).sort(), ['/forms/claim.html', '/forms/review.html'], 'only the documents are left');
  // deleted in DA first: admin.hlx.page refuses to unpublish or unpreview while the source exists
  assert.deepEqual(da.calls.filter((c) => c.includes('claim-sheet-page')), [
    'DELETE source /forms/claim-sheet-page.html', 'DELETE live /forms/claim-sheet-page', 'DELETE preview /forms/claim-sheet-page',
  ]);
  assert.ok(logs.some((l) => l === '/forms/claim: replaced: a form block with the form JSON inline (fd:submit: auto_bound_by_app, automation auto_bound_by_app from /forms/claim.json)'), logs.join('\n'));
});

test('keeps existing pages without --force, and then keeps the sheets too', async () => {
  const da = fakeDa({
    '/forms/claim.json': JSON.stringify(formSheet(DA_FORMS[0])),
    '/forms/claim.html': linkPage('/forms/claim.json'),
  });
  const logs = [];
  const { documents, removed } = await seed({
    ...options(da.fetchImpl), removeSheets: true, log: (line) => logs.push(line),
  });
  assert.deepEqual(da.puts.map((p) => p.path), ['/forms/review.html']);
  assert.deepEqual(documents.map((d) => [d.path, d.kept, d.inline]), [['/forms/claim', true, false], ['/forms/review', false, true]]);
  assert.deepEqual(removed, []);
  assert.ok(da.documents['/forms/claim.json'], 'the sheet stays');
  assert.ok(logs.some((l) => /^\/forms\/claim: already in DA linking \/forms\/claim\.json, kept \(use --force/.test(l)));
  assert.ok(logs.some((l) => /^The sheets stay: \/forms\/claim doesn't hold the form inline yet/.test(l)));
  // the sheet layout stays supported: the app still reads such sheets
  assert.equal(readSheetForm(formSheet(DA_FORMS[1])).resumeOnly, true);
  assert.equal(readDefinition(linkPage('/forms/x.json')), null);
});

test('--only-remove removes the sheets without writing or previewing the documents, and a re-run finishes', async () => {
  const da = fakeDa({
    '/forms/claim.html': formPage(claimForm({ automationId: 'auto_k9dw3vupik' })),
    '/forms/review.html': formPage(reviewForm()),
    '/forms/claim.json': JSON.stringify(formSheet(DA_FORMS[0])),
    '/forms/review.json': JSON.stringify(formSheet(DA_FORMS[1])),
  }, { live: ['/forms/claim.json'] });
  const { documents, removed } = await seed({ ...options(da.fetchImpl), onlyRemove: true });
  assert.deepEqual(da.puts, []);
  assert.ok(!da.calls.some((c) => c.startsWith('POST')), 'nothing previewed or published');
  assert.deepEqual(documents.map((d) => [d.path, d.inline]), [['/forms/claim', true], ['/forms/review', true]]);
  assert.deepEqual(removed.map((r) => [r.path, r.inDa, r.error]), [
    ['/forms/claim.json', true, undefined], ['/forms/review.json', true, undefined],
    ['/forms/claim-sheet.json', false, undefined], ['/forms/claim-sheet-page', false, undefined],
  ]);
  assert.deepEqual(Object.keys(da.documents).sort(), ['/forms/claim.html', '/forms/review.html']);
  // a document without the form inline: nothing is removed
  const linked = fakeDa({ '/forms/claim.html': linkPage('/forms/claim.json'), '/forms/claim.json': '{}' });
  assert.deepEqual((await seed({ ...options(linked.fetchImpl), onlyRemove: true })).removed, []);
  assert.ok(linked.documents['/forms/claim.json']);
});

test('the dry run lists what it would write and remove', () => {
  const text = plan({ org: 'org', site: 'site', removeSheets: true });
  assert.match(text, /write \/forms\/claim\.html: a form block with the form JSON inline/);
  assert.match(text, /\/forms\/claim-sheet-page: delete \/forms\/claim-sheet-page\.html in DA, then DELETE live, DELETE preview/);
  assert.doesNotMatch(plan({ org: 'org', site: 'site', onlyRemove: true }), /write /);
  assert.match(plan({ org: 'org', site: 'site' }), /the sheet layout stays \(add --remove-sheets to remove it\)/);
});
