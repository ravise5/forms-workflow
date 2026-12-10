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
/*
 * The Lambda end to end, offline: SQS records (SNS-wrapped, as the workflow queue delivers them)
 * through main(), the Handler, the WorkflowSubmitProcessor and the workflow runtime, on in-memory fakes
 * of DynamoDB and Secrets Manager. The form's submit configuration (the FSS cache) is stubbed.
 */
import assert from 'assert';
import sinon from 'sinon';
import { Request } from '@adobe/fetch';
import { createWorkflowRuntime } from '@forms-workflow/runtime';
import { createAwsStores } from '@forms-workflow/runtime/aws';
import { readAction, readRestConfig } from '@forms-workflow/runtime/src/rest.js';
import { main } from '../../src/index.js';
import Handler from '../../src/Handler.js';
import { configureRuntime } from '../../src/runtime.js';
import { fakeDynamo, fakeSecretsManager } from '../fixtures/fake-aws.js';
import { sqsRecord } from '../fixtures/messages.js';

const SITE = 'ravise5/forms-workflow';
const HOST = 'agentic-forms--forms-workflow--ravise5.aem.page';
const DEFINITION = {
  schema: 'forms-workflow/v1',
  name: 'Expense approval',
  trigger: { type: 'form_submission' },
  inputs: { amount: { field: 'amount', type: 'number' } },
  steps: [
    {
      id: 'received', type: 'update_status', name: 'Received', status: 'PROCESSING', publicMessage: 'We got your request.',
    },
    {
      id: 'review',
      type: 'human_review',
      name: 'Manager review',
      form: `https://${HOST}/forms/review`,
      prefill: { amount: '{{ input.amount }}' },
      publicMessage: 'A manager is reviewing your request.',
      notify: { connection: 'chat', action: 'post_message', input: { text: 'Please review: {{ link.url }}' } },
      decisionField: 'decision',
      on: {
        approve: [{
          id: 'approved', type: 'update_status', name: 'Approved', status: 'COMPLETED', publicMessage: 'Approved.',
        }],
      },
    },
  ],
};
const ENV = { WORKFLOW_SITE: SITE, AWS_REGION: 'ap-south-1', SQS_QUEUE_NAME: 'form-submission-workflow.fifo' };

describe('forms-workflow-service end to end (offline)', () => {
  let clients;
  let posted;
  let runtime;
  let configs;

  const invoke = async (...records) => {
    const response = await main(new Request('https://localhost/'), {
      pathInfo: { suffix: '' }, data: {}, env: { ...ENV }, func: { package: 'vega', name: 'forms-workflow-service' }, records,
    });
    return response.json();
  };

  beforeEach(async () => {
    clients = { dynamodb: fakeDynamo(), secretsManager: fakeSecretsManager() };
    posted = [];
    const fetchImpl = async (url, init) => {
      posted.push({ url, authorization: new Headers(init.headers).get('authorization'), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
    };
    configureRuntime({ clients, fetchImpl });
    // what the workflow API does: a connection with its credential, an activated definition
    const stores = createAwsStores(ENV, { clients, site: SITE });
    const credential = await stores.secrets.create({
      name: 'Chat: token', kind: 'token', owner: { type: 'connection', id: 'chat' }, value: 'chat-token-0123456789',
    });
    await stores.kv.put('connection:chat', {
      id: 'chat',
      type: 'rest',
      name: 'Chat',
      ...readRestConfig({ baseUrl: 'https://chat.example.com/api', auth: { type: 'bearer' } }),
      credentialId: credential.id,
      actions: [readAction({
        name: 'post_message', method: 'POST', path: '/messages', body: { text: '{{text}}' }, params: [{ name: 'text', type: 'string', required: true }],
      })],
    });
    runtime = createWorkflowRuntime({ kv: stores.kv, secrets: stores.secrets });
    await runtime.definitions.put('auto_expenses', { definition: DEFINITION });
    await runtime.definitions.setActive('auto_expenses', true);
    // the form's fd:submit, as the FSS cache returns it
    configs = { '/forms/claim': [{ automationId: 'auto_expenses' }], '/forms/review': [{ resumeOnly: true }] };
    sinon.stub(Handler, 'dependencies').value({
      ...Handler.dependencies,
      getFromDynamoDB: async (table, cacheKey) => ({ config: { workflow: configs[cacheKey.slice(HOST.length)] } }),
    });
  });

  afterEach(() => {
    sinon.restore();
    configureRuntime();
  });

  it('runs a claim to the review, then the review to approval; redeliveries run nothing twice', async () => {
    const claim = sqsRecord({
      id: 'sns-claim-1', hostname: HOST, path: '/forms/claim', data: { amount: 120 },
    });
    assert.deepEqual(await invoke(claim), { batchItemFailures: [] });
    assert.equal((await runtime.getStatus('sns-claim-1')).status, 'IN_REVIEW');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].authorization, 'Bearer chat-token-0123456789', 'the credential comes from Secrets Manager');
    const token = /\?resume=([\w-]+)/.exec(posted[0].body.text)[1];

    assert.deepEqual(await invoke(claim), { batchItemFailures: [] }, 'a redelivery');
    assert.equal(posted.length, 1, 'nothing ran twice');

    const review = sqsRecord({
      id: 'sns-review-1', hostname: HOST, path: '/forms/review', data: { resumeToken: token, decision: 'approve' },
    });
    assert.deepEqual(await invoke(review), { batchItemFailures: [] });
    const status = await runtime.getStatus('sns-claim-1');
    assert.deepEqual([status.status, status.publicMessage], ['COMPLETED', 'Approved.']);
    const reuse = sqsRecord({
      id: 'sns-review-2', hostname: HOST, path: '/forms/review', data: { resumeToken: token, decision: 'approve' },
    });
    assert.deepEqual(await invoke(reuse), { batchItemFailures: [] }, 'a used link is dropped, not retried');
    const stored = JSON.stringify([...clients.dynamodb.tables.get('forms-workflow-runs').values()]);
    assert.equal(stored.includes(token), false, 'the token is stored hashed only');
  });

  it('retries a record when DynamoDB fails, and then runs it', async () => {
    const claim = sqsRecord({
      id: 'sns-claim-2', hostname: HOST, path: '/forms/claim', data: { amount: 5 },
    });
    const send = clients.dynamodb.send.bind(clients.dynamodb);
    let failed = false;
    sinon.stub(clients.dynamodb, 'send').callsFake(async (command) => {
      if (!failed && command.constructor.name === 'PutCommand' && command.input.Item?.sk === 'EXEC') {
        failed = true;
        throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
      }
      return send(command);
    });
    assert.deepEqual(await invoke(claim), { batchItemFailures: [{ itemIdentifier: 'sqs-sns-claim-2' }] });
    assert.deepEqual(await invoke(claim), { batchItemFailures: [] });
    assert.equal((await runtime.getStatus('sns-claim-2')).status, 'IN_REVIEW');
  });

  it('drops submissions for automations that aren\'t set up', async () => {
    configs['/forms/claim'] = [{ automationId: 'auto_missing' }];
    const claim = sqsRecord({
      id: 'sns-claim-3', hostname: HOST, path: '/forms/claim', data: {},
    });
    assert.deepEqual(await invoke(claim), { batchItemFailures: [] });
    assert.equal(await runtime.getStatus('sns-claim-3'), null);
  });
});
