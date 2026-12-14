/*
 * Admin API for the Form Automations app (under /adobe/forms/af/admin). Every route requires
 * an authenticated admin (auth.js). Secrets go in through this API and never come back out:
 * responses carry secret ids and masked values only.
 *
 *   GET    session                       who's signed in, engine, LLM and generator status
 *   GET    connections | secrets
 *   POST   connections                   app: {id, type, name, config, credential?}
 *                                        MCP: {type: 'mcp', name, url, auth: {type, headers?}, credential?, id?}
 *   PATCH|DELETE connections/{id}        PATCH (MCP): {name, description, url, auth, credential}
 *   PUT    connections/{id}/credential   {value}
 *   DELETE connections/{id}/credential
 *                                        REST: {type: 'rest', name, baseUrl, auth, defaultHeaders?, timeoutMs?, actions?, credential?}
 *   POST   connections/{id}/discover     MCP: list and remember the server's tools
 *   POST   connections/{id}/test         MCP: {tool, arguments} → {isError, result, durationMs}
 *                                        REST: {tool: <action>, arguments} → the request (masked) and response
 *   POST   connections/{id}/actions      REST: add an action;  PUT|DELETE connections/{id}/actions/{name}
 *   POST   connections/{id}/import-curl  REST: {command} → {action, notes} (parsing only, nothing saved)
 *   POST   connections/import-curl       {command} → a new connector's draft:
 *                                        {connector, action, credential: {found, label, masked}, notes}
 *                                        (then POST connections {type: 'rest', …, actions, curl: {command, storeCredential}})
 *   POST   automations/generate          {prompt, form, reviewFormUrl, generator}
 *   POST   automations/refine            {definition, instruction, form, generator} → new definition + changes
 *     generate and refine with "Accept: application/x-ndjson" stream what is happening, one JSON
 *     object per line: {phase: {id, label, detail?, expectedMs?, ai?, tone?}}…, then {result} or
 *     {error: {status, error, message}}. Closing the request cancels the LLM call.
 *   POST   automations/validate          {definition, form} → errors by step, requirements
 *   POST   automations/bind              {definition, stepId, connectionId, form} → the placeholder connected in place
 *   GET    automations   POST automations {name, form, prompt, definition, generationId, refinementIds}
 *   GET|PATCH automations/{id}            PATCH {name, definition, refinementIds, generationId?}
 *   DELETE automations/{id}               drafts and paused ones (409 while active): its engine
 *                                         workflow and versions, own secrets and generated draft;
 *                                         its runs stay (with its name) until they expire
 *   POST   automations/{id}/test         sample submission (multipart or JSON) → test run
 *   POST   automations/{id}/activate | automations/{id}/deactivate
 *   GET    runs?automationId=&limit=     GET runs/{submissionId}
 */
import { llmStatus } from '../packages/workflow-runtime/src/llm.js';
import { generateSecret } from '../lib/webhooks.js';
import {
  checkRequirements, collectReferences, RULE_ASSESS_TASKS, validateDefinition,
  validateDefinitionDetailed,
} from '../packages/workflow-runtime/src/definition.js';
import { diffDefinitions } from '../packages/workflow-runtime/src/diff.js';
import { migrated } from '../packages/workflow-runtime/src/migrate.js';
import { normalizeFormPath } from './config.js';
import { bindPlaceholder } from './generator/bind.js';
import { detectServices } from './generator/services.js';
import { describeTypes } from './connections.js';
import { describeEngines } from './engines/index.js';
import { PRESET_IDS, mockCredentialsIn, restPresets } from './presets.js';
import {
  HttpError, iso, isPlainObject, json, randomId, randomToken, readJson, requireString, sha256,
} from './http.js';

const RUN_STATUSES = {
  done: ['COMPLETED'],
  rejected: ['REJECTED'],
  waiting: ['IN_REVIEW', 'AWAITING_INPUT'],
  failed: ['FAILED', 'DELIVERY_FAILED'],
};

/**
 * What a finished run decided: the workflow's `decision.outcome` output when it sets one
 * (approved, rejected), else its final status (completed, rejected). A rejection is an outcome,
 * not a failure: the run succeeded.
 */
function runOutcome(submission) {
  const outcome = submission.outputs?.decision?.outcome;
  if (typeof outcome === 'string' && /^[a-z][a-z0-9_ -]{0,39}$/i.test(outcome)) return outcome.toLowerCase();
  return submission.status.toLowerCase();
}

function readForm(form) {
  if (!isPlainObject(form) || typeof form.path !== 'string' || !form.path.startsWith('/')) {
    throw new HttpError(400, 'invalid_body', 'form.path is required');
  }
  const fields = Array.isArray(form.fields) ? form.fields.slice(0, 200) : [];
  return {
    path: form.path.slice(0, 500),
    title: String(form.title || form.path).slice(0, 200),
    fields: fields.filter((f) => typeof f?.name === 'string').map((f) => ({
      name: f.name.slice(0, 100), label: String(f.label || f.name).slice(0, 200), fieldType: String(f.fieldType || '').slice(0, 50),
    })),
  };
}

function readUrl(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol)) return url.href;
  } catch (e) {
    // fall through
  }
  throw new HttpError(400, 'invalid_body', `${field} must be an http(s) URL`);
}

/**
 * The mock services' URL for "Ready to connect": MOCKS_URL in the local demo; DEMO_MOCKS_URL in
 * AWS, where the presets stay the real services and only the customer's systems are mocks.
 */
