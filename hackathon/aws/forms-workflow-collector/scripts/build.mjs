/*
 * Builds (and with --deploy, deploys) the project's own collector: the aem-forms-collector
 * checkout in FSS_COLLECTOR_DIR (garage-week branch with the workflow patches and the shared
 * library 1.7.0-workflow.2 installed) with this folder's Function URL adapter.
 *
 *   node scripts/build.mjs             build and validate the bundle (no AWS call)
 *   node scripts/build.mjs --deploy    deploy vega--forms-workflow-collector (Forms dev account)
 *
 * The deploy uses the default AWS credentials; it doesn't create routes, update package
 * parameters or secrets, or test through API Gateway. The Function URL is created separately.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const HACKATHON = resolve(HERE, '..', '..');
const REGION = 'ap-south-1';
const SITE_HOSTS = '^[a-z0-9-]+--forms-workflow--ravise5\\.aem\\.(page|live)$';

function collectorDir() {
  const env = existsSync(join(HACKATHON, '.env')) ? readFileSync(join(HACKATHON, '.env'), 'utf8') : '';
  const value = process.env.FSS_COLLECTOR_DIR || /^FSS_COLLECTOR_DIR=(.*)$/m.exec(env)?.[1]?.trim();
  if (!value || !existsSync(join(resolve(HACKATHON, value), 'src', 'index.js'))) {
    throw new Error('Set FSS_COLLECTOR_DIR (hackathon/.env) to the aem-forms-collector checkout');
  }
  return resolve(HACKATHON, value);
}

const dir = collectorDir();
const target = join(dir, 'src', 'forms-workflow');
mkdirSync(target, { recursive: true });
copyFileSync(join(HACKATHON, 'lib', 'fss-edge.js'), join(target, 'fss-edge.js'));
copyFileSync(join(HERE, 'function-url.js'), join(target, 'function-url.js'));
copyFileSync(join(HERE, 'adapter.js'), join(target, 'adapter.js'));
const exclude = join(dir, '.git', 'info', 'exclude');
if (existsSync(exclude) && !readFileSync(exclude, 'utf8').includes('src/forms-workflow/')) {
  appendFileSync(exclude, '\nsrc/forms-workflow/\n');
}

const args = ['hedy', '-v', '--adapter-file', './src/forms-workflow/adapter.js',
  '--name', // helix-deploy fills in the package version
  // eslint-disable-next-line no-template-curly-in-string
  'vega/forms-workflow-collector@${version}', '--memory', '1024',
  '-p', `WORKFLOW_FORM_HOSTS=${SITE_HOSTS}`];
if (process.argv.includes('--deploy')) {
  const account = execFileSync('aws', ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'], { encoding: 'utf8' }).trim();
  args.push(
    '--deploy',
    '--target',
    'aws',
    '--aws-region',
    REGION,
    '--aws-create-routes',
    'false',
    '--aws-deploy-bucket',
    `helix-deploy-bucket-${account}`,
    '--aws-role',
    `arn:aws:iam::${account}:role/vega-service-role-forms-workflow-collector`,
    '-p',
    `AWS_FORMS_SNS_TOPIC=arn:aws:sns:${REGION}:${account}:form-submission.fifo`,
    '-p',
    `ATTACHMENTS_BUCKET=forms-workflow-attachments-${account}-${REGION}`,
  );
}
const run = spawnSync('npx', args, { cwd: dir, stdio: 'inherit', env: { ...process.env, AWS_REGION: REGION } });
process.exit(run.status ?? 1);
