// Runs the workflow gateway locally on Node. The gateway itself (handler.js) is runtime-neutral.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createGateway } from './handler.js';
import FileStore from './file-store.js';
import {
  bindHost, createLogger, HACKATHON_DIR, loadEnv, readBody, sendJson,
} from '../lib/node.js';

loadEnv();
const log = createLogger('gateway');
const port = Number(process.env.GATEWAY_PORT || 8787);
const configPath = resolve(HACKATHON_DIR, process.env.AUTOMATIONS_CONFIG || 'config/automations.json');
const maxBodyBytes = Number(process.env.MAX_SUBMISSION_BYTES || 25 * 1024 * 1024);

const gateway = createGateway({
  config: JSON.parse(readFileSync(configPath, 'utf8')),
  store: new FileStore(resolve(HACKATHON_DIR, process.env.GATEWAY_DATA_DIR || '.data')),
  env: process.env,
  log,
  waitUntil: (promise) => promise.catch((e) => log('background task failed', { message: e.message })),
});

http.createServer(async (req, res) => {
  try {
    const body = ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : await readBody(req, maxBodyBytes);
    const headers = new Headers();
    Object.entries(req.headers).forEach(([name, value]) => {
      if (typeof value === 'string') headers.set(name, value);
    });
    const request = new Request(new URL(req.url, `http://${req.headers.host || 'localhost'}`), {
      method: req.method, headers, body,
    });
    const response = await gateway.handle(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    if (e.status !== 413) log('request failed', { message: e.message });
    sendJson(res, e.status || 500, { error: e.status === 413 ? 'payload_too_large' : 'internal_error' });
  }
}).listen(port, bindHost(), () => log(`listening on http://localhost:${port} (automations: ${configPath})`));
