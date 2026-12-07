// Node-only helpers shared by the local services.
import { existsSync } from 'node:fs';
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
