// Runs: a flow diagram of the workflow with the run overlaid (per-step state, the path taken,
// step inputs/outputs/durations), plus the submission store's status history and the calls the
// gateway brokered. Updates live while the run is in progress.
import {
  badge, definitionList, details, empty, formatDate, h, jsonBlock, setContent, sourceBadge,
  statusBadge,
} from '../dom.js';
import {
  branchesOf, createDiagram, formatDuration, icon, STATE_LABELS, TYPE_INFO,
} from './diagram.js';
import { httpExchange } from './rest-connector.js';
import { locate } from './workflow-edit.js';

const DELIVERY_VIA = { 'engine-test': 'engine test run', queue: 'Forms Submission Service queue' };

const ENGINE_STATUS = {
  ok: 'positive', waiting: 'notice', failed: 'negative', running: 'info',
};
const STATE_KINDS = {
  done: 'positive',
  running: 'info',
  waiting: 'notice',
  escalated: 'notice',
  warning: 'notice',
  failed: 'negative',
  skipped: 'neutral',
  pending: 'neutral',
};
const NEXT_ACTIONS = {
  continue: ['Continue', 'positive'],
  needs_human: ['Needs a person', 'notice'],
  request_more_info: ['Needs more info', 'notice'],
  reject: ['Reject', 'negative'],
};
const BRANCH_KEYS = { decision: ['then', 'else'], human_review: ['on', 'otherwise'] };
const OPERATORS = {
  eq: '=', neq: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥', in: 'in', notIn: 'not in', exists: 'is set', notExists: 'is not set',
};

const show = (value) => (typeof value === 'string' ? value : JSON.stringify(value));

function checksList(checks) {
  return h('ul', { class: 'fa-checks' }, checks.map((c) => h(
    'li',
    { class: c.ok ? 'ok' : 'failed' },
    h('span', { class: 'fa-check-mark', 'aria-label': c.ok ? 'true' : 'false' }, c.ok ? '✓' : '✗'),
    h(
      'div',
      {},
      h('code', {}, `${c.path} ${OPERATORS[c.op] || c.op}${c.value === undefined ? '' : ` ${show(c.value)}`}`),
      h('div', { class: 'fa-muted' }, 'Actual: ', h('code', {}, show(c.actual))),
      !c.ok && c.reason ? h('div', { class: 'fa-check-reason' }, c.reason) : null,
    ),
  )));
}

/** A collapsible that stays open or closed across live refreshes. */
function remembered(memo, key, title, content, open = false) {
  const el = details(title, content);
  el.open = memo.has(key) ? memo.get(key) : open;
  el.dataset.memo = key;
  el.addEventListener('toggle', () => memo.set(key, el.open));
  return el;
}

function ioBlock(memo, key, title, value, open) {
  if (value === undefined) return null;
  return remembered(memo, key, title, jsonBlock(value), open);
}

const preview = (value) => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value);
  return Object.entries(value).slice(0, 4)
    .map(([k, v]) => `${k}: ${typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`)
    .join(' · ')
    .slice(0, 160);
};

/** One MCP tool call the agent made, as a card on a vertical timeline. */
function toolCallCard(call, index, connections, memo, stepId) {
  const connection = connections.find((c) => c.id === call.connection);
  const state = { ok: 'ok', error: 'error', running: 'running' }[call.status] || 'ok';
  const key = `${stepId}:${call.id || index}`;
  return h(
    'li',
    { class: `fa-call fa-call-${state}`, dataset: { tool: call.tool, connection: call.connection } },
    h('span', { class: 'fa-call-dot', 'aria-hidden': 'true' }, state === 'running' ? h('span', { class: 'fa-spinner' }) : String(index + 1)),
    h(
      'div',
      { class: 'fa-call-card' },
      h(
        'div',
        { class: 'fa-call-head' },
        h('span', { class: 'fa-call-server', title: connection?.url || call.connection }, connection?.name || call.connection),
        h('span', { class: 'fa-call-sep', 'aria-hidden': 'true' }, '›'),
        h('code', { class: 'fa-call-tool' }, call.tool),
        h('span', { class: `fa-call-status fa-call-status-${state}` }, { ok: 'ok', error: 'error', running: 'calling…' }[state]),
        call.durationMs !== undefined && state !== 'running' ? h('span', { class: 'fa-call-time' }, formatDuration(call.durationMs)) : null,
      ),
      preview(call.arguments) ? h('div', { class: 'fa-call-args' }, h('span', { class: 'fa-call-label' }, 'in'), preview(call.arguments)) : null,
      state !== 'running' && preview(call.result) ? h('div', { class: `fa-call-result${state === 'error' ? ' fa-call-result-error' : ''}` }, h('span', { class: 'fa-call-label' }, 'out'), preview(call.result)) : null,
      h(
        'div',
        { class: 'fa-call-more' },
        ioBlock(memo, `${key}:args`, 'Arguments', call.arguments ?? {}, false),
        state !== 'running' ? ioBlock(memo, `${key}:result`, 'Result', call.result ?? null, false) : null,
      ),
    ),
  );
}

