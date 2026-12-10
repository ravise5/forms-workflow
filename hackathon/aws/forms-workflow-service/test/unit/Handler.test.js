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
import { MisconfigurationError, ProcessingConfig } from '@aemformssubmission/aem-forms-submissionconfig-reader';
import Handler from '../../src/Handler.js';
import { SubmissionProcessor } from '../../src/processor/SubmissionProcessor.js';
import { sqsRecord, snsMessage } from '../fixtures/messages.js';

class StubProcessor extends SubmissionProcessor {
  static SUCCESS_STATUS = 'ok';

  static FAILED_STATUS = 'failed';

  static REJECTED_STATUS = 'rejected';

  usesFormDefinition = false;

  constructor(results = {}) {
    super();
    this.results = results;
    this.seen = [];
  }

  // eslint-disable-next-line class-methods-use-this
  getSubmissionType() { return 'workflow'; }

  // eslint-disable-next-line class-methods-use-this
  getConfigs(submitConfig) { return submitConfig?.config?.workflow ?? []; }

  async process(object) {
    const id = object.message.body.MessageId;
    this.seen.push({ id, config: object.submissionConfig });
    this.payloads = [...(this.payloads || []), JSON.parse(object.message.body.Message).payload];
    return this.results[id] || { status: StubProcessor.SUCCESS_STATUS, message: 'ok' };
  }
}

function setup(processor = new StubProcessor(), deps = {}) {
  const receiver = { receive: sinon.stub().resolves([]), finalizeMessages: sinon.stub().resolves() };
  const handlerDeps = {
    SQSConsumer: function FakeConsumer() { return receiver; },
    getFromDynamoDB: sinon.stub().resolves({ config: { workflow: [{ automationId: 'auto_1' }] } }),
    getSubmitConfiguration: sinon.stub().resolves({ config: { workflow: [{ automationId: 'auto_1' }] } }),
    getFormDefinition: sinon.stub().resolves({ id: 'form' }),
    ...deps,
  };
  const context = {
    log: {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    },
    env: { SQS_QUEUE_NAME: 'q', WORKFLOW_TEST_KEY: 'test-key-123' },
    func: { package: 'vega', name: 'forms-workflow-service' },
  };
  return {
    handler: new Handler(processor, handlerDeps), context, receiver, deps: handlerDeps, processor,
  };
}

describe('Handler: SQS event source mapping records', () => {
  it('processes every record and reports none to retry', async () => {
    const { handler, context, processor } = setup();
    await handler.init(context);
    const { batchItemFailures, summary } = await handler.processRecords(context, [sqsRecord({ id: 'a' }), sqsRecord({ id: 'b' })]);
    assert.deepEqual(batchItemFailures, []);
    assert.equal(summary.successResults, 2);
    assert.deepEqual(processor.seen.map((s) => s.id), ['a', 'b']);
  });

  it('stops at the first failure and retries it and every record after it (FIFO)', async () => {
    const processor = new StubProcessor({ b: { status: StubProcessor.FAILED_STATUS, message: 'throttled' } });
    const { handler, context } = setup(processor);
    await handler.init(context);
    const records = ['a', 'b', 'c'].map((id) => sqsRecord({ id }));
    const { batchItemFailures, summary } = await handler.processRecords(context, records);
    assert.deepEqual(batchItemFailures.map((f) => f.itemIdentifier), ['sqs-b', 'sqs-c']);
    assert.deepEqual(processor.seen.map((s) => s.id), ['a', 'b'], 'c is not processed');
    assert.equal(summary.failedResults, 2);
  });

  it('drops rejected and invalid records instead of retrying them', async () => {
    const processor = new StubProcessor({ a: { status: StubProcessor.REJECTED_STATUS, message: 'Resume link was already used' } });
    const { handler, context } = setup(processor);
    await handler.init(context);
    const broken = { messageId: 'sqs-x', body: '{"no": "Message"}' };
    const unparsable = { messageId: 'sqs-y', body: 'not json' };
    const { batchItemFailures, summary } = await handler.processRecords(context, [sqsRecord({ id: 'a' }), broken, unparsable]);
    assert.deepEqual(batchItemFailures, []);
    assert.equal(summary.validationFailedResults, 3);
    assert.ok(summary.validationErrors.includes('Resume link was already used'));
  });

  it('retries when the submit configuration can\'t be read, and when processing throws', async () => {
    const { handler, context } = setup(undefined, { getFromDynamoDB: sinon.stub().rejects(new Error('throttled')) });
    await handler.init(context);
    assert.deepEqual((await handler.processRecords(context, [sqsRecord()])).batchItemFailures, [{ itemIdentifier: 'sqs-sns-1' }]);
    const throwing = setup();
    await throwing.handler.init(throwing.context);
    sinon.stub(throwing.handler, 'processMessages').rejects(new Error('boom'));
    assert.deepEqual((await throwing.handler.processRecords(throwing.context, [sqsRecord()])).batchItemFailures, [{ itemIdentifier: 'sqs-sns-1' }]);
  });

  it('reads the submit configuration from the source on a cache miss (needs the shared library\'s workflow type)', async () => {
    const { handler, context, deps } = setup(undefined, { getFromDynamoDB: sinon.stub().resolves(null) });
    context.serviceInstanceManager = {};
    await handler.init(context);
    const { batchItemFailures } = await handler.processRecords(context, [sqsRecord()]);
    if (ProcessingConfig.WORKFLOW_SUBMISSION_TYPE) {
      assert.equal(deps.getSubmitConfiguration.callCount, 1);
      assert.deepEqual(batchItemFailures, []);
    } else {
      // shared library 1.6.0: ProcessingConfig refuses 'workflow', so the message is retried
      assert.equal(deps.getSubmitConfiguration.callCount, 0);
      assert.deepEqual(batchItemFailures, [{ itemIdentifier: 'sqs-sns-1' }]);
    }
  });

  it('fetches the form definition only for processors that use it', async () => {
    const processor = new StubProcessor();
    processor.usesFormDefinition = true;
    const { handler, context, deps } = setup(processor);
    await handler.init(context);
    await handler.processRecords(context, [sqsRecord()]);
    assert.equal(deps.getFormDefinition.callCount, 1);
  });
});

