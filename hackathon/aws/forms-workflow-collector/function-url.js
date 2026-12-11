/*
 * The project's own FSS collector behind a Lambda Function URL (until the Forms Submission Service
 * routes `workflow` submissions). The Function URL takes what Fastly takes,
 * POST /adobe/forms/af/submit/{base64 form path}; the edge logic (lib/fss-edge.js: path and host
 * checks, the FSS cache entry dropped, CORS) runs first, then the collector's own Lambda adapter
 * in process, with the decoded path as its suffix, as API Gateway's {path+} gives it.
 *
 * Bundled into the collector by scripts/build.mjs, with fss-edge.js and adapter.js next to it.
 */

/** A Function URL event (payload format 2.0) as a Request. */
export function toRequest(event) {
  const method = event.requestContext?.http?.method || 'GET';
  const host = event.requestContext?.domainName || 'localhost';
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const headers = new Headers();
  Object.entries(event.headers || {}).forEach(([name, value]) => headers.set(name, value));
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));
  let body;
  if (event.body && !['GET', 'HEAD'].includes(method)) {
    body = event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;
  }
  return new Request(`https://${host}${event.rawPath || '/'}${query}`, { method, headers, body });
}

/** A Response as a Function URL result (the body base64-encoded). */
export async function toResult(response) {
  const headers = {};
  response.headers.forEach((value, name) => { headers[name] = value; });
  const body = Buffer.from(await response.arrayBuffer());
  return {
    statusCode: response.status, headers, body: body.toString('base64'), isBase64Encoded: true,
  };
}

const NO_BODY = [101, 204, 205, 304];

/**
 * @param {Object} options
 * @param {Function} options.createEdge - lib/fss-edge.js
 * @param {Function} options.inner - the collector's raw Lambda adapter (helix-universal)
 * @param {Function} options.dropFormCache - async (hostname, path)
 * @param {Function} options.allowHost - (hostname) → whether this collector serves the host's forms
 * @param {RegExp[]} options.origins - origins answered with CORS
 * @param {Function} [options.log]
 * @returns {(event: Object, context: Object) => Promise<Object>}
 */
export function createFunctionUrlHandler({
  createEdge, inner, dropFormCache, allowHost, origins, log = () => {},
}) {
  return async (event, context) => {
    const forward = async (path, { headers, body }) => {
      const result = await inner({
        ...event,
        rawPath: path,
        rawQueryString: '',
        pathParameters: { path: path.slice(1) },
        headers: { ...Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v])), ...headers },
        body: Buffer.from(body).toString('base64'),
        isBase64Encoded: true,
        requestContext: { ...event.requestContext, http: { ...event.requestContext?.http, method: 'POST', path } },
      }, context);
      const status = result?.statusCode || 500;
      const responseBody = result?.isBase64Encoded ? Buffer.from(result.body || '', 'base64') : (result?.body || '');
      return new Response(NO_BODY.includes(status) ? null : responseBody, { status, headers: result?.headers || {} });
    };
    const edge = createEdge({
      forward, dropFormCache, allowHost, origins, log,
    });
    return toResult(await edge(toRequest(event)));
  };
}
