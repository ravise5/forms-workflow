// Engine adapter for the local engine (hackathon/engine), over its management API.
import { HttpError } from '../http.js';

export function createLocalAdapter(env, { fetchImpl = (...args) => fetch(...args) } = {}) {
  const base = (env.ENGINE_URL || `http://localhost:${env.ENGINE_PORT || 8790}`).replace(/\/$/, '');
  const info = {
    type: 'local',
    label: 'Local engine (stand-in for Workfront Fusion)',
    available: Boolean(env.ENGINE_ADMIN_KEY),
    verified: true,
    notes: ['Runs forms-workflow/v1 definitions with the generic interpreter in hackathon/engine.'],
  };

  async function call(method, path, body) {
    let response;
    try {
      response = await fetchImpl(`${base}/api${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.ENGINE_ADMIN_KEY}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      throw new HttpError(502, 'engine_unreachable', `The workflow engine is unreachable: ${e.message}`);
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new HttpError(response.status === 404 ? 404 : 502, result.error || 'engine_error', `Engine: ${result.message || `HTTP ${response.status}`}`);
    }
    return result;
  }

  const deploy = async (workflowId, spec) => {
    const result = await call('PUT', `/workflows/${encodeURIComponent(workflowId)}`, {
      name: spec.name,
      automationId: spec.automationId,
      definition: spec.definition,
      webhookSecret: spec.webhookSecret,
      engineKey: spec.engineKey,
      gatewayUrl: spec.gatewayUrl,
    });
    return { workflowId: result.id, webhookUrl: result.webhookUrl, version: result.version };
  };

  return {
    info,
    createWorkflow: (spec) => deploy(`wf_${spec.automationId}`, spec),
    updateWorkflow: deploy,
    activate: (id) => call('POST', `/workflows/${encodeURIComponent(id)}/activate`, {}),
    deactivate: (id) => call('POST', `/workflows/${encodeURIComponent(id)}/deactivate`, {}),
    // the engine keeps the workflow's runs; their definitions go with it
    deleteWorkflow: (id) => call('DELETE', `/workflows/${encodeURIComponent(id)}`),
    testRun: async (id, event) => call('POST', `/workflows/${encodeURIComponent(id)}/test`, { event }),
    listRuns: async ({ workflowId, limit = 50 } = {}) => (await call('GET', `/runs?limit=${limit}${workflowId ? `&workflowId=${encodeURIComponent(workflowId)}` : ''}`)).runs,
    getRun: (runId) => call('GET', `/runs/${encodeURIComponent(runId)}`),
  };
}
