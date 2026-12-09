/*
 * Interpreter for forms-workflow/v1 definitions (see workflow/definition.js).
 * Side effects go through `deps`, so the same interpreter can run against the gateway, or
 * against fakes in tests:
 *   updateSubmission(submissionId, patch)
 *   createResumeLink({submissionId, formUrl, prefill})
 *   connectionAction(connectionId, action, payload)        app connections (notify, create_record)
 *   listTools(connectionId) / callTool(connectionId, tool, args, {stepId})   MCP servers and REST actions as tools
 *   callAction(connectionId, action, input, {stepId}) → {ok, status, output, error, request, response, durationMs}
 *                                                         call_action steps (REST connectors)
 *   runAgent({step, instructions, input, attachments, listTools, callTool, onProgress})
 *                                                         agent steps (engine/agent.js)
 *   assess({task, instructions, input, attachments, mode}) → {output, source}
 *   lookup(table, key) → {output, source}
 *
 * A human_review step pauses the run: `run.status` becomes "waiting" and `run.waiting` keeps
 * the step and the steps to run afterwards. resumeRun() continues it when the review form's
 * submission.resumed event arrives.
 *
 * An agent step whose result says needs_human or request_more_info, or that fails with onError
 * human_review, hands the run to a person: the run skips to its escalation target (a human_review
 * step, see escalationTarget()) and carries on after it. `escalation` tells the review why.
 */
import { evaluateCondition, render } from '../lib/expressions.js';
import { own } from '../lib/own.js';
import {
  ACTION_DEFAULTS, AGENT_DEFAULTS, continuationAfter, ESCALATING_ACTIONS, escalationTarget, isPlaceholder,
  walkSteps,
} from '../workflow/definition.js';

const clean = (value) => Object.fromEntries(Object.entries(value)
  .filter(([, v]) => v !== undefined && v !== null && v !== ''));

// resume links are bearer links to the review form: keep them out of run traces
const maskLink = (url) => String(url ?? '').replace(/([?&]resume=)[^&#]+/, '$1••••');

const short = (text, max = 160) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

// masks resume links in every string of a value
const maskLinks = (value) => {
  if (typeof value === 'string') return maskLink(value);
  if (Array.isArray(value)) return value.map(maskLinks);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskLinks(v)]));
  return value;
};

const llmSource = (llm) => llm && {
  type: 'llm', label: `AI: ${llm.model} via ${llm.host}`, model: llm.model, host: llm.host, api: llm.api,
};

function findStep(definition, id) {
  let found = null;
  walkSteps(definition?.steps, (step) => {
    if (step?.id === id) found = step;
  });
  return found;
}

/** Applies an agent step's onError after it failed: hand to a person, continue, or fail. */
function agentFailure(step, ctx, error, input) {
  const reason = error.reason || 'error';
  const what = reason === 'no LLM' ? 'no LLM is configured' : `${error.reason ? `${reason}: ` : ''}${short(error.message, 200)}`;
  ctx.vars.steps[step.id] = { output: null, error: { reason, message: error.message } };
  const onError = step.onError || AGENT_DEFAULTS.onError;
  const target = onError === 'human_review' ? escalationTarget(ctx.definition, step) : null;
  const trace = {
    input,
    toolCalls: error.toolCalls || [],
    ...(error.llm && { llm: error.llm }),
    error: { reason, message: short(error.message, 400) },
    source: error.llm ? llmSource(error.llm) : { type: 'none', label: 'No LLM configured' },
  };
  if (target) {
    return {
      ...trace,
      detail: `Couldn't run (${reason}); handed to "${target.name || target.id}"`,
      escalate: {
        from: step.id, fromName: step.name || step.id, to: target.id, cause: 'error', reason: `${step.name || step.id} couldn't run: ${what}`,
      },
    };
  }
  if (onError === 'continue') return { ...trace, detail: `Couldn't run (${reason}); the workflow continued`, continued: true };
  throw Object.assign(new Error(`${step.name || step.id} couldn't run: ${what}`), { trace });
}

