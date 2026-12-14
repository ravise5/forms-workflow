/* eslint-env mocha */
import assert from 'assert';
import {
  checkGatewayUrl, formDocument, isFormDefinition, LOCAL_GATEWAY, pagesRef, readFormDocument,
  readFormLink, readSheetForm, resolveGateway, sheetWorkflowProblem, writeFormDocument,
  writeSheetWorkflow,
} from '../../tools/form-automations/ew.js';

describe('Form Automations in Experience Workspace', () => {
  describe('Gateway URL', () => {
    it('should default to the local gateway when nothing is configured', () => {
      assert.equal(resolveGateway({ cloud: '' }), LOCAL_GATEWAY);
    });

    it('should accept only loopback URLs from the query string', () => {
      assert.equal(resolveGateway({ query: 'http://127.0.0.1:8787/adobe/forms/af' }), 'http://127.0.0.1:8787/adobe/forms/af/');
      assert.equal(resolveGateway({ query: 'https://tunnel.example.com/adobe/forms/af/', cloud: '' }), LOCAL_GATEWAY);
    });

    it('should prefer the URL the user saved, then the server-set meta tag', () => {
      assert.equal(resolveGateway({ meta: 'http://192.168.1.5:8787/adobe/forms/af/', saved: 'https://t.example.com' }), 'https://t.example.com/adobe/forms/af/');
      assert.equal(resolveGateway({ meta: 'http://192.168.1.5:8787/adobe/forms/af/', saved: 'http://t.example.com/' }), 'http://192.168.1.5:8787/adobe/forms/af/');
      assert.equal(resolveGateway({ query: 'http://localhost:9000/', saved: 'https://t.example.com/' }), 'http://localhost:9000/adobe/forms/af/');
    });

    it('should accept typed https URLs but not typed http URLs on other hosts', () => {
      assert.equal(checkGatewayUrl('https://t.example.com/x?y=1#z', { typed: true }), 'https://t.example.com/x/');
      assert.equal(checkGatewayUrl('http://t.example.com/', { typed: true }), null);
      assert.equal(checkGatewayUrl('ftp://t.example.com/', { typed: true }), null);
      assert.equal(checkGatewayUrl('not a url'), null);
    });
  });

  describe('Cloud deployment', () => {
    it('uses the cloud workflow API when configured, after a saved or local URL', () => {
      const cloud = 'https://api.lambda.test/adobe/forms/af/';
      assert.equal(resolveGateway({ cloud }), cloud);
      assert.equal(resolveGateway({ cloud, meta: 'http://localhost:3103/adobe/forms/af/' }), 'http://localhost:3103/adobe/forms/af/');
      assert.equal(resolveGateway({ cloud, saved: 'https://tunnel.test/adobe/forms/af/' }), 'https://tunnel.test/adobe/forms/af/');
      assert.equal(resolveGateway({ cloud: '' }), LOCAL_GATEWAY);
    });
  });

  describe('Form definitions', () => {
    it('should accept adaptive forms and reject DA sheets and other JSON', () => {
      assert.equal(isFormDefinition({ fieldType: 'form', items: [] }), true);
      assert.equal(isFormDefinition({ ':itemsOrder': ['a'], ':items': { a: {} } }), true);
      assert.equal(isFormDefinition({ ':type': 'sheet', data: [], items: [] }), false);
      assert.equal(isFormDefinition({ ':names': ['a'], ':type': 'multi-sheet' }), false);
      assert.equal(isFormDefinition({ data: [] }), false);
      assert.equal(isFormDefinition(null), false);
    });
  });

  describe('Forms as DA documents', () => {
    const definition = {
      id: 'f', title: 'Claim <draft> & more', items: [{ name: 'a', fieldType: 'text-input' }], properties: { 'fd:submit': { actionName: 'workflow' } },
    };

    it('should embed the form in a form block and keep the page metadata', () => {
      const html = formDocument(definition, { title: 'Claim', 'workflow-gateway': 'http://localhost:8787/adobe/forms/af/', empty: '' });
      assert.match(html, /<div class="form"><div><div><pre><code>\{\n {2}"id": "f",\n {2}"title": "Claim &lt;draft&gt; &amp; more"/);
      assert.match(html, /<div class="metadata"><div><div><p>title<\/p><\/div><div><p>Claim<\/p><\/div><\/div><div><div><p>workflow-gateway<\/p>/);
      assert.doesNotMatch(html, /empty/);
      assert.deepEqual(readFormDocument(html), definition);
    });

    it('should replace only the embedded form when writing', () => {
      const html = formDocument(definition, { title: 'Claim' }).replace('<main>', '<main><div><p>Intro text</p></div>');
      const updated = { ...definition, properties: { 'fd:submit': { actionName: 'workflow', workflow: { automationId: 'auto_1' } } } };
      const written = writeFormDocument(html, updated);
      assert.deepEqual(readFormDocument(written), updated);
      assert.match(written, /^<body>.*Intro text.*<p>title<\/p>.*<\/body>$/s);
    });

    it('should keep the JSON indented as DA authors write it, or on one line', () => {
      const updated = { ...definition, title: 'Changed' };
      const indented = writeFormDocument(formDocument(definition), updated);
      assert.match(indented, /<code>\{\n {2}"/);
      const oneLine = writeFormDocument(`<body><main><div><div class="form"><div><div><pre><code>${JSON.stringify(definition)}</code></pre></div></div></div></div></main></body>`, updated);
      assert.doesNotMatch(oneLine, /<code>\{\n/);
      assert.deepEqual(readFormDocument(oneLine), updated);
    });

    it('should not find a form in a page without a form block', () => {
      assert.equal(readFormDocument('<body><main><div><p>Hello</p></div></main></body>'), null);
      assert.throws(() => writeFormDocument('<body></body>', definition), /no form block/);
    });
  });

  describe('Pages branch', () => {
    it('should use the branch the app is served from, then the configured one, then main', () => {
      assert.equal(pagesRef('agentic-forms--forms-workflow--ravise5.aem.page'), 'agentic-forms');
      assert.equal(pagesRef('main--forms-workflow--ravise5.aem.live', 'other'), 'main');
      assert.equal(pagesRef('localhost', 'agentic-forms'), 'agentic-forms');
      assert.equal(pagesRef('localhost'), 'main');
    });
  });

  describe('Forms as DA sheets', () => {
    const ACTION = 'https://main--site--org.aem.page/forms/claim-sheet.json';
    const rows = () => [
      { Name: 'fullName', Type: 'text', Label: 'Full name' },
      { Name: 'description', Type: 'textarea', Label: 'What happened?' },
      { Name: 'photos', Type: 'file', Label: 'Photos' },
      { Name: 'submit', Type: 'submit', Label: 'Submit claim' },
    ];
    // DA's source for a workbook with one tab
    const single = () => ({
      total: 4, limit: 4, offset: 0, data: rows(), ':sheetname': 'data', ':type': 'sheet',
    });
    const workbook = (extra = {}) => ({
      default: { total: 4, data: rows() },
      'submit-action-workflow': { total: 1, data: [{ Id: '1', AutomationId: 'auto_claims_fnol' }] },
      ':names': ['default', 'submit-action-workflow'],
      ':version': 3,
      ':type': 'multi-sheet',
      ...extra,
    });

    it('reads the fields and the automation of a sheet form', () => {
      const form = readSheetForm(workbook());
      assert.equal(form.tab, 'default');
      assert.deepEqual(form.fields.map((f) => [f.name, f.fieldType]), [
        ['fullName', 'text-input'], ['description', 'multiline-input'], ['photos', 'file-input'],
      ]);
      assert.equal(form.automationId, 'auto_claims_fnol');
      assert.equal(readSheetForm(single()).automationId, null);
      const review = workbook({ 'submit-action-workflow': { data: [{ Id: '1', ResumeOnly: 'x' }] } });
      assert.equal(readSheetForm(review).resumeOnly, true);
    });

    it('takes the title from a plain-text title row', () => {
      const titled = workbook();
      titled.default.data.unshift({ Name: 'title', Type: 'plain-text', Value: 'Report a car claim' });
      assert.equal(readSheetForm(titled).title, 'Report a car claim');
      assert.equal(readSheetForm(workbook()).title, null);
    });

    it('finds the sheet a page\'s form block links, on this site only', () => {
      const page = (href) => `<body><main><div><div class="form"><div><div><a href="${href}">x</a></div></div></div></div></main></body>`;
      const site = { org: 'org', repo: 'site' };
      assert.equal(readFormLink(page('/forms/claim.json'), site), '/forms/claim.json');
      assert.equal(readFormLink(page('https://main--site--org.aem.live/forms/claim.json'), site), '/forms/claim.json');
      assert.equal(readFormLink(page('https://main--other--org.aem.live/forms/claim.json'), site), null);
      assert.equal(readFormLink(page('/forms/claim'), site), null, 'not a sheet');
      assert.equal(readFormLink(formDocument({ adaptiveform: '0.10.0', items: [] }), site), null);
    });

    it('is not a form without Name and Type columns', () => {
      assert.equal(readSheetForm({ data: [{ Key: 'a', Text: 'b' }], ':type': 'sheet' }), null);
      assert.equal(readSheetForm({ adaptiveform: '0.10.0', items: [] }), null);
    });

    it('adds the workflow tab to a single-sheet form, as the default tab', () => {
      const source = { ...single(), ':private': { 'private-notes': { data: [] } } };
      const updated = writeSheetWorkflow(source, 'auto_new', { action: ACTION });
      assert.deepEqual(updated[':names'], ['default', 'submit-action-workflow']);
      assert.equal(updated[':type'], 'multi-sheet');
      assert.deepEqual(updated['submit-action-workflow'].data, [{ Id: '1', AutomationId: 'auto_new' }]);
      assert.equal(updated.default.data[3].Action, ACTION, 'the submit row points at the workbook');
      assert.equal(updated.default.data[0].Action, '');
      assert.deepEqual(updated[':private'], source[':private']);
      assert.equal(updated.default[':sheetname'], undefined);
      assert.equal(source.data[3].Action, undefined, 'the source is not changed');
    });

    it('replaces the automation of a workbook and keeps its other tabs and the Action', () => {
      const source = workbook({ 'submit-action-email': { data: [{ To: 'a@b.c' }] } });
      source[':names'].push('submit-action-email');
      source.default.data[3].Action = '/forms/claim-sheet.json';
      const updated = writeSheetWorkflow(source, 'auto_other', { action: ACTION });
      assert.deepEqual(updated[':names'], ['default', 'submit-action-workflow', 'submit-action-email']);
      assert.equal(updated['submit-action-workflow'].data[0].AutomationId, 'auto_other');
      assert.equal(updated.default.data[3].Action, '/forms/claim-sheet.json');
      assert.deepEqual(updated['submit-action-email'], source['submit-action-email']);
    });

    it('refuses sheets that aren\'t forms, send to another spreadsheet or have no default tab', () => {
      assert.throws(() => writeSheetWorkflow({ data: [{ Key: 'a' }], ':type': 'sheet' }, 'a', { action: ACTION }), /isn't a form/);
      const external = single();
      external.data[3].Action = 'https://adobe.sharepoint.com/sites/x/claims.xlsx';
      assert.throws(() => writeSheetWorkflow(external, 'a', { action: ACTION }), /SharePoint or Google/);
      const renamed = workbook();
      renamed.fields = renamed.default;
      delete renamed.default;
      renamed[':names'] = ['fields', 'submit-action-workflow'];
      assert.throws(() => writeSheetWorkflow(renamed, 'a', { action: ACTION }), /Name the form's tab "default"/);
      const noSubmit = single();
      noSubmit.data.pop();
      assert.throws(() => writeSheetWorkflow(noSubmit, 'a', { action: ACTION }), /no submit button/);
    });

    it('says up front why a sheet can\'t submit to an automation, without changing it', () => {
      assert.equal(sheetWorkflowProblem(single()), null);
      assert.equal(sheetWorkflowProblem(workbook()), null);
      const external = single();
      external.data[3].Action = 'https://docs.google.com/spreadsheets/d/x';
      const before = JSON.stringify(external);
      assert.match(sheetWorkflowProblem(external), /SharePoint or Google/);
      assert.equal(JSON.stringify(external), before);
    });
  });
});
