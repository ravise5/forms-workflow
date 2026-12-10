/* eslint-env mocha */
import assert from 'assert';
import jsdom from 'jsdom';
import nock from 'nock';
import sinon from 'sinon';
import decorate from '../../blocks/form/form.js';
import {
  SUBMISSION_SERVICE, setWorkflowGatewayUrl,
} from '../../blocks/form/constant.js';
import { createStatusTracker, prepareWorkflowSubmission } from '../../blocks/form/workflow.js';
import { extractIdFromUrl } from '../../blocks/form/util.js';
import { createBlockWithUrl } from './testUtils.js';

const GATEWAY = 'http://gateway.test/adobe/forms/af/';
const FORM_URL = 'http://localhost:3000/forms/claim.json';
const toBase64 = (str) => Buffer.from(str).toString('base64');
const FORM_REF = toBase64('/forms/claim.json');
const STATUS_PATH = '/adobe/forms/af/submissions/sub_1/status';

function claimForm(submit) {
  return {
    id: FORM_REF,
    properties: { 'fd:submit': submit },
    items: [
      {
        fieldType: 'text-input', id: 'policyNumber', name: 'policyNumber', default: 'P-88231',
      },
      {
        fieldType: 'number-input', id: 'estimate', name: 'estimate', type: 'number',
      },
      {
        fieldType: 'button',
        id: 'submit',
        name: 'submit',
        buttonType: 'submit',
        label: { value: 'Submit' },
        events: { click: 'submitForm()' },
      },
    ],
  };
}

const workflowSubmit = {
  actionName: 'workflow',
  workflow: { automationId: 'auto_claims', statusLabels: { processing: 'AI reviewing', completed: 'Approved' } },
};

async function waitFor(check, timeout = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = check();
    if (result) return result;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, 5); });
  }
  throw new Error('condition not met in time');
}

const stepStates = (root) => [...root.querySelectorAll('.workflow-status-step')]
  .map((step) => step.dataset.state);

async function renderBlock(def) {
  const block = createBlockWithUrl(def, FORM_URL);
  document.body.append(block);
  await decorate(block);
  return block;
}

