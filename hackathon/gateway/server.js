// Runs the workflow gateway locally on Node. The gateway itself (handler.js) is runtime-neutral.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createGateway } from './handler.js';
import FileStore from './file-store.js';
import {
  createLogger, HACKATHON_DIR, loadEnv, serveHandler,
} from '../lib/node.js';

loadEnv();
const log = createLogger('gateway');
const port = Number(process.env.GATEWAY_PORT || 8787);
const configPath = resolve(HACKATHON_DIR, process.env.AUTOMATIONS_CONFIG || 'config/automations.json');

const gateway = await createGateway({
  config: JSON.parse(readFileSync(configPath, 'utf8')),
  store: new FileStore(resolve(HACKATHON_DIR, process.env.GATEWAY_DATA_DIR || '.data')),
  env: process.env,
  log,
  waitUntil: (promise) => promise.catch((e) => log('background task failed', { message: e.message })),
});

serveHandler(gateway.handle, {
  port,
  log,
  maxBodyBytes: Number(process.env.MAX_SUBMISSION_BYTES || 25 * 1024 * 1024),
  onListen: () => log(`listening on http://localhost:${port} (automations: ${configPath})`),
});
