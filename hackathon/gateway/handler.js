/*
 * Workflow gateway: a stand-in for the Forms Submission Service workflow consumer, the Status &
 * Resume API and the automation config API. Written against Web APIs only (Request/Response,
 * URL, Web Crypto, fetch) so it can run in Node (see server.js) or be deployed as an edge worker.
 *
 * Routes (under /adobe/forms/af, mirroring the FSS path layout):
 *   POST  /submit/{formRef}?automationId=…   browser  new submission → submission.created
 *   POST  /submit/{formRef}?resume=…         browser  resumed submission → submission.resumed
 *   GET   /submissions/{id}/status?token=…   browser  public status
 *   PATCH /submissions/{id}                  engine   status, public message, outputs
 *   GET   /submissions/{id}/attachments/{a}  signed   attachment download (expiring URL)
 *   POST  /resume-links                      engine   create a resume link with prefill
 *   GET   /resume/{token}                    browser  prefill for a resume form
 *   POST  /connections/{id}/actions/{action} engine   run an action of a REST connector (call_action steps,
 *                                                     review notifications) {submissionId, stepId, input}
 *   GET   /connections/{id}/tools?submissionId=…  engine  an MCP server's tools, or a REST connector's
 *                                                     actions as tools (those the automation may use)
 *   POST  /connections/{id}/tools/{tool}     engine   call one {submissionId, stepId, arguments}
 *   *     /admin/...                         admin    config API for the Form Automations app
 * Engine calls use the engine key of the automation that owns the submission.
 */
import { createLlm } from '../packages/workflow-runtime/src/llm.js';
import { isWebhookSecret, signHeaders } from '../lib/webhooks.js';
import { createAdminApi } from './admin.js';
import { createAuthenticator } from './auth.js';
import { createAutomations } from './automations.js';
import { isFormAllowed, normalizeFormPath } from './config.js';
import { createConnections } from './connections.js';
import { createEngineAdapter } from './engines/index.js';
import { createGenerator } from './generator/index.js';
import {
  base64Url, bearerToken, HttpError, hmac, iso, isPlainObject, json, parseOrigins, randomId, readJson,
  safeEqual, sha256, sleep,
} from './http.js';
import { createSecretStore } from '../packages/workflow-runtime/src/secrets.js';
import { toolScope } from '../packages/workflow-runtime/src/tools.js';
import { checkResolvedHost, checkTargetUrl } from '../packages/workflow-runtime/src/url-check.js';

export { HttpError } from './http.js';

export const API_PREFIX = '/adobe/forms/af';

export const STATUSES = ['QUEUED', 'DELIVERED', 'PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW',
  'COMPLETED', 'REJECTED', 'FAILED', 'DELIVERY_FAILED'];
const ENGINE_STATUSES = ['PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW', 'COMPLETED', 'REJECTED', 'FAILED'];
const MAX_RESUME_TTL_SECONDS = 7 * 24 * 3600;
const MAX_FILES = 20;
const MAX_AUDIT = 100;
// SNS message ids: UUID-shaped, not always v4 (FIFO topics give e.g. version 5)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function transition(record, status, at, { onlyFrom } = {}) {
  if (onlyFrom && !onlyFrom.includes(record.status)) {
    return record;
  }
  if (record.status !== status) {
    record.status = status;
    record.history.push({ status, at });
  }
  record.updatedAt = at;
  return record;
}

// Replaces af-core file values ({name, size, mediaType, data}) with references to stored files.
function linkAttachments(value, attachments, used = new Set()) {
  if (Array.isArray(value)) {
    return value.map((item) => linkAttachments(item, attachments, used));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  if (typeof value.name === 'string' && 'mediaType' in value && 'size' in value) {
    const unused = attachments.filter((a) => !used.has(a.id) && a.name === value.name);
    const match = unused.find((a) => a.size === value.size) || unused[0];
    if (match) {
      used.add(match.id);
      return {
        attachmentId: match.id, name: match.name, contentType: match.contentType, size: match.size,
      };
    }
    return { name: value.name, size: value.size, contentType: value.mediaType };
  }
  return Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [key, linkAttachments(item, attachments, used)]));
}

