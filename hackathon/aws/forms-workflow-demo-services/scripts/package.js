/*
 * Builds dist/forms-workflow-demo-services.zip: the two handlers and the hackathon modules they
 * import, in the repository's layout, so no bundler is needed (the AWS SDK is in the Lambda
 * runtime). Handlers:
 *   aws/forms-workflow-demo-services/src/mocks.handler
 *   aws/forms-workflow-demo-services/src/acme-fraud.handler
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync, mkdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hackathon = join(here, '../../..');
const dist = join(here, '../dist');
const stage = join(dist, 'stage');
const zip = join(dist, 'forms-workflow-demo-services.zip');

export const FILES = [
  'aws/forms-workflow-demo-services/src/function-url.js',
  'aws/forms-workflow-demo-services/src/mocks.js',
  'aws/forms-workflow-demo-services/src/acme-fraud.js',
  'mocks/apps.js',
  'lib/mcp-server.js',
  'agents/acme-fraud-check/handler.js',
  'agents/acme-fraud-check/mcp.js',
  'agents/acme-fraud-check/assess.js',
  'demo/data/policies.json',
];

rmSync(dist, { recursive: true, force: true });
FILES.forEach((file) => {
  mkdirSync(dirname(join(stage, file)), { recursive: true });
  cpSync(join(hackathon, file), join(stage, file));
});
writeFileSync(join(stage, 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`);

// every import resolves inside the package (a file missing from FILES fails here)
await import(pathToFileURL(join(stage, 'aws/forms-workflow-demo-services/src/mocks.js')));
await import(pathToFileURL(join(stage, 'aws/forms-workflow-demo-services/src/acme-fraud.js')));

execFileSync('zip', ['-qr', zip, '.'], { cwd: stage });
// eslint-disable-next-line no-console
console.log(`${zip} (${FILES.length} files)`);