describe('Workflow submit action', () => {
  let btoaStub;

  beforeEach(() => {
    // jsdom-global's btoa recurses into itself; use a real encoder
    btoaStub = sinon.stub(global, 'btoa').callsFake(toBase64);
    document.body.innerHTML = '';
    document.head.querySelectorAll('meta[name^="workflow-"]').forEach((m) => m.remove());
    setWorkflowGatewayUrl(GATEWAY);
  });

  afterEach(() => {
    btoaStub.restore();
    document.body.innerHTML = '';
    setWorkflowGatewayUrl('');
    nock.cleanAll();
  });

  describe('Routing', () => {
    it('should submit to the workflow gateway with the automation id', async () => {
      const block = await renderBlock(claimForm(workflowSubmit));
      const form = block.querySelector('form');
      assert.equal(form.dataset.action, `${GATEWAY}submit/${FORM_REF}?automationId=auto_claims`);
      assert.equal(form.dataset.submitType, 'workflow');
    });

    it('should read the gateway from page metadata when not set explicitly', async () => {
      setWorkflowGatewayUrl('');
      const meta = document.createElement('meta');
      meta.name = 'workflow-gateway';
      meta.content = 'http://meta-gateway.test/adobe/forms/af';
      document.head.append(meta);
      const block = await renderBlock(claimForm(workflowSubmit));
      assert.equal(
        block.querySelector('form').dataset.action,
        `http://meta-gateway.test/adobe/forms/af/submit/${FORM_REF}?automationId=auto_claims`,
      );
    });

    it('should accept a loopback gateway from ?gateway= and ignore other hosts', async () => {
      setWorkflowGatewayUrl('');
      const meta = document.createElement('meta');
      meta.name = 'workflow-gateway';
      meta.content = 'http://meta-gateway.test/adobe/forms/af/';
      document.head.append(meta);
      const originalWindow = global.window;
      const actionFor = async (query) => {
        global.window = new jsdom.JSDOM('', { url: `http://localhost:3000/claim?gateway=${query}` }).window;
        window.hlx = { codeBasePath: '../..' };
        const block = await renderBlock(claimForm(workflowSubmit));
        return block.querySelector('form').dataset.action;
      };
      try {
        assert.equal(
          await actionFor('http://localhost:8787/adobe/forms/af/'),
          `http://localhost:8787/adobe/forms/af/submit/${FORM_REF}?automationId=auto_claims`,
        );
        assert.equal(
          await actionFor('https://elsewhere.test/adobe/forms/af/'),
          `http://meta-gateway.test/adobe/forms/af/submit/${FORM_REF}?automationId=auto_claims`,
        );
      } finally {
        global.window = originalWindow;
      }
    });

    it('should keep routing spreadsheet submissions to the submission service', async () => {
      const block = await renderBlock(claimForm({ actionName: 'spreadsheet' }));
      const form = block.querySelector('form');
      assert.equal(form.dataset.action, SUBMISSION_SERVICE + FORM_REF);
      assert.equal(form.dataset.submitType, undefined);
    });

    it('should ignore the query string when deriving the form id from the action', () => {
      assert.equal(extractIdFromUrl(`${GATEWAY}submit/${FORM_REF}?automationId=a`), FORM_REF);
    });
  });

  describe('Submission', () => {
    it('should show a status tracker instead of resetting the form after submit', async () => {
      let submittedBody;
      const scope = nock('http://gateway.test')
        .post(`/adobe/forms/af/submit/${FORM_REF}`, (body) => { submittedBody = body; return true; })
        .query({ automationId: 'auto_claims' })
        .reply(201, { submissionId: 'sub_1', statusUrl: `http://gateway.test${STATUS_PATH}?token=t` })
        .get(STATUS_PATH)
        .query({ token: 't' })
        .reply(200, {
          status: 'COMPLETED',
          publicMessage: 'Your claim is approved.',
          history: [{ status: 'QUEUED' }, { status: 'PROCESSING' }, { status: 'IN_REVIEW' }, { status: 'COMPLETED' }],
        });
      const block = await renderBlock(claimForm(workflowSubmit));
      const form = block.querySelector('form');
      block.querySelector('#submit').click();

      const tracker = await waitFor(() => block.querySelector('.workflow-status[data-status="COMPLETED"]'));
      assert.ok(scope.isDone());
      assert.ok(submittedBody.includes('P-88231'), 'form data was not submitted');
      assert.equal(block.querySelector('.form-message.success-message').nextElementSibling, tracker);
      assert.equal(block.querySelector('form'), form, 'form should not be reset');
      assert.equal(form.dataset.workflowState, 'submitted');
      assert.deepStrictEqual(stepStates(tracker), ['done', 'done', 'done', 'done']);
      assert.equal(tracker.querySelector('[data-step="processing"] .workflow-status-label').textContent, 'AI reviewing');
      assert.equal(tracker.querySelector('[data-step="completed"] .workflow-status-label').textContent, 'Approved');
      assert.equal(tracker.querySelector('.workflow-status-message').textContent, 'Your claim is approved.');
      assert.equal(tracker.querySelector('.workflow-status-reference').textContent, 'Reference: sub_1');
    });
  });

  describe('FSS mode', () => {
    const COLLECTOR = 'http://collector.test/adobe/forms/af/';
    const addMeta = (name, content) => {
      const meta = document.createElement('meta');
      meta.name = name;
      meta.content = content;
      document.head.append(meta);
    };

    beforeEach(() => {
      addMeta('workflow-submit', 'fss');
      addMeta('workflow-collector', COLLECTOR);
    });

    afterEach(() => {
      document.head.querySelectorAll('meta[name^="workflow-"]').forEach((m) => m.remove());
    });

    it('should submit to the collector like any FSS form; FSS reads the automation itself', async () => {
      const block = await renderBlock(claimForm(workflowSubmit));
      const form = block.querySelector('form');
      assert.equal(form.dataset.action, `${COLLECTOR}submit/${FORM_REF}`);
      assert.equal(form.dataset.workflowSubmit, 'fss');
      assert.equal(form.dataset.workflowStatus, `${GATEWAY}submissions/{id}/status`);
    });

    it('should track the submission named by x-message-id, received until the workflow takes it', async () => {
      const status = '/adobe/forms/af/submissions/msg-1/status';
      nock('http://collector.test').post(`/adobe/forms/af/submit/${FORM_REF}`).reply(201, '', { 'x-message-id': 'msg-1' });
      const scope = nock('http://gateway.test')
        .get(status)
        .reply(404, { error: 'submission_not_found' })
        .get(status)
        .reply(200, { status: 'IN_REVIEW', publicMessage: 'An adjuster is reviewing your claim.' })
        .get(status)
        .reply(200, { status: 'COMPLETED', history: [{ status: 'IN_REVIEW' }] });
      const block = await renderBlock(claimForm(workflowSubmit));
      block.querySelector('#submit').click();
      const tracker = await waitFor(() => block.querySelector('.workflow-status[data-status="QUEUED"]'));
      assert.deepStrictEqual(stepStates(tracker), ['current', 'pending', 'pending', 'pending']);
      assert.equal(tracker.querySelector('.workflow-status-reference').textContent, 'Reference: msg-1');
      await waitFor(() => tracker.dataset.status === 'COMPLETED', 10000);
      assert.deepStrictEqual(stepStates(tracker), ['done', 'done', 'done', 'done']);
      assert.ok(scope.isDone());
    }).timeout(15000);

    it('should take a loopback collector from ?workflow-collector= and ignore other hosts', async () => {
      document.head.querySelectorAll('meta[name^="workflow-"]').forEach((m) => m.remove());
      const originalWindow = global.window;
      const actionFor = async (search) => {
        global.window = new jsdom.JSDOM('', { url: `https://main--site--org.aem.page/forms/claim${search}` }).window;
        window.hlx = { codeBasePath: '../..' };
        const block = await renderBlock(claimForm(workflowSubmit));
        return block.querySelector('form').dataset;
      };
      try {
        const local = await actionFor('?workflow-submit=fss&workflow-collector=http://localhost:3100/adobe/forms/af/');
        assert.equal(local.action, `http://localhost:3100/adobe/forms/af/submit/${FORM_REF}`);
        assert.equal(local.workflowStatus, `${GATEWAY}submissions/{id}/status?site=org%2Fsite`);
        const elsewhere = await actionFor('?workflow-submit=fss&workflow-collector=https://elsewhere.test/adobe/forms/af/');
        assert.equal(elsewhere.action, `https://forms.adobe.com/adobe/forms/af/submit/${FORM_REF}`);
        assert.equal((await actionFor('')).workflowSubmit, undefined, 'gateway mode stays the default');
      } finally {
        global.window = originalWindow;
      }
    });

    it('should send a review form\'s token in the data', async () => {
      const originalWindow = global.window;
      global.window = new jsdom.JSDOM('', { url: 'http://localhost:3000/review?resume=tok123' }).window;
      window.hlx = { codeBasePath: '../..' };
      let submitted;
      try {
        nock('http://gateway.test').get('/adobe/forms/af/resume/tok123').reply(200, { submissionId: 'msg-0', data: { policyNumber: 'P-1' } });
        nock('http://collector.test')
          .post(`/adobe/forms/af/submit/${FORM_REF}`, (body) => { submitted = body; return true; })
          .reply(201, '', { 'x-message-id': 'msg-2' });
        nock('http://gateway.test').get('/adobe/forms/af/submissions/msg-2/status').reply(200, { status: 'COMPLETED' });
        const block = await renderBlock(claimForm({ actionName: 'workflow', workflow: { resumeOnly: true } }));
        assert.equal(block.querySelector('form').dataset.action, `${COLLECTOR}submit/${FORM_REF}`);
        assert.equal(block.querySelector('#policyNumber').value, 'P-1');
        block.querySelector('#submit').click();
        await waitFor(() => block.querySelector('.workflow-status[data-status="COMPLETED"]'));
        assert.ok(String(submitted).includes('tok123'), 'the token is in the submitted data');
      } finally {
        global.window = originalWindow;
      }
    });
  });

  describe('Sheet forms (DA)', () => {
    const SHEET_URL = 'http://localhost:3000/forms/claim-sheet.json';
    const SHEET_REF = toBase64('/forms/claim-sheet.json');
    const COLLECTOR = 'http://collector.test/adobe/forms/af/';
    const sheetForm = (action = SHEET_URL) => ({
      ':type': 'sheet',
      total: 4,
      data: [
        { Name: 'fullName', Type: 'text', Label: 'Full name' },
        { Name: 'photos', Type: 'file', Label: 'Photos' },
        { Name: 'decision', Type: 'text', Label: 'Decision' },
        {
          Name: 'submit', Type: 'submit', Label: 'Submit', Action: action,
        },
      ],
    });
    const workflowTab = (rows) => nock('http://localhost:3000')
      .get('/forms/claim-sheet.json')
      .query({ sheet: 'submit-action-workflow' })
      .reply(200, { ':type': 'sheet', data: rows });
    let hlx;
    beforeEach(() => {
      hlx = window.hlx;
      window.hlx = { codeBasePath: '../..' };
    });
    afterEach(() => {
      window.hlx = hlx;
      document.head.querySelectorAll('meta[name^="workflow-"]').forEach((m) => m.remove());
    });

    const renderSheet = async (def) => {
      const block = createBlockWithUrl(def, SHEET_URL);
      document.body.append(block);
      await decorate(block);
      return block;
    };
    const addMeta = (name, content) => {
      const meta = document.createElement('meta');
      meta.name = name;
      meta.content = content;
      document.head.append(meta);
    };

    it('should use the workflow action when the workbook has a submit-action-workflow tab', async () => {
      workflowTab([{ Id: '1', AutomationId: 'auto_claims' }]);
      const block = await renderSheet(sheetForm());
      const form = block.querySelector('form');
      assert.equal(form.dataset.source, 'sheet');
      assert.equal(form.dataset.submitType, 'workflow');
      assert.equal(form.dataset.action, `${GATEWAY}submit/${SHEET_REF}?automationId=auto_claims`);
    });

    it('should leave sheet forms without the tab, or with a SharePoint or Google sheet, as they are', async () => {
      nock('http://localhost:3000').get('/forms/claim-sheet.json').query({ sheet: 'submit-action-workflow' }).reply(404);
      const plain = (await renderSheet(sheetForm())).querySelector('form');
      assert.equal(plain.dataset.submitType, undefined);
      assert.equal(plain.dataset.action, '/forms/claim-sheet');
      const untouched = workflowTab([{ Id: '1', AutomationId: 'auto_claims' }]);
      const external = (await renderSheet(sheetForm('https://docs.google.com/spreadsheets/d/x/edit'))).querySelector('form');
      assert.equal(external.dataset.submitType, undefined);
      assert.ok(!untouched.isDone(), 'the workbook is not read for forms that submit to another sheet');
    });

    it('should post multipart with the files to the collector in FSS mode and track x-message-id', async () => {
      addMeta('workflow-submit', 'fss');
      addMeta('workflow-collector', COLLECTOR);
      workflowTab([{ Id: '1', AutomationId: 'auto_claims' }]);
      let submitted;
      let hostname;
      nock('http://collector.test')
        .post(`/adobe/forms/af/submit/${SHEET_REF}`, (body) => { submitted = String(body); return true; })
        .reply(function reply() {
          hostname = this.req.headers['x-adobe-form-hostname'];
          return [201, '', { 'x-message-id': 'msg-sheet' }];
        });
      nock('http://gateway.test').get('/adobe/forms/af/submissions/msg-sheet/status').reply(200, { status: 'COMPLETED' });
      const block = await renderSheet(sheetForm());
      const form = block.querySelector('form');
      assert.equal(form.dataset.action, `${COLLECTOR}submit/${SHEET_REF}`);
      block.querySelector('input[name="fullName"]').value = 'Maya';
      const photos = block.querySelector('input[name="photos"]');
      const file = new File(['abc'], 'front.jpg', { type: 'image/jpeg' });
      photos.dispatchEvent(new CustomEvent('change', { bubbles: true, detail: { files: [file], deletion: true } }));
      form.querySelector('button[type="submit"]').click();
      const tracker = await waitFor(() => block.querySelector('.workflow-status[data-status="COMPLETED"]'));
      assert.equal(tracker.querySelector('.workflow-status-reference').textContent, 'Reference: msg-sheet');
      assert.ok(submitted.includes('name="data"'), submitted);
      assert.ok(submitted.includes('"fullName":"Maya"'), submitted);
      assert.ok(submitted.includes('"photos":[{"name":"front.jpg","size":3,"mediaType":"image/jpeg"}]'), submitted);
      assert.ok(submitted.includes('name="/photos/front.jpg"; filename="front.jpg"'), submitted);
      assert.ok(hostname !== undefined, 'the form host is sent');
    });

    it('should prefill a review sheet form and send its token in the data (ResumeOnly)', async () => {
      const originalWindow = global.window;
      global.window = new jsdom.JSDOM('', { url: 'http://localhost:3000/forms/review-sheet?resume=tok9' }).window;
      window.hlx = { codeBasePath: '../..' };
      try {
        addMeta('workflow-submit', 'fss');
        addMeta('workflow-collector', COLLECTOR);
        workflowTab([{ Id: '1', ResumeOnly: 'x' }]);
        nock('http://gateway.test').get('/adobe/forms/af/resume/tok9').reply(200, { submissionId: 'msg-0', data: { fullName: 'Maya Lopez', photos: [{ name: 'a.jpg' }] } });
        const block = await renderSheet(sheetForm());
        assert.equal(block.querySelector('input[name="fullName"]').value, 'Maya Lopez');
        const token = block.querySelector('input[name="resumeToken"]');
        assert.equal(token.type, 'hidden');
        assert.equal(token.value, 'tok9');
      } finally {
        global.window = originalWindow;
      }
    });

    it('should refuse a ResumeOnly sheet form opened without a token', async () => {
      workflowTab([{ Id: '1', ResumeOnly: 'true' }]);
      const block = await renderSheet(sheetForm());
      assert.equal(block.querySelector('form').dataset.workflowState, 'unavailable');
    });
  });

  describe('Resume mode', () => {
    let originalWindow;

    beforeEach(() => {
      originalWindow = global.window;
      global.window = new jsdom.JSDOM('', { url: 'http://localhost:3000/review?resume=tok123' }).window;
      window.hlx = { codeBasePath: '../..' };
    });

    afterEach(() => {
      global.window = originalWindow;
    });

    it('should prefill from the gateway and target the resumed submit URL', async () => {
      nock('http://gateway.test')
        .get('/adobe/forms/af/resume/tok123')
        .reply(200, { submissionId: 'sub_1', data: { policyNumber: 'P-1', estimate: 3400 } });
      const block = await renderBlock(claimForm({ actionName: 'workflow', workflow: {} }));
      const form = block.querySelector('form');
      assert.equal(form.dataset.action, `${GATEWAY}submit/${FORM_REF}?resume=tok123`);
      assert.equal(block.querySelector('#policyNumber').value, 'P-1');
      assert.equal(block.querySelector('#estimate').value, '3400');
    });

    it('should explain when the resume link has expired', async () => {
      nock('http://gateway.test').get('/adobe/forms/af/resume/tok123').reply(410, { error: 'expired' });
      const block = await renderBlock(claimForm(workflowSubmit));
      const form = block.querySelector('form');
      assert.equal(form.dataset.workflowState, 'unavailable');
      assert.equal(form.querySelector('.error-message').textContent, 'This link has expired or has already been used.');
      assert.equal(form.querySelector('input'), null);
    });
  });

  describe('Edge cases', () => {
    it('should report an unreachable gateway in resume mode', async () => {
      nock('http://gateway.test').get('/adobe/forms/af/resume/abc').replyWithError('offline');
      const result = await prepareWorkflowSubmission({}, { formPath: '/f', search: '?resume=abc' });
      assert.equal(result.error, 'This form could not be loaded. Please try again later.');
    });

    it('should submit without an automation id when none is configured', async () => {
      const formDef = { properties: { 'fd:submit': { actionName: 'workflow' } } };
      await prepareWorkflowSubmission(formDef, { formPath: '/f' });
      assert.equal(formDef.action, `${GATEWAY}submit/${toBase64('/f')}`);
    });

    it('should refuse a resume-only form opened without a resume token', async () => {
      const formDef = { properties: { 'fd:submit': { actionName: 'workflow', workflow: { resumeOnly: true } } } };
      const result = await prepareWorkflowSubmission(formDef, { formPath: '/f', search: '' });
      assert.equal(result.error, 'This form can only be opened from a review link.');
      assert.equal(formDef.action, undefined);
    });
  });
});

