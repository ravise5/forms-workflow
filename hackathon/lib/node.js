// Node-only helpers shared by the local services.
import {
  existsSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HACKATHON_DIR = fileURLToPath(new URL('..', import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Loads hackathon/.env into process.env. Variables already set in the environment win.
 */
export function loadEnv() {
  const file = fileURLToPath(new URL('../.env', import.meta.url));
  if (existsSync(file)) {
    process.loadEnvFile(file);
  }
}

// Services only listen on loopback unless BIND_HOST says otherwise.
export const bindHost = () => process.env.BIND_HOST || '127.0.0.1';

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable ${name}. Run "npm run init" in hackathon/ to create .env.`);
  }
  return value;
}

export function readBody(req, limit = Infinity) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function createLogger(name) {
  return (message, details) => {
    const time = new Date().toISOString().slice(11, 19);
    // eslint-disable-next-line no-console
    console.log(`${time} [${name}] ${message}${details ? ` ${JSON.stringify(details)}` : ''}`);
  };
}

/**
 * Serves a Web-standard handler (Request → Response) with node:http. NDJSON and event-stream
 * responses are streamed as they're produced; request.signal aborts when the client goes away.
 */
export function serveHandler(handle, {
  port, log, maxBodyBytes = 25 * 1024 * 1024, onListen,
}) {
  return http.createServer(async (req, res) => {
    const gone = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) gone.abort();
    });
    try {
      const body = ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : await readBody(req, maxBodyBytes);
      const headers = new Headers();
      Object.entries(req.headers).forEach(([name, value]) => {
        if (typeof value === 'string') headers.set(name, value);
      });
      const request = new Request(new URL(req.url, `http://${req.headers.host || 'localhost'}`), {
        method: req.method, headers, body, signal: gone.signal,
      });
      const response = await handle(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body && /ndjson|event-stream/.test(response.headers.get('content-type') || '')) {
        const reader = response.body.getReader();
        for (;;) {
          // eslint-disable-next-line no-await-in-loop
          const { value, done } = await reader.read();
          if (done) break;
          if (gone.signal.aborted) {
            reader.cancel().catch(() => {});
            break;
          }
          res.write(value);
        }
        res.end();
        return;
      }
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      if (e.status !== 413) log('request failed', { message: e.message });
      sendJson(res, e.status || 500, { error: e.status === 413 ? 'payload_too_large' : 'internal_error' });
    }
  }).listen(port, bindHost(), onListen);
}

export function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

export function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}
