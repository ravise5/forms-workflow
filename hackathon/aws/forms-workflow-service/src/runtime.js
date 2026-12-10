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
 * The workflow runtime for this Lambda: one per site ({org}/{site}), built on first use and reused
 * by warm invocations. Stores: DynamoDB (forms-workflow-automations, -runs, -connections), S3
 * (ATTACHMENTS_BUCKET), Secrets Manager (connection credentials, one secret per connection).
 * The LLM settings come from context.env, filled from /helix-deploy/vega/forms-workflow-service by
 * @adobe/helix-shared-secrets (index.js). *_SECRET_ID values are read from Secrets Manager too.
 */
import {
  checkTargetUrl, createLlm, createLookup, createWorkflowRuntime,
} from '@forms-workflow/runtime';
import {
  createAwsClients, createAwsStores, siteOfHost, withSecretEnv,
} from '@forms-workflow/runtime/aws';

const runtimes = new Map();
let clients = null;
let overrides = {};

/** Tests only: AWS clients and fetch to use, and fresh runtimes. */
export function configureRuntime(options = {}) {
  overrides = options;
  clients = null;
  runtimes.clear();
}

/** The site of a form host: {ref}--{site}--{org}.aem.page|live, else WORKFLOW_SITE. */
export function siteOf(hostname, env = {}) {
  return siteOfHost(hostname) || env.WORKFLOW_SITE || null;
}

// where the FSS collector puts a form's files: uploads/{hostname}/{date}/{uuid}/{field}/{index}-{name}
export const UPLOAD_PREFIX = 'uploads/';

/** Whether an S3 key is a file the collector uploaded for a form of this site. */
export function isUploadOf(s3Key, site, env = {}) {
  if (typeof s3Key !== 'string' || !s3Key.startsWith(UPLOAD_PREFIX) || s3Key.split('/').includes('..')) return false;
  const hostname = s3Key.slice(UPLOAD_PREFIX.length).split('/')[0];
  return Boolean(hostname) && siteOf(hostname, env) === site;
}

/**
 * Whether tool calls may go to http and private addresses (the laptop's mock services): only in
 * the local dev server (test/dev/server.mjs), never in the Lambda.
 */
export function localTargetsAllowed(env = {}) {
  return env.WORKFLOW_ALLOW_LOCAL_TARGETS === 'true' && env.HELIX_DEVELOPMENT_SERVER === 'true';
}

async function build(context, site) {
  const { log } = context;
  clients ??= { ...createAwsClients(context.env), ...overrides.clients };
  const env = await withSecretEnv(context.env, clients.secretsManager);
  const { kv, secrets, blobs } = createAwsStores(env, { clients, site });
  const llm = createLlm(env, overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : undefined);
  log.info(`workflow runtime for ${site}: ${llm ? `LLM ${llm.model} via ${llm.host} (${llm.api})` : 'no LLM configured: agent steps hand runs to a person'}`);
  return createWorkflowRuntime({
    kv,
    secrets,
    llm,
    // data tables for lookup steps: `table:{name}` records ({key, rows})
    lookup: createLookup((table) => kv.get(`table:${table}`)),
    // files the FSS collector stored in S3: steps get short-lived presigned URLs
    attachmentUrl: async (attachment) => {
      if (attachment.s3Key) {
        if (!blobs || !isUploadOf(attachment.s3Key, site, env)) {
          log.warn(`[workflow] attachment key outside this site's uploads ignored (${site})`);
          return null;
        }
        return blobs.url(null, { s3Key: attachment.s3Key, expiresIn: 3600 });
      }
      return attachment.url || null;
    },
    ...(localTargetsAllowed(env) && {
      checkUrl: (url) => checkTargetUrl(url, { allowLocal: true }),
      checkHost: async () => null,
    }),
    // at least the function's timeout, so a run that's still going is never taken for interrupted
    leaseSeconds: Number(env.RUN_LEASE_SECONDS) || 660,
    ...(overrides.fetchImpl && { fetchImpl: overrides.fetchImpl }),
    // ids, statuses and error messages only: no form data, tokens or credentials
    log: (message, details) => log.info(`[workflow] ${message}${details ? ` ${JSON.stringify(details)}` : ''}`),
  });
}

/** The runtime of a site; a failed build is retried by the next call. */
export function getRuntime(context, site) {
  if (!runtimes.has(site)) {
    runtimes.set(site, build(context, site).catch((e) => {
      runtimes.delete(site);
      throw e;
    }));
  }
  return runtimes.get(site);
}
