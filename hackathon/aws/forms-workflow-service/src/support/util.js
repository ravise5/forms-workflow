/*
 * Copyright 2023 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { randomUUID } from 'node:crypto';

export function getResponseObject() {
  return {
    totalMessages: 0,
    successResults: 0,
    failedResults: 0,
    validationFailedResults: 0,
    validationErrors: [],
  };
}

/**
 * Adapts a record of the Lambda SQS event (event source mapping) to the message shape
 * SQSConsumer.receive() returns. Lambda deletes the records that aren't reported as failures,
 * so complete() and abandon() do nothing.
 * @param {Object} record - {messageId, body (the SNS envelope, as a string), ...}
 */
export function adaptSqsRecord(record) {
  let body;
  try {
    body = JSON.parse(record.body);
  } catch (e) {
    body = {};
  }
  return {
    messageId: record.messageId,
    body,
    url: body?.MessageAttributes?.url?.Value,
    complete: async () => {},
    abandon: async () => {},
  };
}

/**
 * Adapts a single POST to the message shape of the queue.
 * @param {Object} body - {formSourceUrl, data, attachments?, submissionId?}
 * @param {Object} [options]
 * @param {boolean} [options.trusted] - A test run (x-workflow-test-key): its attachment references
 *   and submission id are used; anyone else's are ignored (a new id, no attachments)
 */
export function adaptToSQSMessage(body, { trusted = false } = {}) {
  const { formSourceUrl, data } = body;

  // Extract hostname and construct cacheKey
  const sourceUrl = new URL(formSourceUrl);
  const { hostname, pathname } = sourceUrl;
  const cacheKey = hostname + pathname;

  // Construct SQS-compatible message object
  const message = {
    body: {
      Message: JSON.stringify({
        payload: {
          hostname,
          data,
          ...(trusted && Array.isArray(body.attachments) && { attachments: body.attachments }),
          timestamp: Date.now(),
        },
        cacheKey,
      }),
      // the submission id: given by a test run (the workflow API's), else a new one
      MessageId: trusted && typeof body.submissionId === 'string' && body.submissionId ? body.submissionId : randomUUID(),
      MessageAttributes: {
        url: {
          Type: 'String',
          Value: formSourceUrl,
        },
      },
    },
    complete: () => {}, // No-op function since this isn't from SQS
  };
  return message;
}
