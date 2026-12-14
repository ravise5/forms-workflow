// Editable workflow diagram for the wizard's Review step: the diagram at full width, a side panel
// that opens beside it only while a step (or the Trigger's field mapping) is selected, live
// validation against forms-workflow/v1 (by the gateway, so it's the same check as on save, shown
// in the wizard's bottom bar), undo, and "Ask for a change": a follow-up instruction whose result
// is one line with Undo.
/* eslint-disable no-use-before-define -- the editor's functions call each other */
import {
  badge, button, h, jsonBlock, openOverlay, openPopover, setContent,
} from '../dom.js';
import { createDiagram, humanize, readable } from './diagram.js';
import { actionParams, autoMapStep } from './input-mapping.js';
import { runWithProgress } from './progress.js';
import { renderInsertMenu, renderStepEditor } from './step-editor.js';
import {
  allSteps, createStep, insertStep, listAt, locate,
} from './workflow-edit.js';

/** The Trigger's key in the diagram: selecting it opens the field mapping. */
export const TRIGGER = ':start';

const MAX_HISTORY = 60;

// tips while an instruction is applied: true statements, not progress claims
const REFINE_PHRASES = [
  'Only what you asked for changes; the rest of the workflow is kept.',
  'Changed steps are highlighted in the diagram, and Undo reverts them.',
  'The result is validated before it replaces your workflow.',
  'Your instruction is checked against the connections you have.',
];

// "steps[3].then[0] (approve_auto): uses step …" → "uses step …"; the step is named separately
function shortMessage(message) {
  const match = /^steps[^\s:]*(?:\s\([^)]*\))?:\s*/.exec(message);
  if (!match) return message;
  const rest = message.slice(match[0].length);
  return /\.when\b/.test(match[0]) ? `Condition: ${rest}` : rest;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Badge for who refined a workflow; only real LLM output is labeled as AI. */
export function refinedBadge(refinedBy) {
  if (!refinedBy) return null;
  if (refinedBy.type === 'llm') return badge('Refined by AI', 'ai', refinedBy.label);
  return [
    badge('Refined by rules (no AI)', 'rules', refinedBy.label),
    refinedBy.fallback ? [' ', badge(`LLM failed (${refinedBy.fallback.reason}) → rules`, 'notice', refinedBy.fallbackReason)] : null,
  ];
}

function describeLocation(definition, where) {
  if (!where || where === 'steps') return 'main flow';
  const [owner, ...rest] = where.split('.');
  const key = rest.join('.');
  const step = allSteps(definition).find((s) => s.id === owner);
  const label = step?.labels?.[key] || humanize(key);
  return `“${label}” of ${step?.name || owner}`;
}

