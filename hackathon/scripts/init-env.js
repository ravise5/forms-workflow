// Creates hackathon/.env from .env.example with generated secrets, or adds missing keys to it.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateKey } from '../packages/workflow-runtime/src/crypto-box.js';
import { generateSecret } from '../lib/webhooks.js';
import { HACKATHON_DIR } from '../lib/node.js';

const ENV_FILE = join(HACKATHON_DIR, '.env');

const fill = (text) => text
  .replace(/__WEBHOOK_SECRET__/g, () => generateSecret())
  .replace(/__KEY32__/g, () => generateKey())
  .replace(/__RANDOM__/g, () => randomBytes(24).toString('base64url'));

const keyOf = (line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1];

/**
 * @returns {{created: boolean, added: string[]}}
 */
export default function ensureEnv({ force = false } = {}) {
  const template = readFileSync(join(HACKATHON_DIR, '.env.example'), 'utf8');
  if (!existsSync(ENV_FILE) || force) {
    writeFileSync(ENV_FILE, fill(template), { mode: 0o600 });
    return { created: true, added: [] };
  }
  const current = readFileSync(ENV_FILE, 'utf8');
  const present = new Set(current.split('\n').map(keyOf).filter(Boolean));
  const missing = template.split('\n').filter((line) => keyOf(line) && !present.has(keyOf(line)));
  if (missing.length) {
    writeFileSync(ENV_FILE, `${current.replace(/\n*$/, '\n')}\n# Added by npm run init\n${fill(missing.join('\n'))}\n`, { mode: 0o600 });
  }
  return { created: false, added: missing.map(keyOf) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { created, added } = ensureEnv({ force: process.argv.includes('--force') });
  let message = `${ENV_FILE} is up to date (use --force to regenerate).`;
  if (created) message = `Created ${ENV_FILE} with new secrets.`;
  else if (added.length) message = `Added ${added.join(', ')} to ${ENV_FILE}.`;
  // eslint-disable-next-line no-console
  console.log(message);
}
