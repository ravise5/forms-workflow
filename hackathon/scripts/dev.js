// Starts the local services: demo pages, gateway, Acme Fraud Check agent and engine simulator.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HACKATHON_DIR, loadEnv } from '../lib/node.js';
import ensureEnv from './init-env.js';

export const SERVICES = [
  { name: 'web', script: 'scripts/static-server.js', portVar: 'DEMO_WEB_PORT' },
  { name: 'gateway', script: 'gateway/server.js', portVar: 'GATEWAY_PORT' },
  { name: 'fraud', script: 'agents/acme-fraud-check/server.js', portVar: 'ACME_FRAUD_PORT' },
  { name: 'engine', script: 'simulator/engine.js', portVar: 'SIM_PORT' },
];

const HEALTH_PATHS = {
  web: '/hackathon/demo/', gateway: '/health', fraud: '/health', engine: '/health',
};

export function startServices({ env = process.env, quiet = false } = {}) {
  return SERVICES.map(({ name, script }) => {
    const child = spawn(process.execPath, [join(HACKATHON_DIR, script)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const forward = (stream, out) => stream.on('data', (chunk) => {
      if (quiet) return;
      chunk.toString().split('\n').filter(Boolean).forEach((line) => out.write(`${line}\n`));
    });
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    child.on('exit', (code) => {
      if (code && !child.stopping) process.stderr.write(`[${name}] exited with code ${code}\n`);
    });
    return child;
  });
}

export function stopServices(children) {
  children.forEach((child) => {
    child.stopping = true;
    child.kill();
  });
}

export async function waitForServices(env = process.env, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  await Promise.all(SERVICES.map(async ({ name, portVar }) => {
    const url = `http://localhost:${env[portVar]}${HEALTH_PATHS[name]}`;
    for (;;) {
      try {
        // eslint-disable-next-line no-await-in-loop
        if ((await fetch(url)).ok) return;
      } catch (e) {
        // not up yet
      }
      if (Date.now() > deadline) throw new Error(`${name} did not start (${url})`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
  }));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (ensureEnv()) process.stdout.write('Created hackathon/.env with new secrets.\n');
  loadEnv();
  const children = startServices();
  const stop = () => {
    stopServices(children);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  waitForServices().then(() => {
    const { env } = process;
    process.stdout.write(`
  Demo ready
    Maya (claim form):        http://localhost:${env.DEMO_WEB_PORT}/hackathon/demo/claim.html
    Ana's inbox (simulator):  http://localhost:${env.SIM_PORT}/
    Workflow gateway:         ${env.GATEWAY_PUBLIC_URL}/adobe/forms/af/
    Acme Fraud Check (MCP):   ${env.ACME_FRAUD_MCP_URL}
  Press Ctrl+C to stop.

`);
  }).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    stop();
  });
}
