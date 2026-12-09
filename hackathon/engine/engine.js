/*
 * Local workflow engine: a stand-in for Workfront Fusion (or any engine) that runs
 * forms-workflow/v1 definitions with the generic interpreter.
 *
 *   POST /webhooks/{workflowId}   signed CloudEvents from the gateway (Standard Webhooks)
 *   POST /webhook                 pre-configured claims workflow (config/automations.json)
 *   /api/...                      management API used by the gateway's engine adapter
 *                                 (Authorization: Bearer ENGINE_ADMIN_KEY)
 *   GET  /                        executions page
 *
 * Workflow secrets (webhook secret, engine key) are encrypted at rest with ENGINE_MASTER_KEY.
 * Connections and agent credentials never reach the engine: steps call them through the gateway.
 */
import { createCryptoBox } from '../lib/crypto-box.js';
import { isSafeKey, own } from '../lib/own.js';
import { verify } from '../lib/webhooks.js';
import { validateDefinition } from '../workflow/definition.js';
import { resumeRun, startRun } from './interpreter.js';

const MAX_RUNS = 300;
const MAX_SEEN = 500;
const MAX_VERSIONS = 20;

class EngineError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  // eslint-disable-next-line no-bitwise
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function summarizeRun(run) {
  return {
    id: run.id,
    number: run.number,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    submissionId: run.submissionId,
    status: run.status,
    test: Boolean(run.test),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt || null,
    error: run.error || null,
  };
}

function publicRun(run, definition) {
  return {
    ...summarizeRun(run),
    version: run.version || null,
    waitingFor: run.waiting ? { stepId: run.waiting.step.id, name: run.waiting.step.name } : null,
    steps: run.steps,
    definition: definition || null,
  };
}

/** The definition a run executed: its workflow version, or the current one for older runs. */
function definitionOf(workflow, run) {
  if (!workflow) return null;
  return own(workflow.definitions, String(run.version)) || workflow.definition;
}

/**
 * @param {Object} options
 * @param {Object} options.state - Persisted state ({counter, workflows, runs})
 * @param {Function} options.save - Persists state
 * @param {Object} options.env
 * @param {Object} options.steps - {assess, lookup} implementations (engine/steps.js)
 * @param {Object} [options.staticWorkflow] - Pre-configured workflow served at /webhook
 */