describe('Handler: single POST (test runs)', () => {
  const body = {
    formSourceUrl: 'https://main--forms-workflow--ravise5.aem.page/forms/claim', data: { name: 'Maya' }, submissionId: 'test-1', workflow: { automationId: 'auto_2' },
  };

  it('runs a test of a named automation with the test key', async () => {
    const { handler, context, processor } = setup();
    await handler.init(context);
    context.testKey = 'test-key-123';
    const response = await handler.processSinglePost(context, body);
    assert.equal(response.status, 202);
    assert.deepEqual(processor.seen, [{ id: 'test-1', config: { automationId: 'auto_2', test: true } }]);
  });

  it('refuses a named automation without the test key', async () => {
    const { handler, context, processor } = setup();
    await handler.init(context);
    context.testKey = 'wrong';
    const response = await handler.processSinglePost(context, body);
    assert.equal(response.status, 400);
    assert.equal(processor.seen.length, 0);
    const noKey = setup();
    await noKey.handler.init({ ...noKey.context, env: {} });
    assert.equal(noKey.handler.isTestRun({ env: {}, testKey: '' }), false);
  });

  it('processes a plain POST like the template, with a generated submission id', async () => {
    const { handler, context, processor } = setup();
    await handler.init(context);
    const response = await handler.processSinglePost(context, { formSourceUrl: body.formSourceUrl, data: { a: 1 } });
    assert.equal(response.status, 202);
    assert.match(processor.seen[0].id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(processor.seen[0].config, { automationId: 'auto_1' });
  });

  it('ignores the submission id and attachment references of a POST without the test key', async () => {
    const { handler, context, processor } = setup();
    await handler.init(context);
    const forged = {
      formSourceUrl: body.formSourceUrl, data: { a: 1 }, submissionId: 'sns-claim-1', attachments: [{ s3Key: 'uploads/other/x.png' }],
    };
    assert.equal((await handler.processSinglePost(context, forged)).status, 202);
    assert.notEqual(processor.seen[0].id, 'sns-claim-1');
    assert.equal(processor.payloads[0].attachments, undefined);
    context.testKey = 'test-key-123';
    await handler.processSinglePost(context, forged);
    assert.deepEqual([processor.seen[1].id, processor.payloads[1].attachments], ['sns-claim-1', forged.attachments], 'a test run\'s are used');
  });

  it('answers 500 for a failed run and 400 for an invalid body', async () => {
    const processor = new StubProcessor({ 'test-1': { status: StubProcessor.FAILED_STATUS, message: 'x' } });
    const { handler, context } = setup(processor);
    await handler.init(context);
    context.testKey = 'test-key-123';
    assert.equal((await handler.processSinglePost(context, body)).status, 500);
    assert.equal((await handler.processSinglePost(context, {})).status, 400);
    sinon.stub(handler, 'processMessages').rejects(Object.assign(new Error('x'), { statusCode: 503 }));
    assert.equal((await handler.processSinglePost(context, body)).status, 503);
    handler.processMessages.restore();
    sinon.stub(handler, 'processMessages').rejects(new MisconfigurationError('bad'));
    assert.equal((await handler.processSinglePost(context, body)).status, 400);
  });
});

describe('Handler: EventBridge polling (template path)', () => {
  it('still polls the queue when invoked by a schedule', async () => {
    const { handler, context, receiver } = setup();
    await handler.init(context);
    assert.equal((await handler.processQueueMessages(context)).status, 204);
    receiver.receive.resolves([{ messageId: 'm', body: snsMessage(), complete: sinon.stub().resolves() }]);
    const response = await handler.processQueueMessages(context);
    assert.equal(response.status, 200);
  });

  it('leaves transient failures on the queue and deletes only misconfigured messages', async () => {
    const { handler, context, receiver } = setup(undefined, { getFromDynamoDB: sinon.stub().rejects(new Error('throttled')) });
    await handler.init(context);
    const transient = { messageId: 'm1', body: snsMessage(), complete: sinon.stub().resolves() };
    const invalid = { messageId: 'm2', body: { no: 'Message' }, complete: sinon.stub().resolves() };
    receiver.receive.resolves([transient, invalid]);
    await handler.processQueueMessages(context);
    assert.deepEqual(receiver.finalizeMessages.firstCall.args, [[invalid], 'ignored']);
  });
});
