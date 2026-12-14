/*
 * Engine adapter interface. The gateway manages workflows in an engine only through this
 * interface, so the engine can change (local engine now; Workfront Fusion when the sandbox is
 * provisioned) without touching the app or the event contract.
 *
 * @typedef {Object} WorkflowSpec
 * @property {string} automationId
 * @property {string} name
 * @property {Object} definition     - forms-workflow/v1
 * @property {string} webhookSecret  - Standard Webhooks secret the engine verifies events with
 * @property {string} engineKey      - Key the engine uses to call the gateway for this automation
 * @property {string} gatewayUrl     - Gateway origin the engine calls back
 *
 * @typedef {Object} EngineAdapter
 * @property {Object} info - {type, label, available, verified, notes[]}
 * @property {(spec: WorkflowSpec) => Promise<{workflowId, webhookUrl, version}>} createWorkflow
 * @property {(workflowId: string, spec: WorkflowSpec) => Promise<{workflowId, webhookUrl, version}>} updateWorkflow
 * @property {(workflowId: string) => Promise<void>} activate
 * @property {(workflowId: string) => Promise<void>} deactivate
 * @property {(workflowId: string) => Promise<Object>} deleteWorkflow - the workflow and its
 *   versions; runs stay
 * @property {(workflowId: string, event: Object) => Promise<{runId}>} testRun
 *   Runs the workflow once with a (signed or unsigned) sample event, even when inactive.
 * @property {(query: {workflowId?, limit?}) => Promise<Array>} listRuns
 * @property {(runId: string) => Promise<Object>} getRun - {id, status, steps[], ...}
 */
import { createFusionAdapter } from './fusion.js';
import { createLocalAdapter } from './local.js';

export function createEngineAdapter(env, { fetchImpl } = {}) {
  const type = env.ENGINE_TYPE || 'local';
  if (type === 'local') return createLocalAdapter(env, { fetchImpl });
  if (type === 'fusion') return createFusionAdapter(env, { fetchImpl });
  throw new Error(`Unknown ENGINE_TYPE "${type}"`);
}

/**
 * Adapters the app can show, with what's available. A queue-driven engine in use (the workflow
 * runtime in AWS, `webhooks: false`) is the only one shown.
 */
export function describeEngines(env, current) {
  if (current?.webhooks === false) return [{ ...current, selected: true }];
  return [createLocalAdapter(env).info, createFusionAdapter(env).info].map((info) => ({
    ...info, selected: info.type === (env.ENGINE_TYPE || 'local'),
  }));
}
