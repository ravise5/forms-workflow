// Creates hackathon/.env from .env.example with freshly generated secrets.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateSecret } from '../lib/webhooks.js';
import { HACKATHON_DIR } from '../lib/node.js';

const ENV_FILE = join(HACKATHON_DIR, '.env');

export default function ensureEnv({ force = false } = {}) {
  if (existsSync(ENV_FILE) && !force) {
    return false;
  }
  const content = readFileSync(join(HACKATHON_DIR, '.env.example'), 'utf8')
    .replace(/__WEBHOOK_SECRET__/g, () => generateSecret())
    .replace(/__RANDOM__/g, () => randomBytes(24).toString('base64url'));
  writeFileSync(ENV_FILE, content, { mode: 0o600 });
  return true;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const created = ensureEnv({ force: process.argv.includes('--force') });
  // eslint-disable-next-line no-console
  console.log(created ? `Created ${ENV_FILE} with new secrets.` : `${ENV_FILE} already exists (use --force to regenerate).`);
}