function withAttachmentUrls(value, urls) {
  if (Array.isArray(value)) {
    return value.map((item) => withAttachmentUrls(item, urls));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  if (typeof value.attachmentId === 'string' && urls[value.attachmentId]) {
    return { ...value, url: urls[value.attachmentId] };
  }
  return Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [key, withAttachmentUrls(item, urls)]));
}

function parseJsonPart(value, name) {
  if (value == null) {
    return undefined;
  }
  try {
    return JSON.parse(value);
  } catch (e) {
    throw new HttpError(400, 'invalid_body', `"${name}" is not valid JSON`);
  }
}

/**
 * Reads a submission body: multipart (af-core default: `data`, `submitMetadata` and one part
 * per file named `/{field}/{fileName}`) or JSON (`{data, submitMetadata}`).
 */
export async function readSubmission(request) {
  const type = (request.headers.get('content-type') || '').toLowerCase();
  let data;
  let submitMetadata;
  const files = [];
  if (type.startsWith('multipart/form-data') || type.startsWith('application/x-www-form-urlencoded')) {
    let form;
    try {
      form = await request.formData();
    } catch (e) {
      throw new HttpError(400, 'invalid_body', 'Could not parse form data');
    }
    data = parseJsonPart(form.get('data'), 'data');
    submitMetadata = parseJsonPart(form.get('submitMetadata'), 'submitMetadata');
    form.forEach((value, name) => {
      if (typeof value !== 'string') files.push({ name, file: value });
    });
  } else if (type.startsWith('application/json')) {
    ({ data, submitMetadata } = await readJson(request));
  } else {
    throw new HttpError(415, 'unsupported_media_type', 'Use multipart/form-data or application/json');
  }
  if (!isPlainObject(data)) {
    throw new HttpError(400, 'invalid_data', '"data" must be an object');
  }
  if (files.length > MAX_FILES) {
    throw new HttpError(413, 'too_many_files', `At most ${MAX_FILES} files are accepted`);
  }
  return { data, submitMetadata, files };
}

function decodeFormRef(ref) {
  let path;
  try {
    path = atob(ref);
  } catch (e) {
    path = '';
  }
  if (!path.startsWith('/') || path.length > 1024) {
    throw new HttpError(400, 'invalid_form', 'Form reference must be a base64 encoded path');
  }
  return path;
}

/**
 * @param {Object} options
 * @param {Object} options.config - Config-file automations (config/automations.json)
 * @param {Object} options.store - Storage, see store.js
 * @param {Object} options.env - Environment (secrets referenced by the config, settings)
 * @param {Function} [options.fetchImpl] - fetch used for outgoing calls
 * @param {Object} [options.engine] - Engine adapter (default: from ENGINE_TYPE)
 * @param {Object|null} [options.llm] - LLM provider (default: from LLM_* env)
 * @param {Function} [options.now] - Clock, in ms
 * @param {Function} [options.log] - Logger: log(message, details)
 * @param {Function} [options.waitUntil] - Keeps background work (deliveries) alive
 * @param {Object} [options.secrets] - Secret store (default: encrypted in `store` with
 *   SECRETS_MASTER_KEY; in AWS, Secrets Manager)
 */