const fieldText = (value) => {
  const text = (x) => (typeof x === 'object' ? JSON.stringify(x) : x);
  if (Array.isArray(value)) return value.map(text).join('; ');
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
};

/** The agent's final structured output (the agent task contract). */
function agentResult(output) {
  if (!output) return null;
  const confidence = Number(output.confidence);
  const clamped = Math.max(0, Math.min(1, confidence));
  const pct = Number.isFinite(confidence) ? Math.round(clamped * 100) : null;
  const [nextLabel, nextKind] = NEXT_ACTIONS[output.nextAction] || [output.nextAction, 'neutral'];
  const fields = Object.entries(output.fields || {});
  return h(
    'div',
    { class: 'fa-agent-result', dataset: { decision: output.decision } },
    h(
      'div',
      { class: 'fa-agent-result-head' },
      h('div', {}, h('div', { class: 'fa-call-label' }, 'Decision'), h('strong', { class: 'fa-agent-decision' }, String(output.decision ?? '').replace(/_/g, ' '))),
      h('div', {}, h('div', { class: 'fa-call-label' }, 'Next'), badge(nextLabel, nextKind)),
    ),
    pct !== null ? h(
      'div',
      { class: 'fa-confidence', title: `Confidence ${confidence}` },
      h('span', { class: 'fa-call-label' }, 'Confidence'),
      h('span', { class: 'fa-confidence-bar' }, h('span', { style: `width:${pct}%` })),
      h('span', { class: 'fa-confidence-value' }, `${pct}%`),
    ) : null,
    output.summary ? h('p', { class: 'fa-agent-summary' }, output.summary) : null,
    fields.length ? definitionList(fields.map(([k, v]) => [k, fieldText(v)])) : null,
  );
}

function agentDetail(step, entry, info, { connections, memo, definition }) {
  if (!entry) return null;
  const calls = entry.toolCalls || [];
  const { llm } = entry;
  const reviewName = (id) => locate(definition, id)?.step?.name || id;
  const llmLine = llm
    ? [badge(`AI: ${llm.model}`, 'ai', entry.source?.label), h('span', { class: 'fa-muted' }, ` ${[llm.api, llm.host].filter(Boolean).join(' · ')}${llm.turns ? ` · ${llm.turns} turn${llm.turns === 1 ? '' : 's'}` : ''}${llm.durationMs !== undefined ? ` · ${formatDuration(llm.durationMs)}` : ''}`)]
    : badge(entry.source?.label || 'No LLM', 'negative');
  return h(
    'div',
    { class: 'fa-agent-trace', dataset: { agentTrace: step.id } },
    h('p', { class: 'fa-agent-llm' }, llmLine),
    entry.error ? h('p', { class: 'fa-error' }, h('strong', {}, `Couldn't run (${entry.error.reason}). `), entry.error.message) : null,
    entry.escalation ? h('p', { class: 'fa-notice fa-escalation' }, icon('escalated', 'fa-inline-icon'), ` Handed to “${reviewName(entry.escalation.to)}”: ${entry.escalation.reason || entry.escalation.cause}`) : null,
    info.state === 'warning' ? h('p', { class: 'fa-notice' }, 'The workflow continued without this step\'s result (onError: continue).') : null,
    entry.input?.instructions ? remembered(memo, `${step.id}:instructions`, 'Instructions', h('p', { class: 'fa-agent-instructions' }, entry.input.instructions)) : null,
    h('h4', {}, `Tool calls${calls.length ? ` (${calls.length})` : ''}`),
    calls.length
      ? h('ol', { class: 'fa-calls' }, calls.map((c, i) => toolCallCard(c, i, connections, memo, step.id)))
      : h('p', { class: 'fa-muted' }, info.state === 'running' ? 'Thinking…' : 'No tool calls.'),
    entry.output ? [h('h4', {}, 'Result'), agentResult(entry.output)] : null,
    ioBlock(memo, `${step.id}:input`, 'Input data', entry.input?.data, false),
  );
}

