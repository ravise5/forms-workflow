/*
 * Interpreter for forms-workflow/v1 definitions (see workflow/definition.js).
 * Side effects go through `deps`, so the same interpreter can run against the gateway, or
 * against fakes in tests:
 *   updateSubmission(submissionId, patch)
 *   createResumeLink({submissionId, formUrl, prefill})
 *   invokeAgent(agentId, agentTaskRequest)
 *   connectionAction(connectionId, action, payload)
 *   assess({task, instructions, input, attachments, mode}) → {output, source}
 *   lookup(table, key) → {output, source}
 *
 * A human_review step pauses the run: `run.status` becomes "waiting" and `run.waiting` keeps
 * the step and the steps to run afterwards. resumeRun() continues it when the review form's
 * submission.resumed event arrives.
 */
import { evaluateCondition, render } from '../lib/expressions.js';
import { own } from '../lib/own.js';

const clean = (value) => Object.fromEntries(Object.entries(value)
  .filter(([, v]) => v !== undefined && v !== null && v !== ''));

// resume links are bearer links to the review form: keep them out of run traces
const maskLink = (url) => String(url ?? '').replace(/([?&]resume=)[^&#]+/, '$1••••');

const short = (text, max = 160) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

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

  async agent(step, ctx) {
    const { vars, deps } = ctx;
    if (!step.agent) throw new Error(`Agent "${step.agentName}" isn't registered`);
    const attachments = render(step.attachments, vars);
    const request = {
      task: step.task,
      instructions: render(step.instructions, vars),
      submission: {
        id: vars.submission.submissionId,
        form: vars.submission.form?.id,
        data: render(step.data || {}, vars),
        attachments: (Array.isArray(attachments) ? attachments : [])
          .filter((a) => a?.url).map(({ name, url }) => ({ name, url })),
      },
      context: render(step.context || {}, vars),
    };
    const response = await deps.invokeAgent(step.agent, request);
    vars.steps[step.id] = { output: response };
    return {
      detail: `${response.decision} (${response.confidence}): ${response.summary}`,
      source: { type: 'agent', label: `Agent ${step.agentName || step.agent}` },
      input: {
        ...request,
        submission: { ...request.submission, attachments: request.submission.attachments.map((a) => a.name) },
      },
      output: response,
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
    const { vars, deps } = ctx;
    const { submissionId } = vars.submission;
    const prefill = clean(render(step.prefill || {}, vars));
    const link = await deps.createResumeLink({ submissionId, formUrl: render(step.form, vars), prefill });
    await deps.updateSubmission(submissionId, clean({ status: 'IN_REVIEW', publicMessage: render(step.publicMessage, vars) }));
    const notify = render(step.notify, vars);
    await deps.connectionAction(notify.connection, 'notify', clean({
      submissionId, to: notify.to, subject: notify.subject, text: notify.text, link: link.url, linkText: notify.linkText,
    }));
    vars.steps[step.id] = { output: { link: link.url, expiresAt: link.expiresAt } };
    return {
      detail: `Waiting for ${step.assignee || 'a reviewer'} (link sent via ${notify.connection})`,
      waiting: { step, continuation: [] },
      input: {
        form: render(step.form, vars), assignee: step.assignee, prefill, notify: { ...notify, link: maskLink(link.url) },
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
    outcome = await execute(step, ctx);
  } catch (e) {
    Object.assign(entry, {
      status: 'failed', detail: short(e.message, 400), durationMs: Date.now() - started, finishedAt: new Date().toISOString(),
    });
    ctx.trace(entry);
    throw e;
  }
  Object.assign(entry, {
    status: outcome.waiting ? 'waiting' : 'ok',
    detail: short(outcome.detail, 400),
    ...(outcome.source && { source: outcome.source }),
    ...(outcome.branch && { branch: outcome.branch }),
    ...(outcome.input !== undefined && { input: outcome.input }),
    ...(outcome.output !== undefined && { output: outcome.output }),
    durationMs: Date.now() - started,
    ...(!outcome.waiting && { finishedAt: new Date().toISOString() }),
  });
  ctx.trace(entry);
  if (outcome.waiting) return { waiting: outcome.waiting };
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
    const outcome = await executeSteps(steps, ctx);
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

function context(run, deps, onTrace) {
  return {
    vars: run.vars,
    deps,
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
  return drive(run, definition.steps, context(run, deps, onTrace));
}

/**
 * Continues a waiting run with the review submission (submission.resumed event).
 */
export async function resumeRun({
  run, event, deps, onTrace,
}) {
  const { step, continuation } = run.waiting;
  const review = { submissionId: event.data.submissionId, data: event.data.data || {} };
  run.vars.review = review;
  const ctx = context(run, deps, onTrace);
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
  return drive(run, [...branch, ...continuation], ctx);
}