describe('Workflow status tracker', () => {
  const statusUrl = `http://gateway.test${STATUS_PATH}`;

  function track(...responses) {
    const scope = nock('http://gateway.test');
    responses.forEach(([code, body]) => scope.get(STATUS_PATH).reply(code, body));
    const tracker = createStatusTracker({ statusUrl, pollInterval: 5, maxPollInterval: 10 });
    document.body.append(tracker);
    return { scope, tracker };
  }

  afterEach(() => {
    document.body.innerHTML = '';
    nock.cleanAll();
  });

  it('should poll until the submission reaches a terminal status', async () => {
    const { scope, tracker } = track(
      [200, { status: 'PROCESSING' }],
      [200, { status: 'IN_REVIEW', publicMessage: 'An adjuster is reviewing your claim.' }],
      [200, { status: 'COMPLETED' }],
    );
    await waitFor(() => tracker.dataset.status === 'IN_REVIEW');
    assert.deepStrictEqual(stepStates(tracker), ['done', 'done', 'current', 'pending']);
    assert.equal(tracker.querySelector('[aria-current="step"]').dataset.step, 'review');
    assert.equal(tracker.querySelector('.workflow-status-message').textContent, 'An adjuster is reviewing your claim.');
    await waitFor(() => tracker.dataset.status === 'COMPLETED');
    assert.deepStrictEqual(stepStates(tracker), ['done', 'done', 'done', 'done']);
    await new Promise((r) => { setTimeout(r, 30); });
    assert.ok(scope.isDone());
  });

  it('should mark review as skipped when the workflow completes without a review', async () => {
    const { tracker } = track([200, { status: 'COMPLETED', history: [{ status: 'QUEUED' }, { status: 'PROCESSING' }] }]);
    await waitFor(() => tracker.dataset.status);
    assert.deepStrictEqual(stepStates(tracker), ['done', 'done', 'skipped', 'done']);
  });

  it('should show a rejected outcome on the last step', async () => {
    const { tracker } = track([200, { status: 'REJECTED', history: [{ status: 'IN_REVIEW' }] }]);
    await waitFor(() => tracker.dataset.status);
    assert.deepStrictEqual(stepStates(tracker), ['done', 'done', 'done', 'rejected']);
    assert.equal(tracker.querySelector('[data-step="completed"] .workflow-status-label').textContent, 'Rejected');
  });

  it('should mark the step that was in progress as failed', async () => {
    const { tracker } = track([200, { status: 'FAILED', history: [{ status: 'IN_REVIEW' }] }]);
    await waitFor(() => tracker.dataset.status);
    assert.deepStrictEqual(stepStates(tracker), ['done', 'done', 'failed', 'pending']);
  });

  it('should keep polling after a failed status request', async () => {
    const { tracker } = track([500, 'boom'], [200, { status: 'COMPLETED' }]);
    await waitFor(() => tracker.dataset.status === 'COMPLETED');
  });
});
