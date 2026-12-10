/*
 * Copyright 2020 Adobe. All rights reserved.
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
 * Changes from the consumer template (forms-workflow-service):
 *  - processRecords(): the SQS event source mapping path (decision D3). Lambda gets the queue's
 *    messages in `context.records`; the answer lists the ones to retry (batchItemFailures).
 *  - A processor can return REJECTED_STATUS: the message is dropped and counted as a validation
 *    failure, never retried (e.g. an unknown automation, a used review link).
 *  - The form definition is fetched only for processors that use it (usesFormDefinition).
 *  - processSinglePost() takes `workflow: {automationId}` for test runs, with the
 *    x-workflow-test-key header (WORKFLOW_TEST_KEY): the form doesn't have to be bound yet.
 *  - The shared library's AWS calls can be injected, for tests without AWS.
 *  - Messages that fail for a transient reason before processing stay on the queue (the template
 *    deletes them with the misconfigured ones).
 *  - A single POST's attachments and submissionId are only used for test runs (x-workflow-test-key).
 */
import { timingSafeEqual } from 'node:crypto';
import { Response } from '@adobe/fetch';
import {
  getSubmitConfiguration,
  ProcessingConfig,
  SQSConsumer,
  getFromDynamoDB,
  getFormDefinition,
  MisconfigurationError,
} from '@aemformssubmission/aem-forms-submissionconfig-reader';
import processQueue from '@adobe/helix-shared-process-queue';
import { getResponseObject, adaptToSQSMessage, adaptSqsRecord } from './support/util.js';
import RequestValidator from './validators/RequestValidator.js';

/**
 * @typedef {import("./types").Context} Context
 * @typedef {import("./types").SourceLocation} SourceLocation
 * @typedef {import('./processor/SubmissionProcessor.js').SubmissionProcessor} SubmissionProcessor
 */

export default class Handler {
  static VALIDATION_ERRORS = RequestValidator.VALIDATION_ERRORS;

  /** The shared library's functions that call AWS; tests replace them. */
  static dependencies = {
    SQSConsumer, getSubmitConfiguration, getFromDynamoDB, getFormDefinition,
  };

  /**
   * @param {SubmissionProcessor} processor - The submission processor instance to use.
   * @param {Object} [deps] - The shared library's functions that call AWS (tests replace them)
   */
  constructor(processor, deps = {}) {
    this.processor = processor;
    this.deps = { ...Handler.dependencies, ...deps };
  }

  /**
   * @param {Context} context
   */
  async init(context) {
    const { log, env } = context;
    const queueName = env.SQS_QUEUE_NAME;
    this.sqsReceiver = new this.deps.SQSConsumer({
      queue: queueName,
      log,
    });
    this.numMessages = process.env.SQS_MESSAGE_COUNT_PER_INVOCATION || 1000;
    this.log = log;
    await this.processor.init(context);
    log.info(`forms handler initialized. operating on queue ${queueName}`);
    return this;
  }

