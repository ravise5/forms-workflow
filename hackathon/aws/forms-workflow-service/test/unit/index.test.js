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
import { Request, Response } from '@adobe/fetch';
import { main, queueSafe } from '../../src/index.js';
import Handler from '../../src/Handler.js';
import { sqsRecord } from '../fixtures/messages.js';

function createContext(overrides = {}) {
  return {
    log: {
      info: sinon.stub(), error: sinon.stub(), warn: sinon.stub(), debug: sinon.stub(),
    },
    pathInfo: { suffix: '' },
    data: {},
    env: {},
    func: { package: 'vega', name: 'forms-workflow-service' },
    ...overrides,
  };
}

describe('index: routing', () => {
  beforeEach(() => {
    sinon.stub(Handler.prototype, 'init').callsFake(function init() { return Promise.resolve(this); });
    sinon.stub(Handler.prototype, 'processSinglePost').resolves(new Response('single', { status: 202 }));
    sinon.stub(Handler.prototype, 'processQueueMessages').resolves(new Response('queue', { status: 200 }));
    sinon.stub(Handler.prototype, 'processRecords').resolves({ batchItemFailures: [{ itemIdentifier: 'sqs-b' }] });
  });

  afterEach(() => sinon.restore());

  it('answers SQS records with the records to retry, as JSON', async () => {
    const response = await main(new Request('https://localhost/'), createContext({ records: [sqsRecord({ id: 'a' }), sqsRecord({ id: 'b' })] }));
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), { batchItemFailures: [{ itemIdentifier: 'sqs-b' }] });
  });

  it('retries every record when the handler can\'t start', async () => {
    Handler.prototype.init.rejects(new Error('no runtime'));
    const response = await main(new Request('https://localhost/'), createContext({ records: [sqsRecord({ id: 'a' })] }));
    assert.deepEqual(await response.json(), { batchItemFailures: [{ itemIdentifier: 'sqs-a' }] });
  });

  it('keeps the template routes: POST → single post (with the test key), aws.events → poll, else 400', async () => {
    const post = () => new Request('https://localhost/', {
      method: 'POST', headers: { 'x-workflow-test-key': 'k', 'content-type': 'application/json' }, body: JSON.stringify({ formSourceUrl: 'https://x/y', data: {} }),
    });
    const context = createContext();
    assert.equal((await main(post(), context)).status, 202);
    assert.equal(context.testKey, 'k');
    assert.equal((await main(new Request('https://localhost/?source=aws.events'), createContext())).status, 200);
    assert.equal((await main(new Request('https://localhost/'), createContext())).status, 400);
    Handler.prototype.processSinglePost.rejects(new Error('boom'));
    assert.equal((await main(post(), createContext())).status, 500);
  });

  it('fails the invocation when queue records get any other answer, so the batch is retried', async () => {
    const inner = async () => new Response('', { status: 502, headers: { 'x-error': 'error fetching secrets.' } });
    await assert.rejects(queueSafe(inner)(null, { records: [{}] }), /queue records not processed: HTTP 502 error fetching secrets/);
    assert.equal((await queueSafe(inner)(null, {})).status, 502, 'HTTP requests get the answer as is');
  });
});