export async function createEngine({
  state, save, env, steps, staticWorkflow, fetchImpl = (...args) => fetch(...args), log = () => {},
}) {
  if (!env.ENGINE_ADMIN_KEY) throw new Error('ENGINE_ADMIN_KEY is required');
  const box = await createCryptoBox(env.ENGINE_MASTER_KEY, 'engine-1');
  const publicUrl = (env.ENGINE_PUBLIC_URL || `http://localhost:${env.ENGINE_PORT || 8790}`).replace(/\/$/, '');
  state.counter ??= 1041;
  state.workflows ??= {};
  state.runs ??= [];
  const secretCache = new Map();
  let saveTimer = null;
  const persist = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save(state), 50);
  };

  async function secretsOf(workflow) {
    if (workflow.static) return workflow.secrets;
    if (!secretCache.has(workflow.id)) {
      secretCache.set(workflow.id, JSON.parse(await box.decrypt(workflow.secrets, `workflow:${workflow.id}`)));
    }
    return secretCache.get(workflow.id);
  }

  function getWorkflow(id) {
    if (staticWorkflow && id === staticWorkflow.id) return staticWorkflow;
    const workflow = own(state.workflows, id);
    if (!workflow) throw new EngineError(404, 'workflow_not_found', 'Workflow not found');
    return workflow;
  }

  async function gatewayDeps(workflow) {
    const { engineKey } = await secretsOf(workflow);
    const base = `${workflow.gatewayUrl.replace(/\/$/, '')}/adobe/forms/af`;
    const call = async (method, path, body) => {
      const response = await fetchImpl(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${engineKey}` },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60000),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(`${method} ${path.split('?')[0]} failed: HTTP ${response.status} ${result.message || ''}`.trim());
      }
      return result;
    };
    return {
      call,
      updateSubmission: (id, patch) => call('PATCH', `/submissions/${encodeURIComponent(id)}`, patch),
      createResumeLink: (body) => call('POST', '/resume-links', body),
      connectionAction: (id, action, payload) => call('POST', `/connections/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`, payload),
      assess: steps.assess,
      lookup: steps.lookup,
      runAgent: steps.runAgent,
    };
  }

  /** Gateway calls scoped to one submission (MCP tools are checked against its automation). */
  function withSubmission(deps, submissionId) {
    return {
      ...deps,
      listTools: async (connection) => (await deps.call('GET', `/connections/${encodeURIComponent(connection)}/tools?submissionId=${encodeURIComponent(submissionId)}`)).tools,
      callTool: (connection, tool, args, { stepId } = {}) => deps.call('POST', `/connections/${encodeURIComponent(connection)}/tools/${encodeURIComponent(tool)}`, {
        submissionId, stepId, arguments: args,
      }),
      callAction: (connection, action, input, { stepId } = {}) => deps.call('POST', `/connections/${encodeURIComponent(connection)}/actions/${encodeURIComponent(action)}`, {
        submissionId, stepId, input,
      }),
    };
  }

  async function execute(workflow, run, event, resume) {
    // MCP tool calls are made for the run's (original) submission, also after a review
    const deps = withSubmission(await gatewayDeps(workflow), resume ? run.submissionId : event.data.submissionId);
    const onTrace = (entry) => {
      if (entry.status !== 'running') log(`${run.id} #${run.number} ${entry.name}: ${entry.status}`, entry.detail ? { detail: entry.detail } : undefined);
      persist();
    };
    if (resume) {
      await resumeRun({
        run, event, deps, onTrace, definition: definitionOf(workflow, run),
      });
    } else {
      await startRun({
        definition: workflow.definition, event, run, deps, onTrace,
      });
    }
    if (run.status === 'failed') {
      log(`${run.id} failed`, { error: run.error });
      await deps.updateSubmission(run.submissionId, {
        status: 'FAILED',
        publicMessage: "We couldn't finish processing automatically. Our team will contact you.",
      }).catch((e) => log('could not report the failure', { message: e.message }));
    }
    persist();
  }

  function dispatch(workflow, event, { test = false } = {}) {
    const type = String(event?.type || '');
    if (!event?.data?.submissionId) throw new EngineError(400, 'invalid_event', 'Not a forms submission event');
    let run;
    let resume = false;
    if (type === 'com.adobe.forms.submission.created') {
      if (!workflow.active && !test) throw new EngineError(404, 'workflow_inactive', 'Workflow is not active');
      state.counter += 1;
      run = {
        id: `run_${state.counter}_${Date.now().toString(36)}`,
        number: state.counter,
        workflowId: workflow.id,
        workflowName: workflow.name,
        version: workflow.version || 1,
        test: test || Boolean(event.data.test),
        status: 'running',
        startedAt: new Date().toISOString(),
        steps: [],
      };
      state.runs.unshift(run);
      state.runs.splice(MAX_RUNS);
    } else if (type === 'com.adobe.forms.submission.resumed') {
      const resumeOf = event.data.correlation?.resumeOf;
      run = state.runs.find((r) => r.workflowId === workflow.id && r.status === 'waiting' && r.submissionId === resumeOf);
      if (!run) throw new EngineError(409, 'no_waiting_run', 'No run is waiting for this review');
      run.status = 'running';
      resume = true;
    } else {
      throw new EngineError(400, 'unsupported_event', `Unsupported event type ${type}`);
    }
    log(`${resume ? 'resuming' : 'starting'} ${run.id} for ${workflow.name}${run.test ? ' (test)' : ''}`, { submissionId: event.data.submissionId });
    execute(workflow, run, event, resume).catch((e) => log('run crashed', { message: e.message }));
    persist();
    return run;
  }

  async function webhook(request, workflow) {
    const body = await request.text();
    const { webhookSecret } = await secretsOf(workflow);
    try {
      await verify(webhookSecret, request.headers, body);
    } catch (e) {
      log('rejected webhook', { workflow: workflow.id, reason: e.message });
      throw new EngineError(401, 'invalid_signature', 'Invalid webhook signature');
    }
    const messageId = request.headers.get('webhook-id');
    workflow.seen ??= [];
    const seen = workflow.seen.find((s) => s.id === messageId);
    if (seen) return json(200, { executionId: seen.runId, duplicate: true });
    let event;
    try {
      event = JSON.parse(body);
    } catch (e) {
      throw new EngineError(400, 'invalid_json', 'Body is not JSON');
    }
    const run = dispatch(workflow, event);
    workflow.seen.unshift({ id: messageId, runId: run.id });
    workflow.seen.splice(MAX_SEEN);
    return json(202, { executionId: run.id });
  }

  async function readJson(request) {
    try {
      return await request.json();
    } catch (e) {
      throw new EngineError(400, 'invalid_body', 'Expected JSON');
    }
  }

  async function putWorkflow(request, id) {
    if (!/^[\w-]{1,80}$/.test(id) || !isSafeKey(id)) throw new EngineError(400, 'invalid_id', 'Invalid workflow id');
    const body = await readJson(request);
    const errors = validateDefinition(body.definition);
    if (errors.length) throw new EngineError(400, 'invalid_definition', errors.join('; '));
    const existing = own(state.workflows, id);
    if (!existing && (!body.webhookSecret || !body.engineKey)) {
      throw new EngineError(400, 'missing_secrets', 'webhookSecret and engineKey are required for a new workflow');
    }
    const now = new Date().toISOString();
    const version = (existing?.version || 0) + 1;
    // keep earlier versions so older runs can show the definition they executed
    const earlier = { ...(existing?.definitions || {}) };
    // workflows stored before versions were kept only have their current definition
    if (existing && !own(earlier, String(existing.version))) earlier[String(existing.version)] = existing.definition;
    const kept = Object.entries(earlier).sort(([a], [b]) => Number(b) - Number(a)).slice(0, MAX_VERSIONS - 1);
    const workflow = {
      id,
      name: body.name || body.definition.name,
      automationId: body.automationId || existing?.automationId || null,
      gatewayUrl: body.gatewayUrl || existing?.gatewayUrl,
      definition: body.definition,
      definitions: Object.fromEntries([[String(version), body.definition], ...kept]),
      active: existing?.active || false,
      version,
      secrets: existing?.secrets,
      seen: existing?.seen || [],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    if (!workflow.gatewayUrl) throw new EngineError(400, 'missing_gateway', 'gatewayUrl is required');
    if (body.webhookSecret || body.engineKey) {
      const current = existing ? await secretsOf(existing) : {};
      const secrets = {
        webhookSecret: body.webhookSecret || current.webhookSecret,
        engineKey: body.engineKey || current.engineKey,
      };
      workflow.secrets = await box.encrypt(JSON.stringify(secrets), `workflow:${id}`);
      secretCache.set(id, secrets);
    }
    state.workflows[id] = workflow;
    persist();
    log(`workflow ${id} saved (v${workflow.version})`);
    return json(200, describeWorkflow(workflow)); // eslint-disable-line no-use-before-define
  }

  function describeWorkflow(workflow) {
    return {
      id: workflow.id,
      name: workflow.name,
      automationId: workflow.automationId,
      active: workflow.active,
      version: workflow.version,
      webhookUrl: workflow.static ? `${publicUrl}/webhook` : `${publicUrl}/webhooks/${workflow.id}`,
      updatedAt: workflow.updatedAt,
    };
  }

  async function api(request, url, parts) {
    const header = request.headers.get('authorization') || '';
    if (!safeEqual(header.startsWith('Bearer ') ? header.slice(7) : '', env.ENGINE_ADMIN_KEY)) {
      throw new EngineError(401, 'unauthorized', 'Invalid engine admin key');
    }
    const { method } = request;
    const [resource, id, action] = parts;
    if (resource === 'workflows' && id) {
      if (method === 'PUT' && !action) return putWorkflow(request, id);
      const workflow = getWorkflow(id);
      if (method === 'GET' && !action) return json(200, describeWorkflow(workflow));
      if (method === 'DELETE' && !action && !workflow.static) {
        delete state.workflows[id];
        secretCache.delete(id);
        persist();
        return json(200, { deleted: true });
      }
      if (method === 'POST' && (action === 'activate' || action === 'deactivate') && !workflow.static) {
        workflow.active = action === 'activate';
        workflow.updatedAt = new Date().toISOString();
        persist();
        log(`workflow ${id} ${action}d`);
        return json(200, describeWorkflow(workflow));
      }
      if (method === 'POST' && action === 'test') {
        const { event } = await readJson(request);
        return json(202, { runId: dispatch(workflow, event, { test: true }).id });
      }
    }
    if (resource === 'runs' && method === 'GET') {
      if (id) {
        const run = state.runs.find((r) => r.id === id);
        if (!run) throw new EngineError(404, 'run_not_found', 'Run not found');
        const workflow = staticWorkflow?.id === run.workflowId ? staticWorkflow : own(state.workflows, run.workflowId);
        return json(200, publicRun(run, definitionOf(workflow, run)));
      }
      const workflowId = url.searchParams.get('workflowId');
      const limit = Math.min(Number(url.searchParams.get('limit') || 50), MAX_RUNS);
      return json(200, {
        runs: state.runs.filter((r) => !workflowId || r.workflowId === workflowId).slice(0, limit).map(summarizeRun),
      });
    }
    throw new EngineError(404, 'not_found', 'Not found');
  }

  async function route(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (url.pathname === '/health') return json(200, { ok: true });
    if (request.method === 'GET' && url.pathname === '/') {
      // eslint-disable-next-line no-use-before-define
      return new Response(renderPage(state.runs), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (request.method === 'POST' && url.pathname === '/webhook' && staticWorkflow) return webhook(request, staticWorkflow);
    if (request.method === 'POST' && parts[0] === 'webhooks' && parts.length === 2) {
      const workflow = own(state.workflows, parts[1]);
      if (!workflow) throw new EngineError(404, 'workflow_not_found', 'Workflow not found');
      return webhook(request, workflow);
    }
    if (parts[0] === 'api') return api(request, url, parts.slice(1));
    throw new EngineError(404, 'not_found', 'Not found');
  }

  return {
    async handle(request) {
      try {
        return await route(request);
      } catch (e) {
        if (e instanceof EngineError) return json(e.status, { error: e.code, message: e.message });
        log('unexpected error', { message: e.message });
        return json(500, { error: 'internal_error', message: 'Unexpected error' });
      }
    },
  };
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function renderPage(runs) {
  const items = runs.slice(0, 50).map((run) => `
    <li class="run ${escapeHtml(run.status)}">
      <div><strong>#${escapeHtml(run.number)}</strong> ${escapeHtml(run.workflowName)} · ${escapeHtml(run.submissionId)}
        · <span class="status">${escapeHtml(run.status)}</span>${run.test ? ' · <span class="test">test</span>' : ''}</div>
      <ol>${run.steps.map((s) => `<li class="${escapeHtml(s.status)}"><b>${escapeHtml(s.name)}</b>
        ${s.source ? `<span class="source">${escapeHtml(s.source.label)}</span>` : ''} ${escapeHtml(s.detail)}</li>`).join('')}</ol>
    </li>`).join('') || '<li class="empty">No executions yet.</li>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3">
<title>Local engine: executions</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; color: #222; }
  h1 { font-size: 1.4rem; } p.note { color: #555; }
  ul { list-style: none; padding: 0; } .run { border: 1px solid #ddd; border-radius: 6px; padding: 0.75rem; margin-bottom: 0.75rem; }
  .run.waiting { border-left: 4px solid #e68619; } .run.succeeded { border-left: 4px solid #2d9d78; } .run.failed { border-left: 4px solid #d7373f; }
  ol { margin: 0.5rem 0 0; padding-left: 1.2rem; font-size: 0.9rem; } li.failed { color: #d7373f; }
  .source { background: #eef; border-radius: 3px; padding: 0 0.3rem; font-size: 0.8rem; } .test { background: #fe9; padding: 0 0.3rem; }
  .empty { color: #777; }
</style></head>
<body><h1>Local engine: executions</h1>
<p class="note">Stand-in for the workflow engine (e.g. a Workfront Fusion scenario). Labels show what each step ran on.</p>
<ul>${items}</ul></body></html>`;
}