function stepDetail(step, info, run, close, {
  connections = [], memo = new Map(), overlay,
} = {}) {
  const meta = TYPE_INFO[step.type] || { label: step.type, icon: 'record' };
  const { entry } = info;
  const decided = info.entries.find((e) => e !== entry && e.status === 'ok');
  const branch = info.branch && branchesOf(step).find((b) => b.key === info.branch);
  const finished = ['succeeded', 'failed'].includes(run.engineRun?.status);
  const skip = BRANCH_KEYS[step.type] || [];
  const settings = Object.fromEntries(Object.entries(step).filter(([k]) => !skip.includes(k)));
  let notRun = null;
  const jumpedBy = info.jumped && (overlay?.escalations || [])[0];
  if (!entry) {
    if (jumpedBy) notRun = `Skipped: ${jumpedBy.fromName || jumpedBy.from} handed the run to a person.`;
    else if (info.state === 'skipped') notRun = 'Skipped: the run took another branch.';
    else notRun = finished ? 'Not reached: the run ended before this step.' : 'Not reached yet.';
  }
  return h(
    'div',
    { class: 'fa-panel-body fa-step-detail', dataset: { detail: step.id } },
    h(
      'header',
      { class: 'fa-panel-head' },
      h('span', { class: `fa-node-icon fa-node-type-${step.type.replace(/_/g, '-')}` }, icon(meta.icon)),
      h('div', {}, h('div', { class: 'fa-node-kicker' }, meta.label), h('h3', {}, step.name || step.id), badge(STATE_LABELS[info.state], STATE_KINDS[info.state])),
      h('button', {
        type: 'button', class: 'fa-icon-button', title: 'Close', 'aria-label': 'Close', onClick: close,
      }, '×'),
    ),
    notRun ? h('p', { class: 'fa-muted' }, notRun) : null,
    entry ? definitionList([
      ['Ran on', entry.source && step.type !== 'agent' ? sourceBadge(entry.source) : null],
      ['LLM error', entry.source?.fallback?.message],
      ['Started', formatDate(entry.at)],
      ['Duration', entry.durationMs !== undefined && info.state !== 'running' ? formatDuration(entry.durationMs) : null],
      ['Waited', decided?.waitedMs !== undefined ? `${formatDuration(decided.waitedMs)} for ${step.assignee || 'the reviewer'}` : null],
      ['Waiting', info.state === 'waiting' ? `for ${step.assignee || 'a reviewer'}, ${formatDuration(Date.now() - Date.parse(entry.at))} so far` : null],
      ['Path taken', branch ? branch.label : null],
    ]) : null,
    entry?.detail && step.type !== 'agent' ? h('p', { class: 'fa-step-detail-text' }, entry.detail) : null,
    entry?.input?.escalation ? h('p', { class: 'fa-notice fa-escalation' }, icon('escalated', 'fa-inline-icon'), ` Handed over by ${entry.input.escalation.fromName}: ${entry.input.escalation.reason || entry.input.escalation.cause}`) : null,
    step.type === 'agent' ? agentDetail(step, entry, info, { connections, memo, definition: run.definition }) : null,
    step.type === 'call_action' && entry?.http ? [
      h('h4', {}, `${connections.find((c) => c.id === step.connection)?.name || step.connection} › ${step.action}`),
      httpExchange({
        request: {
          method: entry.http.method,
          url: entry.http.url,
          headers: entry.http.headers,
          body: entry.http.body,
        },
        response: entry.http.response,
        ok: entry.status === 'ok',
        status: entry.http.status,
        durationMs: entry.http.durationMs,
        attempts: entry.http.attempts,
        error: entry.error?.message,
        output: entry.output,
      }),
    ] : null,
    step.type === 'call_action' && entry?.error && !entry.http ? h('p', { class: 'fa-error' }, entry.error.message) : null,
    entry?.input?.checks ? [h('h4', {}, 'Checks'), checksList(entry.input.checks)] : null,
    entry && entry.input === undefined && entry.output === undefined
      ? h('p', { class: 'fa-muted' }, 'Inputs and outputs weren\'t recorded for this run.') : null,
    entry?.input && !entry.input.checks && step.type !== 'agent'
      ? ioBlock(memo, `${step.id}:in`, 'Inputs', entry.input, step.type !== 'call_action') : null,
    ['agent', 'call_action'].includes(step.type) ? null : ioBlock(memo, `${step.id}:out`, 'Outputs', entry?.output, true),
    decided ? h('h4', {}, 'Decision received') : null,
    decided ? definitionList([['At', formatDate(decided.at)], ['Decision', decided.detail]]) : null,
    ioBlock(memo, `${step.id}:review`, 'Review form values', decided?.output, false),
    remembered(memo, `${step.id}:settings`, 'Step settings', jsonBlock(settings)),
  );
}

