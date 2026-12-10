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

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const refOf = (f) => ({
  attachmentId: f.id, name: f.name || null, contentType: f.contentType || null, size: f.size ?? null,
});

// Replaces af-core file values ({name, size, mediaType, data}) with references to the stored
// files, matched by name (and size), as the gateway does.
function linkCoreFiles(value, files, used) {
  if (Array.isArray(value)) return value.map((item) => linkCoreFiles(item, files, used));
  if (!isObject(value)) return value;
  if (typeof value.name === 'string' && 'mediaType' in value && 'size' in value) {
    const unused = files.filter((f) => !used.has(f.id) && f.name === value.name);
    const match = unused.find((f) => f.size === value.size) || unused[0];
    if (match) {
      used.add(match.id);
      return refOf(match);
    }
    return { name: value.name, size: value.size, contentType: value.mediaType };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, linkCoreFiles(item, files, used)]));
}

/**
 * The collector's file references ({field, name, contentType, size, s3Key}) as the runtime takes
 * them: each gets an id, and the form data references its files by id (as the gateway does), so
 * steps get them, with presigned URLs, as e.g. `input.photos`. The form block's file values
 * (af-core) are matched by name; a file whose field holds no such value is added to that field.
 * @returns {{data: Object, attachments: Array}}
 */
export function linkFiles(data, attachments) {
  const files = (Array.isArray(attachments) ? attachments : [])
    .map((a, i) => ({ ...a, id: a.id || `att_${i + 1}` }));
  const used = new Set();
  const linked = linkCoreFiles({ ...(isObject(data) ? data : {}) }, files, used);
  files.filter((f) => f.field && !used.has(f.id)).forEach((f) => {
    const current = linked[f.field];
    const refs = Array.isArray(current) && current.every((r) => r?.attachmentId) ? current : [];
    linked[f.field] = [...refs, refOf(f)];
    used.add(f.id);
  });
  return { data: linked, attachments: files };
}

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
export class WorkflowSubmitProcessor extends SubmissionProcessor {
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
    // registered in ProcessingConfig.ALL_SUBMISSION_TYPES by the shared library's workflow patch
    return ProcessingConfig.WORKFLOW_SUBMISSION_TYPE;
  }

  // eslint-disable-next-line class-methods-use-this
  getConfigs(submitConfig) {
    return submitConfig?.config?.[this.getSubmissionType()] ?? [];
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
      this.log.warn(`[WorkflowSubmitProcessor] ${where}: ${reason}`);
      return { status: REJECTED_STATUS, message: reason };
    }
    const site = siteOf(hostname, this.context.env);
    if (!site) {
      this.log.warn(`[WorkflowSubmitProcessor] ${where}: unknown site (set WORKFLOW_SITE for custom domains)`);
      return { status: REJECTED_STATUS, message: `No site for host ${hostname}` };
    }
    try {
      const runtime = await this.getRuntime(this.context, site);
      const files = linkFiles(data, payload.attachments);
      const outcome = await runtime.submit({
        submissionId,
        automationId: config.automationId,
        data: files.data,
        attachments: files.attachments,
        formPath,
        site: { hostname },
        locale: payload.submitMetadata?.lang || null,
        test: Boolean(config.test),
      });
      if (outcome.outcome === 'duplicate' && outcome.pending) {
        this.log.info(`[WorkflowSubmitProcessor] ${where}: redelivered while its run may still be going; retry later`);
        return { status: FAILED_STATUS, message: 'The first delivery may still be running' };
      }
      this.log.info(`[WorkflowSubmitProcessor] ${where}: ${outcome.outcome}, run [${outcome.runId}] ${outcome.status}`);
      return { status: SUCCESS_STATUS, message: `${outcome.outcome}: ${outcome.status}`, runId: outcome.runId };
    } catch (e) {
      if (e.permanent) {
        this.log.warn(`[WorkflowSubmitProcessor] ${where}: rejected: ${e.message}`);
        return { status: REJECTED_STATUS, message: e.message };
      }
      this.log.error(`[WorkflowSubmitProcessor] ${where}: failed: ${e.message}`);
      return { status: FAILED_STATUS, message: e.message };
    }
  }
}
