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
 * The workflow API offline: the gateway's admin and public routes on the AWS stores (in-memory
 * fakes of DynamoDB, S3, Secrets Manager and Lambda), signed in with a (fake) IMS token.
 */
import assert from 'assert';
import sinon from 'sinon';
import { Request as HelixRequest } from '@adobe/fetch';
import { createWorkflowRuntime } from '@forms-workflow/runtime';
import { createAwsStores } from '@forms-workflow/runtime/aws';
import { createWorkflowApi, siteHost, testRunEvent } from '../src/api.js';
import { main, toHelixResponse } from '../src/index.js';
import { createStreamingHandler, secretEnv, toRequest } from '../src/streaming.js';
import { fakeDynamo, fakeS3, fakeSecretsManager } from '../../forms-workflow-service/test/fixtures/fake-aws.js';

const SITE = 'ravise5/forms-workflow';
const BASE = 'https://abc.lambda-url.ap-south-1.on.aws/adobe/forms/af';
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const IMS_TOKEN = [encode({ alg: 'RS256' }), encode({
  type: 'access_token', client_id: 'darkalley', user_id: 'raj@AdobeID', created_at: String(Date.now()), expires_in: '86400000',
}), 'sig'].join('.');
const ENV = {
  AWS_REGION: 'ap-south-1',
  GATEWAY_SIGNING_SECRET: 'signing-secret-0123456789',
  IMS_CLIENT_ID: 'darkalley',
  ADMIN_ALLOWED_EMAIL_DOMAINS: 'adobe.com',
  ATTACHMENTS_BUCKET: 'attachments',
  WORKFLOW_SITE: SITE,
  WORKFLOW_SERVICE_FUNCTION: 'vega--forms-workflow-service',
  WORKFLOW_TEST_KEY: 'test-key-0123456789',
};
const DEFINITION = {
  schema: 'forms-workflow/v1',
  name: 'Notify',
  trigger: { type: 'form_submission' },
  inputs: { name: { field: 'name' } },
  steps: [
    {
      id: 'received', type: 'update_status', name: 'Received', status: 'PROCESSING', publicMessage: 'Thanks.',
    },
    {
      id: 'tell', type: 'call_action', name: 'Tell the team', connection: 'chat', action: 'post_message', input: { text: 'New: {{ input.name }}' },
    },
    {
      id: 'done', type: 'update_status', name: 'Done', status: 'COMPLETED', publicMessage: 'Done.',
    },
  ],
};

function fakeLambda() {
  const invoked = [];
  return {
    invoked,
    async send(command) {
      invoked.push(command.input);
      return { StatusCode: 202 };
    },
  };
}

function setup() {
  const clients = {
    dynamodb: fakeDynamo(), s3: fakeS3(), secretsManager: fakeSecretsManager(), lambda: fakeLambda(),
  };
  const chat = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/ims/profile/v1')) {
      return Response.json({ email: 'raj@adobe.com', name: 'Raj Patel', userId: 'raj@AdobeID' });
    }
    chat.push({ url, authorization: new Headers(init.headers).get('authorization') });
    return Response.json({ ok: true });
  };
  const api = createWorkflowApi({ clients, fetchImpl });
  const log = { info: sinon.stub(), error: sinon.stub() };
  const call = async (method, path, body, { headers = {}, env = ENV, token = IMS_TOKEN } = {}) => {
    const response = await api.handle(new Request(`${BASE}/${path}`, {
      method,
      headers: {
        'x-forms-site': SITE, ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }), ...headers,
      },
      body: body && JSON.stringify(body),
    }), { env, log });
    const text = await response.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      // not JSON
    }
    return { status: response.status, body: parsed, headers: response.headers };
  };
  return {
    api, call, clients, chat, log,
  };
}