export async function createGateway({
  config,
  store,
  secrets: secretStore,
  env = {},
  fetchImpl = (...args) => fetch(...args),
  engine,
  llm,
  // async (hostname) => [address, ...]: checks REST and MCP targets after DNS (optional)
  resolveHost,
  now = () => Date.now(),
  log = () => {},
  waitUntil = (promise) => {
    promise.catch((e) => log('background task failed', { message: e.message }));
  },
}) {
  const signingSecret = env.GATEWAY_SIGNING_SECRET;
  if (!signingSecret) {
    throw new Error('GATEWAY_SIGNING_SECRET is required');
  }
  const settings = {
    allowLocalTargets: env.GATEWAY_ALLOW_LOCAL_TARGETS === 'true',
    corsOrigins: parseOrigins(env.CORS_ALLOWED_ORIGINS || '*'),
    attachmentTtl: Number(env.ATTACHMENT_URL_TTL_SECONDS || 3600),
    maxAttempts: Number(env.DELIVERY_MAX_ATTEMPTS || 5),
    retryBaseMs: Number(env.DELIVERY_RETRY_BASE_MS || 1000),
    timeoutMs: Number(env.DELIVERY_TIMEOUT_MS || 10000),
  };
  const checkUrl = (url) => checkTargetUrl(url, { allowLocal: settings.allowLocalTargets });
  // what a host name resolves to, where the runtime can resolve names (Node: gateway/server.js)
  const checkHost = (hostname) => (settings.allowLocalTargets ? null : checkResolvedHost(hostname, resolveHost));
  const secrets = secretStore || await createSecretStore({ store, masterKey: env.SECRETS_MASTER_KEY, now });
  const connections = createConnections({
    store, secrets, checkUrl, checkHost, fetchImpl, now, env,
  });
  // the old Slack, Email and Salesforce app connections become REST presets
  (await connections.migrateLegacy()).forEach(({ id, note, error }) => {
    if (error) log(`couldn't migrate connection ${id} to a REST preset; it's left as it was`, { error });
    else log(`migrated connection ${id} to a REST preset${note ? `: ${note}` : ''}`);
  });
  await connections.indexPresets();
  // old workflow steps are migrated knowing which preset each connection is
  const automations = createAutomations({
    config, store, secrets, env, presetOf: (id) => connections.presetOf(id),
  });
  await Promise.all(automations.staticIds().map(async (id) => {
    const { secret } = await automations.resolve(id);
    if (secret && !isWebhookSecret(secret)) {
      throw new Error(`automation "${id}": the webhook secret must use the Standard Webhooks format "whsec_<base64>"`);
    }
  }));
  const engineAdapter = engine || createEngineAdapter(env, { fetchImpl });
  const llmProvider = llm === undefined ? createLlm(env, { fetchImpl }) : llm;

  const publicBase = (request) => `${(env.GATEWAY_PUBLIC_URL || new URL(request.url).origin).replace(/\/$/, '')}${API_PREFIX}`;
  const statusToken = (id) => hmac(signingSecret, `status:${id}`);
  const statusUrl = async (base, id) => `${base}/submissions/${id}/status?token=${await statusToken(id)}`;

  async function attachmentUrl(base, submissionId, attachmentId) {
    const expires = Math.floor(now() / 1000) + settings.attachmentTtl;
    const sig = await hmac(signingSecret, `attachment:${submissionId}/${attachmentId}:${expires}`);
    return {
      url: `${base}/submissions/${submissionId}/attachments/${attachmentId}?expires=${expires}&sig=${sig}`,
      expiresAt: iso(expires * 1000),
    };
  }

  async function saveAttachments(submissionId, files) {
    return Promise.all(files.map(async ({ name: partName, file }) => {
      const id = randomId('att', 12);
      const segments = partName.split('/').filter(Boolean);
      const name = file.name || segments[segments.length - 1] || 'file';
      const field = segments.length > 1 ? segments.slice(0, -1).join('/') : (segments[0] || 'file');
      const contentType = file.type || 'application/octet-stream';
      const bytes = new Uint8Array(await file.arrayBuffer());
      await store.putBlob(`attachment:${submissionId}/${id}`, bytes, { name, contentType });
      return {
        id, field, name, contentType, size: bytes.byteLength,
      };
    }));
  }

  async function buildEvent(record, automation, base) {
    const attachments = await Promise.all(record.attachments
      .map(async (a) => ({ ...a, ...await attachmentUrl(base, record.id, a.id) })));
    const urls = Object.fromEntries(attachments.map((a) => [a.id, a.url]));
    const formId = normalizeFormPath(record.formPath).slice(1);
    return {
      specversion: '1.0',
      type: `com.adobe.forms.submission.${record.type}`,
      source: `urn:adobe:forms:${automation.org || 'local'}/${automation.site || 'dev'}/${formId}`,
      id: randomId('evt'),
      time: record.createdAt,
      subject: record.id,
      datacontenttype: 'application/json',
      dataschema: 'https://forms.adobe.com/schemas/submission/v1',
      data: {
        submissionId: record.id,
        automationId: automation.id,
        form: { id: formId, locale: record.locale },
        site: record.site,
        data: withAttachmentUrls(record.data, urls),
        attachments,
        correlation: {
          resumeOf: record.resumeOf,
          parentSubmissionId: null,
          executionRef: record.executionRef,
        },
        links: {
          self: `${base}/submissions/${record.id}`,
          status: await statusUrl(base, record.id),
        },
        ...(record.test && { test: true }),
      },
    };
  }

  async function attemptDelivery(automation, event, body) {
    try {
      const headers = {
        'content-type': automation.target?.contentType || 'application/json',
        'idempotency-key': event.data.submissionId,
        'user-agent': 'aem-forms-workflow-gateway/0.2',
        ...await signHeaders(automation.secret, { id: event.id, body, now: now() }),
      };
      // redirects are not followed: they could lead to targets that bypass checkTargetUrl
      const response = await fetchImpl(automation.url, {
        method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(settings.timeoutMs),
      });
      const text = await response.text();
      if (response.ok) {
        let executionRef = null;
        try {
          const result = JSON.parse(text);
          executionRef = result.executionId || result.executionRef || null;
        } catch (e) {
          // engines may answer with an empty or non-JSON body
        }
        return { ok: true, status: response.status, executionRef };
      }
      return {
        ok: false,
        status: response.status,
        retryable: response.status >= 500 || [408, 429].includes(response.status),
        error: response.status >= 300 && response.status < 400
          ? `HTTP ${response.status}: redirects are not followed` : `HTTP ${response.status}`,
      };
    } catch (e) {
      return { ok: false, retryable: true, error: e.message };
    }
  }

  async function attemptAll(key, event, automation) {
    const body = JSON.stringify(event);
    const blocked = checkUrl(automation.url);
    if (blocked) {
      return { ok: false, error: blocked };
    }
    let outcome;
    for (let attempt = 1; attempt <= settings.maxAttempts; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      outcome = await attemptDelivery(automation, event, body);
      const delivery = {
        eventId: event.id,
        attempts: attempt,
        lastStatus: outcome.status ?? null,
        lastError: outcome.error ?? null,
      };
      // eslint-disable-next-line no-await-in-loop
      await store.update(key, (r) => ({ ...r, delivery }));
      if (outcome.ok || !outcome.retryable || attempt === settings.maxAttempts) break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(settings.retryBaseMs * 2 ** (attempt - 1));
    }
    return outcome;
  }

  // Test runs go straight to the engine adapter (the workflow may not be active yet).
  async function attemptTestRun(key, event, automation) {
    try {
      const { runId } = await engineAdapter.testRun(automation.engine.workflowId, event);
      await store.update(key, (r) => ({
        ...r,
        delivery: {
          eventId: event.id, attempts: 1, lastStatus: 202, lastError: null, via: 'engine-test',
        },
      }));
      return { ok: true, status: 202, executionRef: runId };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // At-least-once delivery with exponential back-off; 4xx (except 408/429) fails fast.
  // If a resumed submission can't be delivered, its resume link is released so it can be resent.
  async function deliver(submissionId, event, automation, { resumeKey, test = false } = {}) {
    const key = `submission:${submissionId}`;
    let outcome;
    try {
      outcome = test ? await attemptTestRun(key, event, automation) : await attemptAll(key, event, automation);
    } catch (e) {
      outcome = { ok: false, error: e.message };
    }
    const at = iso(now());
    if (outcome.ok) {
      await store.update(key, (r) => {
        r.delivery.deliveredAt = at;
        r.executionRef = r.executionRef || outcome.executionRef;
        return transition(r, 'DELIVERED', at, { onlyFrom: ['QUEUED'] });
      });
      log(`delivered ${event.type}${test ? ' (test run)' : ''}`, { submissionId, status: outcome.status });
    } else {
      await store.update(key, (r) => {
        if (r.status !== 'QUEUED') return r;
        r.publicMessage = resumeKey
          ? "We couldn't pass this on to the workflow. Open your link again to resend it."
          : "We received your submission but couldn't start processing it yet.";
        r.delivery = { ...r.delivery, lastError: r.delivery?.lastError || outcome.error };
        return transition(r, 'DELIVERY_FAILED', at);
      });
      if (resumeKey) {
        await store.update(resumeKey, (link) => ({
          ...link, usedAt: null, resumedSubmissionId: null,
        }));
      }
      log(`delivery failed for ${event.type}`, { submissionId, error: outcome.error });
    }
    return outcome;
  }

  /**
   * Stores a submission and builds its event.
   * @returns {Promise<{record, event, base}>}
   */
  async function createSubmission({
    request, automation, formPath, type, data, submitMetadata, files = [], original = null, test = false,
  }) {
    const id = randomId('sub');
    const attachments = await saveAttachments(id, files);
    const createdAt = iso(now());
    const record = {
      id,
      type,
      automationId: automation.id,
      formPath,
      resumeOf: original?.id || null,
      executionRef: original?.executionRef || null,
      status: 'QUEUED',
      publicMessage: null,
      outputs: {},
      audit: [],
      history: [{ status: 'QUEUED', at: createdAt }],
      data: linkAttachments(data, attachments),
      attachments,
      locale: submitMetadata?.lang || null,
      site: {
        origin: request.headers.get('origin'),
        hostname: request.headers.get('x-adobe-form-hostname'),
      },
      test: Boolean(test),
      createdAt,
      updatedAt: createdAt,
      delivery: { attempts: 0 },
    };
    await store.put(`submission:${id}`, record);
    const base = publicBase(request);
    return { record, event: await buildEvent(record, automation, base), base };
  }

  async function loadResumeLink(token) {
    const key = `resume:${await sha256(token)}`;
    const link = await store.get(key);
    if (!link) {
      throw new HttpError(404, 'resume_link_not_found', 'Resume link not found');
    }
    if (link.usedAt) {
      throw new HttpError(410, 'resume_link_used', 'Resume link was already used');
    }
    if (Date.parse(link.expiresAt) <= now()) {
      throw new HttpError(410, 'resume_link_expired', 'Resume link has expired');
    }
    return { key, link };
  }

  async function authorizeEngine(request, submissionId) {
    const record = typeof submissionId === 'string' ? await store.get(`submission:${submissionId}`) : null;
    const automation = record && await automations.resolve(record.automationId);
    const key = bearerToken(request) || request.headers.get('x-api-key');
    if (!automation?.engineKey || !safeEqual(key, automation.engineKey)) {
      throw new HttpError(401, 'unauthorized', 'Invalid engine credentials');
    }
    return { record, automation };
  }

  async function addAudit(submissionId, entry) {
    await store.update(`submission:${submissionId}`, (r) => ({
      ...r, audit: [...(r.audit || []), { ...entry, at: iso(now()) }].slice(-MAX_AUDIT),
    }));
  }

  async function submit(request, url, formRef) {
    const formPath = decodeFormRef(formRef);
    const token = url.searchParams.get('resume');
    let automation;
    let original = null;
    let resumeKey;
    if (token) {
      const { key, link } = await loadResumeLink(token);
      resumeKey = key;
      original = await store.get(`submission:${link.submissionId}`);
      // a paused automation still finishes the reviews it started
      automation = original && await automations.resolve(original.automationId);
    } else {
      const automationId = url.searchParams.get('automationId');
      if (!automationId) {
        throw new HttpError(400, 'missing_automation', 'automationId is required');
      }
      automation = await automations.resolve(automationId, { requireEnabled: true });
      if (automation && !isFormAllowed(automation, formPath)) {
        throw new HttpError(403, 'form_not_allowed', 'This form is not connected to the automation');
      }
    }
    const test = Boolean(original?.test);
    if (!automation || (!test && (!automation.url || !automation.secret))) {
      throw new HttpError(404, 'automation_not_found', 'Automation not found, disabled or missing secrets');
    }
    const { data, submitMetadata, files } = await readSubmission(request);
    if (token) {
      let claimed = false;
      await store.update(resumeKey, (link) => {
        if (!link.usedAt) {
          claimed = true;
          link.usedAt = iso(now());
        }
        return link;
      });
      if (!claimed) {
        throw new HttpError(410, 'resume_link_used', 'Resume link was already used');
      }
    }
    const { record, event, base } = await createSubmission({
      request, automation, formPath, type: token ? 'resumed' : 'created', data, submitMetadata, files, original, test,
    });
    if (token) {
      await store.update(resumeKey, (link) => ({ ...link, resumedSubmissionId: record.id }));
    }
    waitUntil(deliver(record.id, event, automation, { resumeKey, test }));
    log(`accepted ${record.type} submission${test ? ' (test)' : ''}`, {
      submissionId: record.id,
      automationId: automation.id,
      form: formPath,
      attachments: record.attachments.length,
    });
    return json(201, {
      submissionId: record.id,
      statusUrl: await statusUrl(base, record.id),
      ...(original && { resumeOf: original.id }),
    });
  }

  async function getStatus(url, id) {
    const record = await store.get(`submission:${id}`);
    // submissions through FSS are named by their SNS message id (a random UUID, returned to the
    // submitter as x-message-id): knowing it is the credential. Gateway ids need the status token.
    const queued = UUID.test(id) && !url.searchParams.has('token');
    if (!record || (!queued && !safeEqual(url.searchParams.get('token'), await statusToken(id)))) {
      throw new HttpError(404, 'not_found', 'Submission not found');
    }
    return json(200, {
      submissionId: id,
      status: record.status,
      publicMessage: record.publicMessage,
      updatedAt: record.updatedAt,
      history: record.history,
    });
  }

  async function patchSubmission(request, id) {
    await authorizeEngine(request, id);
    const {
      status, publicMessage, outputs, executionRef,
    } = await readJson(request);
    if (status !== undefined && !ENGINE_STATUSES.includes(status)) {
      throw new HttpError(400, 'invalid_status', `status must be one of ${ENGINE_STATUSES.join(', ')}`);
    }
    if (publicMessage != null && (typeof publicMessage !== 'string' || publicMessage.length > 1000)) {
      throw new HttpError(400, 'invalid_message', 'publicMessage must be a string of at most 1000 characters');
    }
    if (outputs !== undefined && !isPlainObject(outputs)) {
      throw new HttpError(400, 'invalid_outputs', 'outputs must be an object');
    }
    if (executionRef !== undefined && typeof executionRef !== 'string') {
      throw new HttpError(400, 'invalid_execution_ref', 'executionRef must be a string');
    }
    const at = iso(now());
    const record = await store.update(`submission:${id}`, (r) => {
      if (status) transition(r, status, at);
      if (publicMessage !== undefined) r.publicMessage = publicMessage;
      if (outputs) r.outputs = { ...r.outputs, ...outputs };
      if (executionRef) r.executionRef = executionRef;
      r.updatedAt = at;
      return r;
    });
    log('status updated by engine', { submissionId: id, status: record.status });
    return json(200, {
      submissionId: id,
      status: record.status,
      publicMessage: record.publicMessage,
      outputs: record.outputs,
      executionRef: record.executionRef,
      updatedAt: record.updatedAt,
      history: record.history,
    });
  }

  async function createResumeLink(request) {
    const body = await readJson(request);
    const {
      submissionId, formUrl, prefill = {}, expiresIn = MAX_RESUME_TTL_SECONDS,
    } = body;
    await authorizeEngine(request, submissionId);
    let target;
    try {
      target = new URL(formUrl);
    } catch (e) {
      target = null;
    }
    if (!target || !['http:', 'https:'].includes(target.protocol)) {
      throw new HttpError(400, 'invalid_form_url', 'formUrl must be an http(s) URL');
    }
    if (!isPlainObject(prefill)) {
      throw new HttpError(400, 'invalid_prefill', 'prefill must be an object');
    }
    const ttl = Number(expiresIn);
    if (!Number.isFinite(ttl) || ttl < 60 || ttl > MAX_RESUME_TTL_SECONDS) {
      throw new HttpError(400, 'invalid_expiry', `expiresIn must be between 60 and ${MAX_RESUME_TTL_SECONDS} seconds`);
    }
    const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const createdAt = now();
    const expiresAt = iso(createdAt + ttl * 1000);
    await store.put(`resume:${await sha256(token)}`, {
      submissionId,
      formUrl: target.href,
      prefill,
      expiresAt,
      createdAt: iso(createdAt),
      usedAt: null,
    });
    target.searchParams.set('resume', token);
    log('resume link created', { submissionId, form: `${target.origin}${target.pathname}` });
    return json(201, { token, url: target.href, expiresAt });
  }

  async function getResume(token) {
    const { link } = await loadResumeLink(token);
    const { submissionId, prefill, expiresAt } = link;
    return json(200, { submissionId, data: prefill, expiresAt });
  }

  async function getAttachment(url, id, attachmentId) {
    const expires = Number(url.searchParams.get('expires'));
    const expected = Number.isInteger(expires)
      ? await hmac(signingSecret, `attachment:${id}/${attachmentId}:${expires}`) : null;
    if (!expected || expires * 1000 < now() || !safeEqual(url.searchParams.get('sig'), expected)) {
      throw new HttpError(403, 'invalid_link', 'Attachment link is invalid or has expired');
    }
    const blob = await store.getBlob(`attachment:${id}/${attachmentId}`);
    if (!blob) {
      throw new HttpError(404, 'not_found', 'Attachment not found');
    }
    const { name, contentType } = blob.meta;
    const inline = /^image\/|^application\/pdf$/.test(contentType);
    return new Response(blob.bytes, {
      status: 200,
      headers: {
        'content-type': contentType,
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/["\\\r\n]/g, '_')}"`,
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      },
    });
  }

  /** Tools of an MCP connection that this automation may use (from its definition). */
  const allowedTools = (automation, connectionId) => toolScope(automation.toolPolicy, connectionId);

  async function listTools(request, url, connectionId) {
    const { automation } = await authorizeEngine(request, url.searchParams.get('submissionId'));
    const allowed = allowedTools(automation, connectionId);
    const tools = (await connections.listTools(connectionId)).filter((t) => allowed(t.name));
    return json(200, { tools });
  }

  async function callTool(request, connectionId, tool) {
    const { submissionId, stepId, arguments: args } = await readJson(request);
    const { record, automation } = await authorizeEngine(request, submissionId);
    if (!allowedTools(automation, connectionId)(tool)) {
      throw new HttpError(403, 'tool_not_allowed', `This automation may not use the tool "${tool}" of that connection`);
    }
    let outcome;
    try {
      outcome = await connections.callTool(connectionId, tool, args, {
        test: record.test, idempotencyKey: `${record.id}:${stepId || 'agent'}:${tool}:${randomId('call', 8)}`,
      });
    } catch (e) {
      await addAudit(record.id, {
        type: 'tool', connectionId, tool, stepId: stepId || null, ok: false, error: e.message,
      });
      throw e;
    }
    const toolError = typeof outcome.result === 'string' ? outcome.result : outcome.result?.error || JSON.stringify(outcome.result);
    await addAudit(record.id, {
      type: 'tool',
      connectionId,
      tool,
      stepId: stepId || null,
      ok: !outcome.isError,
      durationMs: outcome.durationMs,
      ...(outcome.http && { http: outcome.http }),
      ...(outcome.isError && { error: String(toolError).slice(0, 300) }),
    });
    log(`tool ${connectionId}/${tool}${outcome.isError ? ' (tool error)' : ''}`, { submissionId: record.id });
    return json(200, outcome);
  }

  /** Runs a REST connector action for a call_action step; failures are returned, not thrown. */
  async function restAction(record, automation, connectionId, action, { stepId, input }) {
    if (!allowedTools(automation, connectionId)(action)) {
      throw new HttpError(403, 'tool_not_allowed', `This automation may not use the action "${action}" of that connection`);
    }
    let result;
    try {
      // the same key for redeliveries of the same step, so APIs can drop duplicates
      result = await connections.runAction(connectionId, action, input || {}, { test: record.test, idempotencyKey: `${record.id}:${stepId || action}` });
    } catch (e) {
      await addAudit(record.id, {
        type: 'action', connectionId, action, stepId: stepId || null, ok: false, error: e.message,
      });
      throw e;
    }
    await addAudit(record.id, {
      type: 'action',
      connectionId,
      action,
      stepId: stepId || null,
      ok: result.ok,
      durationMs: result.durationMs,
      http: { method: result.request.method, url: result.request.url, status: result.status },
      ...(result.error && { error: result.error }),
    });
    log(`action ${connectionId}/${action}: ${result.status ?? result.error}`, { submissionId: record.id });
    return json(200, result);
  }

  async function connectionAction(request, connectionId, action) {
    const { submissionId, ...input } = await readJson(request);
    const { record, automation } = await authorizeEngine(request, submissionId);
    const connection = await connections.get(connectionId);
    if (connection?.type !== 'rest') {
      throw new HttpError(400, 'unsupported_action', connection ? `"${connection.name}" has no actions: it's an MCP server` : `Connection "${connectionId}" not found`);
    }
    return restAction(record, automation, connectionId, action, input);
  }

  const admin = createAdminApi({
    store,
    env,
    now,
    log,
    secrets,
    automations,
    connections,
    engine: engineAdapter,
    llm: llmProvider,
    generator: createGenerator({ llm: llmProvider }),
    auth: createAuthenticator({ env, fetchImpl, now }),
    publicBase,
    statusUrl,
    readSubmission,
    createSubmission,
    deliver,
  });

  async function route(request) {
    const url = new URL(request.url);
    const { method } = request;
    if (url.pathname === '/health') {
      return json(200, { ok: true });
    }
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) {
      throw new HttpError(404, 'not_found', 'Not found');
    }
    const parts = url.pathname.slice(API_PREFIX.length + 1).split('/').map(decodeURIComponent);
    const [, id, , subId] = parts;
    const match = (verb, ...shape) => method === verb && parts.length === shape.length
      && shape.every((segment, i) => segment === '*' || segment === parts[i]);

    if (parts[0] === 'admin') return admin.route(request, url, parts.slice(1));
    if (match('POST', 'submit', '*')) return submit(request, url, id);
    if (match('GET', 'submissions', '*', 'status')) return getStatus(url, id);
    if (match('PATCH', 'submissions', '*')) return patchSubmission(request, id);
    if (match('GET', 'submissions', '*', 'attachments', '*')) return getAttachment(url, id, subId);
    if (match('POST', 'resume-links')) return createResumeLink(request);
    if (match('GET', 'resume', '*')) return getResume(id);
    if (match('POST', 'connections', '*', 'actions', '*')) return connectionAction(request, id, subId);
    if (match('GET', 'connections', '*', 'tools')) return listTools(request, url, id);
    if (match('POST', 'connections', '*', 'tools', '*')) return callTool(request, id, subId);
    throw new HttpError(404, 'not_found', 'Not found');
  }

  function corsHeaders(request) {
    const origin = request.headers.get('origin');
    const { any } = settings.corsOrigins;
    if (!origin || (!any && !settings.corsOrigins.allows(origin))) {
      return {};
    }
    return any ? { 'access-control-allow-origin': '*' } : { 'access-control-allow-origin': origin, vary: 'Origin' };
  }

  async function handle(request) {
    const cors = corsHeaders(request);
    if (request.method === 'OPTIONS') {
      // Chrome Private Network Access: a public page (https://da.live, https://*.aem.page) calling
      // a gateway on localhost asks for this in the preflight
      const privateNetwork = cors['access-control-allow-origin']
        && request.headers.get('access-control-request-private-network') === 'true';
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization, accept, x-forms-site',
          'access-control-max-age': '600',
          ...(privateNetwork && { 'access-control-allow-private-network': 'true' }),
        },
      });
    }
    let response;
    try {
      response = await route(request);
    } catch (e) {
      if (e instanceof HttpError) {
        response = json(e.status, { error: e.code, message: e.message, ...(e.details && { details: e.details }) });
      } else {
        log('unexpected error', { message: e.message });
        response = json(500, { error: 'internal_error', message: 'Unexpected error' });
      }
    }
    Object.entries(cors).forEach(([name, value]) => response.headers.set(name, value));
    return response;
  }

  return {
    handle, secrets, connections, automations,
  };
}