const mocksUrl = (env) => (env.MOCKS_URL || env.DEMO_MOCKS_URL || '').replace(/\/$/, '');

/** The mock REST API offered as a custom REST connector ("Ready to connect"). */
function mockRestSuggestions(env) {
  const mocks = mocksUrl(env);
  if (!mocks) return [];
  const where = mockCredentialsIn(env);
  const base = `${mocks}/policy-admin/v1`;
  return [{
    id: 'acme-policy-admin',
    type: 'rest',
    name: 'Acme Policy Admin',
    description: 'Acme\'s core policy system. REST only, no MCP server. Mock API: no AI.',
    baseUrl: base,
    auth: { type: 'api_key', in: 'header', name: 'x-api-key' },
    credentialHint: `MOCK_POLICY_ADMIN_KEY in ${where}`,
    // from the API's docs: paste into "Import from cURL"
    curl: [
      `curl ${base}/policies/{policyNumber} -H 'x-api-key: $MOCK_POLICY_ADMIN_KEY'`,
      `curl -X POST ${base}/claims/{claimId}/notes -H 'x-api-key: $MOCK_POLICY_ADMIN_KEY' -H 'content-type: application/json' `
        + '-d \'{"policyNumber": "{policyNumber}", "text": "{text}", "author": "AEM Forms workflow"}\'',
    ],
  }];
}

/**
 * Mock MCP servers that aren't seeded, offered in the app ("Ready to connect"). The mock Slack,
 * email and Salesforce servers only in the local demo: in AWS those are real services.
 */
function mockMcpSuggestions(env) {
  const mocks = mocksUrl(env);
  if (!mocks) return [];
  const where = mockCredentialsIn(env);
  return [
    {
      id: 'hubspot', name: 'HubSpot', description: 'Contacts in the Acme HubSpot CRM. Mock MCP server: no AI.', url: `${mocks}/hubspot/mcp`, credentialHint: `MOCK_HUBSPOT_TOKEN in ${where}`,
    },
    ...(env.MOCKS_URL ? [
      {
        id: 'slack-mcp', name: 'Slack MCP', description: 'Post messages to Slack channels. Mock MCP server.', url: `${mocks}/slack/mcp`, credentialHint: `MOCK_SLACK_WEBHOOK_TOKEN in ${where}`,
      },
      {
        id: 'email-mcp', name: 'Email MCP', description: 'Send email. Mock MCP server.', url: `${mocks}/email/mcp`, credentialHint: `MOCK_EMAIL_API_KEY in ${where}`,
      },
      {
        id: 'salesforce-mcp', name: 'Salesforce MCP', description: 'Create cases and records. Mock MCP server.', url: `${mocks}/salesforce/mcp`, credentialHint: `MOCK_SALESFORCE_TOKEN in ${where}`,
      },
    ] : []),
  ].map((s) => ({ ...s, type: 'mcp', auth: { type: 'bearer' } }));
}

