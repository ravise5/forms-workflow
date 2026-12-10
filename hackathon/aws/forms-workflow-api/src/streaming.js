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
 * Response streaming for a Lambda Function URL (InvokeMode RESPONSE_STREAM): Generate and Refine
 * send their NDJSON progress lines as they happen, as on the laptop. helix-universal answers in one
 * piece, so this is a separate, plain Lambda handler:
 *   handler = awslambda.streamifyResponse(createStreamingHandler(...))
 * Deploy it as the handler of a second function (or of this one, instead of helix-deploy's): see
 * README, "Streaming progress". Settings come from Secrets Manager here (no helix-shared-secrets).
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createWorkflowApi } from './api.js';

/** A Function URL event (payload format 2.0) as a Fetch API request. */
export function toRequest(event) {
  const { http } = event.requestContext;
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const headers = new Headers(event.headers || {});
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));
  const method = http.method.toUpperCase();
  const body = event.body && !['GET', 'HEAD'].includes(method)
    ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8') : undefined;
  return new Request(`https://${event.requestContext.domainName}${event.rawPath}${query}`, { method, headers, body });
}

/** Loads the JSON secret at `path` into env once per container (like helix-shared-secrets). */
export function secretEnv(client, path) {
  let loaded = null;
  return async (env) => {
    loaded ??= client.send(new GetSecretValueCommand({ SecretId: path }))
      .then(({ SecretString }) => JSON.parse(SecretString))
      .catch((e) => {
        loaded = null;
        throw e;
      });
    return { ...env, ...await loaded };
  };
}

/**
 * @param {Object} options
 * @param {Object} options.awslambda - The Lambda runtime's `awslambda` global (HttpResponseStream)
 * @param {Object} [options.api] - From createWorkflowApi()
 * @param {Function} [options.loadEnv] - async (env) → env with the settings
 * @param {Object} [options.log]
 * @returns {Function} async (event, responseStream) → void, for awslambda.streamifyResponse
 */
export function createStreamingHandler({
  awslambda,
  api = createWorkflowApi(),
  loadEnv = secretEnv(new SecretsManagerClient({}), `/helix-deploy/vega/${process.env.SECRETS_NAME || 'forms-workflow-api'}`),
  log = console,
}) {
  return async (event, responseStream) => {
    let response;
    try {
      const env = await loadEnv({ ...process.env });
      response = await api.handle(toRequest(event), { env, log });
    } catch (e) {
      log.error(`workflow API request failed: ${e.message}`);
      response = new Response(JSON.stringify({ error: 'internal_error', message: 'Unexpected error' }), {
        status: 500, headers: { 'content-type': 'application/json' },
      });
    }
    const stream = awslambda.HttpResponseStream.from(responseStream, {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers.entries()),
    });
    if (response.body) {
      // eslint-disable-next-line no-restricted-syntax
      for await (const chunk of response.body) stream.write(chunk);
    }
    stream.end();
  };
}
