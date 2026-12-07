// Serves the demo pages and the site code they load (blocks, scripts, styles), like `aem up` would.
import http from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  extname, join, normalize, sep,
} from 'node:path';
import {
  bindHost, createLogger, loadEnv, REPO_ROOT,
} from '../lib/node.js';

loadEnv();
const log = createLogger('web');
const port = Number(process.env.DEMO_WEB_PORT || 3001);
const gatewayUrl = (process.env.GATEWAY_PUBLIC_URL || 'http://localhost:8787').replace(/\/$/, '');
const simulatorUrl = `http://localhost:${process.env.SIM_PORT || 8790}`;
const webUrl = `http://localhost:${port}`;

// Only what the demo pages need: never the rest of the repository (e.g. LoginAuth.json, .env).
const ALLOWED_PREFIXES = ['/hackathon/demo/', '/blocks/', '/scripts/', '/styles/', '/fonts/', '/icons/'];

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

function resolveFile(pathname) {
  try {
    const path = decodeURIComponent(pathname);
    if (path !== '/favicon.ico' && !ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) return null;
    const segments = path.split('/');
    // never serve dotfiles or traverse out of the allowed folders
    if (segments.some((s) => s.startsWith('.'))) return null;
    let file = normalize(join(REPO_ROOT, ...segments));
    if (!file.startsWith(REPO_ROOT) || file.includes(`${sep}node_modules${sep}`)) return null;
    if (statSync(file).isDirectory()) file = join(file, 'index.html');
    return statSync(file).isFile() && TYPES[extname(file)] ? file : null;
  } catch (e) {
    return null;
  }
}

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/') {
    res.writeHead(302, { location: '/hackathon/demo/' }).end();
    return;
  }
  const file = resolveFile(pathname);
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  const headers = { 'content-type': TYPES[extname(file)], 'cache-control': 'no-store' };
  if (file.endsWith('.html') && file.includes(`${sep}hackathon${sep}demo${sep}`)) {
    // demo pages default to the standard local ports; point them at the configured services
    const html = (await readFile(file, 'utf8'))
      .replaceAll('http://localhost:8787', gatewayUrl)
      .replaceAll('http://localhost:8790', simulatorUrl)
      .replaceAll('http://localhost:3001', webUrl);
    res.writeHead(200, headers).end(html);
    return;
  }
  res.writeHead(200, headers);
  createReadStream(file).pipe(res);
}).listen(port, bindHost(), () => log(`demo pages http://localhost:${port}/hackathon/demo/`));