function runSummary(run) {
  const { engineRun } = run;
  if (!engineRun) return h('div', { class: 'fa-panel-body' }, h('h3', {}, 'Workflow run'), empty(run.engineError || 'No engine run yet.'));
  const started = Date.parse(engineRun.startedAt || run.createdAt);
  const ended = engineRun.finishedAt ? Date.parse(engineRun.finishedAt) : null;
  const counts = {};
  Object.values(run.overlay?.states || {}).forEach(({ state }) => {
    counts[state] = (counts[state] || 0) + 1;
  });
  return h(
    'div',
    { class: 'fa-panel-body fa-run-summary' },
    h('h3', {}, `Run #${engineRun.number} `, statusBadge(engineRun.status)),
    definitionList([
      ['Started', formatDate(engineRun.startedAt)],
      ['Finished', engineRun.finishedAt && formatDate(engineRun.finishedAt)],
      ['Took', ended && formatDuration(ended - started)],
      ['Waiting at', engineRun.waitingFor?.name],
      ['Workflow version', engineRun.version],
      ['Steps', Object.entries(counts).map(([state, n]) => `${n} ${STATE_LABELS[state].toLowerCase()}`).join(', ')],
    ]),
    engineRun.error ? h('p', { class: 'fa-error' }, engineRun.error) : null,
    h('p', { class: 'fa-muted' }, 'Click a step to see its inputs, outputs and duration.'),
  );
}

function auditLabel(entry) {
  if (entry.type === 'tool') return entry.http ? 'REST tool' : 'MCP tool';
  if (entry.type === 'action') return 'REST action';
  return entry.type;
}

function statusAndCalls(run) {
  const { engineRun } = run;
  return [
    h(
      'div',
      { class: 'fa-columns' },
      h(
        'div',
        {},
        h('h4', {}, 'Status'),
        h('ol', { class: 'fa-history' }, (run.history || []).map((entry) => h('li', {}, statusBadge(entry.status), ' ', h('span', { class: 'fa-muted' }, formatDate(entry.at))))),
        run.publicMessage ? h('p', { class: 'fa-public-message' }, `“${run.publicMessage}”`) : null,
        h('h4', {}, 'Delivery'),
        definitionList([
          ['Attempts', run.delivery?.attempts],
          ['Via', DELIVERY_VIA[run.delivery?.via] || 'signed webhook'],
          ['Last result', run.delivery?.lastError || run.delivery?.lastStatus],
          ['Delivered', run.delivery?.deliveredAt && formatDate(run.delivery.deliveredAt)],
        ]),
      ),
      h(
        'div',
        {},
        h('h4', {}, engineRun ? `Step log, run #${engineRun.number} ` : 'Step log', engineRun ? statusBadge(engineRun.status) : null),
        engineRun ? h('ol', { class: 'fa-trace' }, engineRun.steps.map((step) => h(
          'li',
          { class: `fa-trace-${step.status}` },
          h('div', {}, badge(step.status, ENGINE_STATUS[step.status] || 'neutral'), ' ', h('strong', {}, step.name), ' ', sourceBadge(step.source), step.toolCalls?.length ? [' ', badge(`${step.toolCalls.length} tool call${step.toolCalls.length === 1 ? '' : 's'}`, 'info')] : null, step.durationMs !== undefined && step.status !== 'running' ? h('span', { class: 'fa-muted' }, ` ${formatDuration(step.durationMs)}`) : null),
          step.detail ? h('p', { class: 'fa-trace-detail' }, step.detail) : null,
        ))) : empty(run.engineError || 'No engine run yet.'),
        engineRun?.waitingFor ? h('p', { class: 'fa-notice' }, `Waiting at "${engineRun.waitingFor.name}".`) : null,
      ),
    ),
    run.audit?.length ? h(
      'div',
      {},
      h('h4', {}, 'Calls made through the gateway'),
      h('p', { class: 'fa-muted' }, 'The engine never sees credentials: the gateway made these calls, limited to the tools the workflow uses.'),
      h('ul', { class: 'fa-plain-list fa-audit' }, run.audit.map((a) => h(
        'li',
        { dataset: { audit: a.type } },
        badge(auditLabel(a), ['tool', 'action'].includes(a.type) ? 'info' : 'neutral'),
        ' ',
        ['tool', 'action'].includes(a.type)
          ? [
            h('strong', {}, a.connectionName || a.connectionId),
            ' › ',
            h('code', {}, a.tool || a.action),
            a.http ? h('span', { class: 'fa-muted' }, ` ${a.http.method} → ${a.http.status ?? 'no response'}`) : null,
            a.stepId ? h('span', { class: 'fa-muted' }, ` for ${a.stepId}`) : null,
            `: ${a.ok ? 'ok' : a.error}`,
            a.durationMs !== undefined ? h('span', { class: 'fa-muted' }, ` (${formatDuration(a.durationMs)})`) : null,
          ]
          : `${a.connectionName || a.connectionId} ${a.action}: ${a.ok ? 'ok' : a.error}`,
        a.warnings?.length ? [' ', badge(`${a.warnings.length} contract warning(s)`, 'notice', a.warnings.join('; '))] : null,
        ' ',
        h('span', { class: 'fa-muted' }, formatDate(a.at)),
      ))),
    ) : null,
    run.related?.length ? h('p', {}, 'Related: ', run.related.map((r) => h('a', { href: `#runs/${r.id}` }, `${r.type} ${r.id} `))) : null,
    details('Submitted data', jsonBlock(run.data)),
    Object.keys(run.outputs || {}).length ? details('Outputs written by the workflow', jsonBlock(run.outputs)) : null,
  ];
}

