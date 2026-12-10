/* eslint-env mocha */
import assert from 'assert';
import {
  checkGatewayUrl, formDocument, isFormDefinition, LOCAL_GATEWAY, pagesRef, readFormDocument,
  resolveGateway, writeFormDocument,
} from '../../tools/form-automations/ew.js';

describe('Form Automations in Experience Workspace', () => {
  describe('Gateway URL', () => {
    it('should default to the local gateway when nothing is configured', () => {
      assert.equal(resolveGateway({}), LOCAL_GATEWAY);
    });

    it('should accept only loopback URLs from the query string', () => {
      assert.equal(resolveGateway({ query: 'http://127.0.0.1:8787/adobe/forms/af' }), 'http://127.0.0.1:8787/adobe/forms/af/');
      assert.equal(resolveGateway({ query: 'https://tunnel.example.com/adobe/forms/af/' }), LOCAL_GATEWAY);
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
      assert.match(html, /<div class="form"><div><div><pre><code>\{"id":"f","title":"Claim &lt;draft&gt; &amp; more"/);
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
});
