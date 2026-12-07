/*
 * Workflow gateway: a stand-in for the Forms Submission Service workflow consumer plus the
 * Status & Resume API. Written against Web APIs only (Request/Response, URL, Web Crypto,
 * fetch) so it can run in Node (see server.js) or be deployed as an edge worker.
 *
 * Routes (under /adobe/forms/af, mirroring the FSS path layout):
 *   POST  /submit/{formRef}?automationId=…  browser  new submission → submission.created
 *   POST  /submit/{formRef}?resume=…        browser  resumed submission → submission.resumed
 *   GET   /submissions/{id}/status?token=…  browser  public status
 *   PATCH /submissions/{id}                 engine   status, public message, outputs
 *   GET   /submissions/{id}/attachments/{a} signed   attachment download (expiring URL)
 *   POST  /resume-links                     engine   create a resume link with prefill
 *   GET   /resume/{token}                   browser  prefill for a resume form
 */
import { bytesToBase64, isWebhookSecret, signHeaders } from '../lib/webhooks.js';
import {
  checkTargetUrl, getAutomation, isFormAllowed, normalizeFormPath, parseAutomations, resolveRef,
} from './config.js';

export const API_PREFIX = '/adobe/forms/af';

export const STATUSES = ['QUEUED', 'DELIVERED', 'PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW',
  'COMPLETED', 'REJECTED', 'FAILED', 'DELIVERY_FAILED'];