/**
 * A run's diagram, step panel and timeline. update(run) refreshes it in place, keeping the
 * selected step, zoom and scroll position.
 * @param {Object} [options] - {canvas: true} for the wizard's Test step: the diagram at full width,
 *   a step's details beside it only while selected, the rest behind details(); {label}: the text
 *   before the legend
 */
export function createRunView(app, { canvas = false, label } = {}) {
  let diagram = null;
  let definitionKey = null;
  let traceKey = null;
  let selected = null;
  let current = null;
  let connections = [];
  const memo = new Map();
  const diagramSlot = h('div', { class: 'fa-run-diagram' });
  const panel = h('aside', { class: 'fa-panel', 'aria-label': 'Step details' });
  const rest = h('div', { class: 'fa-run-rest' });
  const el = canvas
    ? h('div', { class: 'fa-canvas fa-run-canvas fa-timeline' }, diagramSlot, panel)
    : h('div', { class: 'fa-timeline fa-run-view' }, h('div', { class: 'fa-diagram-layout' }, diagramSlot, panel), rest);
  let runLabel = label;

  const renderPanel = () => {
    const info = selected && diagram?.overlay?.states[selected];
    const step = selected && locate(current.definition, selected)?.step;
    if (canvas) {
      panel.hidden = !(info && step);
      el.classList.toggle('fa-canvas-with-panel', !panel.hidden);
    }
    if (!info || !step) {
      selected = null;
      if (canvas) panel.replaceChildren();
      else setContent(panel, runSummary({ ...current, overlay: diagram?.overlay }));
      return;
    }
    const { scrollTop } = panel;
    setContent(panel, stepDetail(step, info, current, () => {
      selected = null;
      diagram.select(null);
      renderPanel();
    }, { connections, memo, overlay: diagram.overlay }));
    panel.scrollTop = scrollTop;
  };

  const view = {
    el,
    update(run) {
      current = run;
      if (run.definition) {
        const key = JSON.stringify(run.definition);
        if (!diagram || key !== definitionKey) {
          diagram = createDiagram({
            definition: run.definition,
            mode: 'run',
            ...(canvas && { compactAi: true, legend: 'compact', label: runLabel || '' }),
            llm: app.session.llm,
            ruleTasks: app.session.assess?.ruleTasks,
            connections,
            formTitle: run.formTitle || (run.formPath || '').split('/').slice(-2).join('/'),
            onSelect: (id) => {
              selected = selected === id ? null : id;
              diagram.select(selected);
              renderPanel();
            },
          });
          definitionKey = key;
          traceKey = null;
          diagramSlot.replaceChildren(diagram.el);
        }
        // only redraw when the run changed, so animations don't restart on every poll
        const nextTrace = JSON.stringify([run.engineRun?.status, run.engineRun?.steps]);
        if (nextTrace !== traceKey && (run.engineRun || !canvas)) {
          traceKey = nextTrace;
          diagram.setRun(run.engineRun);
          if (selected) diagram.select(selected);
        }
      } else {
        diagram = null;
        diagramSlot.replaceChildren(empty(run.automationDeleted
          ? 'Its automation was deleted, with its workflow: the step log is what remains of this run.'
          : 'The workflow definition for this run is not available.'));
      }
      renderPanel();
      if (!canvas) setContent(rest, statusAndCalls(run));
    },
    /** Status, step log, calls made and data: the Test step's Details. */
    details: () => (current ? statusAndCalls(current) : []),
    setLabel(text) {
      runLabel = text;
      diagram?.setLabel(text);
    },
  };
  // connection names for agent steps' tool chips and calls
  app.api.get('connections').then((r) => {
    connections = r.connections || [];
    definitionKey = null;
    if (current) view.update(current);
  }).catch(() => {});
  return view;
}

