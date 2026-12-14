/*
 * The workflow runtime: runs forms-workflow/v1 definitions for form submissions, with no engine
 * server and no webhooks. The AWS workflow Lambda calls submit() for each queued submission; the
 * workflow API reads statuses, runs and resume links from the same stores.
 *
 * Storage is injected (stores.js, aws/):
 *   kv       records: get, put, create (conditional), update (atomic), delete, list(prefix)
 *   secrets  connection credentials: get(id) → metadata, reveal(id) → value
 * Records (the gateway's shapes, so the status API and the app read either):
 *   workflow:{automationId}   the current definition, its version and whether it's active
 *   workflow-version:{automationId}/{n}   each version's definition (runs show the one they ran)
 *   submission:{id}           status, publicMessage, history, audit, data (no resume token)
 *   exec:{submissionId}       the claim: created once per submission (conditional put), then
 *                             `executing` once steps may have side effects
 *   run:{submissionId}        the run, by the id of the submission that started it: status,
 *                             steps (trace), vars, waiting state, lease
 *   resume:{sha256(token)}    resume links: hashed, single use, with an expiry
 *
 * Human review: a human_review step creates a resume link and the run waits. The review form's
 * submission carries `resumeToken` (a hidden field, or the input's resumeToken); submit() then
 * claims the link (once) and continues the run where it stopped.
 */
import { createAgentRunner } from './agent.js';
import { validateDefinition } from './definition.js';
import { resumeRun, startRun } from './interpreter.js';
import { createAssessor } from './steps.js';
import { createToolExecutor, permissionsOf, toolScope } from './tools.js';
import { checkTargetUrl } from './url-check.js';
import {
  HttpError, iso, isPlainObject, randomId, randomToken, sha256,
} from './util.js';

export const STATUSES = ['QUEUED', 'DELIVERED', 'PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW',
  'COMPLETED', 'REJECTED', 'FAILED', 'DELIVERY_FAILED'];
// statuses steps may set (update_status, human_review)
export const STEP_STATUSES = ['PROCESSING', 'AWAITING_INPUT', 'IN_REVIEW', 'COMPLETED', 'REJECTED', 'FAILED'];
export const RESUME_TTL_SECONDS = 7 * 24 * 3600;
const MAX_AUDIT = 100;
const FIRST_RUN_NUMBER = 1041;
// DynamoDB items are at most 400 KB: run traces are trimmed above this
export const MAX_RUN_BYTES = 350 * 1024;
const FAILED_MESSAGE = "We couldn't finish processing automatically. Our team will contact you.";
const FINAL = ['COMPLETED', 'REJECTED', 'FAILED'];

/**
 * A submission the runtime won't process, and that mustn't be retried: unknown or paused
 * automation, an invalid or used resume link. Queue consumers drop the message (no retry, no DLQ).
 */
export class SubmissionRejected extends HttpError {
  constructor(status, code, message) {
    super(status, code, message);
    this.permanent = true;
  }
}

/** Moves a submission record to a status, recording it in its history. */
export function transition(record, status, at) {
  if (record.status !== status) {
    record.status = status;
    record.history = [...(record.history || []), { status, at }];
  }
  record.updatedAt = at;
  return record;
}

/** What the tracker may show about a submission. */
export function publicStatus(record) {
  return {
    submissionId: record.id,
    status: record.status,
    publicMessage: record.publicMessage ?? null,
    updatedAt: record.updatedAt,
    history: record.history || [],
  };
}

const clip = (text, max) => String(text ?? '').slice(0, max);
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Cuts strings longer than `limit` anywhere in a value. */
function cut(value, limit) {
  if (typeof value === 'string') return value.length > limit ? `${value.slice(0, limit)}… [trimmed]` : value;
  if (Array.isArray(value)) return value.map((v) => cut(v, limit));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cut(v, limit)]));
  return value;
}

/**
 * The run as stored: within `max` bytes (a DynamoDB item holds 400 KB). Long strings are cut in the
 * step traces first (tool results, HTTP bodies), then in step outputs; `trimmed` says so. Form
 * data isn't cut. The run being executed keeps everything.
 */
export function boundRun(run, max = MAX_RUN_BYTES) {
  if (bytes(run) <= max) return run;
  const attempts = [
    ...[4000, 1000, 200].map((limit) => ({ ...run, steps: cut(run.steps, limit), trimmed: true })),
    ...[2000, 300].map((limit) => ({
      ...run, steps: cut(run.steps, 200), vars: { ...run.vars, steps: cut(run.vars?.steps, limit) }, trimmed: true,
    })),
  ];
  return attempts.find((attempt) => bytes(attempt) <= max) || attempts.at(-1);
}