const ENGINE_STATUSES = ['PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW', 'COMPLETED', 'REJECTED', 'FAILED'];
const MAX_RESUME_TTL_SECONDS = 7 * 24 * 3600;
const MAX_FILES = 20;
const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const encoder = new TextEncoder();

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const iso = (ms) => new Date(ms).toISOString();
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function base64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomId(prefix, length = 20) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return `${prefix}_${Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('')}`;
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64Url(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

async function sha256(message) {
  return base64Url(await crypto.subtle.digest('SHA-256', encoder.encode(message)));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    // eslint-disable-next-line no-bitwise
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
}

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

async function readJson(request) {
  try {
    const body = await request.json();
    if (!isPlainObject(body)) throw new Error('not an object');
    return body;
  } catch (e) {
    throw new HttpError(400, 'invalid_body', 'Expected a JSON object');
  }
}

/**
 * Reads a submission body: multipart (af-core default: `data`, `submitMetadata` and one part
 * per file named `/{field}/{fileName}`) or JSON (`{data, submitMetadata}`).
 */
async function readSubmission(request) {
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
 * @param {Object} options.config - Parsed automations config (see config/automations.json)
 * @param {Object} options.store - Storage, see store.js
 * @param {Object} options.env - Environment (secrets referenced by the config, settings)
 * @param {Function} [options.fetchImpl] - fetch used for webhook deliveries
 * @param {Function} [options.now] - Clock, in ms
 * @param {Function} [options.log] - Logger: log(message, details)
 * @param {Function} [options.waitUntil] - Keeps background work (deliveries) alive
 */
export function createGateway({
  config,
  store,
  env = {},
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  log = () => {},
  waitUntil = (promise) => {
    promise.catch((e) => log('background task failed', { message: e.message }));
  },
}) {
  const automations = parseAutomations(config);
  const signingSecret = env.GATEWAY_SIGNING_SECRET;
  if (!signingSecret) {
    throw new Error('GATEWAY_SIGNING_SECRET is required');
  }
  automations.forEach(({ id, secretRef }) => {
    const secret = resolveRef(secretRef, env);
    if (secret && !isWebhookSecret(secret)) {
      throw new Error(`automation "${id}": the webhook secret must use the Standard Webhooks format "whsec_<base64>"`);
    }
  });
  const settings = {
    allowLocalTargets: env.GATEWAY_ALLOW_LOCAL_TARGETS === 'true',
    corsOrigins: (env.CORS_ALLOWED_ORIGINS || '*').split(',').map((o) => o.trim()),
    attachmentTtl: Number(env.ATTACHMENT_URL_TTL_SECONDS || 3600),
    maxAttempts: Number(env.DELIVERY_MAX_ATTEMPTS || 5),
    retryBaseMs: Number(env.DELIVERY_RETRY_BASE_MS || 1000),
    timeoutMs: Number(env.DELIVERY_TIMEOUT_MS || 10000),
  };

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
      },
    };
  }

  async function attemptDelivery(automation, event, body) {
    try {
      const headers = {
        'content-type': automation.target.contentType || 'application/json',
        'idempotency-key': event.data.submissionId,
        'user-agent': 'aem-forms-workflow-gateway/0.1',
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
    const blocked = checkTargetUrl(automation.url, { allowLocal: settings.allowLocalTargets });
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

  // At-least-once delivery with exponential back-off; 4xx (except 408/429) fails fast.
  // If a resumed submission can't be delivered, its resume link is released so it can be resent.
  async function deliver(submissionId, event, automation, { resumeKey } = {}) {
    const key = `submission:${submissionId}`;
    let outcome;
    try {
      outcome = await attemptAll(key, event, automation);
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
      log(`delivered ${event.type}`, { submissionId, status: outcome.status, target: automation.url });
    } else {
      await store.update(key, (r) => {
        if (r.status !== 'QUEUED') return r;
        r.publicMessage = resumeKey
          ? "We couldn't pass this on to the workflow. Open your link again to resend it."
          : "We received your submission but couldn't start processing it yet.";
        return transition(r, 'DELIVERY_FAILED', at);
      });
      if (resumeKey) {
        await store.update(resumeKey, (link) => ({
          ...link, usedAt: null, resumedSubmissionId: null,
        }));
      }
      log(`delivery failed for ${event.type}`, { submissionId, error: outcome.error });
    }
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
    const automation = record && getAutomation(automations, record.automationId, env);
    const header = request.headers.get('authorization') || '';
    const key = header.startsWith('Bearer ') ? header.slice(7) : request.headers.get('x-api-key');
    if (!automation || !safeEqual(key, automation.engineKey)) {
      throw new HttpError(401, 'unauthorized', 'Invalid engine credentials');
    }
    return { record, automation };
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
      automation = original && getAutomation(automations, original.automationId, env);
    } else {
      const automationId = url.searchParams.get('automationId');
      if (!automationId) {
        throw new HttpError(400, 'missing_automation', 'automationId is required');
      }
      automation = getAutomation(automations, automationId, env);
      if (automation && !isFormAllowed(automation, formPath)) {
        throw new HttpError(403, 'form_not_allowed', 'This form is not connected to the automation');
      }
    }
    if (!automation) {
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

    const id = randomId('sub');
    const attachments = await saveAttachments(id, files);
    const createdAt = iso(now());
    const record = {
      id,
      type: token ? 'resumed' : 'created',
      automationId: automation.id,
      formPath,
      resumeOf: original?.id || null,
      executionRef: original?.executionRef || null,
      status: 'QUEUED',
      publicMessage: null,
      outputs: {},
      history: [{ status: 'QUEUED', at: createdAt }],
      data: linkAttachments(data, attachments),
      attachments,
      locale: submitMetadata?.lang || null,
      site: {
        origin: request.headers.get('origin'),
        hostname: request.headers.get('x-adobe-form-hostname'),
      },
      createdAt,
      updatedAt: createdAt,
      delivery: { attempts: 0 },
    };
    await store.put(`submission:${id}`, record);
    if (token) {
      await store.update(resumeKey, (link) => ({ ...link, resumedSubmissionId: id }));
    }
    const base = publicBase(request);
    const event = await buildEvent(record, automation, base);
    waitUntil(deliver(id, event, automation, { resumeKey }));
    log(`accepted ${record.type} submission`, {
      submissionId: id,
      automationId: automation.id,
      form: formPath,
      attachments: attachments.length,
    });
    return json(201, {
      submissionId: id,
      statusUrl: await statusUrl(base, id),
      ...(original && { resumeOf: original.id }),
    });
  }

  async function getStatus(url, id) {
    const record = await store.get(`submission:${id}`);
    if (!record || !safeEqual(url.searchParams.get('token'), await statusToken(id))) {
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

    if (match('POST', 'submit', '*')) return submit(request, url, id);
    if (match('GET', 'submissions', '*', 'status')) return getStatus(url, id);
    if (match('PATCH', 'submissions', '*')) return patchSubmission(request, id);
    if (match('GET', 'submissions', '*', 'attachments', '*')) return getAttachment(url, id, subId);
    if (match('POST', 'resume-links')) return createResumeLink(request);
    if (match('GET', 'resume', '*')) return getResume(id);
    throw new HttpError(404, 'not_found', 'Not found');
  }

  function corsHeaders(request) {
    const origin = request.headers.get('origin');
    const any = settings.corsOrigins.includes('*');
    if (!origin || (!any && !settings.corsOrigins.includes(origin))) {
      return {};
    }
    return any ? { 'access-control-allow-origin': '*' } : { 'access-control-allow-origin': origin, vary: 'Origin' };
  }

  async function handle(request) {
    const cors = corsHeaders(request);
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
        },
      });
    }
    let response;
    try {
      response = await route(request);
    } catch (e) {
      if (e instanceof HttpError) {
        response = json(e.status, { error: e.code, message: e.message });
      } else {
        log('unexpected error', { message: e.message });
        response = json(500, { error: 'internal_error', message: 'Unexpected error' });
      }
    }
    Object.entries(cors).forEach(([name, value]) => response.headers.set(name, value));
    return response;
  }

  return { handle };
}