const FINAL = ['COMPLETED', 'REJECTED', 'FAILED', 'DELIVERY_FAILED'];

// a deleted automation's runs stay until they expire, under the name it had
const deletedBadge = () => badge('deleted', 'neutral', 'This automation was deleted. Its runs stay until they expire.');

async function renderDetail(app, root, id) {
  const view = createRunView(app);
  const head = h('div', {});
  root.replaceChildren(h('section', {}, h('p', {}, h('a', { href: '#runs' }, '← All runs')), head, view.el));
  const refresh = async () => {
    const run = await app.api.get(`runs/${id}`);
    setContent(
      head,
      h(
        'div',
        { class: 'fa-section-head' },
        h('h2', {}, `${run.type === 'resumed' ? 'Review' : 'Submission'} ${run.id}`),
        h('div', { class: 'fa-badges' }, statusBadge(run.status), run.test ? badge('test run', 'notice') : null),
      ),
      definitionList([
        ['Automation', run.automationDeleted ? [run.automationName, ' ', deletedBadge()] : h('a', { href: `#automations/${run.automationId}` }, run.automationName)],
        ['Form', run.formPath],
        ['Resumes', run.resumeOf && h('a', { href: `#runs/${run.resumeOf}` }, run.resumeOf)],
        ['Received', formatDate(run.createdAt)],
        ['Updated', formatDate(run.updatedAt)],
      ]),
    );
    view.update(run);
    const live = !FINAL.includes(run.status) || ['running', 'waiting'].includes(run.engineRun?.status);
    if (live) app.later(refresh, 1500);
  };
  await refresh();
}

export default async function renderRuns(app, root, id) {
  if (id) return renderDetail(app, root, id);
  const filter = new URLSearchParams(window.location.hash.split('?')[1] || '').get('automation') || '';
  const [{ runs }, { automations }] = await Promise.all([
    app.api.get(`runs?limit=100${filter ? `&automationId=${encodeURIComponent(filter)}` : ''}`),
    app.api.get('automations'),
  ]);
  const select = h(
    'select',
    { value: filter, 'aria-label': 'Automation' },
    h('option', { value: '' }, 'All automations'),
    automations.map((a) => h('option', { value: a.id }, a.name)),
  );
  select.addEventListener('change', () => app.navigate(`runs${select.value ? `?automation=${select.value}` : ''}`));
  root.replaceChildren(h(
    'section',
    {},
    h('div', { class: 'fa-section-head' }, h('h2', {}, 'Runs'), select),
    h('p', { class: 'fa-lead' }, 'Every submission an automation received, from the submission store, with the workflow engine\'s trace.'),
    runs.length ? h(
      'table',
      { class: 'fa-table fa-table-click', dataset: { table: 'runs' } },
      h('thead', {}, h('tr', {}, ['Submission', 'Automation', 'Type', 'Status', 'Received', 'Updated'].map((c) => h('th', {}, c)))),
      h('tbody', {}, runs.map((r) => h(
        'tr',
        { dataset: { run: r.id }, onClick: () => app.navigate(`runs/${r.id}`) },
        h('td', {}, h('a', { href: `#runs/${r.id}` }, r.id), r.test ? [' ', badge('test', 'notice')] : null),
        h('td', {}, r.automationName, r.automationDeleted ? [' ', deletedBadge()] : null),
        h('td', {}, r.type === 'resumed' ? 'review' : 'submission'),
        h('td', {}, statusBadge(r.status)),
        h('td', {}, formatDate(r.createdAt)),
        h('td', {}, formatDate(r.updatedAt)),
      ))),
    ) : empty('No submissions yet.'),
  ));
  app.later(() => renderRuns(app, root), 4000);
  return null;
}
