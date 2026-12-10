/*
 * Runs a fetch handler ((Request) => Response) as a Lambda function behind a Function URL
 * (payload format 2.0), and loads its settings.
 */

// answered as text; anything else is base64 (images, files)
const TEXT = /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded)\b|[^;]*\+(json|xml)\b)/i;

/** The Function URL event as a Request. */
export function toRequest(event) {
  const method = event.requestContext?.http?.method || 'GET';
  const headers = new Headers();
  Object.entries(event.headers || {}).forEach(([name, value]) => headers.set(name, value));
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));
  const host = headers.get('host') || event.requestContext?.domainName || 'localhost';
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const hasBody = event.body != null && method !== 'GET' && method !== 'HEAD';
  return new Request(`https://${host}${event.rawPath || '/'}${query}`, {
    method,
    headers,
    ...(hasBody && { body: event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body }),
  });
}

/** The Response as the function's result. */
export async function toResult(response) {
  const headers = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  const type = response.headers.get('content-type') || '';
  const bytes = Buffer.from(await response.arrayBuffer());
  const text = !type || TEXT.test(type);
  return {
    statusCode: response.status,
    headers,
    ...(cookies.length > 0 && { cookies }),
    body: text ? bytes.toString('utf8') : bytes.toString('base64'),
    isBase64Encoded: !text,
  };
}

/** Logs one JSON line per call (CloudWatch). */
export function jsonLog(service) {
  return (message, details) => {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ service, message, ...(details !== undefined && { details }) }));
  };
}

async function readSecret(secretId) {
  // in the Lambda Node.js runtime; not a dependency of this package
  // eslint-disable-next-line import/no-unresolved
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const { SecretString } = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretId }));
  return SecretString;
}

/**
 * The settings: the environment, plus the JSON object in the Secrets Manager secret named by
 * DEMO_SECRET_ID (the mock credentials), so the function's environment holds no credential.
 * @param {Object} [env]
 * @param {Object} [options]
 * @param {(secretId: string) => Promise<string>} [options.getSecret] - Reads a secret's value
 */
export async function loadSettings(env = process.env, { getSecret = readSecret } = {}) {
  if (!env.DEMO_SECRET_ID) return { ...env };
  const values = JSON.parse(await getSecret(env.DEMO_SECRET_ID));
  return { ...env, ...values };
}

/**
 * A Lambda handler for a Function URL. The fetch handler is created on the first call and kept
 * for warm invocations; a failed creation (e.g. missing settings) is retried by the next call.
 * @param {() => Promise<(request: Request) => Promise<Response>>} create
 */
export function functionUrlHandler(create) {
  let handle = null;
  return async (event) => {
    try {
      handle ??= create().catch((e) => {
        handle = null;
        throw e;
      });
      return await toResult(await (await handle)(toRequest(event)));
    } catch (e) {
      // the reason is in the logs only; settings errors name settings, never their values
      // eslint-disable-next-line no-console
      console.error(JSON.stringify({ message: 'request failed', error: e.message }));
      return toResult(Response.json({ error: 'internal_error' }, { status: 500 }));
    }
  };
}