/**
 * @param {Object} options
 * @param {Object} options.kv - Record store (store.js interface)
 * @param {Object} options.secrets - Secret store: get(id), reveal(id)
 * @param {Object|null} [options.llm] - From createLlm(); agent steps without one hand the run to a person
 * @param {Function} [options.lookup] - (table, key) → {output, source}, for lookup steps
 * @param {Function} [options.attachmentUrl] - async (attachment) → URL the steps can fetch (e.g. S3 presigned)
 * @param {Function} [options.checkUrl] - Outbound URL check (default: HTTPS, no private addresses)
 * @param {Function} [options.checkHost]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.now]
 * @param {Function} [options.log] - log(message, details); never given tokens, credentials or form data
 * @param {number} [options.leaseSeconds] - How long a run may take before a redelivery counts it as
 *   interrupted: at least the function's timeout; the queue's visibility timeout must be longer
 * @param {number} [options.claimSeconds] - How long a claim whose run never started executing is
 *   kept before another delivery takes it over (default: leaseSeconds, so a slow first invocation
 *   is never overtaken)
 */
export function createWorkflowRuntime({
  kv,
  secrets,
  llm = null,
  lookup = async (table) => { throw new Error(`No data tables are available (table "${table}")`); },
  attachmentUrl = async (attachment) => attachment.url,
  checkUrl = (url) => checkTargetUrl(url),
  checkHost,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  log = () => {},
  leaseSeconds = 15 * 60,
  claimSeconds = leaseSeconds,
  assess = createAssessor({ llm, fetchImpl, log }),
  runAgent = createAgentRunner({ llm, fetchImpl, now }),
}) {
  const executor = createToolExecutor({
    secrets, checkUrl, checkHost, fetchImpl, now,
  });

  // an atomic increment (DynamoDB ADD): no contention between concurrent starts
  const nextRunNumber = () => kv.increment('counter:runs', FIRST_RUN_NUMBER);

  // --- definitions (activated in the workflow API, read here) ---

  const definitions = {
    async get(automationId) {
      return kv.get(`workflow:${automationId}`);
    },

    /** The definition of one version (what a run executed), or the current one. */
    async version(automationId, version) {
      const record = version ? await kv.get(`workflow-version:${automationId}/${version}`) : null;
      return record?.definition || (await kv.get(`workflow:${automationId}`))?.definition || null;
    },

    /** Saves a new version of an automation's workflow; earlier versions stay for older runs. */
    async put(automationId, { name, definition, forms }) {
      const errors = validateDefinition(definition);
      if (errors.length) throw new HttpError(400, 'invalid_definition', errors.join('; '));
      const key = `workflow:${automationId}`;
      const at = iso(now());
      await kv.create(key, {
        id: automationId, name: name || definition.name, active: false, version: 0, createdAt: at,
      });
      const record = await kv.update(key, (current) => ({
        ...current,
        name: name || definition.name,
        definition,
        version: current.version + 1,
        ...(forms && { forms }),
        updatedAt: at,
      }));
      await kv.put(`workflow-version:${automationId}/${record.version}`, {
        automationId, version: record.version, definition, createdAt: at,
      });
      return record;
    },

    async setActive(automationId, active) {
      const updated = await kv.update(`workflow:${automationId}`, (r) => ({ ...r, active, updatedAt: iso(now()) }));
      if (!updated) throw new HttpError(404, 'workflow_not_found', 'Workflow not found');
      return updated;
    },

    /**
     * Deletes an automation's workflow: the activated record and every version (numbered 1…n).
     * Its runs and review links stay until they expire.
     * @returns {Promise<{versions: number}>} how many versions there were (0: no workflow)
     */
    async remove(automationId) {
      const current = await kv.get(`workflow:${automationId}`);
      const versions = Number(current?.version) || 0;
      await Promise.all(Array.from({ length: versions }, (_, i) => kv.delete(`workflow-version:${automationId}/${i + 1}`)));
      if (current) await kv.delete(`workflow:${automationId}`);
      return { versions };
    },
  };

  // --- submissions and resume links ---

  async function updateSubmission(id, patch) {
    const at = iso(now());
    if (patch.status !== undefined && !STEP_STATUSES.includes(patch.status)) {
      throw new Error(`status must be one of ${STEP_STATUSES.join(', ')}`);
    }
    const record = await kv.update(`submission:${id}`, (r) => {
      if (patch.status) transition(r, patch.status, at);
      if (patch.publicMessage !== undefined) r.publicMessage = clip(patch.publicMessage, 1000);
      if (isPlainObject(patch.outputs)) r.outputs = { ...r.outputs, ...patch.outputs };
      r.updatedAt = at;
      return r;
    });
    if (!record) throw new Error(`Submission ${id} not found`);
    return publicStatus(record);
  }

  async function addAudit(submissionId, entry) {
    await kv.update(`submission:${submissionId}`, (r) => ({
      ...r, audit: [...(r.audit || []), { ...entry, at: iso(now()) }].slice(-MAX_AUDIT),
    }));
  }

  async function createResumeLink({
    submissionId, runId, formUrl, prefill = {}, expiresIn = RESUME_TTL_SECONDS,
  }) {
    let target;
    try {
      target = new URL(formUrl);
    } catch (e) {
      target = null;
    }
    if (!target || !['http:', 'https:'].includes(target.protocol)) throw new Error('The review form must be an http(s) URL');
    const ttl = Math.min(Math.max(Number(expiresIn) || RESUME_TTL_SECONDS, 60), RESUME_TTL_SECONDS);
    const token = randomToken();
    const expiresAt = iso(now() + ttl * 1000);
    await kv.put(`resume:${await sha256(token)}`, {
      submissionId,
      runId,
      formUrl: target.href,
      prefill: isPlainObject(prefill) ? prefill : {},
      expiresAt,
      createdAt: iso(now()),
      usedAt: null,
    });
    target.searchParams.set('resume', token);
    return { token, url: target.href, expiresAt };
  }

  /**
   * A resume link that can still be used, or a SubmissionRejected. A link this review submission
   * already claimed stays usable by it past its expiry (a retry of the same submission).
   */
  async function openResumeLink(token, { by } = {}) {
    if (typeof token !== 'string' || !token || token.length > 200) throw new SubmissionRejected(404, 'resume_link_not_found', 'Resume link not found');
    const key = `resume:${await sha256(token)}`;
    const link = await kv.get(key);
    if (!link) throw new SubmissionRejected(404, 'resume_link_not_found', 'Resume link not found');
    const ours = by && link.usedAt && link.resumedSubmissionId === by;
    if (!ours && Date.parse(link.expiresAt) <= now()) throw new SubmissionRejected(410, 'resume_link_expired', 'Resume link has expired');
    return { key, link };
  }

  // --- runs ---

  async function saveRun(run) {
    await kv.put(`run:${run.id}`, boundRun(run));
  }

  /** The interpreter's side effects, for one run. */
  function depsFor(run, submission, definition) {
    const { toolPolicy } = permissionsOf(definition);
    const connection = async (id) => {
      const record = typeof id === 'string' ? await kv.get(`connection:${id}`) : null;
      if (!record) throw new HttpError(404, 'connection_not_found', `Connection "${id}" not found`);
      return record;
    };
    // tool calls are made for the run's original submission, also after a review
    const forSubmission = run.submissionId;
    const test = Boolean(run.test);
    return {
      updateSubmission,
      createResumeLink: (body) => createResumeLink({ ...body, runId: run.id }),
      assess,
      lookup,
      runAgent,
      async listTools(connectionId) {
        const allowed = toolScope(toolPolicy, connectionId);
        return (await executor.listTools(await connection(connectionId))).filter((t) => allowed(t.name));
      },
      async callTool(connectionId, tool, args, { stepId } = {}) {
        if (!toolScope(toolPolicy, connectionId)(tool)) {
          throw new HttpError(403, 'tool_not_allowed', `This automation may not use the tool "${tool}" of that connection`);
        }
        const audit = {
          type: 'tool', connectionId, tool, stepId: stepId || null,
        };
        let outcome;
        try {
          outcome = await executor.callTool(await connection(connectionId), tool, args, {
            test, idempotencyKey: `${forSubmission}:${stepId || 'agent'}:${tool}:${randomId('call', 8)}`,
          });
        } catch (e) {
          await addAudit(forSubmission, { ...audit, ok: false, error: clip(e.message, 300) });
          throw e;
        }
        const error = typeof outcome.result === 'string' ? outcome.result : outcome.result?.error || JSON.stringify(outcome.result);
        await addAudit(forSubmission, {
          ...audit,
          ok: !outcome.isError,
          durationMs: outcome.durationMs,
          ...(outcome.http && { http: outcome.http }),
          ...(outcome.isError && { error: clip(error, 300) }),
        });
        return outcome;
      },
      async callAction(connectionId, action, input, { stepId } = {}) {
        if (!toolScope(toolPolicy, connectionId)(action)) {
          throw new HttpError(403, 'tool_not_allowed', `This automation may not use the action "${action}" of that connection`);
        }
        const audit = {
          type: 'action', connectionId, action, stepId: stepId || null,
        };
        let result;
        try {
          // the same key for redeliveries of the same step, so APIs can drop duplicates
          result = await executor.runAction(await connection(connectionId), action, input || {}, {
            test, idempotencyKey: `${forSubmission}:${stepId || action}`,
          });
        } catch (e) {
          await addAudit(forSubmission, { ...audit, ok: false, error: clip(e.message, 300) });
          throw e;
        }
        await addAudit(forSubmission, {
          ...audit,
          ok: result.ok,
          durationMs: result.durationMs,
          http: { method: result.request.method, url: result.request.url, status: result.status },
          ...(result.error && { error: result.error }),
        });
        return result;
      },
    };
  }

  /** Runs (or continues) a run, saving it after each finished step and at the end. */
  async function execute(run, {
    definition, event, resuming, submission,
  }) {
    const deps = depsFor(run, submission, definition);
    let saving = Promise.resolve();
    const onTrace = (entry) => {
      if (entry.status === 'running') return;
      saving = saving.then(() => saveRun(run)).catch((e) => log('could not save the run', { runId: run.id, message: e.message }));
    };
    if (resuming) {
      await resumeRun({
        run, event, deps, onTrace, definition,
      });
    } else {
      await startRun({
        definition, event, run, deps, onTrace,
      });
    }
    await saving;
    run.leaseUntil = null;
    if (run.status === 'failed') {
      log('run failed', { runId: run.id, error: clip(run.error, 300) });
      await updateSubmission(run.submissionId, { status: 'FAILED', publicMessage: FAILED_MESSAGE })
        .catch((e) => log('could not report the failure', { message: e.message }));
    }
    await saveRun(run);
    return run;
  }

  /**
   * Claims a submission for this invocation: {owner}, or {existing} when another delivery has it.
   * A claim whose run never started executing (the invocation failed before any step ran) is taken
   * over once its short lease is over, so a retry after a transient error does the work.
   */
  async function claimExec(submissionId) {
    const owner = randomId('claim', 12);
    const leaseUntil = iso(now() + claimSeconds * 1000);
    if (await kv.create(`exec:${submissionId}`, {
      submissionId, at: iso(now()), state: 'claimed', owner, leaseUntil,
    })) return { owner };
    const current = await kv.update(`exec:${submissionId}`, (e) => (e.state === 'claimed' && Date.parse(e.leaseUntil) < now()
      ? {
        ...e, owner, leaseUntil, attempts: (e.attempts || 1) + 1,
      } : e));
    return current?.owner === owner ? { owner } : { existing: current };
  }

  /** From here on steps may have side effects: a redelivery never repeats them. */
  async function markExecuting(submissionId, owner) {
    const exec = await kv.update(`exec:${submissionId}`, (e) => (e.owner === owner ? { ...e, state: 'executing', executingAt: iso(now()) } : e));
    if (exec?.owner !== owner) throw new Error('Another delivery took over this submission');
  }

  /** Stores the submission, or keeps the one already there (a retry, or a test run the workflow API created). */
  async function saveSubmission(input, { automationId, type, resumeOf = null }) {
    const at = iso(now());
    const { submissionId } = input;
    const fresh = {
      id: submissionId,
      type,
      automationId,
      formPath: input.formPath || null,
      resumeOf,
      executionRef: null,
      status: 'QUEUED',
      publicMessage: null,
      outputs: {},
      audit: [],
      history: [{ status: 'QUEUED', at }],
      data: input.data,
      attachments: (input.attachments || []).map(({ url, ...a }) => a),
      locale: input.locale || null,
      site: input.site || null,
      test: Boolean(input.test),
      // what the app's Runs view shows under Delivery
      delivery: { via: 'queue', attempts: 1, deliveredAt: at },
      createdAt: at,
      updatedAt: at,
    };
    if (!await kv.create(`submission:${submissionId}`, fresh)) {
      await kv.update(`submission:${submissionId}`, (r) => ({ ...r, resumeOf: r.resumeOf || resumeOf }));
    }
    return kv.get(`submission:${submissionId}`);
  }

  /**
   * Rejects a submission that was already stored, so its tracker shows why. A review gives back
   * what an earlier attempt of it reserved: the run waits again and the link can be used again.
   */
  async function refuse(submissionId, error, { link, runId } = {}) {
    await kv.update(`submission:${submissionId}`, (r) => transition({ ...r, publicMessage: clip(error.message, 300) }, 'REJECTED', iso(now())))
      .catch(() => {});
    if (runId) {
      await kv.update(`run:${runId}`, (r) => (r.status === 'running' && r.resumedBy === submissionId
        ? {
          ...r, status: 'waiting', resumedBy: null, leaseUntil: null,
        } : r)).catch(() => {});
    }
    if (link) {
      const free = (l) => ({ ...l, usedAt: null, resumedSubmissionId: null });
      await kv.update(link, (l) => (l.resumedSubmissionId === submissionId ? free(l) : l)).catch(() => {});
    }
    throw error;
  }

  /** Refusals of a submission an earlier attempt already stored: refuse() it, else just throw. */
  async function refuseChecked(submissionId, error, release) {
    const prior = await kv.get(`exec:${submissionId}`);
    if (prior) return refuse(submissionId, error, release);
    throw error;
  }

  /**
   * A redelivered submission. A claim that hasn't started executing, or a run inside its lease,
   * may still be going (another invocation): `pending`, so the queue retries later. A run past its
   * lease was interrupted: it fails, it isn't repeated (its steps may have had side effects).
   * Finished or waiting runs: nothing to do.
   */
  async function redelivered(submissionId, exec) {
    if (exec?.state !== 'executing') {
      return {
        outcome: 'duplicate', submissionId, runId: null, status: 'claimed', pending: true,
      };
    }
    const submission = await kv.get(`submission:${submissionId}`);
    const run = submission?.executionRef ? await kv.get(`run:${submission.executionRef}`) : null;
    const interrupted = !run || (run.status === 'running' && Date.parse(run.leaseUntil) < now());
    if (interrupted) {
      if (run) {
        Object.assign(run, {
          status: 'failed', error: 'The run was interrupted (the workflow function stopped before it finished)', finishedAt: iso(now()), leaseUntil: null,
        });
        await saveRun(run);
      }
      // the submission the run belongs to; for a review, the original one (the reviewer's own
      // submission fails only if it isn't final yet)
      const original = run?.submissionId || submissionId;
      await updateSubmission(original, { status: 'FAILED', publicMessage: FAILED_MESSAGE }).catch(() => {});
      if (original !== submissionId && submission && !FINAL.includes(submission.status)) {
        await updateSubmission(submissionId, { status: 'FAILED', publicMessage: 'The workflow stopped before it finished.' }).catch(() => {});
      }
      log('interrupted submission marked failed', { runId: run?.id || null, submissionId });
    }
    const status = interrupted ? 'failed' : run.status;
    return {
      outcome: 'duplicate', submissionId, runId: run?.id || null, status, pending: status === 'running',
    };
  }

  async function attachmentsWithUrls(attachments = []) {
    return Promise.all(attachments.map(async (a) => ({ ...a, url: await attachmentUrl(a) })));
  }

  /** Puts attachment URLs where the form data references attachments by id. */
  function linkData(data, attachments) {
    const urls = Object.fromEntries(attachments.filter((a) => a.id).map((a) => [a.id, a.url]));
    const replace = (value) => {
      if (Array.isArray(value)) return value.map(replace);
      if (isPlainObject(value) && typeof value.attachmentId === 'string' && urls[value.attachmentId]) {
        return { ...value, url: urls[value.attachmentId] };
      }
      if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replace(v)]));
      return value;
    };
    return replace(data);
  }

  function eventFor(submission, { automationId, attachments, data }) {
    return {
      type: `com.adobe.forms.submission.${submission.type}`,
      data: {
        submissionId: submission.id,
        automationId,
        form: { path: submission.formPath, locale: submission.locale },
        site: submission.site,
        data,
        attachments,
        correlation: { resumeOf: submission.resumeOf },
        ...(submission.test && { test: true }),
      },
    };
  }

  /** A submission whose run already executed: a redelivery, whatever changed since. */
  async function executed(submissionId) {
    const prior = await kv.get(`exec:${submissionId}`);
    return prior?.state === 'executing' ? redelivered(submissionId, prior) : null;
  }

  async function start(input) {
    const { automationId, submissionId } = input;
    const done = await executed(submissionId);
    if (done) return done;
    const workflow = typeof automationId === 'string' ? await definitions.get(automationId) : null;
    if (!workflow?.definition) {
      return refuseChecked(submissionId, new SubmissionRejected(404, 'automation_not_found', `No workflow is set up for automation "${automationId}"`));
    }
    // a submission an earlier attempt accepted still runs if the automation was paused meanwhile
    if (!workflow.active && !input.test && !await kv.get(`exec:${submissionId}`)) {
      throw new SubmissionRejected(409, 'automation_inactive', `The workflow of automation "${automationId}" isn't active`);
    }
    const { owner, existing } = await claimExec(submissionId);
    if (!owner) return redelivered(submissionId, existing);
    const submission = await saveSubmission(input, { automationId, type: 'created' });
    // a retry after a failed start keeps the run (and its number) it got before
    const before = await kv.get(`run:${submissionId}`);
    const run = {
      // one run per submission that starts one: the run's id is the submission's
      id: submissionId,
      number: before?.number ?? await nextRunNumber(),
      automationId,
      workflowId: automationId,
      workflowName: workflow.name,
      version: workflow.version,
      submissionId,
      test: Boolean(input.test),
      status: 'running',
      startedAt: before?.startedAt || iso(now()),
      leaseUntil: iso(now() + leaseSeconds * 1000),
      steps: [],
    };
    const attachments = await attachmentsWithUrls(input.attachments);
    await saveRun(run);
    await kv.update(`submission:${submissionId}`, (r) => transition({ ...r, executionRef: run.id }, 'PROCESSING', iso(now())));
    await markExecuting(submissionId, owner);
    input.onStart?.({ runId: run.id });
    log(`starting ${run.id}${run.test ? ' (test)' : ''}`, { submissionId, automationId });
    await execute(run, {
      definition: workflow.definition,
      event: eventFor(submission, { automationId, attachments, data: linkData(input.data, attachments) }),
      submission,
    });
    return {
      outcome: 'started', submissionId, runId: run.id, status: run.status,
    };
  }

  async function resume(input, token) {
    const { submissionId } = input;
    const done = await executed(submissionId);
    if (done) return done;
    // everything that can refuse the review is checked before anything is stored; a retry of a
    // review an earlier attempt stored gives back what it reserved when it's refused now
    const { key, link } = await openResumeLink(token, { by: submissionId })
      .catch((e) => refuseChecked(submissionId, e));
    const release = { link: key, runId: link.runId };
    if (link.usedAt && link.resumedSubmissionId !== submissionId) {
      return refuseChecked(submissionId, new SubmissionRejected(410, 'resume_link_used', 'Resume link was already used'));
    }
    const original = await kv.get(`submission:${link.submissionId}`);
    const found = link.runId ? await kv.get(`run:${link.runId}`) : null;
    if (!original || !found) {
      return refuseChecked(submissionId, new SubmissionRejected(404, 'run_not_found', 'The workflow run of this review no longer exists'), release);
    }
    const ours = (r) => r.status === 'running' && r.resumedBy === submissionId;
    if (found.status !== 'waiting' && !ours(found)) {
      return refuseChecked(submissionId, new SubmissionRejected(409, 'run_not_waiting', `The run isn't waiting for a review (it's ${found.status})`));
    }
    const definition = await definitions.version(found.automationId, found.version);
    if (!definition) {
      return refuseChecked(submissionId, new SubmissionRejected(404, 'automation_not_found', 'The workflow of this run no longer exists'), release);
    }

    const { owner, existing } = await claimExec(submissionId);
    if (!owner) return redelivered(submissionId, existing);
    const submission = await saveSubmission(input, { automationId: original.automationId, type: 'resumed', resumeOf: original.id });
    const used = await kv.update(key, (l) => (l.usedAt ? l : { ...l, usedAt: iso(now()), resumedSubmissionId: submissionId }));
    if (used.resumedSubmissionId !== submissionId) {
      return refuse(submissionId, new SubmissionRejected(410, 'resume_link_used', 'Resume link was already used'));
    }
    // waiting → running, only once: a concurrent review of the same run is refused
    const run = await kv.update(`run:${found.id}`, (r) => (r.status === 'waiting' || ours(r)
      ? {
        ...r, status: 'running', resumedBy: submissionId, leaseUntil: iso(now() + leaseSeconds * 1000),
      } : r));
    if (!ours(run)) {
      return refuse(submissionId, new SubmissionRejected(409, 'run_not_waiting', `The run isn't waiting for a review (it's ${run.status})`));
    }
    const attachments = await attachmentsWithUrls(input.attachments);
    await kv.update(`submission:${submissionId}`, (r) => transition({ ...r, executionRef: run.id }, 'PROCESSING', iso(now())));
    await markExecuting(submissionId, owner);
    input.onStart?.({ runId: run.id });
    log(`resuming ${run.id}`, { submissionId, resumeOf: original.id });
    await execute(run, {
      definition,
      event: eventFor(submission, { automationId: run.automationId, attachments, data: linkData(input.data, attachments) }),
      resuming: true,
      submission,
    });
    return {
      outcome: 'resumed', submissionId, runId: run.id, status: run.status, resumeOf: original.id,
    };
  }

  return {
    definitions,

    /**
     * Processes one form submission: starts the automation's workflow, or continues the run a
     * review link belongs to. Idempotent on submissionId: a redelivery runs nothing twice.
     * @param {Object} input
     * @param {string} input.submissionId - Unique per submission (e.g. the SNS message id)
     * @param {string} [input.automationId] - For new submissions (fd:submit.workflow.automationId)
     * @param {string} [input.resumeToken] - For review forms; also read from data.resumeToken
     * @param {Object} input.data - Form data
     * @param {Array} [input.attachments] - [{id?, field, name, contentType, size, url | key}]
     * @param {string} [input.formPath]
     * @param {boolean} [input.test]
     * @param {Function} [input.onStart] - Called with {runId} once the run is stored, before it runs
     * @returns {Promise<{outcome: 'started'|'resumed'|'duplicate', submissionId, runId, status, pending?}>}
     *   pending: a duplicate whose first delivery may still be running; retry it later
     * @throws {SubmissionRejected} Permanently unprocessable (don't retry)
     */
    async submit(input) {
      if (!input || typeof input.submissionId !== 'string' || !input.submissionId || input.submissionId.length > 200) {
        throw new SubmissionRejected(400, 'invalid_submission', 'submissionId is required');
      }
      const { resumeToken: field, ...data } = isPlainObject(input.data) ? input.data : {};
      const token = input.resumeToken || field;
      // the token is never stored with the submission
      const clean = { ...input, data };
      return token ? resume(clean, token) : start(clean);
    },

    /** Prefill for a review form opened from its link. */
    async getResume(token) {
      const { link } = await openResumeLink(token);
      if (link.usedAt) throw new SubmissionRejected(410, 'resume_link_used', 'Resume link was already used');
      return { submissionId: link.submissionId, data: link.prefill, expiresAt: link.expiresAt };
    },

    async getStatus(submissionId) {
      const record = typeof submissionId === 'string' ? await kv.get(`submission:${submissionId}`) : null;
      return record && publicStatus(record);
    },

    async getRun(runId) {
      const run = typeof runId === 'string' ? await kv.get(`run:${runId}`) : null;
      if (!run) return null;
      const { vars, waiting, ...rest } = run;
      return {
        ...rest,
        waitingFor: waiting ? { stepId: waiting.step.id, name: waiting.step.name } : null,
        definition: await definitions.version(run.automationId, run.version),
      };
    },

    async listRuns({ automationId, limit = 50 } = {}) {
      // by automation: an index query in DynamoDB (gsi1); the memory and file stores filter
      const runs = (await kv.list('run:', { automationId, limit })).filter((r) => !automationId || r.automationId === automationId);
      return runs.sort((a, b) => b.number - a.number).slice(0, limit).map((r) => ({
        id: r.id,
        number: r.number,
        automationId: r.automationId,
        workflowId: r.workflowId,
        workflowName: r.workflowName,
        submissionId: r.submissionId,
        status: r.status,
        test: Boolean(r.test),
        startedAt: r.startedAt,
        finishedAt: r.finishedAt || null,
        error: r.error || null,
      }));
    },
  };
}