/** What a run trace keeps of an HTTP call (the gateway already masked the credentials). */
function httpTrace(result) {
  if (!result?.request) return undefined;
  return {
    method: result.request.method,
    url: maskLink(result.request.url),
    headers: result.request.headers,
    ...(result.request.body !== undefined && { body: maskLinks(result.request.body) }),
    status: result.status ?? null,
    durationMs: result.durationMs,
    attempts: result.attempts,
    ...(result.response && { response: result.response }),
  };
}

/** Applies a call_action step's onError after the request failed. */
function actionFailure(step, ctx, { message, result, input }) {
  const name = step.name || step.id;
  const onError = step.onError || ACTION_DEFAULTS.onError;
  const http = httpTrace(result);
  const trace = {
    input,
    ...(http && { http }),
    error: { reason: result?.status ? `HTTP ${result.status}` : 'error', message: short(message, 400) },
  };
  if (onError === 'continue') {
    ctx.vars.steps[step.id] = { output: { httpStatus: result?.status ?? null, error: message } };
    return { ...trace, detail: `${message}; the workflow continued`, continued: true };
  }
  const target = onError === 'human_review' ? escalationTarget(ctx.definition, step) : null;
  if (target) {
    ctx.vars.steps[step.id] = { output: { httpStatus: result?.status ?? null, error: message } };
    return {
      ...trace,
      detail: `${message}; handed to "${target.name || target.id}"`,
      escalate: {
        from: step.id, fromName: name, to: target.id, cause: 'error', reason: `${name} failed: ${message}`,
      },
    };
  }
  throw Object.assign(new Error(`${name} failed: ${message}`), { trace });
}

function mapInputs(definition, data = {}) {
  return Object.fromEntries(Object.entries(definition.inputs || {})
    .map(([name, { field }]) => [name, field ? data[field] : undefined]));
}

