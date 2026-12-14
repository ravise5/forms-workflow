/*
 * Smoke tests only: a stand-in for Experience Workspace, on one local port.
 *  - /app/{org}/{site}/{path}: like https://da.live/app/…, frames the app from the local dev
 *    server (as ?ref=local does: http://localhost:{EW_APP_PORT}/{path}.html + search + hash) and
 *    hands it the SDK message (token, context) over a MessageChannel 750 ms after it loads, as
 *    da-nx's shell does.
 *  - /nx/utils/sdk.js: the DA App SDK's protocol (a promise of the shell's message plus actions).
 *  - /list, /source: DA admin API (admin.da.live); /preview, /live: admin.hlx.page; /ims/profile/v1: IMS.
 * Users are fake IMS access tokens (JWT-shaped, client darkalley).
 */
import http from 'node:http';

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A JWT-shaped IMS access token (the gateway asks IMS, here this server, whether it's valid). */
export function fakeImsToken(userId, { clientId = 'darkalley', now = Date.now() } = {}) {
  return [encode({ alg: 'RS256', kid: 'fake' }), encode({
    type: 'access_token', client_id: clientId, user_id: userId, created_at: String(now), expires_in: '86400000',
  }), 'fake-signature'].join('.');
}

const SDK = `const sdk = new Promise((resolve) => {
  window.addEventListener('message', (e) => {
    if (!e.data?.ready || !e.ports?.length) return;
    const [port] = e.ports;
    const send = (action) => (details) => port.postMessage({ action, details });
    resolve({ ...e.data, actions: { setTitle: send('setTitle'), setHash: send('setHash'), sendText: send('sendText') } });
  });
});
export default sdk;
`;

function harness({
  appPort, token, email, org, repo, path,
}) {
  const shell = JSON.stringify({
    appPort, token, email, org, repo, path,
  });
  return `<!DOCTYPE html><html><head><title>Experience Workspace (stand-in)</title>
<style>body{margin:0}header{font:14px sans-serif;padding:8px 12px;background:#222;color:#fff}
iframe{border:0;width:100%;height:calc(100vh - 34px)}</style></head>
<body><header>Experience Workspace stand-in · ${org}/${repo}</header>
<script>
const shell = ${shell};
// like da-nx's shell: launched from the Apps page, the hash is #/{org}/{site}
const hash = location.hash || '#/' + shell.org + '/' + shell.repo;
const ref = new URLSearchParams(location.search).get('ref') || 'main';
const iframe = document.createElement('iframe');
iframe.setAttribute('allow', 'clipboard-write *');
iframe.addEventListener('load', () => {
  const channel = new MessageChannel();
  channel.port1.onmessage = (e) => { if (e.data.action === 'setTitle') document.title = e.data.details; };
  const context = {
    view: 'fullscreen', org: shell.org, repo: shell.repo, ref, path: shell.path, search: location.search, hash,
  };
  setTimeout(() => iframe.contentWindow.postMessage({
    ready: true, token: shell.token, email: shell.email, context,
  }, '*', [channel.port2]), 750);
});
iframe.src = 'http://localhost:' + shell.appPort + '/' + shell.path + '.html' + location.search + hash;
document.body.append(iframe);
</script></body></html>`;
}

async function readUpload(req) {
  const body = Buffer.concat(await req.toArray());
  const type = req.headers['content-type'] || '';
  if (!type.startsWith('multipart/form-data')) return { text: body.toString('utf8'), type };
  const data = (await new Response(body, { headers: { 'content-type': type } }).formData()).get('data');
  return { text: await data.text(), type: data.type };
}

/**
 * @param {Object} options
 * @param {number} options.port
 * @param {number} options.appPort - Where the dev server serves the app (EW_APP_PORT)
 * @param {Object<string, {email, name}>} options.users - by token
 * @returns {Promise<{server, documents: Map, previews: Array, published: Array, removed: Array,
 *   url: string}>} removed: DELETE calls on sources, previews and live
 */
export async function startFakeDa({ port, appPort, users }) {
  const documents = new Map();
  const previews = [];
  const published = [];
  const removed = [];
  const userOf = (req) => users[(req.headers.authorization || '').replace(/^Bearer /, '')];
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-content-source-authorization',
  };
  const send = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { ...cors, 'content-type': type });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const [, kind, ...rest] = url.pathname.split('/');
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (kind === 'nx') return send(res, 200, SDK, 'text/javascript');
    if (kind === 'app') {
      const [org, repo, ...path] = rest;
      const user = url.searchParams.get('user') || 'raj';
      const token = Object.keys(users).find((t) => users[t].id === user);
      return send(res, 200, harness({
        appPort, token, email: users[token].email, org, repo, path: path.join('/'),
      }), 'text/html');
    }
    if (kind === 'ims' && url.pathname === '/ims/profile/v1') {
      const user = userOf(req);
      return user ? send(res, 200, { userId: `${user.id}@AdobeID`, email: user.email, name: user.name }) : send(res, 401, { error: 'invalid_token' });
    }
    if (!userOf(req)) return send(res, 401, '');
    const path = `/${rest.join('/')}`.toLowerCase();
    if (kind === 'list' && req.method === 'GET') {
      const prefix = `${path.replace(/\/$/, '')}/`;
      const items = [...documents.keys()].filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')).map((p) => {
        const name = p.split('/').pop();
        return {
          path: p, name: name.replace(/\.[^.]+$/, ''), ext: name.split('.').pop(), lastModified: documents.get(p).lastModified,
        };
      });
      return send(res, 200, items);
    }
    if (kind === 'source') {
      if (req.method === 'GET') {
        const doc = documents.get(path);
        return doc ? send(res, 200, doc.text, doc.type) : send(res, 404, '');
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const { text, type } = await readUpload(req);
        const existed = documents.has(path);
        documents.set(path, { text, type, lastModified: Date.now() });
        return send(res, existed ? 200 : 201, { source: { contentUrl: `https://content.da.live${path}` } });
      }
      if (req.method === 'DELETE') {
        removed.push({ kind: 'source', path });
        return send(res, documents.delete(path) ? 204 : 404, '');
      }
    }
    // admin.hlx.page: /{action}/{org}/{site}/{ref}/{path}
    const live = (adminPath) => published.some((p) => p.path === adminPath) && !removed.some((r) => r.kind === 'live' && r.path === adminPath);
    if (kind === 'status' && req.method === 'GET') return send(res, 200, { live: { status: live(path) ? 200 : 404 } });
    if ((kind === 'preview' || kind === 'live') && req.method === 'DELETE') {
      // as admin.hlx.page: not while the DA source exists (/{org}/{site}/{ref}/x → /{org}/{site}/x)
      const sourcePath = path.replace(/^(\/[^/]+\/[^/]+)\/[^/]+/, '$1');
      if (documents.has(sourcePath.endsWith('.json') ? sourcePath : `${sourcePath}.html`)) {
        res.writeHead(403, { ...cors, 'x-error': '[admin] delete not allowed while source exists.' });
        return res.end();
      }
      removed.push({ kind, path });
      return send(res, 204, '');
    }
    if ((kind === 'preview' || kind === 'live') && req.method === 'POST') {
      const contentSource = req.headers['x-content-source-authorization'] === req.headers.authorization;
      (kind === 'live' ? published : previews).push({ path, contentSource });
      return contentSource ? send(res, 200, { preview: { status: 200 } }) : send(res, 401, '');
    }
    return send(res, 404, '');
  });
  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });
  return {
    server, documents, previews, published, removed, url: `http://localhost:${port}`,
  };
}
