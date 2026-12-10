/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/**
 * Abstract base class for form submission processors.
 *
 * To create a new consumer service, extend this class and implement all
 * abstract methods. Then wire your subclass into src/index.js.
 *
 * @abstract
 * @example
 * // src/processor/my-processor.js
 * import { SubmissionProcessor } from './index.js';
 *
 * export class MyProcessor extends SubmissionProcessor {
 *   static SUCCESS_STATUS = 'my_action_done';
 *   static FAILED_STATUS  = 'my_action_failed';
 *
 *   getSubmissionType() { return 'my-submission-type'; }
 *
 *   async init(context) {
 *     this.client = new MyClient(context.env.MY_API_KEY);
 *   }
 *
 *   getConfigs(submitConfig) {
 *     return submitConfig.config['my-submission-type'] ?? [];
 *   }
 *
 *   async process({ config, data, hostname, formSourceUrl }) {
 *     await this.client.send({ ...config, data });
 *     return { status: MyProcessor.SUCCESS_STATUS, message: 'Delivered.' };
 *   }
 * }
 */
export class SubmissionProcessor {
  /**
   * Status string returned when a submission is processed successfully.
   *
   * TODO: Override with a meaningful constant for your domain,
   *       e.g. 'webhook_delivered', 'crm_record_created', 'ticket_opened'.
   * @type {string}
   */
  static SUCCESS_STATUS = 'submission_processed';

  /**
   * Status string returned when a submission cannot be processed.
   *
   * TODO: Override with a meaningful constant for your domain,
   *       e.g. 'webhook_failed', 'crm_error', 'ticket_failed'.
   * @type {string}
   */
  static FAILED_STATUS = 'submission_failed';

  /**
   * Initialize any external clients, secrets, or connections needed by this processor.
   * Called once during handler startup, before any messages are processed.
   *
   * TODO: Set up your service client(s) here.
   *
   * @param {import('@adobe/helix-universal').UniversalContext} context
   * @returns {Promise<void>}
   * @example
   * async init(context) {
   *   const apiKey = context.env.MY_SERVICE_API_KEY;
   *   this.client = new MyServiceClient(apiKey);
   * }
   */
  // eslint-disable-next-line no-unused-vars, class-methods-use-this
  async init(context) {
    // TODO: Initialize your external service clients here.
  }

  /**
   * Returns the submission type key for this processor.
   *
   * This string must match the key in the form's submit configuration that
   * holds this processor's action entries. It is also used to request the
   * right configuration from the forms submission-config reader library.
   *
   * TODO: Return the correct submission type key. this should be the static variable defined in ProcessingConfig class
   *       Coordinate with the forms platform team if you need a new type
   *       registered in ProcessingConfig.
   *
   * @returns {string} The submission type identifier (e.g. 'email', 'webhook').
   * @abstract
   */
  // eslint-disable-next-line class-methods-use-this
  getSubmissionType() {
    throw new Error('getSubmissionType() must be implemented by subclass');
  }

  /**
   * Extracts this processor's action config objects from the raw submit configuration.
   *
   * The `submitConfig` object is the value returned by `getSubmitConfiguration()`
   * (or the item fetched directly from DynamoDB). You should read the key that
   * corresponds to your submission type and return an array — one element per
   * action to execute for the submission (e.g. one per recipient, endpoint, or rule).
   *
   * The Handler caches the result of this call per unique form URL, so it is
   * only called once per form per Lambda invocation
   *
   * @param {Object} submitConfig - Raw submit configuration from DynamoDB / form source.
   * @returns {Array<Object>} Array of config objects (one per config object in the submitConfig).
   * @abstract
   * @example in case of spreadsheet, this does
   * getConfigs(submitConfig) {
   *  for (const conf of submitConf.config.spreadsheet) {
   *       if (conf.source_location) {
   *         result.push({
   *           source_location: conf.source_location,
   *           DataLocation: conf.DataLocation,
   *         });
   *       }
   *     }
   *   return result;
   * }
   */
  // eslint-disable-next-line no-unused-vars, class-methods-use-this
  getConfigs(submitConfig) {
    throw new Error('getConfigs() must be implemented by subclass');
  }

  /**
   * Process a single form submission for one config entry.
   *
   * This is the core logic of your consumer. It is called once per config
   * entry returned by {@link getConfigs}. On success return an object with
   * `status` set to `this.constructor.SUCCESS_STATUS`; on failure return
   * `this.constructor.FAILED_STATUS`. Do NOT throw — catch errors and
   * reflect them in the returned status so the framework can handle retries
   * and response counters correctly.
   *
   * TODO: Implement your submission processing logic here.
   *
   * @param {Object} processorObject
   * @param {Object}  processorObject.config          - One config entry from {@link getConfigs}.
   * @param {Object}  processorObject.data            - Form submission field values.
   * @param {Object}  processorObject.formDefinition  - Full form definition (field metadata).
   * @param {string}  processorObject.formSourceUrl   - URL of the form source.
   * @param {string}  processorObject.hostname        - Hostname of the form.
   * @returns {Promise<{ status: string, message: string }>}
   * @abstract
   * @example
   * async process({ config, data, hostname, formSourceUrl }) {
   *   try {
   *     await this.client.deliver(config.endpoint, data);
   *     return { status: MyProcessor.SUCCESS_STATUS, message: 'Delivered successfully.' };
   *   } catch (err) {
   *     this.log.error(`Delivery failed for [${hostname}]: ${err.message}`);
   *     return { status: MyProcessor.FAILED_STATUS, message: err.message };
   *   }
   * }
   */
  // eslint-disable-next-line no-unused-vars, class-methods-use-this
  async process(processorObject) {
    throw new Error('process() must be implemented by subclass');
  }
}
