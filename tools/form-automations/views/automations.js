// Automations list and detail.
import {
  badge, busy, button, definitionList, details, empty, formatDate, generatorBadge, h, jsonBlock,
  openOverlay, openPopover, setContent, statusBadge,
} from '../dom.js';
import { deleteBlocker, deleteConfirmation, deletedMessage } from './delete-automation.js';
import {
  createDiagram, icon, summarize, TYPE_INFO,
} from './diagram.js';
import { RATE_HINT, describeRuns } from './run-stats.js';
import { locate } from './workflow-edit.js';
import { refinedBadge } from './workflow-editor.js';

const BRANCH_KEYS = { decision: ['then', 'else'], human_review: ['on', 'otherwise'] };

/** Read-only diagram; clicking a step shows its settings. */
function workflowView(app, definition, { connections, formTitle }) {
  const panel = h('aside', { class: 'fa-panel', 'aria-label': 'Step settings' });
  let diagram = null;
  const renderPanel = (id) => {
    const step = id && locate(definition, id)?.step;
    if (!step) {
      setContent(panel, h('div', { class: 'fa-panel-body fa-panel-empty' }, h('p', {}, 'Click a step to see its settings.')));
      return;
    }
    const info = TYPE_INFO[step.type] || { label: step.type, icon: 'record' };
    const skip = BRANCH_KEYS[step.type] || [];
    setContent(panel, h(
      'div',
      { class: 'fa-panel-body', dataset: { detail: step.id } },
      h(
        'header',
        { class: 'fa-panel-head' },
        h('span', { class: `fa-node-icon fa-node-type-${step.type.replace(/_/g, '-')}` }, icon(info.icon)),
        h('div', {}, h('div', { class: 'fa-node-kicker' }, info.label), h('h3', {}, step.name || step.id)),
        h('button', {
          type: 'button',
          class: 'fa-icon-button',
          'aria-label': 'Close',
          onClick: () => {
            diagram.select(null);
            renderPanel(null);
          },
        }, '×'),
      ),
      h('p', {}, summarize(step, { connections })),
      jsonBlock(Object.fromEntries(Object.entries(step).filter(([k]) => !skip.includes(k)))),
    ));
  };
  diagram = createDiagram({
    definition,
    mode: 'view',
    llm: app.session.llm,
    ruleTasks: app.session.assess?.ruleTasks,
    connections,
    formTitle,
    onSelect: (id) => {
      diagram.select(id);
      renderPanel(id);
    },
  });
  renderPanel(null);
  return h('div', { class: 'fa-diagram-layout' }, diagram.el, panel);
}

function runsCell(stats) {
  const runs = describeRuns(stats);
  if (!runs) return h('span', { class: 'fa-muted' }, stats.tests ? `${stats.tests} test run(s)` : 'none yet');
  return h(
    'span',
    { dataset: { runs: runs.text } },
    runs.text,
    runs.rate !== null ? h('span', { class: 'fa-muted', title: RATE_HINT }, ` (${runs.rate}% succeeded)`) : null,
  );
}

/**
 * Deletes after a confirmation that names the automation, its form and its runs; then clears the
 * form if it still submits here (with the author's own DA access, as Activate set it).
 */
function confirmDelete(app, automation, onDeleted) {
  const text = deleteConfirmation(automation, { retentionDays: app.session.retentionDays });
  const overlay = openOverlay(app.layer, { kind: 'modal', label: text.title, className: 'fa-modal-confirm' });
  const go = button(text.action, null, { kind: 'danger' });
  go.dataset.confirm = 'delete';
  const status = h('p', { class: 'fa-help', role: 'status' });
  setContent(
    overlay.panel,
    h('div', { class: 'fa-modal-head' }, h('div', { class: 'fa-grow' }, h('h2', {}, text.title), h('p', { class: 'fa-muted' }, automation.status === 'draft' ? 'Draft' : 'Paused')), h('button', {
      type: 'button', class: 'fa-icon-button', 'aria-label': 'Close', onClick: overlay.close,
    }, '×')),
    h(
      'div',
      { class: 'fa-modal-body', dataset: { panel: 'delete' } },
      h('ul', { class: 'fa-will' }, [['form', text.form], ['runs', text.runs], ['removes', text.removes]].map(([key, line]) => h('li', { class: 'fa-will-item', dataset: { line: key } }, h('div', {}, line)))),
      status,
    ),
    h('div', { class: 'fa-modal-foot' }, h('span', { class: 'fa-grow' }), button('Cancel', overlay.close, { kind: 'link' }), go),
  );
  go.addEventListener('click', busy(go, async () => {
    const deleted = await app.api.del(`automations/${encodeURIComponent(automation.id)}`);
    let unbind = null;
    if (automation.formPath && app.content?.unbindAutomation) {
      status.textContent = `Checking ${automation.formPath}…`;
      try {
        unbind = await app.content.unbindAutomation(automation.formPath, automation.id);
      } catch (e) {
        unbind = { error: e.message };
      }
    }
    overlay.close();
    app.toast(deletedMessage(deleted, unbind), unbind?.error ? 'negative' : undefined);
    onDeleted();
  }, app));
}

