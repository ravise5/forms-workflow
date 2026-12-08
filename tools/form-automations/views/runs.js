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
import { locate } from './workflow-edit.js';

const ENGINE_STATUS = {
  ok: 'positive', waiting: 'notice', failed: 'negative', running: 'info',
};
const STATE_KINDS = {
  done: 'positive', running: 'info', waiting: 'notice', failed: 'negative', skipped: 'neutral', pending: 'neutral',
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

function ioBlock(title, value, open) {
  if (value === undefined) return null;
  const el = details(title, jsonBlock(value));
  el.open = open;
  return el;
}

function stepDetail(step, info, run, close) {
  const meta = TYPE_INFO[step.type] || { label: step.type, icon: 'record' };
  const { entry } = info;
  const decided = info.entries.find((e) => e !== entry && e.status === 'ok');
  const branch = info.branch && branchesOf(step).find((b) => b.key === info.branch);
  const finished = ['succeeded', 'failed'].includes(run.engineRun?.status);
  const skip = BRANCH_KEYS[step.type] || [];
  const settings = Object.fromEntries(Object.entries(step).filter(([k]) => !skip.includes(k)));
  let notRun = null;
  if (!entry) {
    if (info.state === 'skipped') notRun = 'Skipped: the run took another branch.';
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
      ['Ran on', entry.source ? sourceBadge(entry.source) : null],
      ['LLM error', entry.source?.fallback?.message],
      ['Started', formatDate(entry.at)],
      ['Duration', entry.durationMs !== undefined && info.state !== 'running' ? formatDuration(entry.durationMs) : null],
      ['Waited', decided?.waitedMs !== undefined ? `${formatDuration(decided.waitedMs)} for ${step.assignee || 'the reviewer'}` : null],
      ['Waiting', info.state === 'waiting' ? `for ${step.assignee || 'a reviewer'}, ${formatDuration(Date.now() - Date.parse(entry.at))} so far` : null],
      ['Path taken', branch ? branch.label : null],
    ]) : null,
    entry?.detail ? h('p', { class: 'fa-step-detail-text' }, entry.detail) : null,
    entry?.input?.checks ? [h('h4', {}, 'Checks'), checksList(entry.input.checks)] : null,
    entry && entry.input === undefined && entry.output === undefined
      ? h('p', { class: 'fa-muted' }, 'Inputs and outputs weren\'t recorded for this run.') : null,
    entry?.input && !entry.input.checks ? ioBlock('Inputs', entry.input, true) : null,
    ioBlock('Outputs', entry?.output, true),
    decided ? h('h4', {}, 'Decision received') : null,
    decided ? definitionList([['At', formatDate(decided.at)], ['Decision', decided.detail]]) : null,
    ioBlock('Review form values', decided?.output, false),
    details('Step settings', jsonBlock(settings)),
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
          ['Via', run.delivery?.via === 'engine-test' ? 'engine test run' : 'signed webhook'],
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
          h('div', {}, badge(step.status, ENGINE_STATUS[step.status] || 'neutral'), ' ', h('strong', {}, step.name), ' ', sourceBadge(step.source), step.durationMs !== undefined && step.status !== 'running' ? h('span', { class: 'fa-muted' }, ` ${formatDuration(step.durationMs)}`) : null),
          step.detail ? h('p', { class: 'fa-trace-detail' }, step.detail) : null,
        ))) : empty(run.engineError || 'No engine run yet.'),
        engineRun?.waitingFor ? h('p', { class: 'fa-notice' }, `Waiting at "${engineRun.waitingFor.name}".`) : null,
      ),
    ),
    run.audit?.length ? h(
      'div',
      {},
      h('h4', {}, 'Calls made through the gateway'),
      h('ul', { class: 'fa-plain-list fa-audit' }, run.audit.map((a) => h(
        'li',
        {},
        badge(a.type, 'neutral'),
        ' ',
        a.type === 'agent' ? `${a.agentName || a.agentId}: ${a.ok ? `${a.decision} (${a.confidence}), next ${a.nextAction}` : a.error}` : `${a.connectionId} ${a.action}: ${a.ok ? 'ok' : a.error}`,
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
 */
export function createRunView(app) {
  let diagram = null;
  let definitionKey = null;
  let traceKey = null;
  let selected = null;
  let current = null;
  const diagramSlot = h('div', { class: 'fa-run-diagram' });
  const panel = h('aside', { class: 'fa-panel', 'aria-label': 'Step details' });
  const rest = h('div', { class: 'fa-run-rest' });
  const el = h('div', { class: 'fa-timeline fa-run-view' }, h('div', { class: 'fa-diagram-layout' }, diagramSlot, panel), rest);

  const renderPanel = () => {
    const info = selected && diagram?.overlay?.states[selected];
    const step = selected && locate(current.definition, selected)?.step;
    if (!info || !step) {
      selected = null;
      setContent(panel, runSummary({ ...current, overlay: diagram?.overlay }));
      return;
    }
    setContent(panel, stepDetail(step, info, current, () => {
      selected = null;
      diagram.select(null);
      renderPanel();
    }));
  };

  return {
    el,
    update(run) {
      current = run;
      if (run.definition) {
        const key = JSON.stringify(run.definition);
        if (!diagram || key !== definitionKey) {
          diagram = createDiagram({
            definition: run.definition,
            mode: 'run',
            llm: app.session.llm,
            ruleTasks: app.session.assess?.ruleTasks,
            formTitle: (run.formPath || '').split('/').slice(-2).join('/'),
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
        if (nextTrace !== traceKey) {
          traceKey = nextTrace;
          diagram.setRun(run.engineRun);
          if (selected) diagram.select(selected);
        }
      } else {
        diagram = null;
        diagramSlot.replaceChildren(empty('The workflow definition for this run is not available.'));
      }
      renderPanel();
      setContent(rest, statusAndCalls(run));
    },
  };
}

const FINAL = ['COMPLETED', 'REJECTED', 'FAILED', 'DELIVERY_FAILED'];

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
        ['Automation', h('a', { href: `#automations/${run.automationId}` }, run.automationName)],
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
        h('td', {}, r.automationName),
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
