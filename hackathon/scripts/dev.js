// Starts the local services and seeds the demo connections.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HACKATHON_DIR, loadEnv } from '../lib/node.js';
import ensureEnv from './init-env.js';
import { seedDemo } from './seed.js';

export const SERVICES = [
  {
    name: 'web', script: 'scripts/static-server.js', portVar: 'DEMO_WEB_PORT', health: '/hackathon/demo/',
  },
  {
    name: 'gateway', script: 'gateway/server.js', portVar: 'GATEWAY_PORT', health: '/health',
  },
  {
    name: 'engine', script: 'engine/server.js', portVar: 'ENGINE_PORT', health: '/health',
  },
  {
    name: 'fraud', script: 'agents/acme-fraud-check/server.js', portVar: 'ACME_FRAUD_PORT', health: '/health',
  },
  {
    name: 'mocks', script: 'mocks/server.js', portVar: 'MOCKS_PORT', health: '/health',
  },
];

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
  await Promise.all(SERVICES.map(async ({ name, portVar, health }) => {
    const url = `http://localhost:${env[portVar]}${health}`;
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
  await seedDemo(env, (message) => process.stdout.write(`[seed] ${message}\n`));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { created, added } = ensureEnv();
  if (created) process.stdout.write('Created hackathon/.env with new secrets.\n');
  if (added.length) process.stdout.write(`Added ${added.join(', ')} to hackathon/.env.\n`);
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
    const web = `http://localhost:${env.DEMO_WEB_PORT}`;
    process.stdout.write(`
  Demo ready
    Raj (Form Automations app):  ${web}/tools/form-automations.html#token=${env.ADMIN_DEV_TOKEN}
    Raj, in Experience Workspace: https://da.live/app/${env.EW_SITE || '{org}/{site}'}/tools/form-automations?ref=local (Chrome; set EW_SITE in .env)
    Maya (claim form):           ${web}/hackathon/demo/claim.html
    Ana (Slack, email, Salesforce mocks): ${env.MOCKS_URL}/
    Engine executions:           ${env.ENGINE_PUBLIC_URL}/
    Keys to paste in Act 1: MOCK_HUBSPOT_TOKEN (HubSpot MCP) and MOCK_POLICY_ADMIN_KEY (Acme Policy Admin REST) in hackathon/.env
  Press Ctrl+C to stop.

`);
  }).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    stop();
  });
}
