/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import assert from 'assert';
import sinon from 'sinon';
import { linkFiles, WorkflowSubmitProcessor } from '../../src/processor/workflow-submit-processor.js';
import { snsMessage } from '../fixtures/messages.js';

const HOST = 'main--forms-workflow--ravise5.aem.page';
const FORM_URL = `https://${HOST}/forms/claim`;

function setup({ submit = sinon.stub().resolves({ outcome: 'started', runId: 'r1', status: 'waiting' }), env = {} } = {}) {
  const runtime = { submit };
  const getRuntime = sinon.stub().resolves(runtime);
  const processor = new WorkflowSubmitProcessor({ runtime: getRuntime });
  const log = {
    info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(),
  };
  processor.init({ log, env });
  return {
    processor, submit, getRuntime, log,
  };
}

const run = (processor, {
  config = { automationId: 'auto_1' }, data = { name: 'Maya' }, payload = {}, hostname = HOST, id = 'sns-1',
} = {}) => processor.process({
  submissionConfig: config, data, hostname, formSourceUrl: FORM_URL, message: { messageId: 'sqs-1', body: snsMessage({ id, data, payload }) },
});

describe('WorkflowSubmitProcessor', () => {
  it('is the workflow submit type and reads config.workflow', () => {
    const { processor } = setup();
    assert.equal(processor.getSubmissionType(), 'workflow');
    assert.deepEqual(processor.getConfigs({ config: { workflow: [{ automationId: 'a' }] } }), [{ automationId: 'a' }]);
    assert.deepEqual(processor.getConfigs({}), []);
    assert.equal(processor.usesFormDefinition, false);
  });

  it('starts the run with the SNS message id as the submission id', async () => {
    const { processor, submit, getRuntime } = setup();
    const result = await run(processor, { payload: { attachments: [{ s3Key: 'k', name: 'a.png' }], submitMetadata: { lang: 'en' } } });
    assert.equal(result.status, WorkflowSubmitProcessor.SUCCESS_STATUS);
    assert.equal(getRuntime.firstCall.args[1], 'ravise5/forms-workflow', 'the site comes from the form host');
    assert.deepEqual(submit.firstCall.args[0], {
      submissionId: 'sns-1',
      automationId: 'auto_1',
      data: { name: 'Maya' },
      attachments: [{ s3Key: 'k', name: 'a.png', id: 'att_1' }],
      formPath: '/forms/claim',
      site: { hostname: HOST },
      locale: 'en',
      test: false,
    });
  });

  it('references the collector\'s files from their form fields, as the gateway does', () => {
    const { data, attachments } = linkFiles({ name: 'Maya', photos: 'front.jpg' }, [
      {
        field: 'photos', name: 'front.jpg', contentType: 'image/jpeg', size: 3, s3Key: 'uploads/h/1',
      },
      {
        field: 'photos', name: 'rear.jpg', contentType: 'image/jpeg', size: 2, s3Key: 'uploads/h/2',
      },
    ]);
    assert.deepEqual(attachments.map((a) => a.id), ['att_1', 'att_2']);
    assert.deepEqual(data.photos, [
      {
        attachmentId: 'att_1', name: 'front.jpg', contentType: 'image/jpeg', size: 3,
      },
      {
        attachmentId: 'att_2', name: 'rear.jpg', contentType: 'image/jpeg', size: 2,
      },
    ]);
    assert.equal(data.name, 'Maya');
    assert.deepEqual(linkFiles({ a: 1 }, undefined), { data: { a: 1 }, attachments: [] });
  });

  it('matches the form block\'s file values (af-core) by name and size', () => {
    const { data } = linkFiles({
      claim: {
        photos: [
          {
            name: 'a.jpg', size: 2, mediaType: 'image/jpeg', data: '/photos/a.jpg',
          },
          {
            name: 'a.jpg', size: 5, mediaType: 'image/jpeg', data: '/photos/a.jpg',
          },
          {
            name: 'gone.jpg', size: 1, mediaType: 'image/jpeg', data: '/photos/gone.jpg',
          },
        ],
      },
    }, [
      {
        field: 'photos', name: 'a.jpg', contentType: 'image/jpeg', size: 5, s3Key: 'uploads/h/1',
      },
      {
        field: 'photos', name: 'a.jpg', contentType: 'image/jpeg', size: 2, s3Key: 'uploads/h/2',
      },
    ]);
    assert.deepEqual(data.claim.photos.map((p) => p.attachmentId ?? p.name), ['att_2', 'att_1', 'gone.jpg']);
    assert.equal(data.photos, undefined, 'matched files aren\'t added again under their field');
  });

  it('takes a DA sheet form\'s flat data, its photos linked to the stored files', async () => {
    const { processor, submit } = setup();
    // the form block's sheet submission: field values by name, file fields as {name, size, mediaType}
    const data = {
      __id__: 1765363200000.42,
      fullName: 'Maya Lopez',
      policyNumber: 'P-88231',
      photos: [{ name: 'front.jpg', size: 3, mediaType: 'image/jpeg' }],
    };
    const attachments = [{
      field: 'photos', name: 'front.jpg', contentType: 'image/jpeg', size: 3, s3Key: 'uploads/h/1',
    }];
    const result = await processor.process({
      submissionConfig: { automationId: 'auto_claims_fnol' },
      data,
      hostname: HOST,
      formSourceUrl: `https://${HOST}/forms/claim-sheet.json`,
      message: { messageId: 'sqs-1', body: snsMessage({ id: 'sns-sheet', data, payload: { attachments } }) },
    });
    assert.equal(result.status, WorkflowSubmitProcessor.SUCCESS_STATUS);
    const input = submit.firstCall.args[0];
    assert.equal(input.automationId, 'auto_claims_fnol');
    assert.equal(input.formPath, '/forms/claim-sheet.json');
    assert.equal(input.data.fullName, 'Maya Lopez');
    assert.deepEqual(input.data.photos, [{
      attachmentId: 'att_1', name: 'front.jpg', contentType: 'image/jpeg', size: 3,
    }]);
  });

  it('passes review submissions (with resumeToken) on without an automation', async () => {
    const { processor, submit } = setup({ submit: sinon.stub().resolves({ outcome: 'resumed', runId: 'r1', status: 'succeeded' }) });
    const result = await run(processor, { config: { resumeOnly: true }, data: { resumeToken: 't', decision: 'approve' } });
    assert.equal(result.status, WorkflowSubmitProcessor.SUCCESS_STATUS);
    assert.equal(submit.firstCall.args[0].data.resumeToken, 't');
  });

  it('rejects forms without an automation, review forms without a token, and unknown sites', async () => {
    const { processor, submit } = setup();
    assert.match((await run(processor, { config: {} })).message, /automationId is missing/);
    assert.match((await run(processor, { config: { resumeOnly: true } })).message, /only takes submissions from a review link/);
    const unknown = await run(processor, { hostname: 'www.example.com' });
    assert.equal(unknown.status, WorkflowSubmitProcessor.REJECTED_STATUS);
    assert.equal(submit.callCount, 0);
  });

  it('uses WORKFLOW_SITE for custom domains', async () => {
    const { processor, getRuntime } = setup({ env: { WORKFLOW_SITE: 'acme/insurance' } });
    await run(processor, { hostname: 'forms.acme.com' });
    assert.equal(getRuntime.firstCall.args[1], 'acme/insurance');
  });

  it('rejects a message without an id', async () => {
    const { processor } = setup();
    const result = await processor.process({
      submissionConfig: { automationId: 'a' }, data: {}, hostname: HOST, formSourceUrl: FORM_URL, message: { body: { Message: '{}' } },
    });
    assert.equal(result.status, WorkflowSubmitProcessor.REJECTED_STATUS);
  });

  it('maps the runtime outcome to the template statuses', async () => {
    const cases = [
      [sinon.stub().resolves({ outcome: 'duplicate', status: 'waiting' }), WorkflowSubmitProcessor.SUCCESS_STATUS],
      [sinon.stub().resolves({ outcome: 'duplicate', status: 'running', pending: true }), WorkflowSubmitProcessor.FAILED_STATUS],
      [sinon.stub().rejects(Object.assign(new Error('Resume link was already used'), { permanent: true })), WorkflowSubmitProcessor.REJECTED_STATUS],
      [sinon.stub().rejects(new Error('ProvisionedThroughputExceededException')), WorkflowSubmitProcessor.FAILED_STATUS],
    ];
    for (const [submit, expected] of cases) {
      const { processor } = setup({ submit });
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await run(processor)).status, expected);
    }
  });

  it('marks test runs, and survives an unreadable message body', async () => {
    const { processor, submit } = setup();
    await processor.process({
      submissionConfig: { automationId: 'a', test: true }, data: {}, hostname: HOST, formSourceUrl: FORM_URL, message: { body: { MessageId: 'm', Message: 'not json' } },
    });
    assert.deepEqual([submit.firstCall.args[0].test, submit.firstCall.args[0].attachments], [true, []]);
  });
});
