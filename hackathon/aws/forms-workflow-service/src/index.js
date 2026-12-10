/*
 * Copyright 2019 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import wrap from '@adobe/helix-shared-wrap';
import { logger } from '@adobe/helix-universal-logger';
import { helixStatus as status } from '@adobe/helix-status';
import secrets from '@adobe/helix-shared-secrets';
import { Response } from '@adobe/fetch';
import { ServiceInstanceManager } from '@aemformssubmission/aem-forms-submissionconfig-reader';
import Handler from './Handler.js';
import bodyData from './support/body-data-wrapper.js';
import { WorkflowSubmitProcessor } from './processor/workflow-submit-processor.js';

const PROCESSOR = new WorkflowSubmitProcessor();

/**
 * The SQS event source mapping (decision D3): `context.records` holds the queue's messages. The
 * JSON answer goes back to Lambda as is: the records to retry.
 * @param {import('@adobe/helix-universal').UniversalContext} context
 */
async function handleRecords(context) {
  const { log, records } = context;
  context.attributes = {};
  context.serviceInstanceManager = new ServiceInstanceManager();
  let result;
  try {
    const handler = await new Handler(PROCESSOR).init(context);
    result = await handler.processRecords(context, records);
  } catch (e) {
    // e.g. the runtime couldn't start: retry every record
    log.error(`An error occurred while processing queue records: ${e.message}`);
    result = { batchItemFailures: records.map((r) => ({ itemIdentifier: r.messageId })) };
  }
  return new Response(JSON.stringify({ batchItemFailures: result.batchItemFailures }), {
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Core request handler.
 * @param {Request} request
 * @param {import('@adobe/helix-universal').UniversalContext} context
 */
async function handle(request, context) {
  const { log } = context;
  const { data: body = {} } = context;
  context.attributes = {};
  context.serviceInstanceManager = new ServiceInstanceManager();

  try {
    const handler = await new Handler(PROCESSOR).init(context);

    if (Object.keys(body).length !== 0 && body.source !== 'aws.events') {
      context.testKey = request.headers.get('x-workflow-test-key');
      return await handler.processSinglePost(context, body);
    }

    return await handler.processQueueMessages(context);
  } catch (e) {
    log.error(`An error occurred while processing form submission: ${e}`, e);
    return new Response('', {
      status: 500,
      headers: {
        'x-error': 'error processing form posts.',
      },
    });
  }
}

/**
 * Entry point — routes requests to the handler or returns 400.
 * @param {Request} request
 * @param {import('@adobe/helix-universal').UniversalContext} context
 * @returns {Response}
 */
async function run(request, context) {
  if (Array.isArray(context.records) && context.records.length) {
    return handleRecords(context);
  }
  const { suffix: path } = context.pathInfo;
  const { source } = context.data;
  const method = context.methodOverride ?? request.method.toLowerCase();

  if ((method === 'post' && (path === '' || path === '/')) || source === 'aws.events') {
    return handle(request, context);
  }

  return new Response('Bad Request', { status: 400 });
}

/**
 * For queue records, any answer but the batchItemFailures JSON (e.g. the secrets wrapper's 502
 * when Secrets Manager is unreachable) fails the invocation: Lambda then retries the whole batch.
 * Returned as is, such an answer could count as a successful batch and the messages be deleted.
 */
export function queueSafe(func) {
  return async (request, context) => {
    const response = await func(request, context);
    const records = Array.isArray(context.records) && context.records.length;
    if (records && response.headers.get('content-type') !== 'application/json') {
      throw new Error(`queue records not processed: HTTP ${response.status} ${response.headers.get('x-error') || ''}`.trim());
    }
    return response;
  };
}

// secrets (innermost, like the collector): /helix-deploy/vega/forms-workflow-service into
// context.env, i.e. LLM_API, LLM_BASE_URL, LLM_MODEL, LLM_API_KEY. The status check doesn't read it.
export const main = wrap(run)
  .with(secrets)
  .with(status)
  .with(logger)
  .with(bodyData)
  .with(queueSafe);
