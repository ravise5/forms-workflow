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
 * The local end-to-end check against the Forms dev account (hackathon/README.md, "Local
 * end-to-end with Verdaccio"): the patched collector and this consumer run locally, SNS, SQS,
 * DynamoDB, S3 and Secrets Manager are the real dev resources (AWS credentials from the default
 * chain, e.g. KLAM in ~/.aws/credentials). Never prints credentials or account ids.
 *
 *   node scripts/local-e2e.mjs inbox               the review inbox (stands in for Slack), :3102
 *   node scripts/local-e2e.mjs seed                the automation and its review-inbox connection
 *   node scripts/local-e2e.mjs claim               Maya's claim, with a photo, to the collector
 *   node scripts/local-e2e.mjs poll                one polling run of the consumer
 *   node scripts/local-e2e.mjs status <id>         a submission's status and its run's steps
 *   node scripts/local-e2e.mjs review [decision]   Ana's review, with the link from the inbox
 *   node scripts/local-e2e.mjs cleanup <id...>     deletes what the check created
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createWorkflowRuntime } from '@forms-workflow/runtime';
import { readAction, readRestConfig } from '@forms-workflow/runtime/src/rest.js';
import { createAwsClients, createAwsStores } from '@forms-workflow/runtime/aws';
import { deleteFromDynamoDB } from '@aemformssubmission/aem-forms-submissionconfig-reader';

const env = {
  AWS_REGION: 'ap-south-1',
  FORMS_SOURCE_LOCATION_CACHE: 'forms-source-location-cache',
  ...process.env,
};
const SITE = env.WORKFLOW_SITE || 'ravise5/forms-workflow';
const HOST = env.FORM_HOST || 'agentic-forms--forms-workflow--ravise5.aem.page';
const COLLECTOR = (env.COLLECTOR_URL || 'http://localhost:3100').replace(/\/$/, '');
const CONSUMER = (env.CONSUMER_URL || 'http://localhost:3101').replace(/\/$/, '');
const INBOX_PORT = Number(env.INBOX_PORT || 3102);
const INBOX = `http://127.0.0.1:${INBOX_PORT}`;
const AUTOMATION_ID = 'auto_claims_fnol';
const CONNECTION_ID = 'review-inbox';
const FORMS = ['/forms/claim', '/forms/review'];
const definition = JSON.parse(readFileSync(new URL('./e2e/claims-e2e.json', import.meta.url), 'utf8'));

const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);

function stores() {
  const clients = createAwsClients(env);
  return { clients, ...createAwsStores(env, { clients, site: SITE }) };
}

function runtimeOf({ kv, secrets }) {
  return createWorkflowRuntime({ kv, secrets });
}

/** The review inbox: a stand-in for the Slack channel the review link is posted to. */
function inbox() {
  const messages = [];
  createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/messages') {
        const { text } = JSON.parse(body || '{}');
        messages.unshift({ text, at: new Date().toISOString() });
        print(`[inbox] ${text}`);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      } else if (req.method === 'GET' && req.url === '/messages') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(messages));
      } else {
        res.writeHead(404).end();
      }
    });
  }).listen(INBOX_PORT, '127.0.0.1', () => print(`review inbox on ${INBOX}/messages`));
}

async function seed() {
  const { kv, secrets } = stores();
  const runtime = runtimeOf({ kv, secrets });
  const existing = await runtime.definitions.get(AUTOMATION_ID);
  if (existing && existing.name !== definition.name) {
    throw new Error(`${AUTOMATION_ID} exists and isn't this check's ("${existing.name}"): not replaced`);
  }
  // no credential: nothing is created in Secrets Manager
  await kv.put(`connection:${CONNECTION_ID}`, {
    id: CONNECTION_ID,
    type: 'rest',
    name: 'Review inbox (local e2e)',
    ...readRestConfig({ baseUrl: INBOX, auth: { type: 'none' } }),
    actions: [readAction({
      name: 'post_message', method: 'POST', path: '/messages', body: { text: '{{text}}' }, params: [{ name: 'text', type: 'string', required: true }],
    })],
  });
  const record = await runtime.definitions.put(AUTOMATION_ID, { definition });
  await runtime.definitions.setActive(AUTOMATION_ID, true);
  print(`seeded ${SITE}: automation ${AUTOMATION_ID} (version ${record.version}, active) and connection ${CONNECTION_ID} → ${INBOX}`);
}

async function claim() {
  const form = new FormData();
  form.append('data', JSON.stringify({
    fullName: 'Maya Lopez',
    email: 'maya@example.com',
    policyNumber: 'P-88231',
    incidentDate: new Date().toISOString().slice(0, 10),
    description: 'Rear-ended at a stop light. The rear bumper is cracked and the left tail light is broken.',
  }));
  const photo = readFileSync(new URL('../../../demo/photos/bumper-1.svg', import.meta.url));
  form.append('photos', new Blob([photo], { type: 'image/svg+xml' }), 'bumper-1.svg');
  // as Fastly forwards /adobe/forms/af/submit/{base64 path}: the decoded path and the form's host
  const response = await fetch(`${COLLECTOR}${FORMS[0]}`, { method: 'POST', headers: { 'x-adobe-form-hostname': HOST }, body: form });
  print({ status: response.status, submissionId: response.headers.get('x-message-id'), error: response.headers.get('x-error') });
}