const EXECUTORS = {
  async update_status(step, ctx) {
    const { vars, deps } = ctx;
    const target = step.submission ? render(step.submission, vars) : vars.submission.submissionId;
    const publicMessage = render(step.publicMessage, vars);
    const outputs = step.outputs ? render(step.outputs, vars) : undefined;
    const patch = clean({ status: step.status, publicMessage, outputs });
    await deps.updateSubmission(target, patch);
    return { detail: `${step.status}${publicMessage ? `: ${publicMessage}` : ''}`, input: { submission: target, ...patch } };
  },

  async ai_assess(step, ctx) {
    const { vars, deps } = ctx;
    const attachments = render(step.attachments, vars);
    const request = {
      task: step.task,
      instructions: render(step.instructions, vars),
      input: render(step.input || {}, vars),
      attachments: Array.isArray(attachments) ? attachments : [],
      mode: step.mode || 'auto',
    };
    const result = await deps.assess(request);
    vars.steps[step.id] = result;
    return {
      detail: result.output?.summary || JSON.stringify(result.output),
      source: result.source,
      input: { ...request, attachments: request.attachments.map((a) => a?.name).filter(Boolean) },
      output: result.output,
    };
  },

  async lookup(step, ctx) {
    const { vars, deps } = ctx;
    const key = render(step.key, vars);
    const result = await deps.lookup(step.table, key);
    vars.steps[step.id] = result;
    const { output } = result;
    const detail = output.found
      ? Object.entries(output).filter(([k]) => k !== 'found').map(([k, v]) => `${k}: ${v}`).join(', ')
      : 'not found';
    return {
      detail, source: result.source, input: { table: step.table, key }, output,
    };
  },

  async agent(step, ctx, entry) {
    const { vars, deps } = ctx;
    const instructions = render(step.instructions, vars);
    const input = render(step.input || {}, vars);
    const attachments = render(step.attachments, vars);
    const files = (Array.isArray(attachments) ? attachments : []).filter((a) => a?.url)
      .map(({ name, url, contentType }) => ({ name, url, contentType }));
    const traceInput = {
      instructions,
      data: input,
      ...(files.length && { attachments: files.map((f) => f.name) }),
      tools: (step.tools || []).map((t) => ({ connection: t.connection, mode: t.mode || 'all', ...(t.names?.length && { names: t.names }) })),
    };
    let result;
    try {
      result = await deps.runAgent({
        step,
        instructions,
        input,
        attachments: files,
        listTools: (connection) => deps.listTools(connection),
        callTool: (connection, tool, args) => deps.callTool(connection, tool, args, { stepId: step.id }),
        onProgress: (calls) => {
          Object.assign(entry, { toolCalls: calls.map((c) => ({ ...c })) });
          ctx.trace(entry);
        },
      });
    } catch (e) {
      return agentFailure(step, ctx, e, traceInput);
    }
    const { output } = result;
    const source = llmSource(result.llm);
    vars.steps[step.id] = { output, source };
    const outcome = {
      detail: `${output.decision} (${output.confidence}): ${output.summary}`,
      source,
      input: traceInput,
      output,
      toolCalls: result.toolCalls,
      llm: result.llm,
    };
    if (ESCALATING_ACTIONS.includes(output.nextAction)) {
      const target = escalationTarget(ctx.definition, step);
      if (target) {
        outcome.escalate = {
          from: step.id, fromName: step.name || step.id, to: target.id, cause: output.nextAction, reason: output.summary,
        };
      }
    }
    return outcome;
  },

  async call_action(step, ctx) {
    const { vars, deps } = ctx;
    const input = render(step.input || {}, vars);
    const traceInput = { connection: step.connection, action: step.action, input: maskLinks(input) };
    let result;
    try {
      result = await deps.callAction(step.connection, step.action, input, { stepId: step.id });
    } catch (e) {
      return actionFailure(step, ctx, { message: e.message, input: traceInput });
    }
    if (!result.ok) return actionFailure(step, ctx, { message: result.error || `HTTP ${result.status}`, result, input: traceInput });
    vars.steps[step.id] = { output: result.output };
    const path = (() => {
      try {
        return new URL(result.request.url).pathname;
      } catch (e) {
        return result.request.url;
      }
    })();
    return {
      detail: `${result.request.method} ${path} → ${result.status}`,
      input: traceInput,
      output: result.output,
      http: httpTrace(result),
    };
  },

  async decision(step, ctx) {
    const { result, reasons, checks } = evaluateCondition(step.when, ctx.vars);
    ctx.vars.steps[step.id] = { output: { result, reasons } };
    const detail = result ? 'yes' : `no: ${reasons.join('; ')}`;
    return {
      detail,
      next: result ? step.then : (step.else || []),
      branch: result ? 'then' : 'else',
      input: { checks },
      output: { result, reasons },
    };
  },

  async human_review(step, ctx) {
    const { deps } = ctx;
    // `escalation` is only about the review an agent handed the run to
    const vars = ctx.vars.escalation && ctx.vars.escalation.to !== step.id
      ? { ...ctx.vars, escalation: undefined } : ctx.vars;
    const { submissionId } = vars.submission;
    const prefill = clean(render(step.prefill || {}, vars));
    const link = await deps.createResumeLink({ submissionId, formUrl: render(step.form, vars), prefill });
    await deps.updateSubmission(submissionId, clean({ status: 'IN_REVIEW', publicMessage: render(step.publicMessage, vars) }));
    let notified;
    if (step.notify.tool) {
      // an MCP tool call (no LLM): review requests must work when agent steps can't
      const args = render(step.notify.arguments || {}, { ...vars, link: { url: link.url, expiresAt: link.expiresAt } });
      const call = await deps.callTool(step.notify.connection, step.notify.tool, args, { stepId: step.id });
      if (call.isError) throw new Error(`${step.notify.tool} failed: ${short(typeof call.result === 'string' ? call.result : JSON.stringify(call.result), 200)}`);
      notified = { connection: step.notify.connection, tool: step.notify.tool, arguments: maskLinks(args) };
    } else {
      const notify = render(step.notify, vars);
      await deps.connectionAction(notify.connection, 'notify', clean({
        submissionId, to: notify.to, subject: notify.subject, text: notify.text, link: link.url, linkText: notify.linkText,
      }));
      notified = { ...notify, link: maskLink(link.url) };
    }
    ctx.vars.steps[step.id] = { output: { link: link.url, expiresAt: link.expiresAt } };
    return {
      detail: `Waiting for ${step.assignee || 'a reviewer'} (link sent via ${step.notify.connection})`,
      waiting: { step, continuation: [] },
      input: {
        form: render(step.form, vars),
        assignee: step.assignee,
        prefill,
        notify: notified,
        ...(vars.escalation && { escalation: vars.escalation }),
      },
      output: { link: maskLink(link.url), expiresAt: link.expiresAt },
    };
  },

  async notify(step, ctx) {
    const { vars, deps } = ctx;
    const message = render({
      to: step.to, subject: step.subject, text: step.text, link: step.link, linkText: step.linkText,
    }, vars);
    const result = await deps.connectionAction(step.connection, 'notify', clean({
      submissionId: vars.submission.submissionId, ...message,
    }));
    vars.steps[step.id] = { output: result || {} };
    return {
      detail: `${step.connection}: ${short(message.subject || message.text, 100)}`,
      input: { connection: step.connection, ...clean(message) },
      output: result || {},
    };
  },

  async create_record(step, ctx) {
    const { vars, deps } = ctx;
    const fields = clean(render(step.fields, vars));
    const result = await deps.connectionAction(step.connection, 'create_record', {
      submissionId: vars.submission.submissionId,
      object: step.object,
      fields,
    });
    vars.steps[step.id] = { output: result };
    return {
      detail: `${step.connection}: ${step.object} ${result?.id || ''}`.trim(),
      input: { connection: step.connection, object: step.object, fields },
      output: result,
    };
  },
};

