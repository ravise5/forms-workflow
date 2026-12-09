// Editable workflow diagram for the wizard's review screen: the diagram, a side panel to edit
// the selected step or insert a new one, live validation against forms-workflow/v1 (by the
// gateway, so it's the same check as on save), undo, and refinement with a follow-up
// instruction that shows what changed.
/* eslint-disable no-use-before-define -- the editor's functions call each other */
import {
  badge, button, details, h, jsonBlock, setContent,
} from '../dom.js';
import { createDiagram, humanize, readable } from './diagram.js';
import { runWithProgress } from './progress.js';
import { renderInsertMenu, renderStepEditor } from './step-editor.js';
import {
  allSteps, createStep, insertStep, listAt, locate, placeholderSteps,
} from './workflow-edit.js';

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

/**
 * @param {Object} options
 * @param {Object} options.app
 * @param {Object} options.state - wizard state: definition, history, refinementIds, refinements,
 *   selected, generator, reviewFormUrl
 * @param {Array} options.connections
 * @param {Object} options.form - {path, title, fields}
 * @param {Function} options.onChange - ({valid, pending, errors}) => void
 * @param {Function} [options.renderConnect] - (step) => element: how to connect a placeholder
 */
export function createWorkflowEditor({
  app, state, connections, form, onChange = () => {}, renderConnect,
}) {
  state.history = state.history || [];
  state.refinementIds = state.refinementIds || [];
  state.refinements = state.refinements || [];
  let lastKey = null;
  let validation = {
    valid: true, pending: true, errors: {}, general: [],
  };
  let validateTimer = null;
  let renderTimer = null;
  let validateSeq = 0;
  let changed = {};
  let inserting = null;

  const panel = h('aside', { class: 'fa-panel', 'aria-label': 'Step settings' });
  const status = h('div', { class: 'fa-validation', role: 'status', 'aria-live': 'polite' });
  const refineResult = h('div', { class: 'fa-refine-result' });
  const definitionJson = h('div', {});
  const undoButton = button('Undo', () => undo(), { title: 'Undo the last change' });

  // eslint-disable-next-line prefer-const
  let diagram;
  const ctx = {
    get definition() { return state.definition; },
    connections,
    renderConnect,
    llm: app.session.llm,
    ruleTasks: app.session.assess?.ruleTasks,
    get errors() { return validation.errors; },
    toast: (message, kind) => app.toast(message, kind),
    apply: (mutator, options) => apply(mutator, options),
    select: (id) => select(id),
  };

  function renderPanel() {
    if (inserting) {
      setContent(panel, renderInsertMenu(ctx, inserting, (type) => {
        const { list, index } = inserting;
        const target = listAt(state.definition, list, false) || [];
        const step = createStep(type, state.definition, {
          connections, reviewFormUrl: state.reviewFormUrl, before: target[index]?.id,
        });
        inserting = null;
        apply((def) => insertStep(def, list, index, step), {
          structural: true, select: step.id,
        });
      }));
      return;
    }
    const editor = state.selected && renderStepEditor(ctx, state.selected);
    if (editor) {
      setContent(panel, editor);
      return;
    }
    state.selected = null;
    const steps = allSteps(state.definition);
    setContent(
      panel,
      h(
        'div',
        { class: 'fa-panel-body fa-panel-empty' },
        h('h3', {}, 'Edit the workflow'),
        h('p', {}, 'Click a step in the diagram to change its settings, move it or delete it. Use the + on an arrow to add a step there.'),
        h('p', { class: 'fa-muted' }, `${steps.length} steps, ${steps.filter((s) => ['decision', 'human_review'].includes(s.type)).length} branching.`),
        validation.general.length ? h('ul', { class: 'fa-step-errors' }, validation.general.map((e) => h('li', {}, e))) : null,
      ),
    );
  }

  function refreshPanelErrors() {
    const body = panel.querySelector('[data-editing]');
    if (!body) {
      if (!inserting) renderPanel();
      return;
    }
    const errors = validation.errors[body.dataset.editing] || [];
    const list = errors.length ? h('ul', { class: 'fa-step-errors' }, errors.map((e) => h('li', {}, e))) : null;
    const current = body.querySelector('.fa-step-errors');
    if (current && list) current.replaceWith(list);
    else if (current) current.remove();
    else if (list) body.querySelector('.fa-panel-head').after(list);
  }

  function renderStatus() {
    const count = Object.values(validation.errors).flat().length + validation.general.length;
    const items = [
      ...validation.general.map((message) => ({ message })),
      ...Object.entries(validation.errors)
        .flatMap(([stepId, messages]) => messages.map((message) => ({ stepId, message }))),
    ];
    let summary;
    if (validation.pending) summary = h('span', { class: 'fa-validation-pending' }, 'Checking…');
    else if (validation.failed) summary = h('span', { class: 'fa-validation-pending' }, `Couldn't check the workflow now (${validation.failed}); it's checked again when you save.`);
    else if (validation.valid) summary = h('span', { class: 'fa-validation-ok' }, '✓ Valid forms-workflow/v1');
    else summary = h('span', { class: 'fa-validation-bad' }, `✗ ${count} problem${count === 1 ? '' : 's'} to fix before saving`);
    // placeholders: the draft can be saved, but not tested or activated
    const waiting = placeholderSteps(state.definition);
    const goTo = (id) => (e) => {
      e.preventDefault();
      select(id);
    };
    setContent(
      status,
      summary,
      waiting.length ? h(
        'p',
        { class: 'fa-validation-placeholders', dataset: { placeholders: String(waiting.length) } },
        `⚠ ${waiting.length} step${waiting.length === 1 ? ' needs' : 's need'} a connection: `,
        waiting.map((s, i) => [i ? ', ' : '', h('a', { href: '', onClick: goTo(s.id) }, `${s.name || s.id} (${s.needsConnection.service})`)]),
        '. You can save the draft; testing and activating wait until they\'re connected.',
      ) : null,
      !validation.pending && items.length ? h('ul', { class: 'fa-validation-list' }, items.slice(0, 8).map((item) => h(
        'li',
        {},
        item.stepId ? h('a', {
          href: '',
          onClick: (e) => {
            e.preventDefault();
            select(item.stepId);
          },
        }, locate(state.definition, item.stepId)?.step.name || item.stepId) : null,
        item.stepId ? ': ' : null,
        item.message,
      ))) : null,
    );
    status.dataset.valid = validation.pending ? 'pending' : String(validation.valid);
  }

  function emit() {
    undoButton.disabled = !state.history.length;
    setContent(definitionJson, details('Workflow definition (JSON)', jsonBlock(state.definition)));
    onChange({ valid: validation.valid, pending: validation.pending, errors: validation.errors });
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
    renderStatus();
    refreshPanelErrors();
    emit();
  }

  function scheduleValidate(delay = 350) {
    validation = { ...validation, pending: true };
    renderStatus();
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
    if (state.selected && !locate(next, state.selected)) state.selected = null;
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

  function undo() {
    const entry = state.history.pop();
    if (!entry) return;
    lastKey = null;
    state.definition = entry.definition;
    state.refinementIds = entry.refinementIds;
    state.refinements = entry.refinements;
    const keep = entry.selected && locate(entry.definition, entry.selected);
    state.selected = keep ? entry.selected : null;
    inserting = null;
    changed = {};
    refineResult.replaceChildren();
    diagram.update(state.definition);
    diagram.setMarks({ errors: validation.errors, changed });
    diagram.select(state.selected);
    renderPanel();
    scheduleValidate(0);
  }

  diagram = createDiagram({
    definition: state.definition,
    mode: 'edit',
    llm: app.session.llm,
    ruleTasks: app.session.assess?.ruleTasks,
    connections,
    renderConnect,
    formTitle: form.title,
    onSelect: (id) => select(state.selected === id && !inserting ? null : id),
    onInsert: (position) => {
      inserting = position;
      state.selected = null;
      diagram.select(null);
      renderPanel();
      panel.querySelector('.fa-type-option')?.focus();
    },
  });

  const instruction = h('input', {
    type: 'text', class: 'fa-refine-input', placeholder: 'e.g. Auto-approve under $1,500 instead', 'aria-label': 'Follow-up instruction',
  });
  const refine = button('Refine', null, { kind: 'secondary' });
  const refineProgress = h('div', { class: 'fa-progress-slot' });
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
    const handled = (result.sentences || []).flatMap((s) => s.matched);
    setContent(
      refineResult,
      h(
        'div',
        { class: `fa-refine-card${applied ? '' : ' fa-refine-card-empty'}`, dataset: { refinedBy: result.refinedBy.type } },
        h(
          'header',
          {},
          refinedBadge(result.refinedBy),
          h('strong', {}, applied ? ` What changed: “${record.instruction}”` : ` Nothing changed: “${record.instruction}”`),
          h('span', { class: 'fa-muted' }, ` ${result.refinedBy.label}`),
        ),
        result.refinedBy.fallbackReason ? h('p', { class: 'fa-muted' }, `The LLM was tried first: ${result.refinedBy.fallbackReason}`) : null,
        handled.length ? h('div', { class: 'fa-badges' }, handled.map((m) => badge(m, 'positive'))) : null,
        applied ? changeList(result.changes, before, result.definition) : null,
        result.notes?.length ? h('ul', { class: 'fa-notes' }, result.notes.map((n) => h('li', {}, n))) : null,
        h(
          'div',
          { class: 'fa-actions' },
          applied ? button('Undo this change', () => undo()) : null,
          button('Dismiss', () => {
            changed = {};
            diagram.setMarks({ errors: validation.errors, changed });
            refineResult.replaceChildren();
          }),
        ),
      ),
    );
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

  const { llm } = app.session;
  const saved = Boolean(state.automation);
  const reset = button(saved ? 'Revert to saved' : 'Reset to generated', () => {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Discard all edits and go back to the ${saved ? 'saved' : 'generated'} workflow? You can undo this.`)) return;
    changed = {};
    refineResult.replaceChildren();
    apply(() => JSON.parse(JSON.stringify(state.baseline)), {
      structural: true, select: null, clearRefinements: true,
    });
  });

  const el = h(
    'div',
    { class: 'fa-editor', dataset: { editor: 'workflow' } },
    h(
      'div',
      { class: 'fa-refine' },
      h('label', { for: (instruction.id = `fa-refine-${Date.now().toString(36)}`) }, 'Refine with a follow-up instruction'),
      h('div', { class: 'fa-inline-row' }, instruction, refine),
      h('p', { class: 'fa-help' }, llm.configured
        ? `Uses ${llm.label}, with the rule-based refiner (no AI) as fallback. Changes are shown below and in the diagram.`
        : 'No LLM is configured, so a rule-based refiner (no AI) applies changes it recognizes, such as amount thresholds, the review channel or the Salesforce case, and says what it did not understand.'),
    ),
    refineProgress,
    refineResult,
    h('div', { class: 'fa-editor-bar' }, status, h('div', { class: 'fa-actions' }, undoButton, reset)),
    h('div', { class: 'fa-diagram-layout' }, diagram.el, panel),
    definitionJson,
  );

  diagram.select(state.selected || null);
  renderPanel();
  scheduleValidate(0);
  return {
    el,
    apply,
    select: (id) => select(id),
    get valid() { return validation.valid && !validation.pending; },
    flush: async () => {
      clearTimeout(validateTimer);
      await validate();
      return validation.valid;
    },
  };
}