  /**
   * Processes SQS messages by delegating to the configured processor.
   *
   * @param {Context} context
   * @param {Object[]} messages
   * @returns {Promise<Object>} Response summary object.
   */
  async processMessages(context, messages) {
    const responseObject = getResponseObject();
    responseObject.totalMessages = messages.length;
    const { log } = this;
    const processorObjects = [];
    const submissionConfigCache = {};
    const formDefinitionsCache = {};
    let results = [];
    const ignoredMessages = [];

    for (const msg of messages) {
      try {
        RequestValidator.validateMessage(msg);
        const messageBody = JSON.parse(msg.body.Message);
        const { hostname, data, submitMetadata = {} } = messageBody.payload;
        const { visitorContext = {} } = submitMetadata;
        const formSourceUrl = msg.body?.MessageAttributes?.url?.Value;
        const sourceUrl = new URL(formSourceUrl);
        const formPath = sourceUrl.pathname;
        log.info(`message received for hostname [${hostname}] form path [${formPath}]`);

        // test runs name their configuration (processSinglePost); never set on queue messages
        const submissionConfigs = msg.configs ?? submissionConfigCache[formSourceUrl]
          // eslint-disable-next-line no-await-in-loop
          ?? await this.getSubmissionConfig(context, messageBody, formSourceUrl);
        if (!msg.configs) submissionConfigCache[formSourceUrl] = submissionConfigs;

        let formDefinition = null;
        if (this.processor.usesFormDefinition !== false) {
          formDefinition = formDefinitionsCache[formSourceUrl]
            // eslint-disable-next-line no-await-in-loop
            ?? await this.deps.getFormDefinition(this.log, hostname, formPath);
          formDefinitionsCache[formSourceUrl] = formDefinition;
        }

        for (const submissionConfig of submissionConfigs) {
          processorObjects.push({
            submissionConfig,
            data,
            visitorContext,
            formDefinition,
            formSourceUrl,
            hostname,
            message: msg,
          });
        }
      } catch (e) {
        if (e instanceof MisconfigurationError) {
          responseObject.validationFailedResults += 1;
          responseObject.validationErrors.push(e.message);
          ignoredMessages.push(msg);
        } else {
          // transient (e.g. DynamoDB or the form's config unreachable): left on the queue, retried
          // after the visibility timeout (the template deletes these too)
          this.log.error(`message ${msg.messageId || msg.body?.MessageId || ''} not processed, to retry: ${e.message}`);
          responseObject.failedResults += 1;
        }
      }
    }

    await this.sqsReceiver.finalizeMessages(ignoredMessages, 'ignored');

    const { SUCCESS_STATUS, FAILED_STATUS, REJECTED_STATUS } = this.processor.constructor;

    results = await processQueue(
      processorObjects,
      async (processorObject) => {
        const result = await this.processor.process(processorObject);
        if (result.status === SUCCESS_STATUS || (REJECTED_STATUS && result.status === REJECTED_STATUS)) {
          processorObject.message.complete();
        } else {
          this.log.error(`Submission processing failed for hostname [${processorObject.hostname}] and formUrl [${processorObject.formSourceUrl}]`);
        }
        return result;
      },
    );

    for (const result of results) {
      if (result.status === SUCCESS_STATUS) {
        responseObject.successResults += 1;
      } else if (REJECTED_STATUS && result.status === REJECTED_STATUS) {
        responseObject.validationFailedResults += 1;
        responseObject.validationErrors.push(result.message);
      } else if (result.status === FAILED_STATUS) {
        responseObject.failedResults += 1;
      }
    }
    return responseObject;
  }

  /**
   * Fetches processor configs from DynamoDB cache or form source.
   *
   * @param {Context} context
   * @param {Object} messageBody
   * @param {string} formSourceUrl
   * @returns {Promise<Array<Object>>} Array of processor config objects.
   */
  // eslint-disable-next-line class-methods-use-this
  async getSubmissionConfig(context, messageBody, formSourceUrl) {
    const { hostname } = messageBody.payload;
    const { cacheKey } = messageBody;
    const tableName = context.env?.FORMS_SOURCE_LOCATION_CACHE || 'forms-source-location-cache';
    try {
      const item = await this.deps.getFromDynamoDB(tableName, cacheKey);
      if (item != null) {
        this.log.info(`Item found in dynamo cache with cacheKey ${cacheKey}`);
        return this.processor.getConfigs(item);
      }

      this.log.info(`No item found in dynamo cache for ${cacheKey}`);
      const submitConf = await this.deps.getSubmitConfiguration(
        context.log,
        hostname,
        new URL(formSourceUrl).pathname,
        context.env,
        this.getProcessingConfig(context, hostname),
      );
      return this.processor.getConfigs(submitConf);
    } catch (e) {
      const { hostname: h, pathname } = new URL(formSourceUrl);
      this.log.error(`Failed to get processor configurations for hostname [${h}] form path [${pathname}]: ${e.message}`);
      throw new Error(`Failed to get processor configurations for hostname [${h}] form path [${pathname}]: ${e.message}`);
    }
  }

  /**
   * Polls SQS queue and processes available messages.
   *
   * @param {Context} context
   * @returns {Promise<Response>}
   */
  async processQueueMessages(context) {
    const { log } = this;
    const timeStart = Date.now();
    const messagesInReceiver = await this.sqsReceiver.receive(this.numMessages);
    if (messagesInReceiver.length === 0) {
      log.info('queue is empty.');
      return new Response('', { status: 204 });
    }
    const timeReceived = Date.now();
    const results = await this.processMessages(context, messagesInReceiver);
    const timeProcessed = Date.now();
    log.info(`Processed ${messagesInReceiver.length} message(s). sqs consume=${timeReceived - timeStart}ms, process=${timeProcessed - timeReceived}ms, total=${timeProcessed - timeStart}ms`);
    return new Response(results);
  }

