/*
 * Local stand-in for the site (like `aem up`) and for the DA admin source API:
 *  - Serves the demo pages, the Form Automations app (/tools/form-automations.html) and the site
 *    code they load (blocks, scripts, styles). Nothing else in the repository is served.
 *  - Listens on DEMO_WEB_PORT (3001) and on EW_APP_PORT (3000), where Experience Workspace loads
 *    the app from with ?ref=local.
 *  - /dev-content/list/{path} and /dev-content/source/{path}: a small subset of the DA admin API
 *    (https://admin.da.live/list|source/{org}/{site}/{path}) used by the app to read forms and to
 *    bind an automation to a form. Writes go to .data/content/ as overrides of the committed
 *    fixtures, so `npm run reset` restores them. Requires the admin dev token.
 */
import http from 'node:http';
import {
  createReadStream, existsSync, mkdirSync, readdirSync, statSync, writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  dirname, extname, join, normalize, resolve, sep,
} from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { deliverSheet } from '../lib/sheets.js';
import {
  bindHost, createLogger, HACKATHON_DIR, loadEnv, readBody, REPO_ROOT, sendJson,
} from '../lib/node.js';

loadEnv();
const log = createLogger('web');
const port = Number(process.env.DEMO_WEB_PORT || 3001);
// Experience Workspace loads apps from http://localhost:3000 with ?ref=local (like `aem up`)
const appPort = Number(process.env.EW_APP_PORT ?? 3000);
const siteUrls = {
  'http://localhost:8787': (process.env.GATEWAY_PUBLIC_URL || 'http://localhost:8787').replace(/\/$/, ''),
  'http://localhost:8790': (process.env.ENGINE_PUBLIC_URL || `http://localhost:${process.env.ENGINE_PORT || 8790}`).replace(/\/$/, ''),
  'http://localhost:8792': (process.env.MOCKS_URL || `http://localhost:${process.env.MOCKS_PORT || 8792}`).replace(/\/$/, ''),
};
// pages link to the server that served them (3001, or 3000 for Experience Workspace)
const urlsFor = (listenPort) => ({ ...siteUrls, 'http://localhost:3001': `http://localhost:${listenPort}` });
const contentDir = join(resolve(HACKATHON_DIR, process.env.GATEWAY_DATA_DIR || '.data'), 'content');

// Only what the pages need: never the rest of the repository (e.g. LoginAuth.json, .env).
const ALLOWED_PREFIXES = ['/hackathon/demo/', '/tools/form-automations', '/blocks/', '/scripts/', '/styles/', '/fonts/', '/icons/'];
const CONTENT_FOLDER = '/hackathon/demo/forms/';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function safePath(path, root) {
  const segments = path.split('/');
  // never serve dotfiles or traverse out of the allowed folders
  if (segments.some((s) => s.startsWith('.'))) return null;
  const file = normalize(join(root, ...segments));
  return file.startsWith(root) && !file.includes(`${sep}node_modules${sep}`) ? file : null;
}

function resolveFile(pathname) {
  try {
    const path = decodeURIComponent(pathname);
    if (path !== '/favicon.ico' && !ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) return null;
    if (path.startsWith(CONTENT_FOLDER)) {
      const override = safePath(path, contentDir);
      if (override && existsSync(override)) return override;
    }
    let file = safePath(path, REPO_ROOT);
    if (!file) return null;
    if (statSync(file).isDirectory()) file = join(file, 'index.html');
    return statSync(file).isFile() && TYPES[extname(file)] ? file : null;
  } catch (e) {
    return null;
  }
}

function authorized(req) {
  const provided = Buffer.from((req.headers.authorization || '').replace(/^Bearer /, ''));
  const expected = Buffer.from(process.env.ADMIN_DEV_TOKEN || '');
  return expected.length > 0 && provided.length === expected.length && timingSafeEqual(provided, expected);
}

// Accepts the DA source API body (multipart with a "data" file) or a raw JSON body.
async function readContentBody(req) {
  const body = await readBody(req, 1024 * 1024);
  const type = req.headers['content-type'] || '';
  if (type.startsWith('multipart/form-data')) {
    const form = await new Response(body, { headers: { 'content-type': type } }).formData();
    const data = form.get('data');
    return typeof data === 'string' ? data : data.text();
  }
  return body.toString('utf8');
}

