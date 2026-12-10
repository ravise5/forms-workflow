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

/** An SNS notification, as SQS delivers it (raw message delivery off), like the collector publishes. */
export function snsMessage({
  id = 'sns-1', hostname = 'main--forms-workflow--ravise5.aem.page', path = '/forms/claim', data = {}, payload = {},
} = {}) {
  return {
    Type: 'Notification',
    MessageId: id,
    TopicArn: 'arn:aws:sns:ap-south-1:000000000000:form-submission.fifo',
    Message: JSON.stringify({ payload: { hostname, data, ...payload }, cacheKey: `${hostname}${path}` }),
    MessageAttributes: {
      'submit-route': { Type: 'String.Array', Value: '["workflow"]' },
      url: { Type: 'String', Value: `https://${hostname}${path}` },
    },
  };
}

/** A record of the Lambda SQS event (event source mapping). */
export function sqsRecord(options = {}) {
  return {
    messageId: `sqs-${options.id || 'sns-1'}`,
    receiptHandle: 'handle',
    body: JSON.stringify(snsMessage(options)),
    attributes: { MessageGroupId: 'g', ApproximateReceiveCount: '1' },
    eventSource: 'aws:sqs',
  };
}