  /**
   * Handles a single synchronous HTTP POST submission.
   *
   * @param {Context} context
   * @param {Object} body
   * @returns {Promise<Response>}
   */
  async processSinglePost(context, body) {
    let responseBody = getResponseObject();
    let responseCode = 202;
    try {
      RequestValidator.validatePostBody(body);
      const trusted = this.isTestRun(context);
      const message = adaptToSQSMessage(body, { trusted });
      if (body.workflow) {
        // a test run of an automation that may not be bound to the form yet
        if (!trusted) throw new MisconfigurationError('workflow test runs need the x-workflow-test-key header');
        message.configs = [{ ...body.workflow, test: true }];
      }
      responseBody = await this.processMessages(context, [message]);
      if (responseBody.failedResults > 0) {
        responseCode = 500;
      } else if (responseBody.validationFailedResults > 0) {
        responseCode = 400;
      }
    } catch (e) {
      responseBody.totalMessages = 1;
      if (e instanceof MisconfigurationError) {
        responseBody.validationFailedResults = 1;
        responseBody.validationErrors.push(e.message);
        responseCode = 400;
      } else {
        responseBody.failedResults = 1;
        responseCode = e.statusCode || e.errorCode || 500;
      }
    }
    return new Response(JSON.stringify(responseBody), {
      status: responseCode,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * The SQS event source mapping path: processes the Lambda event's records in order and returns
   * the ones to retry, as `batchItemFailures` (the mapping has ReportBatchItemFailures). For a
   * FIFO queue, processing stops at the first failure and every record after it is retried too.
   * Validation failures and rejections aren't retried: Lambda deletes them with the successes.
   *
   * @param {Context} context
   * @param {Object[]} records - context.records: the event's SQS records
   * @returns {Promise<{batchItemFailures: Array<{itemIdentifier: string}>, summary: Object}>}
   */
  async processRecords(context, records) {
    const summary = getResponseObject();
    summary.totalMessages = records.length;
    const batchItemFailures = [];
    for (let i = 0; i < records.length; i += 1) {
      let result;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = await this.processMessages(context, [adaptSqsRecord(records[i])]);
      } catch (e) {
        this.log.error(`record ${records[i].messageId} failed: ${e.message}`);
        result = { ...getResponseObject(), failedResults: 1 };
      }
      summary.successResults += result.successResults;
      summary.validationFailedResults += result.validationFailedResults;
      summary.validationErrors.push(...result.validationErrors);
      if (result.failedResults > 0) {
        summary.failedResults += records.length - i;
        batchItemFailures.push(...records.slice(i).map((r) => ({ itemIdentifier: r.messageId })));
        break;
      }
    }
    this.log.info(`processed ${records.length} record(s): ${summary.successResults} ok, ${summary.validationFailedResults} dropped, ${batchItemFailures.length} to retry`);
    return { batchItemFailures, summary };
  }

  /** Whether a single POST may run a test: the x-workflow-test-key header matches WORKFLOW_TEST_KEY. */
  // eslint-disable-next-line class-methods-use-this
  isTestRun(context) {
    const expected = Buffer.from(context.env?.WORKFLOW_TEST_KEY || '');
    // set by index.js from the request's x-workflow-test-key header
    const given = Buffer.from(context.testKey || '');
    return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
  }

  /**
   * Builds a ProcessingConfig for the configured processor's submission type.
   *
   * @param {Object} context
   * @param {string} hostname
   * @returns {ProcessingConfig}
   */
  getProcessingConfig(context, hostname) {
    return new ProcessingConfig(
      false,
      this.processor.getSubmissionType(),
      this.getProcessingContext(context, hostname),
    );
  }

  /**
   * Builds the processing context object required by ProcessingConfig.
   *
   * @param {Object} context
   * @param {string} hostname
   * @returns {Object}
   */
  // eslint-disable-next-line class-methods-use-this
  getProcessingContext(context, hostname) {
    return {
      HELIX_PACKAGE_NAME: context.func.package,
      DOMAIN: hostname,
      SERVICE_MANAGER: context.serviceInstanceManager,
    };
  }
}
