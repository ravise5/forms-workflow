/* eslint-env mocha */
import assert from 'assert';
import { clearAutomation, createContent } from '../../tools/form-automations/api.js';
import {
  clearSheetWorkflow, formDocument, readFormDocument, WORKFLOW_SHEET,
} from '../../tools/form-automations/ew.js';
import {
  deleteBlocker, deleteConfirmation, deletedMessage,
} from '../../tools/form-automations/views/delete-automation.js';

const sheet = (automationId) => ({
  ':type': 'multi-sheet',
  ':names': ['default', WORKFLOW_SHEET],
  ':version': 3,
  default: {
    total: 2,
    data: [
      { Name: 'email', Type: 'email', Label: 'Email' },
      {
        Name: 'submit', Type: 'submit', Label: 'Submit', Action: '/forms/claim.json',
      },
    ],
  },
  [WORKFLOW_SHEET]: {
    total: 1, limit: 1, offset: 0, data: [{ Id: '1', AutomationId: automationId }],
  },
});
const form = (automationId) => ({
  fieldType: 'form',
  items: [],
  properties: { 'fd:submit': { actionName: 'workflow', workflow: { automationId, mode: 'fss' } } },
});

describe('Form Automations: deleting an automation', () => {
  describe('When it can be deleted', () => {
    it('should refuse an active automation until it is paused', () => {
      assert.strictEqual(deleteBlocker({ status: 'active' }), 'Pause it first');
      assert.strictEqual(deleteBlocker({ status: 'paused' }), null);
      assert.strictEqual(deleteBlocker({ status: 'draft' }), null);
      assert.match(deleteBlocker({ source: 'config', status: 'paused' }), /config\/automations\.json/);
    });
  });

  describe('The confirmation', () => {
    const automation = {
      name: 'Claims triage', status: 'paused', formPath: '/forms/claim.json', formTitle: 'Report a car claim', stats: { total: 2, tests: 1 },
    };

    it('should name the automation, its form, its runs and how long they stay', () => {
      const text = deleteConfirmation(automation, { retentionDays: 30 });
      assert.strictEqual(text.title, 'Delete “Claims triage”?');
      assert.match(text.form, /^Report a car claim \(\/forms\/claim\.json\): if it still submits to this automation, that's cleared; if it points at another one, it's left alone\.$/);
      assert.strictEqual(text.runs, 'Its 2 runs and 1 test run stay in Runs until it expires (30 days after each run), under its name.');
      assert.match(text.removes, /every version.*can't be undone/);
      assert.strictEqual(text.action, 'Delete automation');
    });

    it('should say when runs are kept on the gateway, a draft without runs, and a form without a title', () => {
      const draft = deleteConfirmation({ name: 'New', status: 'draft', formPath: '/forms/x.json' });
      assert.strictEqual(draft.runs, 'It has no runs.');
      assert.strictEqual(draft.action, 'Delete draft');
      assert.match(draft.form, /^\/forms\/x\.json: /);
      assert.strictEqual(deleteConfirmation({ ...automation, stats: { total: 1 } }).runs, 'Its 1 run stay in Runs on this gateway, under its name.');
    });

    it('should report what happened to the form', () => {
      assert.strictEqual(deletedMessage({ name: 'X' }, { changed: true, note: '/forms/claim.json no longer points at it.' }), 'Deleted “X”. /forms/claim.json no longer points at it.');
      assert.match(deletedMessage({ name: 'X' }, { error: 'HTTP 403' }), /couldn't be checked: HTTP 403\. If it still submits to this automation, clear it in DA\.$/);
      assert.strictEqual(deletedMessage({ name: 'X' }, null), 'Deleted “X”.');
    });
  });

  describe('Unbinding the form', () => {
    it('should empty a sheet\'s AutomationId only when it is this automation', () => {
      const { workbook, current } = clearSheetWorkflow(sheet('auto_a'), 'auto_a');
      assert.strictEqual(current, 'auto_a');
      assert.deepStrictEqual(workbook[WORKFLOW_SHEET].data, [{ Id: '1', AutomationId: '' }]);
      assert.deepStrictEqual(workbook.default, sheet('auto_a').default, 'the form itself is unchanged');
      assert.deepStrictEqual(clearSheetWorkflow(sheet('auto_b'), 'auto_a'), { workbook: null, current: 'auto_b' });
      assert.deepStrictEqual(clearSheetWorkflow(sheet(''), 'auto_a'), { workbook: null, current: null });
      assert.deepStrictEqual(clearSheetWorkflow({ ':type': 'sheet', data: [] }, 'auto_a'), { workbook: null, current: null });
    });

    it('should clear fd:submit.workflow.automationId only when it is this automation', () => {
      const { definition, current } = clearAutomation(form('auto_a'), 'auto_a');
      assert.strictEqual(current, 'auto_a');
      assert.deepStrictEqual(definition.properties['fd:submit'], { actionName: 'workflow', workflow: { mode: 'fss' } });
      assert.deepStrictEqual(clearAutomation(form('auto_b'), 'auto_a'), { definition: null, current: 'auto_b' });
    });

    describe('In Experience Workspace', () => {
      let saved;
      let calls;
      const respond = (body) => ({
        ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
      });
      const content = () => createContent({ mode: 'ew', getToken: () => 'ims', context: { org: 'acme', repo: 'site' } });

      beforeEach(() => {
        saved = global.fetch;
        calls = [];
      });
      afterEach(() => {
        global.fetch = saved;
      });

      it('should save, preview and publish a sheet that still points at it', async () => {
        global.fetch = async (url, init = {}) => {
          calls.push([init.method || 'GET', url]);
          return respond(url.includes('/source/') && !init.method ? sheet('auto_a') : {});
        };
        const result = await content().unbindAutomation('/forms/claim.json', 'auto_a');
        assert.deepStrictEqual(result, {
          changed: true, current: 'auto_a', note: '/forms/claim.json no longer points at it: saved in DA, previewed and published.',
        });
        assert.deepStrictEqual(calls, [
          ['GET', 'https://admin.da.live/source/acme/site/forms/claim.json'],
          ['PUT', 'https://admin.da.live/source/acme/site/forms/claim.json'],
          ['POST', 'https://admin.hlx.page/preview/acme/site/main/forms/claim.json'],
          ['POST', 'https://admin.hlx.page/live/acme/site/main/forms/claim.json'],
        ]);
      });

      it('should clear a document by its page path, keeping the JSON indented', async () => {
        let written;
        // jsdom's Blob can't be read back: capture what's uploaded
        const { Blob: blob, FormData: formData } = global;
        global.Blob = function TextBlob(parts) {
          this.content = parts.join('');
        };
        global.FormData = function Fields() {
          this.append = (key, value) => {
            this[key] = value;
          };
        };
        global.fetch = async (url, init = {}) => {
          calls.push([init.method || 'GET', url]);
          if (init.method === 'PUT') written = init.body.data.content;
          return {
            ok: true, status: 200, text: async () => formDocument(form('auto_a')), json: async () => ({}),
          };
        };
        try {
          const result = await content().unbindAutomation('/forms/claim', 'auto_a');
          assert.deepStrictEqual(result, {
            changed: true, current: 'auto_a', note: '/forms/claim no longer points at it: saved in DA and previewed. Publish the page to update aem.live.',
          });
        } finally {
          global.Blob = blob;
          global.FormData = formData;
        }
        assert.deepStrictEqual(calls, [
          ['GET', 'https://admin.da.live/source/acme/site/forms/claim.html'],
          ['PUT', 'https://admin.da.live/source/acme/site/forms/claim.html'],
          ['POST', 'https://admin.hlx.page/preview/acme/site/main/forms/claim'],
        ]);
        assert.deepStrictEqual(readFormDocument(written).properties['fd:submit'], { actionName: 'workflow', workflow: { mode: 'fss' } });
        assert.match(written, /<code>\{\n {2}"fieldType"/);
      });

      it('should leave a form that points at another automation alone', async () => {
        global.fetch = async (url, init = {}) => {
          calls.push([init.method || 'GET', url]);
          return respond(sheet('auto_b'));
        };
        const result = await content().unbindAutomation('/forms/claim.json', 'auto_a');
        assert.deepStrictEqual(result, {
          changed: false, current: 'auto_b', note: '/forms/claim.json submits to another automation (auto_b): left as it is.',
        });
        assert.deepStrictEqual(calls.map(([method]) => method), ['GET']);
      });
    });
  });
});