async function devContent(req, res, pathname, urls) {
  if (!authorized(req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  const [, , kind, ...rest] = pathname.split('/');
  const path = `/${rest.map(decodeURIComponent).join('/')}`;
  if (!path.startsWith(CONTENT_FOLDER) && `${path}/` !== CONTENT_FOLDER) {
    sendJson(res, 403, { error: `Only ${CONTENT_FOLDER} is available locally` });
    return;
  }
  if (kind === 'list' && req.method === 'GET') {
    const folder = safePath(CONTENT_FOLDER, REPO_ROOT);
    const items = readdirSync(folder).filter((name) => name.endsWith('.json')).map((name) => {
      const override = join(contentDir, CONTENT_FOLDER, name);
      const file = existsSync(override) ? override : join(folder, name);
      return {
        path: `${CONTENT_FOLDER}${name}`, name: name.replace(/\.json$/, ''), ext: 'json', lastModified: statSync(file).mtimeMs,
      };
    });
    sendJson(res, 200, items);
    return;
  }
  if (kind === 'source' && path.endsWith('.json')) {
    if (req.method === 'GET') {
      const file = resolveFile(path);
      if (!file) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      res.writeHead(200, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' });
      createReadStream(file).pipe(res);
      return;
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const text = await readContentBody(req);
      try {
        JSON.parse(text);
      } catch (e) {
        sendJson(res, 400, { error: 'Body must be JSON' });
        return;
      }
      const target = safePath(path, contentDir);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
      log(`content updated: ${path}`);
      sendJson(res, 201, { source: { contentUrl: `${urls['http://localhost:3001']}${path}` } });
      return;
    }
  }
  sendJson(res, 404, { error: 'not_found' });
}

// Smoke tests only: a stand-in DA App SDK and DA/IMS/preview endpoints (scripts/fake-da.js)
const testMeta = [['da-sdk', process.env.DA_SDK_URL], ['da-admin', process.env.DA_ADMIN_URL], ['aem-admin', process.env.AEM_ADMIN_URL]];

function localize(html, file, urls) {
  let text = Object.entries(urls).reduce((out, [from, to]) => out.replaceAll(from, to), html);
  if (file.includes(`${sep}tools${sep}`)) {
    // the app finds the local gateway through this tag; on a real site it uses its default
    const meta = [['workflow-gateway', `${urls['http://localhost:8787']}/adobe/forms/af/`], ['pages-ref', process.env.EW_PAGES_REF], ...testMeta]
      .filter(([, content]) => content)
      .map(([name, content]) => `  <meta name="${name}" content="${content}">\n`).join('');
    text = text.replace('</head>', `${meta}</head>`);
  }
  return text;
}

const handler = (listenPort) => async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  const urls = urlsFor(listenPort);
  try {
    if (pathname === '/') {
      res.writeHead(302, { location: '/hackathon/demo/' }).end();
      return;
    }
    if (pathname.startsWith('/dev-content/')) {
      await devContent(req, res, pathname, urls);
      return;
    }
    // like `aem up`: /tools/form-automations serves /tools/form-automations.html
    const file = resolveFile(pathname) || (extname(pathname) ? null : resolveFile(`${pathname}.html`));
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    const headers = { 'content-type': TYPES[extname(file)], 'cache-control': 'no-store' };
    if (file.endsWith('.html') && (file.includes(`${sep}hackathon${sep}demo${sep}`) || file.includes(`${sep}tools${sep}`))) {
      res.writeHead(200, headers).end(localize(await readFile(file, 'utf8'), file, urls));
      return;
    }
    if (file.endsWith('.json')) {
      const { status, body } = deliverSheet(await readFile(file, 'utf8'), searchParams.getAll('sheet'));
      res.writeHead(status, headers).end(body);
      return;
    }
    res.writeHead(200, headers);
    createReadStream(file).pipe(res);
  } catch (e) {
    log('request failed', { message: e.message });
    sendJson(res, e.status || 500, { error: 'internal_error' });
  }
};

http.createServer(handler(port)).listen(port, bindHost(), () => log(`demo pages http://localhost:${port}/hackathon/demo/`));

if (appPort && appPort !== port) {
  const server = http.createServer(handler(appPort));
  server.on('error', (e) => {
    // e.g. `aem up` already runs on 3000: the demo keeps working on DEMO_WEB_PORT
    log(`port ${appPort} unavailable (${e.code}): Experience Workspace ?ref=local won't load the app from this server`);
  });
  server.listen(appPort, bindHost(), () => log(`Experience Workspace (?ref=local) http://localhost:${appPort}/tools/form-automations.html`));
}