describe('forms-workflow-api', () => {
  it('signs in with an IMS token and serves the admin API on the site\'s AWS stores', async () => {
    const { call, clients } = setup();
    const session = await call('GET', 'admin/session');
    assert.equal(session.status, 200);
    assert.equal(session.body.user.name, 'Raj Patel');
    assert.deepEqual(session.body.engines.map((e) => [e.type, e.label, e.selected]), [['runtime', 'AWS workflow Lambda', true]]);

    const connection = await call('POST', 'admin/connections', {
      id: 'chat',
      type: 'rest',
      name: 'Chat',
      baseUrl: 'https://chat.example.com/api',
      auth: { type: 'bearer' },
      credential: 'chat-token-0123456789',
      actions: [{
        name: 'post_message', method: 'POST', path: '/messages', body: { text: '{{text}}' }, params: [{ name: 'text', type: 'string', required: true }],
      }],
    });
    assert.equal(connection.status, 201, JSON.stringify(connection.body));
    assert.equal(clients.secretsManager.secrets.get(`/helix-deploy/vega/forms-workflow/connections/${SITE}/chat`), 'chat-token-0123456789');
    assert.ok(clients.dynamodb.item('forms-workflow-connections', `SITE#${SITE}`, 'CONNECTION#chat'));
    assert.equal(JSON.stringify(connection.body).includes('chat-token-0123456789'), false, 'credentials never come back');
  });

  it('activates an automation into DynamoDB and starts test runs in the workflow Lambda', async () => {
    const { call, clients, chat } = setup();
    await call('POST', 'admin/connections', {
      id: 'chat',
      type: 'rest',
      name: 'Chat',
      baseUrl: 'https://chat.example.com/api',
      auth: { type: 'bearer' },
      credential: 'chat-token-0123456789',
      actions: [{
        name: 'post_message', method: 'POST', path: '/messages', body: { text: '{{text}}' }, params: [{ name: 'text', type: 'string', required: true }],
      }],
    });
    const created = await call('POST', 'admin/automations', {
      name: 'Notify', definition: DEFINITION, form: { path: '/forms/contact', title: 'Contact', fields: [{ name: 'name' }] },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const { id } = created.body;
    assert.ok(clients.dynamodb.item('forms-workflow-automations', `AUTOMATION#${id}`, 'META'));

    const test = await call('POST', `admin/automations/${id}/test`, { data: { name: 'Maya' } });
    assert.equal(test.status, 201, JSON.stringify(test.body));
    const [invocation] = clients.lambda.invoked;
    assert.deepEqual([invocation.FunctionName, invocation.InvocationType], ['vega--forms-workflow-service', 'Event']);
    const event = JSON.parse(Buffer.from(invocation.Payload).toString());
    assert.equal(event.headers['x-workflow-test-key'], 'test-key-0123456789');
    const body = JSON.parse(event.body);
    assert.deepEqual([body.submissionId, body.workflow, body.formSourceUrl], [test.body.submissionId, { automationId: id }, `https://${siteHost(SITE)}/forms/contact`]);
    assert.ok(clients.dynamodb.item('forms-workflow-automations', `AUTOMATION#${id}`, 'VERSION#000001'), 'the definition is stored for the workflow Lambda');
    assert.equal(JSON.parse(clients.dynamodb.item('forms-workflow-automations', `AUTOMATION#${id}`, 'ACTIVE').json).active, false);
    const automation = JSON.parse(clients.dynamodb.item('forms-workflow-automations', `AUTOMATION#${id}`, 'META').json);
    assert.equal(automation.secretRef, undefined, 'no webhook secrets with a queue-driven engine');

    // what the workflow Lambda does with that event (here: the runtime directly), then the run in the API
    const stores = createAwsStores(ENV, { clients, site: SITE });
    const runtime = createWorkflowRuntime({
      kv: stores.kv,
      secrets: stores.secrets,
      fetchImpl: async (url, init) => {
        chat.push({ url, authorization: new Headers(init.headers).get('authorization') });
        return Response.json({ ok: true });
      },
    });
    await runtime.submit({
      submissionId: body.submissionId, automationId: id, data: body.data, test: true,
    });
    assert.equal(chat.at(-1).authorization, 'Bearer chat-token-0123456789');
    const run = await call('GET', `admin/runs/${body.submissionId}`);
    assert.deepEqual([run.body.status, run.body.engineRun.status, run.body.engineRun.steps.length], ['COMPLETED', 'succeeded', 3]);

    const activated = await call('POST', `admin/automations/${id}/activate`);
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    assert.equal(JSON.parse(clients.dynamodb.item('forms-workflow-automations', `AUTOMATION#${id}`, 'ACTIVE').json).active, true);
    assert.equal((await call('GET', 'admin/runs')).body.runs[0].id, body.submissionId);
  });

  it('serves the public status of queue submissions by id, and review prefill', async () => {
    const { call, clients } = setup();
    const stores = createAwsStores(ENV, { clients, site: SITE });
    const posted = [];
    const runtime = createWorkflowRuntime({
      kv: stores.kv,
      secrets: stores.secrets,
      fetchImpl: async (url, init) => {
        posted.push(JSON.parse(init.body));
        return Response.json({ ok: true });
      },
    });
    const credential = await stores.secrets.create({
      name: 'Chat', kind: 'token', owner: { type: 'connection', id: 'chat' }, value: 'chat-token-0123456789',
    });
    await stores.kv.put('connection:chat', {
      id: 'chat',
      type: 'rest',
      name: 'Chat',
      baseUrl: 'https://chat.example.com/api',
      auth: { type: 'bearer' },
      defaultHeaders: {},
      timeoutMs: 10000,
      credentialId: credential.id,
      actions: [{
        name: 'post_message', method: 'POST', path: '/messages', query: {}, headers: {}, body: { text: '{{text}}' }, params: [{ name: 'text', type: 'string', required: true }], response: { fields: {} }, successStatus: [],
      }],
    });
    await runtime.definitions.put('auto_r', {
      definition: {
        ...DEFINITION,
        steps: [{
          id: 'review',
          type: 'human_review',
          name: 'Review',
          form: `https://${siteHost(SITE)}/forms/review`,
          prefill: { name: '{{ input.name }}' },
          notify: { connection: 'chat', action: 'post_message', input: { text: '{{ link.url }}' } },
          on: {},
        }],
      },
    });
    await runtime.definitions.setActive('auto_r', true);
    // an SNS FIFO message id: UUID-shaped, version 5
    const id = '02280555-a358-5362-a1cc-66c135e641dd';
    await runtime.submit({ submissionId: id, automationId: 'auto_r', data: { name: 'Maya' } });
    const status = await call('GET', `submissions/${id}/status`, null, { token: null });
    assert.deepEqual([status.status, status.body.status], [200, 'IN_REVIEW']);
    assert.equal((await call('GET', 'submissions/sub_123/status', null, { token: null })).status, 404, 'gateway ids still need their token');
    const token = new URL(posted[0].text).searchParams.get('resume');
    const prefill = await call('GET', `resume/${token}`, null, { token: null });
    assert.deepEqual([prefill.status, prefill.body.data], [200, { name: 'Maya' }]);
  });

  it('answers CORS preflights for the app\'s site header, and refuses unknown sites and paths', async () => {
    const { call } = setup();
    const preflight = await call('OPTIONS', 'admin/session', null, {
      token: null,
      headers: {
        origin: 'https://da.live', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization, x-forms-site',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://da.live');
    assert.match(preflight.headers.get('access-control-allow-headers'), /x-forms-site/);
    // Experience Workspace frames the app from {ref}--{site}--{org}.preview.da.live
    const framed = 'https://agentic-forms--forms-workflow--ravise5.preview.da.live';
    const fromFrame = await call('OPTIONS', 'admin/session', null, {
      token: null, headers: { origin: framed, 'access-control-request-method': 'GET' },
    });
    assert.equal(fromFrame.headers.get('access-control-allow-origin'), framed);
    assert.equal((await call('GET', 'admin/session', null, { headers: { 'x-forms-site': 'acme/insurance' } })).status, 400);
    assert.equal((await call('GET', 'admin/session', null, { headers: { 'x-forms-site': 'not a site' } })).status, 400);
    const { api, log } = setup();
    const outside = await api.handle(new Request('https://abc.lambda-url.ap-south-1.on.aws/other'), { env: ENV, log });
    assert.equal(outside.status, 404);
    const mapped = await api.handle(new Request('https://api.example.com/vega/forms-workflow/v1/admin/session', { headers: { authorization: `Bearer ${IMS_TOKEN}` } }), {
      env: { ...ENV, API_PATH_PREFIX: '/vega/forms-workflow/v1/' }, log,
    });
    assert.equal(mapped.status, 200);
  });

  it('reports a test run it can\'t start', async () => {
    const { call } = setup();
    const env = { ...ENV, WORKFLOW_TEST_KEY: '' };
    await call('POST', 'admin/connections', {
      id: 'chat', type: 'rest', name: 'Chat', baseUrl: 'https://chat.example.com/api', auth: { type: 'none' }, actions: [{ name: 'post_message', method: 'POST', path: '/m' }],
    }, { env });
    const created = await call('POST', 'admin/automations', { name: 'N', definition: DEFINITION, form: { path: '/forms/contact', fields: [{ name: 'name' }] } }, { env });
    const test = await call('POST', `admin/automations/${created.body.id}/test`, { data: {} }, { env });
    assert.equal(test.status, 502);
    assert.match(test.body.error, /WORKFLOW_SERVICE_FUNCTION and WORKFLOW_TEST_KEY/);
  });

  it('locally, starts test runs on the workflow service\'s dev server instead of the Lambda', async () => {
    const posted = [];
    const clients = {
      dynamodb: fakeDynamo(), s3: fakeS3(), secretsManager: fakeSecretsManager(), lambda: fakeLambda(),
    };
    const api = createWorkflowApi({
      clients,
      fetchImpl: async (url, init = {}) => {
        if (String(url).endsWith('/ims/profile/v1')) return Response.json({ email: 'raj@adobe.com', name: 'Raj' });
        posted.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return new Response(null, { status: 202 });
      },
    });
    const env = { ...ENV, WORKFLOW_SERVICE_FUNCTION: '', WORKFLOW_SERVICE_URL: 'http://localhost:3101/' };
    const log = { info: sinon.stub(), error: sinon.stub() };
    const call = async (method, path, body) => {
      const response = await api.handle(new Request(`${BASE}/${path}`, {
        method, headers: { 'x-forms-site': SITE, authorization: `Bearer ${IMS_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      }), { env, log });
      return { status: response.status, body: await response.json() };
    };
    await call('POST', 'admin/connections', {
      id: 'chat', type: 'rest', name: 'Chat', baseUrl: 'https://chat.example.com/api', auth: { type: 'none' }, actions: [{ name: 'post_message', method: 'POST', path: '/m' }],
    });
    const created = await call('POST', 'admin/automations', { name: 'N', definition: DEFINITION, form: { path: '/forms/contact', fields: [{ name: 'name' }] } });
    const test = await call('POST', `admin/automations/${created.body.id}/test`, { data: { name: 'Maya' } });
    assert.equal(test.status, 201, JSON.stringify(test.body));
    assert.equal(clients.lambda.invoked.length, 0);
    const [request] = posted;
    assert.deepEqual([request.url, request.headers['x-workflow-test-key'], request.body.workflow], ['http://localhost:3101/', 'test-key-0123456789', { automationId: created.body.id }]);
  });

  it('builds the test-run event the workflow Lambda\'s adapter reads as a POST', () => {
    const event = testRunEvent({
      submissionId: 's', automationId: 'a', formPath: '/forms/x', data: { n: 1 },
    }, { site: SITE, testKey: 'k' });
    assert.deepEqual([event.requestContext.http.method, event.rawPath, JSON.parse(event.body).formSourceUrl], ['POST', '/', 'https://main--forms-workflow--ravise5.aem.page/forms/x']);
    assert.deepEqual(JSON.parse(testRunEvent({ submissionId: 's', automationId: 'a' }, { site: SITE, testKey: 'k' }).body).attachments, []);
  });
});

describe('forms-workflow-api: entry points', () => {
  it('helix-universal: answers with an @adobe/fetch response, and 500 on errors', async () => {
    const converted = await toHelixResponse(new Response('{"a":1}', { status: 201, headers: { 'content-type': 'application/json', 'x-a': 'b' } }));
    assert.deepEqual([converted.status, converted.headers.get('x-a'), await converted.text()], [201, 'b', '{"a":1}']);
    const log = { info: sinon.stub(), error: sinon.stub(), warn: sinon.stub() };
    const unknown = await main(new HelixRequest('https://x/adobe/forms/af/admin/session', { headers: { 'x-forms-site': 'nope' } }), {
      env: { WORKFLOW_SITE: SITE }, log, pathInfo: { suffix: '' }, func: {},
    });
    assert.equal(unknown.status, 400);
    const failing = await main(new HelixRequest('https://x/adobe/forms/af/admin/session'), {
      env: { WORKFLOW_SITE: SITE }, log, pathInfo: { suffix: '' }, func: {},
    });
    assert.equal(failing.status, 500, 'no signing secret: the gateway can\'t start');
    assert.ok(log.error.called);
  });

  it('streaming: converts Function URL events and streams the answer as it comes', async () => {
    const request = toRequest({
      rawPath: '/adobe/forms/af/admin/automations/generate',
      rawQueryString: 'a=1',
      headers: { accept: 'application/x-ndjson' },
      cookies: ['c=1'],
      body: Buffer.from('{"prompt":"x"}').toString('base64'),
      isBase64Encoded: true,
      requestContext: { domainName: 'abc.lambda-url.ap-south-1.on.aws', http: { method: 'POST' } },
    });
    assert.deepEqual([request.url, request.headers.get('cookie'), await request.text()], ['https://abc.lambda-url.ap-south-1.on.aws/adobe/forms/af/admin/automations/generate?a=1', 'c=1', '{"prompt":"x"}']);
    const written = [];
    let meta;
    const awslambda = {
      HttpResponseStream: {
        from: (stream, m) => {
          meta = m;
          return { write: (chunk) => written.push(Buffer.from(chunk).toString()), end: () => written.push('<end>') };
        },
      },
    };
    const api = {
      handle: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"phase":{"id":"form"}}\n'));
          controller.enqueue(new TextEncoder().encode('{"result":{}}\n'));
          controller.close();
        },
      }), { headers: { 'content-type': 'application/x-ndjson' } }),
    };
    const log = { error: sinon.stub() };
    await createStreamingHandler({
      awslambda, api, loadEnv: async (env) => env, log,
    })({
      rawPath: '/', requestContext: { domainName: 'd', http: { method: 'GET' } },
    }, {});
    assert.deepEqual([meta.statusCode, meta.headers['content-type']], [200, 'application/x-ndjson']);
    assert.deepEqual(written, ['{"phase":{"id":"form"}}\n', '{"result":{}}\n', '<end>']);
    written.length = 0;
    await createStreamingHandler({
      awslambda, api: { handle: async () => { throw new Error('x'); } }, loadEnv: async (env) => env, log,
    })({ rawPath: '/', requestContext: { domainName: 'd', http: { method: 'GET' } } }, {});
    assert.deepEqual([meta.statusCode, written.at(-1)], [500, '<end>']);
  });

  it('streaming: reads its settings from Secrets Manager once, and retries after a failure', async () => {
    const client = fakeSecretsManager({ '/helix-deploy/vega/forms-workflow-api': '{"GATEWAY_SIGNING_SECRET":"s"}' });
    const load = secretEnv(client, '/helix-deploy/vega/forms-workflow-api');
    assert.deepEqual(await load({ A: '1' }), { A: '1', GATEWAY_SIGNING_SECRET: 's' });
    await load({});
    assert.equal(client.calls.length, 1);
    const missing = secretEnv(client, '/nope');
    await assert.rejects(missing({}), /not found/);
    client.secrets.set('/nope', '{}');
    assert.deepEqual(await missing({}), {});
  });
});