export function createAdminApi({
  store, env, now, log, secrets, automations, connections, engine, llm, generator, auth,
  publicBase, statusUrl, readSubmission, createSubmission, deliver,
}) {
  const hashDefinition = (definition) => sha256(JSON.stringify(definition));

  const llmInfo = llm ? { configured: true, model: llm.model, api: llm.api } : { configured: false };

  // definitions written for the old app connections, in today's form (packages/workflow-runtime/src/migrate.js)
  const currentForm = (definition) => migrated(definition, { presetOf: (id) => connections.presetOf(id) });

  async function availability() {
    return { connections: await connections.list(), llm: llmInfo };
  }

  /** Connections as generators see them: MCP servers with their tools, REST connectors with their actions. */
  const forGenerator = (list) => list.map((c) => ({
    id: c.id,
    type: c.type,
    name: c.name,
    description: c.description || '',
    connected: c.connected,
    ...(c.preset && { preset: c.preset }),
    tools: (c.tools || []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    ...(c.type === 'rest' && {
      actions: (c.actions || []).map((a) => ({
        name: a.name, description: a.description, method: a.method, path: a.path, params: a.params, response: a.response,
      })),
    }),
  }));

  async function requirementsFor(record, available) {
    return checkRequirements(record.definition, {
      ...(available || await availability()), formFields: record.form?.fields?.map((f) => f.name),
    });
  }

  // blocking requirements; an unconfigured LLM is a warning (agent steps hand runs to a person)
  const blocking = (requirements) => requirements.filter((r) => !r.ok && r.blocking !== false);

  async function runStats() {
    const submissions = await store.list('submission:');
    const stats = {};
    submissions.filter((s) => s.type === 'created').forEach((s) => {
      const entry = stats[s.automationId] || {
        total: 0, tests: 0, done: 0, rejected: 0, waiting: 0, failed: 0, running: 0, finished: 0, outcomes: {}, lastRunAt: null,
      };
      if (s.test) {
        entry.tests += 1;
      } else {
        entry.total += 1;
        const bucket = Object.keys(RUN_STATUSES).find((k) => RUN_STATUSES[k].includes(s.status)) || 'running';
        entry[bucket] += 1;
        if (bucket === 'done' || bucket === 'rejected') {
          entry.finished += 1;
          const outcome = runOutcome(s);
          entry.outcomes[outcome] = (entry.outcomes[outcome] || 0) + 1;
        }
        if (!entry.lastRunAt || s.createdAt > entry.lastRunAt) entry.lastRunAt = s.createdAt;
      }
      stats[s.automationId] = entry;
    });
    return stats;
  }

  function summarize(record, stats = {}) {
    const isConfig = record.source === 'config';
    let { status } = record;
    if (isConfig) status = record.enabled === false ? 'paused' : 'active';
    return {
      id: record.id,
      name: record.name || record.id,
      source: record.source || 'app',
      status,
      enabled: record.enabled !== false && status === 'active',
      formPath: record.form?.path || `${record.forms?.[0]}.json`,
      formTitle: record.form?.title || null,
      generatedBy: record.generatedBy || null,
      edited: Boolean(record.edited),
      engine: isConfig ? { type: 'local', workflowId: 'static-claims', note: 'Configured in config/automations.json' } : record.engine || null,
      createdBy: record.createdBy || null,
      createdAt: record.createdAt || null,
      updatedAt: record.updatedAt || null,
      activatedAt: record.activatedAt || null,
      activatedBy: record.activatedBy || null,
      stats: stats[record.id] || {
        total: 0, tests: 0, done: 0, rejected: 0, waiting: 0, failed: 0, running: 0, lastRunAt: null,
      },
    };
  }

  const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const DAY = 24 * 60 * 60 * 1000;

  /** Is a connection usable, and if not, why (for "Needs attention"). */
  function healthOf(c) {
    if (c.discoveryError) {
      const status = /\b([45]\d\d)\b/.exec(c.discoveryError.message)?.[1];
      return { ok: false, label: status ? `Error · ${status}` : 'Error', reason: `Tool discovery failed: ${c.discoveryError.message}` };
    }
    if (!c.connected) return { ok: false, label: 'No credential', reason: 'Add the credential (Connect) before automations can use it.' };
    if (c.lastTest && !c.lastTest.ok) return { ok: false, label: 'Last test failed', reason: c.lastTest.error || 'The last test call failed.' };
    return { ok: true, label: 'Connected' };
  }

  /**
   * Connections with what uses them and how they're doing, plus the services automations are
   * waiting for (placeholder steps, and connection ids that don't exist).
   */
  async function connectionsOverview() {
    const [list, all, submissions] = await Promise.all([connections.list(), automations.list(), store.list('submission:')]);
    const stats = {};
    const since = now() - DAY;
    submissions.forEach((sub) => (sub.audit || []).forEach((entry) => {
      if (!entry.connectionId) return;
      const stat = stats[entry.connectionId] || { calls24h: 0, lastCall: null };
      if (Date.parse(entry.at) >= since) stat.calls24h += 1;
      if (!stat.lastCall || entry.at > stat.lastCall.at) stat.lastCall = { at: entry.at, ok: entry.ok !== false };
      stats[entry.connectionId] = stat;
    }));
    const refs = all.map((a) => ({ automation: summarize(a), references: collectReferences(a.definition) }));
    const usedBy = (id) => refs.filter(({ automation, references }) => references.connections.includes(id)
      || (all.find((a) => a.id === automation.id)?.connections || []).includes(id))
      .map(({ automation, references }) => ({
        id: automation.id,
        name: automation.name,
        status: automation.status,
        steps: [...new Set(references.tools.filter((t) => t.connection === id).map((t) => t.stepId))],
      }));
    const needed = new Map();
    // a missing connection id and a placeholder are different needs, even with the same name
    const need = (service, connectionId, automation, step) => {
      const key = connectionId ? `id:${connectionId}` : `service:${squash(service)}`;
      const entry = needed.get(key) || {
        service, connectionId: connectionId || null, preset: PRESET_IDS.includes(connectionId) ? connectionId : null, automations: [],
      };
      if (!entry.automations.some((a) => a.id === automation.id && a.stepId === step?.stepId)) {
        entry.automations.push({
          id: automation.id, name: automation.name, status: automation.status, stepId: step?.stepId || null, stepName: step?.name || null,
        });
      }
      needed.set(key, entry);
    };
    refs.forEach(({ automation, references }) => {
      references.placeholders.forEach((p) => need(p.service, null, automation, p));
      references.connections.filter((id) => !list.some((c) => c.id === id)).forEach((id) => {
        const preset = restPresets(env).find((x) => x.id === id);
        const tool = references.tools.find((t) => t.connection === id);
        need(preset?.name.replace(/:.*| \(.*/, '') || id, id, automation, tool && { stepId: tool.stepId, name: tool.stepId });
      });
    });
    // a service with a connected connection of that name isn't waiting for one any more
    const connectedNames = list.filter((c) => c.connected).flatMap((c) => [squash(c.name), squash(c.id)]);
    const matchesConnected = (service) => connectedNames
      .some((name) => name && (name.includes(squash(service)) || squash(service).includes(name)));
    const waiting = [...needed.values()].filter((n) => n.connectionId || !matchesConnected(n.service));
    return {
      connections: list.map((c) => ({
        ...c, usedBy: usedBy(c.id), health: healthOf(c), calls24h: stats[c.id]?.calls24h || 0, lastCall: stats[c.id]?.lastCall || null,
      })),
      needed: waiting,
    };
  }

  /** What happened with a connection: set up, tests, discovery, and calls made by runs. */
  async function connectionActivity(id) {
    const connection = await connections.get(id);
    if (!connection) throw new HttpError(404, 'connection_not_found', `Connection "${id}" not found`);
    const events = [];
    if (connection.createdAt) events.push({ at: connection.createdAt, kind: 'info', text: `Added${connection.createdBy ? ` by ${connection.createdBy}` : ''}${connection.migratedFrom ? ` (migrated from the ${connection.migratedFrom} app connection)` : ''}` });
    if (connection.connectedAt) events.push({ at: connection.connectedAt, kind: 'info', text: `Credential stored${connection.connectedBy ? ` by ${connection.connectedBy}` : ''}` });
    if (connection.discoveredAt) events.push({ at: connection.discoveredAt, kind: 'ok', text: `${(connection.tools || []).length} tools discovered` });
    if (connection.discoveryError) events.push({ at: connection.discoveryError.at, kind: 'error', text: `Tool discovery failed: ${connection.discoveryError.message}` });
    if (connection.lastTest) {
      const t = connection.lastTest;
      events.push({
        at: t.at, kind: t.ok ? 'ok' : 'error', text: `Test: ${t.tool}${t.status ? ` → HTTP ${t.status}` : ''}${t.ok ? '' : `: ${t.error || 'failed'}`}`, test: true,
      });
    }
    const submissions = await store.list('submission:');
    submissions.forEach((sub) => (sub.audit || []).filter((entry) => entry.connectionId === id).forEach((entry) => {
      const what = entry.tool || entry.action;
      const status = entry.http?.status ? ` → HTTP ${entry.http.status}` : '';
      events.push({
        at: entry.at,
        kind: entry.ok === false ? 'error' : 'ok',
        text: `${entry.type === 'tool' ? 'Tool' : 'Action'} ${what}${status}${entry.ok === false && entry.error ? `: ${String(entry.error).slice(0, 120)}` : ''}`,
        runId: sub.id,
        stepId: entry.stepId || null,
        test: Boolean(sub.test),
      });
    }));
    return { events: events.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 25) };
  }

  async function detail(record) {
    const [stats, requirements] = await Promise.all([runStats(), requirementsFor(record)]);
    return {
      ...summarize(record, stats),
      prompt: record.prompt || null,
      form: record.form || null,
      definition: record.definition || null,
      generation: record.generation || null,
      refinements: record.refinements || [],
      requirements,
      ready: !blocking(requirements).length,
      version: record.version || null,
    };
  }

  async function loadApp(id) {
    const record = await automations.getRecord(id);
    if (!record) throw new HttpError(404, 'automation_not_found', 'Automation not found');
    if (record.source === 'config') throw new HttpError(409, 'read_only', 'This automation is configured in config/automations.json and is read-only here');
    return record;
  }

  async function assertReady(record) {
    const requirements = await requirementsFor(record);
    const missing = blocking(requirements);
    if (missing.length) {
      throw new HttpError(409, 'requirements_not_met', `Not ready: ${missing.map((r) => `${r.name} (${r.message})`).join('; ')}`, { requirements });
    }
  }

  async function ensureSecret(record, field, kind, name, value, user) {
    const current = record[field]?.startsWith(automations.SECRET_PREFIX) ? record[field].slice(automations.SECRET_PREFIX.length) : null;
    if (current && await secrets.get(current)) return record[field];
    const secret = await secrets.create({
      name, kind, owner: { type: 'automation', id: record.id }, value, user: user.name,
    });
    return `${automations.SECRET_PREFIX}${secret.id}`;
  }

  /**
   * Creates or updates the engine workflow and returns the resolved automation. Engines that take
   * submissions from a queue (the workflow runtime in AWS: `info.webhooks === false`) get only the
   * definition: no webhook, no signing secret, no engine key.
   */
  async function ensureDeployed(record, user, request) {
    const webhooks = engine.info.webhooks !== false;
    const secretRef = webhooks ? await ensureSecret(record, 'secretRef', 'webhook-secret', `${record.name}: webhook signing secret`, generateSecret(), user) : null;
    const engineKeyRef = webhooks ? await ensureSecret(record, 'engineKeyRef', 'engine-key', `${record.name}: engine API key`, randomToken(), user) : null;
    const reveal = (ref) => (ref ? secrets.reveal(ref.slice(automations.SECRET_PREFIX.length)) : null);
    const spec = {
      automationId: record.id,
      name: record.name,
      definition: record.definition,
      webhookSecret: await reveal(secretRef),
      engineKey: await reveal(engineKeyRef),
      gatewayUrl: (env.GATEWAY_PUBLIC_URL || new URL(request.url).origin).replace(/\/$/, ''),
    };
    const deployed = record.engine?.workflowId
      ? await engine.updateWorkflow(record.engine.workflowId, spec)
      : await engine.createWorkflow(spec);
    let target = null;
    if (deployed.webhookUrl) {
      const { SECRET_PREFIX } = automations;
      const targetId = record.target?.url?.startsWith(SECRET_PREFIX) ? record.target.url.slice(SECRET_PREFIX.length) : null;
      const stored = targetId && await secrets.get(targetId)
        ? await secrets.rotate(targetId, deployed.webhookUrl, user.name)
        : await secrets.create({
          name: `${record.name}: engine webhook URL`, kind: 'target-url', owner: { type: 'automation', id: record.id }, value: deployed.webhookUrl, user: user.name,
        });
      target = { url: `${automations.SECRET_PREFIX}${stored.id}`, contentType: 'application/json' };
    }
    await automations.update(record.id, (r) => ({
      ...r,
      ...(webhooks && { secretRef, engineKeyRef }),
      ...(target && { target }),
      engine: {
        type: engine.info.type, workflowId: deployed.workflowId, version: deployed.version, deployedAt: iso(now()),
      },
    }));
    log(`deployed ${record.id} to the ${engine.info.type} engine`, { workflowId: deployed.workflowId, version: deployed.version });
    return automations.resolve(record.id);
  }

  function logFallback(what, by) {
    if (by?.fallback) log(`${what}: LLM failed (${by.fallback.reason}), used the rule-based logic`, { error: by.fallbackReason });
  }

  /**
   * Answers with JSON, or with NDJSON progress when the client asks for it: the phases are
   * reported as they happen, so the app's progress panel only shows what is really going on.
   */
  async function progressive(request, work) {
    if (!(request.headers.get('accept') || '').includes('application/x-ndjson')) {
      return json(200, await work(() => {}));
    }
    const body = await readJson(request);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (message) => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));
          } catch (e) {
            // the client went away
          }
        };
        try {
          send({ result: await work((phase) => send({ phase }), body) });
        } catch (e) {
          if (!(e instanceof HttpError)) log('unexpected error', { message: e.message });
          send({
            error: e instanceof HttpError
              ? { status: e.status, error: e.code, message: e.message }
              : { status: 500, error: 'internal_error', message: 'Unexpected error' },
          });
        }
        try {
          controller.close();
        } catch (e) {
          // already closed
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  }

  const countOf = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const connectionsPhase = (list) => ({
    id: 'connections',
    label: 'Looking up your connections',
    detail: [
      countOf(list.filter((c) => c.type === 'mcp').length, 'MCP server'),
      countOf(list.filter((c) => c.type === 'rest').length, 'REST connector'),
    ].join(', '),
  });

  async function generate(request, onPhase = () => {}, parsed = undefined) {
    const body = parsed || await readJson(request);
    const form = readForm(body.form);
    onPhase({ id: 'form', label: 'Reading your form\'s fields', detail: `${countOf(form.fields.length, 'field')} in ${form.title || form.path}` });
    const available = await availability();
    onPhase(connectionsPhase(available.connections));
    const result = await generator.generate({
      prompt: body.prompt,
      form,
      connections: forGenerator(available.connections),
      reviewFormUrl: readUrl(body.reviewFormUrl, 'reviewFormUrl'),
      generator: body.generator,
      signal: request.signal,
      onPhase,
    });
    logFallback('generate', result.generatedBy);
    onPhase({ id: 'checks', label: 'Checking services, connections and required inputs' });
    const services = detectServices(body.prompt, available.connections);
    const generationId = randomId('gen', 12);
    await store.put(`generation:${generationId}`, {
      id: generationId,
      prompt: body.prompt,
      generatedBy: result.generatedBy,
      sentences: result.sentences,
      notes: result.notes,
      definitionHash: await hashDefinition(result.definition),
      createdAt: iso(now()),
    });
    return {
      generationId,
      ...result,
      services,
      requirements: checkRequirements(result.definition, { ...available, formFields: form.fields.map((f) => f.name) }),
    };
  }

  function readFormOptional(form) {
    return form === undefined || form === null ? { path: '/', title: '', fields: [] } : readForm(form);
  }

  async function validate(request) {
    const body = await readJson(request);
    body.definition = currentForm(body.definition);
    const form = readFormOptional(body.form);
    const errors = validateDefinitionDetailed(body.definition);
    const available = await availability();
    const formFields = form.fields.map((f) => f.name);
    const requirements = errors.length ? [] : checkRequirements(body.definition, { ...available, formFields });
    return json(200, {
      valid: !errors.length, errors, requirements, ready: !errors.length && !blocking(requirements).length,
    });
  }

  async function refine(request, onPhase = () => {}, parsed = undefined) {
    const body = parsed || await readJson(request);
    body.definition = currentForm(body.definition);
    const form = readFormOptional(body.form);
    onPhase({ id: 'current', label: 'Checking the current workflow' });
    const errors = validateDefinition(body.definition);
    if (errors.length) {
      throw new HttpError(400, 'invalid_definition', `Fix the workflow before refining it: ${errors.slice(0, 3).join('; ')}`, { errors });
    }
    const available = await availability();
    onPhase(connectionsPhase(available.connections));
    const result = await generator.refine({
      definition: body.definition,
      instruction: body.instruction,
      generator: body.generator,
      form,
      connections: forGenerator(available.connections),
      signal: request.signal,
      onPhase,
    });
    logFallback('refine', result.refinedBy);
    onPhase({ id: 'changes', label: 'Comparing with your version' });
    const changes = diffDefinitions(body.definition, result.definition);
    const refinementId = randomId('ref', 12);
    await store.put(`refinement:${refinementId}`, {
      id: refinementId,
      instruction: body.instruction,
      refinedBy: result.refinedBy,
      changed: changes.steps.length + changes.general.length,
      definitionHash: await hashDefinition(result.definition),
      createdAt: iso(now()),
    });
    return {
      refinementId,
      ...result,
      changes,
      services: detectServices(body.instruction, available.connections),
      requirements: checkRequirements(result.definition, { ...available, formFields: form.fields.map((f) => f.name) }),
    };
  }

  /** Connects a placeholder step to a connection added since the workflow was generated (no AI). */
  async function bind(request) {
    const body = await readJson(request);
    body.definition = currentForm(body.definition);
    const form = readFormOptional(body.form);
    const errors = validateDefinition(body.definition);
    if (errors.length) throw new HttpError(400, 'invalid_definition', `Fix the workflow first: ${errors.slice(0, 3).join('; ')}`, { errors });
    const available = await availability();
    const connection = forGenerator(available.connections).find((c) => c.id === body.connectionId);
    if (!connection) throw new HttpError(404, 'connection_not_found', `Connection "${body.connectionId}" not found`);
    if (!connection.connected) throw new HttpError(409, 'not_connected', `"${connection.name}" has no credential yet`);
    const result = bindPlaceholder(body.definition, body.stepId, connection);
    return json(200, {
      definition: result.definition,
      stepId: result.step.id,
      type: result.step.type,
      summary: result.summary,
      changes: diffDefinitions(body.definition, result.definition),
      requirements: checkRequirements(result.definition, { ...available, formFields: form.fields.map((f) => f.name) }),
    });
  }

  /** Refinements applied before saving, as recorded by the gateway (labels are never client-set). */
  async function readRefinements(ids) {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.length > 50) throw new HttpError(400, 'invalid_body', 'refinementIds must be a list');
    const found = await Promise.all(ids.map((id) => (typeof id === 'string' ? store.get(`refinement:${id}`) : null)));
    if (found.some((r) => !r)) throw new HttpError(400, 'invalid_body', 'Unknown refinementId');
    return found.map((r) => ({
      id: r.id, instruction: r.instruction, refinedBy: r.refinedBy, changed: r.changed, at: r.createdAt,
    }));
  }

  async function readDefinition(input) {
    const definition = currentForm(input);
    const errors = validateDefinition(definition);
    if (errors.length) throw new HttpError(400, 'invalid_definition', `The workflow is invalid: ${errors.slice(0, 3).join('; ')}`, { errors });
    return definition;
  }

  async function createAutomation(request, user) {
    const body = await readJson(request);
    const name = requireString(body, 'name', { max: 200 });
    const form = readForm(body.form);
    const definition = await readDefinition(body.definition);
    const generation = body.generationId ? await store.get(`generation:${body.generationId}`) : null;
    if (body.generationId && !generation) throw new HttpError(400, 'invalid_body', 'Unknown generationId');
    const refinements = await readRefinements(body.refinementIds);
    const at = iso(now());
    const record = {
      id: randomId('auto', 10),
      source: 'app',
      name,
      prompt: generation?.prompt || (typeof body.prompt === 'string' ? body.prompt.slice(0, 4000) : null),
      form,
      forms: [normalizeFormPath(form.path)],
      status: 'draft',
      enabled: false,
      definition,
      // set by the gateway, never by the client, so the label can't misrepresent the generator
      generatedBy: generation?.generatedBy || { type: 'manual', label: 'Written by hand' },
      generation: generation ? { id: generation.id, sentences: generation.sentences, notes: generation.notes } : null,
      refinements,
      edited: generation ? (await hashDefinition(body.definition)) !== generation.definitionHash : false,
      version: 1,
      createdBy: user.name,
      createdAt: at,
      updatedAt: at,
    };
    await automations.save(record);
    log(`automation ${record.id} created by ${user.name}`, { generatedBy: record.generatedBy.type });
    return json(201, await detail(record));
  }

  async function patchAutomation(request, id, user) {
    const record = await loadApp(id);
    const body = await readJson(request);
    const changes = {};
    if (body.name !== undefined) changes.name = requireString(body, 'name', { max: 200 });
    if (body.definition !== undefined) {
      changes.definition = await readDefinition(body.definition);
      changes.edited = record.edited || JSON.stringify(body.definition) !== JSON.stringify(record.definition);
      changes.version = (record.version || 1) + 1;
      const refinements = await readRefinements(body.refinementIds);
      if (refinements.length) changes.refinements = [...(record.refinements || []), ...refinements].slice(-50);
      if (body.generationId !== undefined) {
        // generated again: the labels come from the new generation, like on create
        const generation = await store.get(`generation:${body.generationId}`);
        if (!generation) throw new HttpError(400, 'invalid_body', 'Unknown generationId');
        Object.assign(changes, {
          prompt: generation.prompt,
          generatedBy: generation.generatedBy,
          generation: { id: generation.id, sentences: generation.sentences, notes: generation.notes },
          edited: (await hashDefinition(body.definition)) !== generation.definitionHash,
          refinements,
        });
      }
    } else if (body.generationId !== undefined) {
      throw new HttpError(400, 'invalid_body', 'generationId needs the generated definition');
    }
    const candidate = {
      ...record, ...changes, updatedAt: iso(now()), updatedBy: user.name,
    };
    if (changes.definition && record.status === 'active') {
      // a live automation only changes once the new workflow is ready and deployed
      await assertReady(candidate);
      await automations.save(candidate);
      try {
        await ensureDeployed(candidate, user, request);
      } catch (e) {
        await automations.save(record);
        throw e;
      }
    } else {
      await automations.save(candidate);
    }
    return json(200, await detail(await automations.getRecord(id)));
  }

  async function testAutomation(request, id, user) {
    const record = await loadApp(id);
    await assertReady(record);
    const automation = await ensureDeployed(record, user, request);
    const { data, submitMetadata, files } = await readSubmission(request);
    const { record: submission, event, base } = await createSubmission({
      request, automation, formPath: record.form.path, type: 'created', data, submitMetadata, files, test: true,
    });
    const outcome = await deliver(submission.id, event, automation, { test: true });
    log(`test run of ${id} by ${user.name}`, { submissionId: submission.id, runId: outcome.executionRef });
    return json(outcome.ok ? 201 : 502, {
      submissionId: submission.id,
      runId: outcome.executionRef || null,
      statusUrl: await statusUrl(base, submission.id),
      ok: outcome.ok,
      error: outcome.ok ? null : outcome.error,
    });
  }

  async function setActive(request, id, user, active) {
    const record = await loadApp(id);
    if (active) {
      await assertReady(record);
      const deployed = await ensureDeployed(record, user, request);
      await engine.activate(deployed.engine.workflowId);
    } else if (record.engine?.workflowId) {
      await engine.deactivate(record.engine.workflowId);
    }
    const at = iso(now());
    const updated = await automations.update(id, (r) => ({
      ...r,
      status: active ? 'active' : 'paused',
      enabled: active,
      updatedAt: at,
      ...(active ? { activatedAt: at, activatedBy: user.name } : { pausedAt: at, pausedBy: user.name }),
    }));
    log(`automation ${id} ${active ? 'activated' : 'paused'} by ${user.name}`);
    return json(200, await detail(updated));
  }

  /**
   * Deletes a draft or paused automation. The engine goes first, so a refusal there deletes
   * nothing. Its runs and review links stay until they expire, and keep its name. The form it
   * was bound to is the app's to clear (it edits forms with the author's own DA access).
   */
  async function deleteAutomation(id, user) {
    const record = await loadApp(id);
    const all = await automations.list();
    // only automations of this site (the AWS store lists one site's)
    if (!all.some((a) => a.id === id)) throw new HttpError(404, 'automation_not_found', 'Automation not found');
    if (record.status === 'active') {
      throw new HttpError(409, 'automation_active', `“${record.name || id}” is active: pause it first, so its form doesn't submit to a deleted automation`);
    }
    const workflowId = record.engine?.workflowId || (engine.info.webhooks === false ? id : null);
    let versions = 0;
    if (workflowId) {
      try {
        versions = (await engine.deleteWorkflow(workflowId))?.versions ?? 1;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }
    const submissions = (await store.list('submission:')).filter((s) => s.automationId === id);
    await Promise.all(submissions.filter((s) => !s.automationName).map((s) => store.update(`submission:${s.id}`, (r) => ({ ...r, automationName: record.name || id }))));
    // the secrets it owns: webhook signing secret, engine key, engine webhook URL
    const own = [record.secretRef, record.engineKeyRef, record.target?.url]
      .filter((ref) => typeof ref === 'string' && ref.startsWith(automations.SECRET_PREFIX))
      .map((ref) => ref.slice(automations.SECRET_PREFIX.length));
    let removedSecrets = 0;
    await Promise.all(own.map(async (secretId) => {
      const meta = await secrets.get(secretId);
      if (meta?.owner?.type === 'automation' && meta.owner.id === id) {
        await secrets.delete(secretId);
        removedSecrets += 1;
      }
    }));
    // the draft it was generated from, unless another automation came from it too
    const generationId = record.generation?.id;
    let generation = false;
    if (generationId && !all.some((a) => a.id !== id && a.generation?.id === generationId) && await store.get(`generation:${generationId}`)) {
      await store.delete(`generation:${generationId}`);
      generation = true;
    }
    await automations.remove(id);
    log(`automation ${id} deleted by ${user.name}`, { versions, runs: submissions.length });
    return json(200, {
      id,
      name: record.name || id,
      form: record.form || null,
      removed: {
        automation: true, versions, secrets: removedSecrets, generation,
      },
      runs: submissions.filter((s) => s.type === 'created' && !s.test).length,
    });
  }

  function summarizeRun(s, names) {
    return {
      id: s.id,
      automationId: s.automationId,
      // a deleted automation's runs keep the name it had
      automationName: names[s.automationId] || s.automationName || s.automationId,
      automationDeleted: !Object.hasOwn(names, s.automationId),
      type: s.type,
      test: Boolean(s.test),
      status: s.status,
      publicMessage: s.publicMessage,
      formPath: s.formPath,
      resumeOf: s.resumeOf,
      executionRef: s.executionRef,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  async function listRuns(url) {
    const automationId = url.searchParams.get('automationId');
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
    const names = Object.fromEntries((await automations.list()).map((a) => [a.id, a.name || a.id]));
    const runs = (await store.list('submission:'))
      .filter((s) => !automationId || s.automationId === automationId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit)
      .map((s) => summarizeRun(s, names));
    return json(200, { runs });
  }

  async function getRun(id) {
    const submission = await store.get(`submission:${id}`);
    if (!submission) throw new HttpError(404, 'not_found', 'Submission not found');
    const all = await store.list('submission:');
    const related = all.filter((s) => s.resumeOf === id || s.id === submission.resumeOf);
    const names = Object.fromEntries((await automations.list()).map((a) => [a.id, a.name || a.id]));
    let engineRun = null;
    let engineError = null;
    let ranDefinition = null;
    if (submission.executionRef) {
      try {
        ({ definition: ranDefinition = null, ...engineRun } = await engine.getRun(submission.executionRef));
      } catch (e) {
        engineError = e.message;
      }
    }
    const { attachments, ...rest } = submission;
    const automation = await automations.getRecord(submission.automationId);
    const connectionNames = Object.fromEntries((await connections.list()).map((c) => [c.id, c.name]));
    return json(200, {
      ...summarizeRun(submission, names),
      // the definition the engine ran (local engine), else the automation's current one
      definition: currentForm(ranDefinition || automation?.definition || null),
      data: rest.data,
      outputs: rest.outputs,
      history: rest.history,
      delivery: rest.delivery,
      audit: (rest.audit || []).map((entry) => (entry.connectionId
        ? { ...entry, connectionName: connectionNames[entry.connectionId] || null } : entry)),
      attachments: attachments.map(({
        id: attachmentId, field, name, contentType, size,
      }) => ({
        id: attachmentId, field, name, contentType, size,
      })),
      related: related.map((s) => summarizeRun(s, names)),
      engineRun,
      engineError,
    });
  }

  async function route(request, url, parts) {
    const { method } = request;
    const [resource, id, action] = parts;
    let user;
    try {
      user = await auth.authenticate(request);
    } catch (e) {
      // why a sign-in was rejected: only on GET session, the app's first call
      if (resource !== 'session') delete e.details;
      throw e;
    }
    const is = (verb, length) => method === verb && parts.length === length;

    if (resource === 'session' && is('GET', 1)) {
      return json(200, {
        user: { name: user.name, method: user.method },
        gateway: publicBase(request),
        engines: describeEngines(env, engine.info),
        engine: engine.info,
        llm: llm ? { ...llmStatus(env), label: `AI: ${llm.model} via ${llm.host} (${llm.api})`, tools: true } : llmStatus(env),
        generator: generator.describe(),
        // ai_assess tasks with rule-based logic: used without an LLM, or when an LLM call fails
        assess: { ruleTasks: RULE_ASSESS_TASKS },
        // how long runs are kept (the AWS stores expire them); null: kept on this gateway
        retentionDays: Number(env.RECORD_TTL_DAYS) || null,
        connectionTypes: describeTypes(),
        // local demo only: mock MCP servers that can be added in one click (the token is still pasted)
        // REST presets (Slack, Email, Salesforce), the mock REST API, then the mock MCP servers
        suggestions: { connections: [...restPresets(env), ...mockRestSuggestions(env), ...mockMcpSuggestions(env)] },
      });
    }

    if (resource === 'connections') {
      if (is('GET', 1)) return json(200, await connectionsOverview());
      if (is('GET', 3) && action === 'activity') return json(200, await connectionActivity(id));
      if (is('POST', 2) && id === 'import-curl') {
        const body = await readJson(request);
        return json(200, await connections.importCurlConnector(body.command));
      }
      if (is('POST', 1)) {
        const body = await readJson(request);
        return json(201, await connections.create(body, user));
      }
      if (is('PATCH', 2)) return json(200, await connections.update(id, await readJson(request), user));
      if (is('DELETE', 2)) {
        const used = (await automations.list()).filter((a) => (a.connections || []).includes(id)
          || collectReferences(a.definition).connections.includes(id));
        if (used.length) throw new HttpError(409, 'in_use', `Used by ${used.map((a) => a.name).join(', ')}`);
        log(`connection ${id} removed by ${user.name}`);
        return json(200, await connections.remove(id));
      }
      if (is('POST', 3) && action === 'discover') return json(200, await connections.discover(id));
      if (is('POST', 3) && action === 'import-curl') {
        const body = await readJson(request);
        return json(200, await connections.importCurl(id, body.command));
      }
      if (is('POST', 3) && action === 'actions') {
        const body = await readJson(request);
        const existing = (await connections.get(id))?.actions || [];
        if (existing.some((a) => a.name === body?.name)) throw new HttpError(409, 'exists', `There's already an action "${body.name}"`);
        log(`action ${body?.name} added to ${id} by ${user.name}`);
        return json(201, await connections.saveAction(id, body));
      }
      if (is('PUT', 4) && action === 'actions') {
        log(`action ${parts[3]} of ${id} saved by ${user.name}`);
        return json(200, await connections.saveAction(id, await readJson(request), { previous: parts[3] }));
      }
      if (is('DELETE', 4) && action === 'actions') return json(200, await connections.removeAction(id, parts[3]));
      if (is('POST', 3) && action === 'test') {
        const body = await readJson(request);
        return json(200, await connections.test(id, body.tool, body.arguments));
      }
      if (action === 'credential' && parts.length === 3) {
        if (method === 'PUT') {
          const { value } = await readJson(request);
          log(`credential stored for connection ${id} by ${user.name}`);
          return json(200, await connections.setCredential(id, value, user));
        }
        if (method === 'DELETE') return json(200, await connections.removeCredential(id));
      }
    }

    if (resource === 'secrets' && is('GET', 1)) return json(200, { secrets: await secrets.list() });

    if (resource === 'automations') {
      if (is('GET', 1)) {
        const [records, stats] = await Promise.all([automations.list(), runStats()]);
        return json(200, { automations: records.map((r) => summarize(r, stats)) });
      }
      if (is('POST', 2) && id === 'generate') return progressive(request, (onPhase, body) => generate(request, onPhase, body));
      if (is('POST', 2) && id === 'refine') return progressive(request, (onPhase, body) => refine(request, onPhase, body));
      if (is('POST', 2) && id === 'validate') return validate(request);
      if (is('POST', 2) && id === 'bind') return bind(request);
      if (is('POST', 1)) return createAutomation(request, user);
      if (is('GET', 2)) {
        const record = await automations.getRecord(id);
        if (!record) throw new HttpError(404, 'automation_not_found', 'Automation not found');
        return json(200, await detail(record));
      }
      if (is('PATCH', 2)) return patchAutomation(request, id, user);
      if (is('DELETE', 2)) return deleteAutomation(id, user);
      if (is('POST', 3) && action === 'test') return testAutomation(request, id, user);
      if (is('POST', 3) && action === 'activate') return setActive(request, id, user, true);
      if (is('POST', 3) && action === 'deactivate') return setActive(request, id, user, false);
    }

    if (resource === 'runs') {
      if (is('GET', 1)) return listRuns(url);
      if (is('GET', 2)) return getRun(id);
    }

    throw new HttpError(404, 'not_found', 'Not found');
  }

  return { route };
}