/** The row's ⋯ menu: Delete…, disabled (with the reason) while the automation is active. */
function rowMenu(app, automation, onDeleted) {
  if (automation.source === 'config') return null;
  const holder = h('span', { class: 'fa-row-menu' });
  const anchor = h('button', {
    type: 'button', class: 'fa-icon-button', title: 'More', 'aria-label': `More actions for ${automation.name}`, 'aria-haspopup': 'menu', dataset: { rowMenu: automation.id },
  }, '⋯');
  anchor.addEventListener('click', () => {
    const blocker = deleteBlocker(automation);
    const menu = openPopover(holder, anchor, h(
      'div',
      { class: 'fa-menu', role: 'menu' },
      h('button', {
        type: 'button',
        role: 'menuitem',
        class: 'fa-menu-danger',
        disabled: Boolean(blocker),
        title: blocker || undefined,
        dataset: { menu: 'Delete' },
        onClick: () => {
          menu.close();
          confirmDelete(app, automation, onDeleted);
        },
      }, 'Delete…'),
      blocker ? h('p', { class: 'fa-menu-hint' }, blocker) : null,
    ));
  });
  holder.append(anchor);
  return holder;
}

/** Delete… on the automation's page: disabled with a tooltip while it's active. */
function deleteButton(app, automation, onDeleted) {
  if (automation.source === 'config') return null;
  const blocker = deleteBlocker(automation);
  const b = button('Delete…', () => confirmDelete(app, automation, onDeleted), { kind: 'secondary', disabled: Boolean(blocker), title: blocker || undefined });
  b.dataset.action = 'delete';
  return b;
}

function toggleButton(app, automation, rerender) {
  if (automation.source === 'config') return badge('config file', 'neutral', 'Configured in config/automations.json');
  if (automation.status === 'draft') return button('Continue setup', () => app.navigate(`new/${automation.id}`), { kind: 'primary' });
  const active = automation.status === 'active';
  const toggle = button(active ? 'Pause' : 'Activate', null, { kind: active ? 'secondary' : 'primary' });
  toggle.addEventListener('click', busy(toggle, async () => {
    await app.api.post(`automations/${automation.id}/${active ? 'deactivate' : 'activate'}`);
    app.toast(active ? `${automation.name} paused. New submissions are refused; open reviews can still finish.` : `${automation.name} activated.`);
    rerender();
  }, app));
  return toggle;
}