async function executeStep(step, ctx) {
  const started = Date.now();
  const entry = {
    stepId: step.id, type: step.type, name: step.name || step.id, status: 'running', at: new Date(started).toISOString(),
  };
  ctx.trace(entry);
  let outcome;
  try {
    const execute = own(EXECUTORS, step.type);
    if (!execute) throw new Error(`Unknown step type "${step.type}"`);
    // the gateway refuses to test or activate these; never run one by accident
    if (isPlaceholder(step)) throw new Error(`"${step.name || step.id}" isn't connected to ${step.needsConnection.service} yet`);
    outcome = await execute(step, ctx, entry);
  } catch (e) {
    Object.assign(entry, {
      ...(e.trace || {}), status: 'failed', detail: short(e.message, 400), durationMs: Date.now() - started, finishedAt: new Date().toISOString(),
    });
    ctx.trace(entry);
    throw e;
  }
  let status = 'ok';
  if (outcome.waiting) status = 'waiting';
  else if (outcome.escalate) status = 'escalated';
  else if (outcome.continued) status = 'error';
  Object.assign(entry, {
    status,
    detail: short(outcome.detail, 400),
    ...(outcome.source && { source: outcome.source }),
    ...(outcome.branch && { branch: outcome.branch }),
    ...(outcome.input !== undefined && { input: outcome.input }),
    ...(outcome.output !== undefined && { output: outcome.output }),
    ...(outcome.toolCalls && { toolCalls: outcome.toolCalls }),
    ...(outcome.http && { http: outcome.http }),
    ...(outcome.llm && { llm: outcome.llm }),
    ...(outcome.error && { error: outcome.error }),
    ...(outcome.escalate && { escalation: outcome.escalate }),
    durationMs: Date.now() - started,
    ...(!outcome.waiting && { finishedAt: new Date().toISOString() }),
  });
  ctx.trace(entry);
  if (outcome.waiting) return { waiting: outcome.waiting };
  if (outcome.escalate) return { escalate: outcome.escalate };
  // eslint-disable-next-line no-use-before-define
  if (outcome.next) return executeSteps(outcome.next, ctx);
  return {};
}

/**
 * Runs steps in order. When a step waits, returns the remaining steps of every enclosing list
 * as the continuation.
 */
