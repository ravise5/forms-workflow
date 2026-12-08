// Runs: per-submission timeline from the submission store, plus the engine's run trace.
import {
  badge, definitionList, details, empty, formatDate, h, jsonBlock, sourceBadge, statusBadge,
} from '../dom.js';

const ENGINE_STATUS = {
  ok: 'positive', waiting: 'notice', failed: 'negative', running: 'info',
};

/** Timeline of one submission: status history, engine steps, agent and connection calls. */
export function renderRunTimeline(run) {
  const { engineRun } = run;
  return h(
    'div',
    { class: 'fa-timeline', dataset: { run: run.id } },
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
        h('h4', {}, engineRun ? `Workflow run #${engineRun.number} ` : 'Workflow run', engineRun ? statusBadge(engineRun.status) : null),
        engineRun ? h('ol', { class: 'fa-trace' }, engineRun.steps.map((step) => h(
          'li',
          { class: `fa-trace-${step.status}` },
          h('div', {}, badge(step.status, ENGINE_STATUS[step.status] || 'neutral'), ' ', h('strong', {}, step.name), ' ', sourceBadge(step.source)),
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
  );
}

async function renderDetail(app, root, id) {
  const run = await app.api.get(`runs/${id}`);
  root.replaceChildren(h(
    'section',
    {},
    h('p', {}, h('a', { href: '#runs' }, '← All runs')),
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
    renderRunTimeline(run),
  ));
  if (!['COMPLETED', 'REJECTED', 'FAILED', 'DELIVERY_FAILED'].includes(run.status) || run.engineRun?.status === 'running') {
    app.later(() => renderDetail(app, root, id), 2000);
  }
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
