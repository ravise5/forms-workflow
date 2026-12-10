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

import { ProcessingConfig } from '@aemformssubmission/aem-forms-submissionconfig-reader';
import { SubmissionProcessor } from './SubmissionProcessor.js';
import { getRuntime, siteOf } from '../runtime.js';

// ProcessingConfig.WORKFLOW_SUBMISSION_TYPE once the shared library has the workflow type
const WORKFLOW_SUBMISSION_TYPE = ProcessingConfig.WORKFLOW_SUBMISSION_TYPE || 'workflow';

/**
 * Runs the form's workflow for a submission (decision D1: definitions in DynamoDB, activated
 * from the Form Automations app through the workflow API).
 *
 * The form's submit configuration is `fd:submit: {actionName: 'workflow', workflow: {automationId}}`;
 * review forms (`workflow: {resumeOnly: true}`) carry a `resumeToken` field instead, and continue
 * the run that's waiting for them.
 *
 * Results:
 *   SUCCESS   the run's state is stored (started, waiting for a review, finished, or failed in a
 *             business sense: the submitter is told), or a redelivery that already ran
 *   FAILED    transient (a store or AWS call failed, or a redelivery whose first delivery may still
 *             be running): the message stays in the queue and is retried, then goes to the DLQ
 *   REJECTED  permanent (no or paused automation, invalid or used review link): dropped, counted
 *             as a validation failure, never retried
 */
export class WorkflowProcessor extends SubmissionProcessor {
  static SUCCESS_STATUS = 'workflow_processed';

  static FAILED_STATUS = 'workflow_failed';

  static REJECTED_STATUS = 'workflow_rejected';

  // the runtime reads the submission data only; the Handler doesn't fetch the form definition
  usesFormDefinition = false;

  /**
   * @param {Object} [options]
   * @param {Function} [options.runtime] - async (context, site) → runtime (createWorkflowRuntime)
   */
  constructor({ runtime = getRuntime } = {}) {
    super();
    this.getRuntime = runtime;
  }

  async init(context) {
    this.context = context;
    this.log = context.log;
  }

  // eslint-disable-next-line class-methods-use-this
  getSubmissionType() {
    return WORKFLOW_SUBMISSION_TYPE;
  }

  // eslint-disable-next-line class-methods-use-this
  getConfigs(submitConfig) {
    return submitConfig?.config?.workflow ?? [];
  }

  async process({
    submissionConfig: config = {}, data, hostname, formSourceUrl, message,
  }) {
    const { REJECTED_STATUS, FAILED_STATUS, SUCCESS_STATUS } = this.constructor;
    const envelope = message?.body || {};
    let payload = {};
    try {
      payload = JSON.parse(envelope.Message || '{}').payload || {};
    } catch (e) {
      // validated by the Handler; nothing more to read
    }
    // the SNS message id: what the collector returned to the browser as x-message-id
    const submissionId = envelope.MessageId || message?.messageId;
    const formPath = formSourceUrl ? new URL(formSourceUrl).pathname : null;
    const where = `[${hostname}] form [${formPath}] submission [${submissionId}]`;
    if (!submissionId) {
      return { status: REJECTED_STATUS, message: 'The message has no id' };
    }
    if (!data?.resumeToken && !config.automationId) {
      const reason = config.resumeOnly
        ? 'This form only takes submissions from a review link (resumeToken is missing)'
        : 'fd:submit.workflow.automationId is missing';
      this.log.warn(`[WorkflowProcessor] ${where}: ${reason}`);
      return { status: REJECTED_STATUS, message: reason };
    }
    const site = siteOf(hostname, this.context.env);
    if (!site) {
      this.log.warn(`[WorkflowProcessor] ${where}: unknown site (set WORKFLOW_SITE for custom domains)`);
      return { status: REJECTED_STATUS, message: `No site for host ${hostname}` };
    }
    try {
      const runtime = await this.getRuntime(this.context, site);
      const outcome = await runtime.submit({
        submissionId,
        automationId: config.automationId,
        data,
        attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
        formPath,
        site: { hostname },
        locale: payload.submitMetadata?.lang || null,
        test: Boolean(config.test),
      });
      if (outcome.outcome === 'duplicate' && outcome.pending) {
        this.log.info(`[WorkflowProcessor] ${where}: redelivered while its run may still be going; retry later`);
        return { status: FAILED_STATUS, message: 'The first delivery may still be running' };
      }
      this.log.info(`[WorkflowProcessor] ${where}: ${outcome.outcome}, run [${outcome.runId}] ${outcome.status}`);
      return { status: SUCCESS_STATUS, message: `${outcome.outcome}: ${outcome.status}`, runId: outcome.runId };
    } catch (e) {
      if (e.permanent) {
        this.log.warn(`[WorkflowProcessor] ${where}: rejected: ${e.message}`);
        return { status: REJECTED_STATUS, message: e.message };
      }
      this.log.error(`[WorkflowProcessor] ${where}: failed: ${e.message}`);
      return { status: FAILED_STATUS, message: e.message };
    }
  }
}
