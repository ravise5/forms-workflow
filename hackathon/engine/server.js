// Runs the local workflow engine on Node.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLlm } from '../packages/workflow-runtime/src/llm.js';
import {
  createLogger, HACKATHON_DIR, loadEnv, readJsonFile, requireEnv, serveHandler, writeJsonFile,
} from '../lib/node.js';
import { walkSteps } from '../packages/workflow-runtime/src/definition.js';
import { createEngine } from './engine.js';
import { createAgentRunner } from '../packages/workflow-runtime/src/agent.js';
import { createAssessor, createLookup } from '../packages/workflow-runtime/src/steps.js';

loadEnv();
const log = createLogger('engine');
const port = Number(process.env.ENGINE_PORT || 8790);
const stateFile = join(resolve(HACKATHON_DIR, process.env.GATEWAY_DATA_DIR || '.data'), 'engine', 'state.json');
const llm = createLlm(process.env);

// The pre-configured claims automation (config/automations.json, auto_claims_fnol) posts to
// /webhook. Its review form URL comes from REVIEW_FORM_URL so test ports work.
function loadStaticWorkflow() {
  const { AUTO_CLAIMS_FNOL_WEBHOOK_SECRET: webhookSecret, AUTO_CLAIMS_FNOL_ENGINE_KEY: engineKey } = process.env;
  if (!webhookSecret || !engineKey) return null;
  const definition = JSON.parse(readFileSync(join(HACKATHON_DIR, 'workflows/claims-triage.json'), 'utf8'));
  walkSteps(definition.steps, (step) => {
    if (step.type === 'human_review' && process.env.REVIEW_FORM_URL) step.form = process.env.REVIEW_FORM_URL;
  });
  return {
    id: 'static-claims',
    static: true,
    name: `${definition.name} (pre-configured)`,
    automationId: 'auto_claims_fnol',
    definition,
    active: true,
    gatewayUrl: process.env.GATEWAY_PUBLIC_URL || 'http://localhost:8787',
    secrets: { webhookSecret, engineKey },
  };
}

const engine = await createEngine({
  state: readJsonFile(stateFile, {}),
  save: (state) => writeJsonFile(stateFile, state),
  env: { ...process.env, ENGINE_ADMIN_KEY: requireEnv('ENGINE_ADMIN_KEY'), ENGINE_MASTER_KEY: requireEnv('ENGINE_MASTER_KEY') },
  steps: {
    assess: createAssessor({ llm, log }),
    runAgent: createAgentRunner({ llm }),
    lookup: createLookup(resolve(HACKATHON_DIR, process.env.ENGINE_TABLES_DIR || 'demo/data')),
  },
  staticWorkflow: loadStaticWorkflow(),
  log,
});

serveHandler(engine.handle, {
  port,
  log,
  onListen: () => {
    log(`management API http://localhost:${port}/api, executions http://localhost:${port}/`);
    log(llm ? `ai_assess steps use ${llm.label}; rule-based logic if a call fails` : 'no LLM provider configured: ai_assess steps use rule-based logic (no AI)');
  },
});