async function poll() {
  const response = await fetch(CONSUMER, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"source":"aws.events"}' });
  const text = await response.text();
  print({ status: response.status, result: text ? JSON.parse(text) : null });
}

async function status(id) {
  const { kv, secrets } = stores();
  const runtime = runtimeOf({ kv, secrets });
  const submission = await runtime.getStatus(id);
  // the run a submission started or continued (a review's is its original submission's)
  const { executionRef } = (await kv.get(`submission:${id}`)) || {};
  const run = executionRef ? await runtime.getRun(executionRef) : null;
  print({
    status: submission?.status,
    publicMessage: submission?.publicMessage,
    history: submission?.history?.map((h) => h.status),
    run: run && {
      id: run.id, number: run.number, status: run.status, steps: run.steps.map((s) => `${s.stepId}:${s.status}${s.source?.label ? ` (${s.source.label})` : ''}`),
    },
  });
}

async function review(decision = 'approve') {
  const messages = await (await fetch(`${INBOX}/messages`)).json();
  const token = /[?&]resume=([\w-]+)/.exec(messages[0]?.text || '')?.[1];
  if (!token) throw new Error('No review link in the inbox yet');
  const response = await fetch(`${COLLECTOR}${FORMS[1]}`, {
    method: 'POST',
    headers: { 'x-adobe-form-hostname': HOST, 'content-type': 'application/json' },
    body: JSON.stringify({
      data: {
        resumeToken: token, decision, approvedAmount: 1400, adjusterNotes: 'Photos match the description.',
      },
    }),
  });
  print({ status: response.status, submissionId: response.headers.get('x-message-id'), error: response.headers.get('x-error') });
}

/** Deletes the check's items: its submissions, runs, links, files, the seeded records, the cache entries. */
async function cleanup(ids) {
  const { clients, kv, secrets } = stores();
  const runtime = runtimeOf({ kv, secrets });
  const require = createRequire(import.meta.resolve('@forms-workflow/runtime/aws'));
  const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
  const { DeleteCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');
  const runsTable = env.WORKFLOW_RUNS_TABLE || 'forms-workflow-runs';
  const deleted = [];
  const runIds = new Set();
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    const submission = await kv.get(`submission:${id}`);
    if (submission?.executionRef) runIds.add(submission.executionRef);
    for (const file of submission?.attachments || []) {
      if (file.s3Key?.startsWith(`uploads/${HOST}/`) && env.ATTACHMENTS_BUCKET) {
        // eslint-disable-next-line no-await-in-loop
        await clients.s3.send(new DeleteObjectCommand({ Bucket: env.ATTACHMENTS_BUCKET, Key: file.s3Key }));
        deleted.push('s3 object');
      }
    }
    for (const key of [`submission:${id}`, `exec:${id}`, `run:${id}`]) {
      // eslint-disable-next-line no-await-in-loop
      if (await kv.delete(key)) deleted.push(key.split(':')[0]);
    }
  }
  // review links are keyed by their token's hash, which the record doesn't hold: found by scan
  const { Items = [] } = await clients.dynamodb.send(new ScanCommand({
    TableName: runsTable, FilterExpression: 'begins_with(pk, :p)', ExpressionAttributeValues: { ':p': 'RESUME#' },
  }));
  for (const item of Items) {
    const link = typeof item.json === 'string' ? JSON.parse(item.json) : item.json;
    if (runIds.has(link?.runId)) {
      // eslint-disable-next-line no-await-in-loop
      await clients.dynamodb.send(new DeleteCommand({ TableName: runsTable, Key: { pk: item.pk, sk: item.sk } }));
      deleted.push('resume');
    }
  }
  if ((await kv.list('run:')).length === 0 && await kv.delete('counter:runs')) deleted.push('counter');
  const workflow = await runtime.definitions.get(AUTOMATION_ID);
  if (workflow?.name === definition.name) {
    for (let v = 1; v <= workflow.version; v += 1) {
      // eslint-disable-next-line no-await-in-loop
      if (await kv.delete(`workflow-version:${AUTOMATION_ID}/${v}`)) deleted.push('workflow-version');
    }
    if (await kv.delete(`workflow:${AUTOMATION_ID}`)) deleted.push('workflow');
  }
  if (await kv.delete(`connection:${CONNECTION_ID}`)) deleted.push('connection');
  for (const path of FORMS) {
    // eslint-disable-next-line no-await-in-loop
    await deleteFromDynamoDB(env.FORMS_SOURCE_LOCATION_CACHE, `${HOST}${path}`);
    deleted.push('fss cache entry');
  }
  const counts = deleted.reduce((all, name) => ({ ...all, [name]: (all[name] || 0) + 1 }), {});
  print({ deleted: counts });
}

const [command, ...args] = process.argv.slice(2);
const commands = {
  inbox, seed, claim, poll, status: () => status(args[0]), review: () => review(args[0]), cleanup: () => cleanup(args),
};
if (!commands[command]) {
  print('usage: node scripts/local-e2e.mjs inbox|seed|claim|poll|status <id>|review [decision]|cleanup <id...>');
  process.exit(1);
}
Promise.resolve(commands[command]()).catch((e) => {
  print(`error: ${e.message}`);
  process.exit(1);
});
