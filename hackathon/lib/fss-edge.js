/*
 * What the Forms Fastly service (project-vega forms-service.vcl, with the workflow patch) does for
 * /adobe/forms/af/submit, in front of a collector. Used by `npm run local:aws` (the local edge, in
 * front of the collector's dev server) and by the project's own collector behind a Lambda
 * Function URL (aws/forms-workflow-collector), which forwards in process. Web APIs only.
 */
export const SUBMIT = '/adobe/forms/af/submit';

// local:aws: da.live, any aem.page|live site, localhost
export const LOCAL_ORIGINS = [
  /^https:\/\/da\.live$/, /^https:\/\/[a-z0-9-]+\.aem\.(page|live)$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];

const HOSTNAME = /^[a-zA-Z0-9][a-zA-Z0-9-_.]*[a-zA-Z0-9]$/;
const hostOf = (value) => {
  try {
    return new URL(value).hostname;
  } catch (e) {
    return null;
  }
};

/**
 * The edge's request handler. The form's host comes from x-adobe-form-hostname, else the Referer
 * (as on Fastly), else the Origin. Before forwarding, the form's FSS cache entry is dropped
 * (dropFormCache), so the collector reads the form again: FSS caches a form's configuration for 4
 * hours and never checks its expiry, so an automation activated in the app applies at once.
 * @param {Object} options
 * @param {string} [options.collector] - The collector's base URL, e.g. http://127.0.0.1:3106
 * @param {Function} [options.forward] - async (path, {method, headers, body}) → Response; default:
 *   fetchImpl to `${collector}${path}`
 * @param {Function} [options.dropFormCache] - async (hostname, path)
 * @param {Function} [options.allowHost] - (hostname) → whether forms of that host are served
 *   (default: all); others get 403
 * @param {RegExp[]} [options.origins] - Origins answered with CORS
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.log]
 * @returns {(request: Request) => Promise<Response>}
 */
export function createEdge({
  collector, forward, dropFormCache = async () => {}, allowHost = () => true, origins = LOCAL_ORIGINS,
  fetchImpl = fetch, log = () => {},
}) {
  const send = forward || ((path, init) => fetchImpl(`${collector}${path}`, init));
  const corsHeaders = (origin) => (origin && origins.some((re) => re.test(origin))
    ? { 'access-control-allow-origin': origin, vary: 'origin' } : {});
  return async (request) => {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get('origin'));
    const fail = (status, message) => new Response('', { status, headers: { ...cors, 'x-error': message, 'access-control-expose-headers': 'x-error' } });
    if (url.pathname === '/health') return Response.json({ ok: true });
    if (url.pathname !== SUBMIT && !url.pathname.startsWith(`${SUBMIT}/`)) return fail(400, 'Path Not Supported');
    if (request.method === 'OPTIONS') {
      const privateNetwork = request.headers.get('access-control-request-private-network') === 'true';
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'Content-Type, x-adobe-routing, x-adobe-form-hostname',
          'access-control-max-age': '600',
          ...(privateNetwork && { 'access-control-allow-private-network': 'true' }),
        },
      });
    }
    if (request.method === 'GET' && url.pathname === SUBMIT) {
      return Response.json({ supported: ['spreadsheet', 'email', 'workflow'] }, { headers: cors });
    }
    if (request.method !== 'POST') return fail(405, 'Method Not Allowed');

    const type = request.headers.get('content-type') || '';
    const body = new Uint8Array(await request.arrayBuffer());
    const typed = (/application\/json/.test(type) && body.length >= 16)
      || (/application\/x-www-form-urlencoded/.test(type) && body.length >= 3)
      || (/^multipart\/form-data; *boundary=/.test(type) && body.length >= 16);
    if (!type) return fail(400, 'Content Type Missing');
    if (!typed) return fail(400, 'Bad Request');

    const header = request.headers.get('x-adobe-form-hostname');
    if (header && (/^https?:\/\//.test(header) || header.includes('/') || !HOSTNAME.test(header))) {
      return fail(400, 'Invalid hostname format in x-adobe-form-hostname');
    }
    const referer = request.headers.get('referer');
    const hostname = header || hostOf(referer) || hostOf(request.headers.get('origin'));
    if (!hostname) return fail(400, 'Missing x-adobe-form-hostname or referrer');
    if (!allowHost(hostname)) return fail(403, 'Forms of this host are not served here');

    let path;
    try {
      path = Buffer.from(decodeURIComponent(url.pathname.slice(SUBMIT.length + 1).split('/')[0]), 'base64').toString('utf8');
    } catch (e) {
      path = '';
    }
    if (!path.startsWith('/') || !/^[/a-zA-Z0-9._-]*$/.test(path)) return fail(404, 'Unsupported characters in path');
    if (path.includes('..') || path.includes('/./')) return fail(404, 'Invalid path');
    if (path.includes('//')) return fail(400, 'Illegal path');

    await dropFormCache(hostname, path).catch((e) => log(`couldn't drop the FSS cache entry of ${hostname}${path}: ${e.message}`));
    let response;
    try {
      response = await send(path, {
        method: 'POST',
        headers: { 'content-type': type, 'x-adobe-form-hostname': hostname, ...(referer && { referer }) },
        body,
      });
    } catch (e) {
      log(`the collector failed: ${e.message}`);
      return fail(502, 'The collector is not running');
    }
    const headers = {
      ...cors,
      'access-control-expose-headers': 'x-message-id, x-request-id, x-error',
      'content-type': response.headers.get('content-type') || 'text/plain; charset=utf-8',
    };
    ['x-message-id', 'x-request-id', 'x-error'].forEach((name) => {
      const value = response.headers.get(name);
      if (value) headers[name] = value;
    });
    log(`submit ${hostname}${path} → ${response.status}${headers['x-message-id'] ? ` ${headers['x-message-id']}` : ''}${headers['x-error'] ? ` (${headers['x-error']})` : ''}`);
    return new Response(await response.arrayBuffer(), { status: response.status, headers });
  };
}