export async function executeSteps(steps, ctx) {
  for (let i = 0; i < steps.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const outcome = await executeStep(steps[i], ctx);
    if (outcome.escalate) return outcome;
    if (outcome.waiting) {
      return {
        waiting: { ...outcome.waiting, continuation: [...outcome.waiting.continuation, ...steps.slice(i + 1)] },
      };
    }
  }
  return {};
}

async function drive(run, steps, ctx) {
  run.status = 'running';
  try {
    let outcome = await executeSteps(steps, ctx);
    if (outcome.escalate) {
      // hand the run to a person: the escalation target, then whatever follows it
      const target = findStep(ctx.definition, outcome.escalate.to);
      if (!target) throw new Error(`Escalation target "${outcome.escalate.to}" isn't in the workflow`);
      run.vars.escalation = outcome.escalate;
      outcome = await executeSteps([target], ctx);
      if (outcome.waiting) outcome.waiting.continuation.push(...continuationAfter(ctx.definition, target.id));
    }
    if (outcome.waiting) {
      run.status = 'waiting';
      run.waiting = outcome.waiting;
    } else {
      run.status = 'succeeded';
      run.waiting = null;
      run.finishedAt = new Date().toISOString();
    }
  } catch (e) {
    run.status = 'failed';
    run.error = e.message;
    run.waiting = null;
    run.finishedAt = new Date().toISOString();
  }
  return run;
}

function context(run, deps, onTrace, definition) {
  return {
    vars: run.vars,
    deps,
    definition,
    trace: (entry) => {
      if (!run.steps.includes(entry)) run.steps.push(entry);
      onTrace?.(entry);
    },
  };
}

/**
 * Starts a run for a submission.created event. Mutates and returns `run`.
 * @param {Object} run - {id, number, test, steps: []}
 */
export async function startRun({
  definition, event, run, deps, onTrace,
}) {
  Object.assign(run, {
    submissionId: event.data.submissionId,
    startedAt: run.startedAt || new Date().toISOString(),
    vars: {
      submission: event.data,
      input: mapInputs(definition, event.data.data),
      steps: {},
      run: { id: run.id, number: run.number, test: Boolean(run.test) },
    },
  });
  return drive(run, definition.steps, context(run, deps, onTrace, definition));
}

/**
 * Continues a waiting run with the review submission (submission.resumed event).
 */
export async function resumeRun({
  run, event, deps, onTrace, definition,
}) {
  const { step, continuation } = run.waiting;
  const review = { submissionId: event.data.submissionId, data: event.data.data || {} };
  run.vars.review = review;
  const ctx = context(run, deps, onTrace, definition);
  const decision = own(review.data, step.decisionField || 'decision');
  const matched = Array.isArray(own(step.on, decision));
  const waitingEntry = [...run.steps].reverse().find((s) => s.stepId === step.id && s.status === 'waiting');
  const entry = {
    stepId: step.id,
    type: 'human_review',
    name: `${step.name || step.id}: decision received`,
    status: 'ok',
    at: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    detail: `${decision ?? 'no decision'}${review.data.adjusterNotes ? `: ${short(review.data.adjusterNotes, 200)}` : ''}`,
    branch: matched ? `on.${decision}` : 'otherwise',
    input: { review: review.submissionId, decision: decision ?? null },
    output: review.data,
    ...(waitingEntry && { waitedMs: Date.now() - Date.parse(waitingEntry.at) }),
  };
  ctx.trace(entry);
  try {
    await deps.updateSubmission(review.submissionId, {
      status: 'COMPLETED', publicMessage: render(step.ackMessage || 'Decision recorded.', run.vars),
    });
  } catch (e) {
    entry.status = 'failed';
    entry.detail = e.message;
    run.status = 'failed';
    run.error = e.message;
    return run;
  }
  const branch = matched ? own(step.on, decision) : (step.otherwise || []);
  run.waiting = null;
  // the hand-off is over once the person decided
  if (run.vars.escalation?.to === step.id) delete run.vars.escalation;
  return drive(run, [...branch, ...continuation], ctx);
}