async function renderDetail(app, root, id) {
  const rerender = () => renderDetail(app, root, id);
  const [automation, { connections }, { runs }] = await Promise.all([
    app.api.get(`automations/${id}`),
    app.api.get('connections'),
    app.api.get(`runs?automationId=${encodeURIComponent(id)}&limit=10`),
  ]);
  const inputs = Object.entries(automation.definition?.inputs || {});
  root.replaceChildren(h(
    'section',
    {},
    h('p', {}, h('a', { href: '#automations' }, '← All automations')),
    h(
      'div',
      { class: 'fa-section-head' },
      h('h2', {}, automation.name),
      h('div', { class: 'fa-actions' }, statusBadge(automation.status), toggleButton(app, automation, rerender), deleteButton(app, automation, () => app.navigate('automations'))),
    ),
    definitionList([
      ['Form', automation.formPath],
      ['Generated by', automation.generatedBy && [generatorBadge(automation.generatedBy, automation.edited), ' ', automation.generatedBy.label]],
      ['Refined', automation.refinements?.length ? h('ul', { class: 'fa-plain-list' }, automation.refinements.map((r) => h('li', {}, refinedBadge(r.refinedBy), ` “${r.instruction}” `, h('span', { class: 'fa-muted' }, formatDate(r.at))))) : null],
      ['Engine', automation.engine && `${automation.engine.type}${automation.engine.workflowId ? ` · ${automation.engine.workflowId}` : ''}${automation.engine.version ? ` · v${automation.engine.version}` : ''}${automation.engine.note ? ` · ${automation.engine.note}` : ''}`],
      ['Created', automation.createdAt && `${formatDate(automation.createdAt)}${automation.createdBy ? ` by ${automation.createdBy}` : ''}`],
      ['Activated', automation.activatedAt && `${formatDate(automation.activatedAt)} by ${automation.activatedBy}`],
    ]),
    automation.prompt ? h('blockquote', { class: 'fa-prompt' }, automation.prompt) : null,
    automation.definition ? [
      h(
        'div',
        { class: 'fa-section-head' },
        h('h3', {}, 'Workflow'),
        automation.source === 'config' ? null : h('a', { class: 'fa-button fa-button-secondary', href: `#new/${automation.id}?step=review` }, 'Edit workflow'),
      ),
      workflowView(app, automation.definition, { connections, formTitle: automation.formPath }),
      h('h3', {}, 'Field mapping'),
      h(
        'table',
        { class: 'fa-table' },
        h('tbody', {}, inputs.map(([name, input]) => h('tr', {}, h('td', {}, input.label || name), h('td', {}, input.field ? h('code', {}, input.field) : h('span', { class: 'fa-muted' }, 'not mapped'))))),
      ),
      details('Workflow definition (JSON)', jsonBlock(automation.definition)),
    ] : h('p', { class: 'fa-muted' }, 'This automation is configured in hackathon/config/automations.json.'),
    automation.source === 'config' && automation.definition ? h('p', { class: 'fa-muted' }, 'Configured in hackathon/config/automations.json; read-only here.') : null,
    h('h3', {}, 'Requirements'),
    h('ul', { class: 'fa-requirements' }, automation.requirements.map((r) => {
      let mark = r.ok ? '✓ ' : '✗ ';
      if (!r.ok && r.blocking === false) mark = '! ';
      return h('li', { class: r.ok ? 'ok' : `missing${r.blocking === false ? ' warning' : ''}` }, mark, h('strong', {}, r.name), ` ${r.message}`);
    })),
    h('h3', {}, 'Recent runs'),
    runs.length ? h('ul', { class: 'fa-plain-list' }, runs.map((r) => h(
      'li',
      {},
      h('a', { href: `#runs/${r.id}` }, r.id),
      ' ',
      statusBadge(r.status),
      r.test ? [' ', badge('test', 'notice')] : null,
      ' ',
      h('span', { class: 'fa-muted' }, formatDate(r.createdAt)),
    ))) : empty('No runs yet.'),
  ));
}

export default async function renderAutomations(app, root, id) {
  if (id) return renderDetail(app, root, id);
  const rerender = () => renderAutomations(app, root);
  const { automations } = await app.api.get('automations');
  root.replaceChildren(h(
    'section',
    {},
    h('div', { class: 'fa-section-head' }, h('h2', {}, 'Automations'), button('New automation', () => app.navigate('new'), { kind: 'primary' })),
    h('p', { class: 'fa-lead' }, 'What happens after a form is submitted. Each automation runs as a workflow in the engine; its agent steps use the tools of your MCP servers.'),
    automations.length ? h(
      'table',
      { class: 'fa-table', dataset: { table: 'automations' } },
      h('thead', {}, h('tr', {}, ['Automation', 'Form', 'Status', 'Generated by', 'Runs', 'Last run', ''].map((c) => h('th', {}, c)))),
      h('tbody', {}, automations.map((a) => h(
        'tr',
        { dataset: { automation: a.id } },
        h('td', {}, h('a', { href: `#automations/${a.id}` }, a.name)),
        h('td', {}, h('code', {}, a.formPath)),
        h('td', {}, statusBadge(a.status)),
        h('td', {}, a.source === 'config' ? h('span', { class: 'fa-muted' }, 'config file') : generatorBadge(a.generatedBy, a.edited)),
        h('td', {}, runsCell(a.stats)),
        h('td', {}, formatDate(a.stats.lastRunAt)),
        h('td', { class: 'fa-row-actions' }, toggleButton(app, a, rerender), rowMenu(app, a, rerender)),
      ))),
    ) : empty('No automations yet.'),
  ));
  return null;
}