function changeList(changes, before, after) {
  const prettyPath = (path) => path
    .replace(/^when\.(all|any)\[(\d+)\]\./, (m, g, i) => `condition ${Number(i) + 1} `)
    .replace(/^notify\./, 'review request ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase();
  const rows = changes.steps.map((change) => {
    const kinds = change.kinds.map((kind) => {
      if (kind === 'moved') return change.to && change.from ? `moved to ${describeLocation(after, change.to)}` : 'moved';
      if (kind === 'added') return `added in ${describeLocation(after, change.to)}`;
      if (kind === 'removed') return `removed from ${describeLocation(before, change.from)}`;
      return 'changed';
    });
    return h(
      'li',
      { class: `fa-change fa-change-${change.kinds[0]}`, dataset: { stepId: change.stepId } },
      h('span', { class: 'fa-change-kind' }, {
        added: '+', removed: '−', moved: '↕', changed: '✎',
      }[change.kinds[0]]),
      h('div', {}, h('strong', {}, change.name), ` ${kinds.join(', ')}`, (change.settings || []).length ? h('ul', { class: 'fa-change-values' }, change.settings.map((s) => h(
        'li',
        {},
        h('span', { class: 'fa-muted' }, `${prettyPath(s.path)}: `),
        h('del', {}, readable(s.before ?? '(none)')),
        ' → ',
        h('ins', {}, readable(s.after ?? '(none)')),
      ))) : null),
    );
  });
  const general = changes.general.map((s) => h('li', { class: 'fa-change fa-change-changed' }, h('span', { class: 'fa-change-kind' }, '✎'), h('div', {}, h('strong', {}, s.path), ': ', h('del', {}, s.before ?? '(none)'), ' → ', h('ins', {}, s.after ?? '(none)'))));
  return h('ul', { class: 'fa-changes' }, rows, general);
}

/** The first change of a refinement as text parts: [name, what, before, after]. */
function firstChange(changes) {
  const step = changes.steps.find((c) => c.settings?.length) || changes.steps[0];
  if (step?.settings?.length) {
    const [setting] = step.settings;
    const path = setting.path.replace(/^when\.(all|any)\[(\d+)\]\./, (m, g, i) => `condition ${Number(i) + 1} `)
      .replace(/^notify\./, 'review request ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    return [step.name, `${path.replace(/\s*value$/, '')}:`, readable(setting.before ?? '(none)'), readable(setting.after ?? '(none)')];
  }
  if (step) return [step.name, step.kinds.join(', '), null, null];
  const [general] = changes.general;
  return general ? [general.path, '', general.before ?? '(none)', general.after ?? '(none)'] : ['', '', null, null];
}

/**
 * @param {Object} options
 * @param {Object} options.app
 * @param {Object} options.state - wizard state: definition, baseline, history, refinementIds,
 *   refinements, selected, generator, reviewFormUrl
 * @param {Array} options.connections
 * @param {Object} options.form - {path, title, fields}
 * @param {Function} options.onChange - ({valid, pending, failed, errors, general}) => void
 * @param {Function} [options.renderConnect] - (step) => element: how to connect a placeholder
 * @param {Function} [options.renderTrigger] - (close) => element: the Trigger's panel
 * @param {Array} [options.menuItems] - more [label, onClick] entries for the ⋯ menu
 * @returns {{el, askEl, changeEl, apply, select, undo, flush, valid, validation}}
 */
export function createWorkflowEditor({
  app, state, connections, form, onChange = () => {}, renderConnect, renderTrigger, menuItems = [],
}) {
  state.history = state.history || [];
  state.refinementIds = state.refinementIds || [];
  state.refinements = state.refinements || [];
  const { llm } = app.session;
  let lastKey = null;
  let validation = {
    valid: true, pending: true, errors: {}, general: [],
  };
  let validateTimer = null;
  let renderTimer = null;
  let validateSeq = 0;
  let changed = {};
  let inserting = null;

  const panel = h('aside', { class: 'fa-panel', 'aria-label': 'Step settings', hidden: true });
  const changeLine = h('div', { class: 'fa-change-slot' });
  const refineProgress = h('div', { class: 'fa-progress-slot fa-progress-compact' });
  const undoButton = h('button', {
    type: 'button', class: 'fa-icon-button fa-tool-button', title: 'Undo the last change', 'aria-label': 'Undo', onClick: () => undo(),
  }, '↶');
  const moreButton = h('button', {
    type: 'button', class: 'fa-icon-button fa-tool-button', title: 'More', 'aria-label': 'More', 'aria-haspopup': 'menu',
  }, '⋯');
  const tools = h('div', { class: 'fa-canvas-tools' }, undoButton, moreButton);

  // eslint-disable-next-line prefer-const
  let diagram;
  // eslint-disable-next-line prefer-const
  let el;
  const ctx = {
    get definition() { return state.definition; },
    connections,
    formFields: form?.fields || null,
    renderConnect,
    llm,
    ruleTasks: app.session.assess?.ruleTasks,
    get errors() { return validation.errors; },
    toast: (message, kind) => app.toast(message, kind),
    apply: (mutator, options) => apply(mutator, options),
    select: (id) => select(id),
  };

  function renderPanel() {
    let content = null;
    if (inserting) {
      content = renderInsertMenu(ctx, inserting, (type) => {
        const { list, index } = inserting;
        const target = listAt(state.definition, list, false) || [];
        const step = createStep(type, state.definition, {
          connections, reviewFormUrl: state.reviewFormUrl, before: target[index]?.id,
        });
        inserting = null;
        // a REST action's obvious inputs come from the form (to → Email)
        apply((def) => {
          const next = insertStep(def, list, index, step);
          if (step.type !== 'call_action') return next;
          return autoMapStep(next, step.id, {
            params: actionParams(connections, step), formFields: form?.fields, connections,
          }).definition;
        }, {
          structural: true, select: step.id,
        });
      });
    } else if (state.selected === TRIGGER && renderTrigger) {
      content = renderTrigger(() => select(null));
    } else if (state.selected) {
      content = renderStepEditor(ctx, state.selected);
      if (!content) state.selected = null;
    }
    panel.hidden = !content;
    el.classList.toggle('fa-canvas-with-panel', Boolean(content));
    setContent(panel, content);
  }

  function refreshPanelErrors() {
    if (panel.hidden || state.selected === TRIGGER || inserting) return;
    const body = panel.querySelector('[data-editing]');
    if (!body) {
      renderPanel();
      return;
    }
    const errors = validation.errors[body.dataset.editing] || [];
    const list = errors.length ? h('ul', { class: 'fa-step-errors' }, errors.map((e) => h('li', {}, e))) : null;
    const current = body.querySelector('.fa-step-errors');
    if (current && list) current.replaceWith(list);
    else if (current) current.remove();
    else if (list) body.querySelector('.fa-panel-head').after(list);
  }

  function emit() {
    undoButton.disabled = !state.history.length;
    onChange({ ...validation });
  }

  async function validate() {
    validateSeq += 1;
    const seq = validateSeq;
    try {
      const result = await app.api.post('automations/validate', {
        definition: state.definition,
        form: { path: form.path, title: form.title, fields: form.fields },
      });
      if (seq !== validateSeq) return;
      const errors = {};
      const general = [];
      result.errors.forEach(({ stepId, message }) => {
        if (!stepId || !locate(state.definition, stepId)) general.push(message);
        else errors[stepId] = [...new Set([...(errors[stepId] || []), shortMessage(message)])];
      });
      validation = {
        valid: result.valid, pending: false, errors, general,
      };
    } catch (e) {
      if (seq !== validateSeq) return;
      // saving validates again on the gateway, so a failed check doesn't block it
      validation = {
        valid: true, pending: false, errors: {}, general: [], failed: e.message,
      };
    }
    diagram.setMarks({ errors: validation.errors, changed });
    refreshPanelErrors();
    emit();
  }

  function scheduleValidate(delay = 350) {
    validation = { ...validation, pending: true };
    emit();
    clearTimeout(validateTimer);
    validateTimer = setTimeout(validate, delay);
  }

  function select(id) {
    inserting = null;
    state.selected = id || null;
    diagram.select(state.selected);
    renderPanel();
  }

  function apply(mutator, {
    history, structural = false, select: nextSelect, refinement, clearRefinements = false,
  } = {}) {
    const before = state.definition;
    const next = mutator(before);
    if (!next || same(next, before)) return false;
    if (!history || history !== lastKey) {
      state.history.push({
        definition: before,
        refinementIds: [...state.refinementIds],
        refinements: [...state.refinements],
        selected: state.selected,
      });
      if (state.history.length > MAX_HISTORY) state.history.shift();
    }
    lastKey = history || null;
    state.definition = next;
    // refinements are recorded only while their result is part of the workflow
    if (clearRefinements) {
      state.refinementIds = [];
      state.refinements = [];
    }
    if (refinement) {
      state.refinementIds.push(refinement.id);
      state.refinements.push(refinement);
    }
    if (nextSelect !== undefined) state.selected = nextSelect;
    const gone = state.selected && state.selected !== TRIGGER && !locate(next, state.selected);
    if (gone) state.selected = null;
    clearTimeout(renderTimer);
    const redraw = () => {
      diagram.update(state.definition);
      diagram.select(state.selected);
    };
    if (structural) {
      redraw();
      renderPanel();
    } else {
      renderTimer = setTimeout(redraw, 200);
    }
    scheduleValidate();
    return true;
  }

  function clearChange() {
    changed = {};
    diagram.setMarks({ errors: validation.errors, changed });
    changeLine.replaceChildren();
  }

  function undo() {
    const entry = state.history.pop();
    if (!entry) return;
    lastKey = null;
    state.definition = entry.definition;
    state.refinementIds = entry.refinementIds;
    state.refinements = entry.refinements;
    const keep = entry.selected
      && (entry.selected === TRIGGER || locate(entry.definition, entry.selected));
    state.selected = keep ? entry.selected : null;
    inserting = null;
    diagram.update(state.definition);
    clearChange();
    diagram.select(state.selected);
    renderPanel();
    scheduleValidate(0);
  }

  diagram = createDiagram({
    definition: state.definition,
    mode: 'edit',
    llm,
    ruleTasks: app.session.assess?.ruleTasks,
    connections,
    renderConnect,
    formTitle: form.title,
    compactAi: true,
    toolbarStart: tools,
    onSelect: (id) => select(state.selected === id && !inserting ? null : id),
    onTrigger: renderTrigger ? () => select(state.selected === TRIGGER ? null : TRIGGER) : null,
    onInsert: (position) => {
      inserting = position;
      state.selected = null;
      diagram.select(null);
      renderPanel();
      panel.querySelector('.fa-type-option')?.focus();
    },
  });

  /* ---------- Ask for a change ---------- */

  const instruction = h('input', {
    type: 'text', class: 'fa-refine-input', placeholder: 'Ask for a change, e.g. “Auto-approve under $1,500 instead”', 'aria-label': 'Ask for a change',
  });
  const refine = button('Refine', null, { kind: 'secondary' });
  refine.classList.add('fa-button-sm');
  const showChange = (result, before, record, applied) => {
    const [name, what, from, to] = applied ? firstChange(result.changes) : [];
    const count = result.changes.steps.length + result.changes.general.length;
    const handled = (result.sentences || []).flatMap((s) => s.matched);
    const more = h(
      'div',
      { class: 'fa-change-more', hidden: true },
      result.refinedBy.fallbackReason ? h('p', { class: 'fa-muted' }, `The LLM was tried first: ${result.refinedBy.fallbackReason}`) : null,
      h('p', { class: 'fa-muted' }, `“${record.instruction}” · ${result.refinedBy.label}`),
      handled.length ? h('div', { class: 'fa-badges' }, handled.map((m) => badge(m, 'positive'))) : null,
      applied ? changeList(result.changes, before, result.definition) : null,
      result.notes?.length ? h('ul', { class: 'fa-notes' }, result.notes.map((n) => h('li', {}, n))) : null,
    );
    const toggle = button('Details', () => {
      more.hidden = !more.hidden;
      toggle.setAttribute('aria-expanded', String(!more.hidden));
    }, { kind: 'link' });
    toggle.setAttribute('aria-expanded', 'false');
    setContent(
      changeLine,
      h(
        'div',
        { class: `fa-change-line${applied ? '' : ' fa-change-line-empty'}`, dataset: { refinedBy: result.refinedBy.type } },
        h(
          'div',
          { class: 'fa-change-row' },
          refinedBadge(result.refinedBy),
          applied ? h(
            'span',
            { class: 'fa-change-text' },
            '✎ ',
            h('strong', {}, name),
            what ? ` ${what} ` : ' ',
            from !== null ? [h('del', {}, from), ' → ', h('ins', {}, to)] : null,
            count > 1 ? h('span', { class: 'fa-muted' }, ` and ${count - 1} more`) : null,
          ) : h('span', { class: 'fa-change-text' }, `Nothing changed: “${record.instruction}”`),
          h('span', { class: 'fa-grow' }),
          toggle,
          applied ? button('Undo', () => undo(), { kind: 'secondary', title: 'Undo this change' }) : null,
          h('button', {
            type: 'button', class: 'fa-icon-button', title: 'Dismiss', 'aria-label': 'Dismiss', onClick: clearChange,
          }, '×'),
        ),
        more,
      ),
    );
    changeLine.querySelector('.fa-change-row .fa-button-secondary')?.classList.add('fa-button-sm');
  };
  const runRefine = async (result, before) => {
    if (!same(state.definition, before)) {
      throw new Error('The workflow changed while refining. '
        + 'Refine again to apply the instruction to the current version.');
    }
    const record = {
      id: result.refinementId, instruction: instruction.value, refinedBy: result.refinedBy,
    };
    const applied = apply(() => result.definition, { structural: true, refinement: record });
    changed = Object.fromEntries(result.changes.steps.filter((c) => !c.kinds.includes('removed'))
      .map((c) => [c.stepId, c.kinds.includes('added') ? 'added' : 'changed']));
    diagram.setMarks({ errors: validation.errors, changed });
    showChange(result, before, record, applied);
    if (applied) instruction.value = '';
  };
  const startRefine = async () => {
    if (!instruction.value.trim()) {
      app.toast('Say what to change', 'negative');
      return;
    }
    const before = state.definition;
    const ai = llm.configured && (state.generator || 'auto') !== 'template';
    refine.disabled = true;
    el.classList.add('fa-editor-pending');
    const outcome = await runWithProgress(refineProgress, {
      title: 'Applying your change',
      kind: 'refine',
      phrases: REFINE_PHRASES,
      expectedMs: ai ? 20000 : 1500,
      retry: startRefine,
      cancelledText: 'Cancelled. Your workflow wasn\'t changed.',
    }, async ({ signal, phase }) => {
      phase({ id: 'send', label: 'Sending your instruction and the workflow to the gateway' });
      const result = await app.api.stream('automations/refine', {
        definition: before,
        instruction: instruction.value,
        form: { path: form.path, title: form.title, fields: form.fields },
        generator: state.generator || 'auto',
      }, { signal, onPhase: phase });
      phase({ id: 'draw', label: 'Updating the diagram' });
      await runRefine(result, before);
    });
    el.classList.remove('fa-editor-pending');
    refine.disabled = false;
    if (outcome.ok) refineProgress.replaceChildren();
  };
  refine.addEventListener('click', () => startRefine());
  instruction.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      refine.click();
    }
  });
  const askEl = h(
    'div',
    { class: 'fa-ask', dataset: { panel: 'ask' } },
    h('span', { class: 'fa-ask-icon', 'aria-hidden': 'true' }, '✦'),
    instruction,
    refine,
  );

  /* ---------- ⋯ menu ---------- */

  const saved = Boolean(state.automation);
  const reset = () => {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Discard all edits and go back to the ${saved ? 'saved' : 'generated'} workflow? You can undo this.`)) return;
    clearChange();
    apply(() => JSON.parse(JSON.stringify(state.baseline)), {
      structural: true, select: null, clearRefinements: true,
    });
  };
  const showJson = () => {
    const overlay = openOverlay(app.layer, { kind: 'modal', label: 'Workflow definition', className: 'fa-modal-json' });
    setContent(
      overlay.panel,
      h('div', { class: 'fa-modal-head' }, h('div', { class: 'fa-grow' }, h('h2', {}, 'Workflow definition'), h('p', { class: 'fa-muted' }, 'forms-workflow/v1, as it will be saved. Edit a step as JSON in its settings.')), h('button', {
        type: 'button', class: 'fa-icon-button', 'aria-label': 'Close', onClick: overlay.close,
      }, '×')),
      h('div', { class: 'fa-modal-body', dataset: { panel: 'definition-json' } }, jsonBlock(state.definition)),
    );
  };
  moreButton.addEventListener('click', () => {
    const items = [
      ['View as JSON', showJson],
      [saved ? 'Revert to saved' : 'Reset to generated', reset],
      ...menuItems,
    ];
    const menu = openPopover(tools, moreButton, h('div', { class: 'fa-menu', role: 'menu' }, items.map(([label, onClick]) => h('button', {
      type: 'button',
      role: 'menuitem',
      dataset: { menu: label },
      onClick: () => {
        menu.close();
        onClick();
      },
    }, label))));
  });

  el = h(
    'div',
    { class: 'fa-canvas fa-editor', dataset: { editor: 'workflow' } },
    diagram.el,
    panel,
  );

  diagram.select(state.selected || null);
  renderPanel();
  scheduleValidate(0);
  return {
    el,
    askEl,
    changeEl: h('div', { class: 'fa-change-wrap' }, refineProgress, changeLine),
    apply,
    undo,
    select: (id) => select(id),
    get validation() { return validation; },
    get valid() { return validation.valid && !validation.pending; },
    flush: async () => {
      clearTimeout(validateTimer);
      await validate();
      return validation.valid;
    },
  };
}
