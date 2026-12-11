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
 * The workflow API on AWS: the hackathon gateway's admin API (IMS sign-in, automations,
 * connections and credentials, generate, refine, validate, test runs, runs) and its public routes
 * (submission status, review-form prefill, attachments), on the AWS stores of one site:
 * DynamoDB, S3, Secrets Manager. The gateway code is the same as on the laptop; only the stores and
 * the engine differ:
 *   engine    the workflow runtime's adapter: Activate writes the definition version to DynamoDB,
 *             which the workflow Lambda reads; a test run invokes the workflow Lambda.
 *   site      the x-forms-site header ({org}/{site}, the app sends its Experience Workspace site),
 *             else ?site=, else WORKFLOW_SITE; WORKFLOW_SITES limits which sites are served.
 *   local     run on a laptop against the AWS resources (hackathon `npm run local:aws`): with
 *             WORKFLOW_SERVICE_URL, test runs go to the workflow consumer's dev server over HTTP
 *             instead of invoking the Lambda.
 * Routes are under /adobe/forms/af (API_PATH_PREFIX maps another prefix, e.g. behind API Gateway).
 */
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { createRuntimeEngineAdapter, createWorkflowRuntime } from '@forms-workflow/runtime';
import { createAwsClients, createAwsStores } from '@forms-workflow/runtime/aws';
import { API_PREFIX, createGateway } from '../../../gateway/handler.js';

const SITE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const DEFAULT_ORIGINS = 'https://da.live,https://*.preview.da.live,https://*.aem.page,https://*.aem.live,http://localhost:*';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The host of a site's pages, for the form URL of a test run: main--{site}--{org}.aem.page. */
export function siteHost(site) {
  const [org, name] = site.split('/');
  return `main--${name}--${org}.aem.page`;
}

/**
 * The event the workflow Lambda gets for a test run: an HTTP POST (Lambda Function URL format), so
 * its helix-universal adapter hands the JSON body to Handler.processSinglePost. Invoked
 * asynchronously: the run goes on after the API has answered.
 */
export function testRunEvent(input, { site, testKey }) {
  const body = {
    formSourceUrl: `https://${siteHost(site)}${input.formPath || '/'}`,
    submissionId: input.submissionId,
    data: input.data || {},
    attachments: input.attachments || [],
    workflow: { automationId: input.automationId },
  };
  return {
    version: '2.0',
    rawPath: '/',
    rawQueryString: '',
    headers: { 'content-type': 'application/json', 'x-workflow-test-key': testKey },
    requestContext: {
      domainName: 'forms-workflow-api.internal', http: { method: 'POST', path: '/' }, requestId: input.submissionId,
    },
    body: JSON.stringify(body),
    isBase64Encoded: false,
  };
}

/**
 * @param {Object} [options]
 * @param {Object} [options.clients] - AWS clients {dynamodb, s3, secretsManager, lambda} (tests)
 * @param {Function} [options.fetchImpl] - fetch for IMS, LLM, MCP and REST calls (tests)
 */
export function createWorkflowApi({ clients: given = {}, fetchImpl } = {}) {
  const gateways = new Map();
  let clients = null;

  async function build(env, site, log) {
    clients ??= { ...createAwsClients(env), lambda: new LambdaClient({ region: env.AWS_REGION }), ...given };
    const stores = createAwsStores(env, { clients, site });
    const runtime = createWorkflowRuntime({ kv: stores.kv, secrets: stores.secrets });
    const engine = createRuntimeEngineAdapter(runtime, {
      info: {
        label: 'AWS workflow Lambda',
        notes: ['Definitions are stored in DynamoDB; the forms-workflow-service Lambda runs them for each submission from the Forms Submission Service queue.'],
      },
      async runTest(input) {
        if (!(env.WORKFLOW_SERVICE_FUNCTION || env.WORKFLOW_SERVICE_URL) || !env.WORKFLOW_TEST_KEY) {
          throw new Error('Test runs need WORKFLOW_SERVICE_FUNCTION and WORKFLOW_TEST_KEY');
        }
        const event = testRunEvent(input, { site, testKey: env.WORKFLOW_TEST_KEY });
        if (env.WORKFLOW_SERVICE_URL) {
          // local: the consumer's dev server takes the same POST; not awaited, like an
          // asynchronous Lambda invocation (the run goes on after the API has answered)
          (fetchImpl || fetch)(env.WORKFLOW_SERVICE_URL, { method: 'POST', headers: event.headers, body: event.body })
            .then((response) => {
              if (!response.ok) log.error(`[api ${site}] test run ${input.submissionId}: the workflow service answered HTTP ${response.status}`);
            })
            .catch((e) => log.error(`[api ${site}] test run ${input.submissionId}: ${e.message}`));
          return { runId: input.submissionId };
        }
        await clients.lambda.send(new InvokeCommand({
          FunctionName: env.WORKFLOW_SERVICE_FUNCTION,
          InvocationType: 'Event',
          Payload: Buffer.from(JSON.stringify(event)),
        }));
        // a run is named after its submission; the app polls until it exists
        return { runId: input.submissionId };
      },
    });
    return createGateway({
      config: { automations: {} },
      store: stores.kv,
      secrets: stores.secrets,
      env: { ...env, CORS_ALLOWED_ORIGINS: env.CORS_ALLOWED_ORIGINS || DEFAULT_ORIGINS },
      engine,
      ...(fetchImpl && { fetchImpl }),
      // ids and statuses only; the gateway never logs tokens, credentials or form data
      log: (message, details) => log.info(`[api ${site}] ${message}${details ? ` ${JSON.stringify(details)}` : ''}`),
    });
  }

  function gatewayFor(env, site, log) {
    if (!gateways.has(site)) {
      gateways.set(site, build(env, site, log).catch((e) => {
        gateways.delete(site);
        throw e;
      }));
    }
    return gateways.get(site);
  }

  return {
    /**
     * @param {Request} request - From helix-universal (@adobe/fetch) or the Fetch API
     * @param {Object} context - {env, log}
     * @returns {Promise<Response>} A Fetch API response
     */
    async handle(request, context) {
      const { env, log } = context;
      const url = new URL(request.url);
      const prefix = (env.API_PATH_PREFIX || API_PREFIX).replace(/\/$/, '');
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return json(404, { error: 'not_found', message: 'Not found' });
      const site = String(request.headers.get('x-forms-site') || url.searchParams.get('site') || env.WORKFLOW_SITE || '').toLowerCase();
      const allowed = String(env.WORKFLOW_SITES || env.WORKFLOW_SITE || '').toLowerCase().split(',').map((s) => s.trim())
        .filter(Boolean);
      if (!SITE.test(site) || (allowed.length && !allowed.includes(site))) {
        return json(400, { error: 'unknown_site', message: `This API doesn't serve the site "${site}"` });
      }
      const gateway = await gatewayFor(env, site, log);
      const target = new URL(`${API_PREFIX}${url.pathname.slice(prefix.length)}${url.search}`, url.origin);
      const method = request.method.toUpperCase();
      const body = ['GET', 'HEAD', 'OPTIONS'].includes(method) ? undefined : Buffer.from(await request.arrayBuffer());
      return gateway.handle(new Request(target, { method, headers: Object.fromEntries(request.headers.entries()), body }));
    },
  };
}
