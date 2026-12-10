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
 * forms-workflow-api: helix-universal entry point (deployed with helix-deploy, like the FSS
 * consumers), served through a Lambda Function URL: generate and refine take 20 to 40 s, longer
 * than API Gateway's 30 s limit. The answer is buffered: NDJSON progress arrives at the end (the app
 * then shows the result); src/streaming.js is the response-streaming handler for live progress.
 */
import wrap from '@adobe/helix-shared-wrap';
import { helixStatus as status } from '@adobe/helix-status';
import secrets from '@adobe/helix-shared-secrets';
import { Response } from '@adobe/fetch';
import { createWorkflowApi } from './api.js';

const api = createWorkflowApi();

/** A Fetch API response as the @adobe/fetch response helix-universal expects. */
export async function toHelixResponse(response) {
  return new Response(Buffer.from(await response.arrayBuffer()), {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
  });
}

async function run(request, context) {
  try {
    return await toHelixResponse(await api.handle(request, context));
  } catch (e) {
    context.log.error(`workflow API request failed: ${e.message}`);
    return new Response(JSON.stringify({ error: 'internal_error', message: 'Unexpected error' }), {
      status: 500, headers: { 'content-type': 'application/json' },
    });
  }
}

// secrets: /helix-deploy/vega/forms-workflow-api into context.env (signing secret, IMS settings,
// LLM settings and key, the test key)
export const main = wrap(run)
  .with(secrets)
  .with(status);
