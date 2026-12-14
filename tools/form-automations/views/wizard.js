// New automation wizard: Describe → Review → Test and activate. Every step has the same frame: the
// back link and title, the stepper centered on its own row, the step, and a sticky bottom bar with
// one status line on the left and the one primary action on the right.
import {
  busy, button, field, generatorBadge, h, openOverlay, openPopover, pill, setContent,
} from '../dom.js';
import { connectInPlace } from './connections.js';
import { icon, runOverlay } from './diagram.js';
import { actionParams, autoMapStep } from './input-mapping.js';
import {
  createProgress, nextFrame, runFraction, runWithProgress,
} from './progress.js';
import { createRunView } from './runs.js';
import { connectionsForService, locate } from './workflow-edit.js';
import { createWorkflowEditor, refinedBadge, TRIGGER } from './workflow-editor.js';
import {
  EXAMPLES, formTarget, generatorChoices, mentionedServices, optionsSummary, reviewStatus,
  sampleSummary, sampleValues, savedAgo, SCENARIOS, STEPS, stepFor, testOutcome,
} from './wizard-model.js';

export const DEMO_PROMPT = EXAMPLES[0][1];

const SAMPLE_PHOTOS = ['bumper-1.svg', 'bumper-2.svg'];

// tips shown while waiting: true statements about the product, not claims about progress
const GENERATE_PHRASES = [
  'Every workflow is checked against forms-workflow/v1 before you see it.',
  'You can change any step, branch or threshold in the diagram afterwards.',
  'Services you haven\'t connected yet become placeholders, not gaps.',
  'Agent steps only get the MCP tools and REST actions you allow them.',
  'Credentials stay on the gateway; the workflow only names connections.',
  'Steps without AI say "no AI", so reviewers know what decided.',
  'A follow-up like "auto-approve under $1,500 instead" refines it in place.',
];
const TEST_PHRASES = [
  'Agent steps really run on the LLM and call their MCP tools.',
  'Test calls are flagged, and the mock apps mark them [TEST].',
  'A test run stops when it reaches a person\'s review.',
];

const definitionKey = (name, definition) => JSON.stringify([name, definition]);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Sheet, Document or Form JSON: how Activate will point the form at the automation. */
function formKind(form) {
  if (form.kind === 'sheet') return ['Sheet', 'A DA sheet: Activate writes its submit-action-workflow tab'];
  if (form.kind === 'document' || form.path.endsWith('.html')) return ['Document', 'A DA document with the form inline: Activate sets its fd:submit'];
  return ['Form JSON', 'An adaptive form definition: Activate sets its fd:submit'];
}

const kindPill = (form) => {
  const [text, title] = formKind(form);
  return pill(text, 'neutral', { title });
};

/* ---------- frame: head, stepper, body, bar ---------- */

function stepper(view) {
  const { state } = view;
  const index = STEPS.findIndex(([id]) => id === view.shownStep);
  return h('ol', { class: 'fa-stepper', 'aria-label': 'Steps' }, STEPS.map(([id, label], i) => {
    let stateName = '';
    if (i < index || (id === 'test' && state.activated)) stateName = 'done';
    else if (i === index) stateName = 'current';
    const content = [h('span', { class: 'fa-stepper-mark', 'aria-hidden': 'true' }, stateName === 'done' ? '✓' : String(i + 1)), h('span', {}, label)];
    // finished steps can be opened again; not while something runs
    const open = stateName === 'done' && !view.busy && !(id === 'test' && !state.automation);
    return h(
      'li',
      { class: `fa-stepper-step ${stateName}`.trim(), 'aria-current': stateName === 'current' ? 'step' : null, dataset: { step: id } },
      open ? h('button', { type: 'button', class: 'fa-stepper-item', onClick: () => view.go(id) }, content) : h('span', { class: 'fa-stepper-item' }, content),
    );
  }));
}

function renderHead(view) {
  const { state, app } = view;
  const { automation } = state;
  const title = state.definition ? state.name || state.definition.name : 'New automation';
  const dirty = state.definition && state.savedKey !== definitionKey(state.name, state.definition);
  let status = null;
  if (automation) status = automation.status === 'active' ? pill('Active', 'positive', { dot: true }) : pill(automation.status === 'paused' ? 'Paused' : 'Draft', 'neutral');
  else if (state.definition) status = pill('Draft', 'neutral');
  let saved = null;
  if (state.saveError) saved = h('span', { class: 'fa-wz-saved fa-wz-saved-error', title: state.saveError }, 'not saved');
  else if (dirty && automation?.status === 'active') saved = h('span', { class: 'fa-wz-saved' }, 'changes not published');
  else if (dirty) saved = h('span', { class: 'fa-wz-saved' }, 'unsaved changes');
  else if (state.savedAt) saved = h('span', { class: 'fa-wz-saved', title: new Date(state.savedAt).toLocaleString() }, `saved ${savedAgo(state.savedAt)}`);
  const rename = state.definition ? h('button', {
    type: 'button', class: 'fa-icon-button fa-wz-rename', title: 'Rename', 'aria-label': 'Rename',
  }, '✎') : null;
  const heading = h('h2', {}, title);
  rename?.addEventListener('click', () => {
    const input = h('input', { class: 'fa-wz-name', value: title, 'aria-label': 'Automation name' });
    const done = async () => {
      const name = input.value.trim() || title;
      if (name === title) {
        renderHead(view);
        return;
      }
      state.name = name;
      // a name alone never redeploys, so it's saved at once
      if (automation) {
        try {
          state.automation = await app.api.patch(`automations/${automation.id}`, { name });
          // the saved name changed; the saved definition didn't
          state.savedKey = definitionKey(state.automation.name, state.automation.definition);
          state.savedAt = new Date().toISOString();
        } catch (e) {
          app.toast(e.message, 'negative');
        }
      }
      renderHead(view);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') {
        input.value = title;
        input.blur();
      }
    });
    input.addEventListener('blur', done, { once: true });
    heading.replaceWith(input);
    rename.hidden = true;
    input.focus();
    input.select();
  });
  setContent(
    view.head,
    h('a', { href: '#automations', class: 'fa-back' }, '← Automations'),
    h('div', { class: 'fa-wz-title' }, heading, rename, status, saved),
  );
  setContent(view.steps, stepper(view));
}

/**
 * The bottom bar: one status line, the actions (the primary one last).
 * @param {Object} view
 * @param {Object} bar - {status: [nodes], actions: [buttons], narrow: boolean, kind: the state,
 *   on the bar as data-status}
 */
function setBar(view, {
  status = [], actions = [], narrow = false, kind = '',
} = {}) {
  view.bar.hidden = false;
  view.bar.dataset.status = kind;
  view.bar.classList.toggle('fa-wz-bar-narrow', narrow);
  setContent(
    view.bar,
    h(
      'div',
      { class: 'fa-wz-bar-inner' },
      h('div', { class: 'fa-wz-status', role: 'status', 'aria-live': 'polite' }, status),
      h('div', { class: 'fa-wz-actions' }, actions),
    ),
  );
}

const primary = (label, onClick, options = {}) => {
  const b = button(label, onClick, { kind: 'primary', ...options });
  b.dataset.primary = '';
  return b;
};

/* ---------- saving ---------- */

/** Saves the draft (or the changes of a saved automation). Active automations redeploy. */
async function save(view) {
  const { app, state } = view;
  const body = {
    name: state.name || state.definition.name,
    definition: state.definition,
    refinementIds: state.refinementIds || [],
    ...(state.pendingGenerationId && { generationId: state.pendingGenerationId }),
  };
  const { form } = state;
  const saved = state.automation
    ? await app.api.patch(`automations/${state.automation.id}`, body)
    : await app.api.post('automations', {
      ...body,
      form: { path: form.path, title: form.title, fields: form.fields },
      prompt: state.prompt,
      generationId: state.generation?.generationId,
    });
  Object.assign(state, {
    automation: saved,
    name: saved.name,
    definition: saved.definition,
    baseline: saved.definition,
    refinementIds: [],
    refinements: [],
    history: [],
    pendingGenerationId: null,
    savedAt: new Date().toISOString(),
    savedKey: definitionKey(saved.name, saved.definition),
    saveError: null,
  });
  return saved;
}

/* ---------- Describe ---------- */

function servicesHint(app, prompt, connections) {
  const suggestions = app.session.suggestions?.connections || [];
  const names = mentionedServices(prompt, { suggestions, connections });
  if (!names.length) return null;
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `○ ${list} ${names.length > 1 ? 'aren\'t' : 'isn\'t'} connected yet. You can connect ${names.length > 1 ? 'them' : 'it'} after generating.`;
}

async function describe(view) {
  const { app, state } = view;
  const { llm } = app.session;
  const [forms, automations, connections] = await Promise.all([
    app.content.listForms(),
    app.api.get('automations').then((r) => r.automations).catch(() => []),
    app.api.get('connections').then((r) => r.connections).catch(() => []),
  ]);
  view.automations = automations;
  const reviewForms = forms.filter((f) => f.resumeOnly && f.pageUrl);
  const unusable = forms.filter((f) => !f.resumeOnly && f.unsupported);
  // a saved automation keeps its form
  const choices = state.automation
    ? [state.form] : forms.filter((f) => !f.resumeOnly && !f.unsupported);
  if (state.reviewFormUrl === undefined) state.reviewFormUrl = reviewForms[0]?.pageUrl || '';
  state.generator = state.generator || 'auto';

  const prompt = h('textarea', {
    rows: 4, class: 'fa-prompt-input', placeholder: DEMO_PROMPT, 'aria-label': 'What should happen after it\'s submitted?',
  });
  prompt.value = state.prompt || '';
  const hint = h('p', { class: 'fa-svc-line' });
  const generateButton = primary('✦ Generate workflow', null);
  const statusLine = h('span', {});
  const update = () => {
    state.prompt = prompt.value;
    const text = servicesHint(app, prompt.value, connections);
    hint.textContent = text || '';
    hint.hidden = !text;
    const ready = state.form && prompt.value.trim();
    generateButton.disabled = !ready;
    let message = 'Nothing goes live until you activate.';
    if (!state.form) message = 'Pick a form and describe what should happen.';
    else if (!prompt.value.trim()) message = 'Describe what should happen after it\'s submitted.';
    statusLine.textContent = message;
  };
  let timer;
  prompt.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(update, 250);
    generateButton.disabled = !(state.form && prompt.value.trim());
  });

  const rows = h('div', { class: 'fa-form-rows', role: 'radiogroup', 'aria-label': 'Which form?' });
  const renderRows = () => setContent(rows, choices.map((form) => {
    const selected = state.form?.path === form.path;
    const target = formTarget(form, automations, state.automation?.id);
    const details = `${form.path} · ${plural(form.fields.length, 'field')}`;
    const radio = h('input', {
      type: 'radio', name: 'fa-form', value: form.path, checked: selected, disabled: Boolean(state.automation),
    });
    radio.addEventListener('change', () => {
      state.form = form;
      renderRows();
      update();
    });
    return h(
      'label',
      {
        class: `fa-form-row${selected ? ' is-selected' : ''}`, dataset: { form: form.path }, title: `${details}. ${target.text}`,
      },
      radio,
      h('span', { class: 'fa-form-head' }, h('span', { class: 'fa-form-name' }, form.title), kindPill(form)),
      selected ? h(
        'span',
        { class: 'fa-form-details' },
        h('span', {}, h('code', {}, form.path), ` · ${plural(form.fields.length, 'field')}`),
        h('span', { dataset: { target: target.kind } }, target.kind === 'replaces'
          ? ['Submits to ', h('strong', {}, `“${target.name}”`), `${target.status ? ` (${target.status})` : ''} today: activating this one replaces it.`]
          : target.text),
      ) : null,
    );
  }), choices.length ? null : h('p', { class: 'fa-muted' }, `No form in ${app.content.location} can submit to a workflow.`));
  renderRows();

  const why = h('ul', { class: 'fa-unusable-why', hidden: true }, unusable.map((f) => h('li', {}, h('strong', {}, f.title), ` (${f.path}): ${f.unsupported}`)));
  const unusableLine = unusable.length ? h(
    'div',
    { class: 'fa-unusable', dataset: { unusable: String(unusable.length) } },
    `${unusable.length} more form${unusable.length === 1 ? ' can\'t' : 's can\'t'} submit to a workflow. `,
    button('Why?', () => {
      why.hidden = !why.hidden;
    }, { kind: 'link' }),
    why,
  ) : null;

  // Options: the generator and the reviewers' form
  const choicesOf = generatorChoices(llm);
  const summary = h('span', { class: 'fa-options-summary' });
  const reviewTitle = () => reviewForms.find((f) => f.pageUrl === state.reviewFormUrl)?.title || (state.reviewFormUrl ? 'another page' : null);
  const updateSummary = () => {
    summary.textContent = optionsSummary({
      generator: state.generator, llm, reviewForm: reviewTitle(),
    });
  };
  const segment = h('div', { class: 'fa-seg', role: 'group', 'aria-label': 'Generator' });
  const renderSegment = () => setContent(segment, choicesOf.map((c) => h('button', {
    type: 'button',
    'aria-pressed': String(state.generator === c.value),
    disabled: c.disabled,
    dataset: { generator: c.value },
    onClick: () => {
      state.generator = c.value;
      renderSegment();
      updateSummary();
    },
  }, c.label)));
  renderSegment();
  const otherUrl = h('input', {
    type: 'url', value: state.reviewFormUrl, placeholder: 'https://…/forms/review', 'aria-label': 'Review form page',
  });
  const reviewSelect = h(
    'select',
    { 'aria-label': 'Reviewers decide in' },
    reviewForms.map((f) => h('option', { value: f.pageUrl }, `${f.title} (${f.path})`)),
    h('option', { value: '' }, reviewForms.length ? 'Another page…' : 'A page (enter its URL)'),
  );
  reviewSelect.value = reviewForms.some((f) => f.pageUrl === state.reviewFormUrl) ? state.reviewFormUrl : '';
  otherUrl.hidden = Boolean(reviewSelect.value);
  reviewSelect.addEventListener('change', () => {
    otherUrl.hidden = Boolean(reviewSelect.value);
    state.reviewFormUrl = reviewSelect.value || otherUrl.value;
    updateSummary();
  });
  otherUrl.addEventListener('input', () => {
    state.reviewFormUrl = otherUrl.value;
    updateSummary();
  });
  updateSummary();
  const options = h(
    'details',
    { class: 'fa-options', dataset: { panel: 'options' } },
    h('summary', {}, h('span', {}, 'Options'), summary),
    h(
      'div',
      { class: 'fa-options-body' },
      h('div', { class: 'fa-field' }, h('label', {}, 'Generator'), segment, h('p', { class: 'fa-help' }, llm.configured
        ? 'If the AI call fails, keyword rules take over and the result says so.'
        : 'No LLM is configured: keyword rules read your description and say which sentences they understood. Nothing is labeled as AI.')),
      h('div', { class: 'fa-field' }, h('label', {}, 'Reviewers decide in'), reviewSelect, otherUrl, h('p', { class: 'fa-help' }, 'Review steps send a prefilled link to this form. You can change it per step later.')),
    ),
  );

  const examples = h('p', { class: 'fa-examples' }, 'Try an example: ', EXAMPLES.map(([label, text]) => button(label, () => {
    prompt.value = text;
    update();
    prompt.focus();
  }, { kind: 'link' })));

  generateButton.addEventListener('click', () => {
    if (!state.form || !prompt.value.trim()) return;
    state.prompt = prompt.value;
    view.generate();
  });
  update();
  setBar(view, {
    status: [statusLine], actions: [generateButton], narrow: true, kind: 'describe',
  });
  return h(
    'div',
    { class: 'fa-wz-col' },
    h(
      'div',
      { class: 'fa-wz-card' },
      h('h3', { class: 'fa-wz-q' }, 'Which form?', h('span', { class: 'fa-muted' }, app.content.location)),
      rows,
      unusableLine,
      h('hr', {}),
      h('h3', { class: 'fa-wz-q' }, 'What should happen after it\'s submitted?'),
      prompt,
      examples,
      hint,
      options,
    ),
  );
}

/* ---------- Generating ---------- */

/** Makes a generated workflow the current one (a saved automation keeps its id). */
function applyGeneration(state, result) {
  Object.assign(state, {
    generation: result,
    definition: result.definition,
    baseline: result.definition,
    name: state.automation?.name && state.automation.status === 'active' ? state.automation.name : result.definition.name,
    test: null,
    history: [],
    refinementIds: [],
    refinements: [],
    selected: null,
    pendingGenerationId: state.automation ? result.generationId : null,
  });
}

async function generate(view) {
  const { app, state } = view;
  const ai = app.session.llm.configured && state.generator !== 'template';
  view.busy = true;
  view.shownStep = 'review';
  renderHead(view);
  view.bar.hidden = true;
  const slot = h('div', { class: 'fa-wz-gen' });
  setContent(view.body, slot);
  window.scrollTo(0, 0);
  const back = () => view.go('describe');
  const outcome = await runWithProgress(slot, {
    title: 'Generating your workflow',
    kind: 'generate',
    phrases: GENERATE_PHRASES,
    expectedMs: ai ? 30000 : 2000,
    skeleton: true,
    linger: 0,
    retry: () => generate(view),
    onDismiss: back,
    cancelledText: 'Cancelled. Nothing was changed.',
  }, async ({ signal, phase }) => {
    phase({ id: 'send', label: 'Sending your description to the gateway' });
    const result = await app.api.stream('automations/generate', {
      prompt: state.prompt,
      form: { path: state.form.path, title: state.form.title, fields: state.form.fields },
      reviewFormUrl: state.reviewFormUrl || undefined,
      generator: state.generator,
    }, { signal, onPhase: phase });
    phase({ id: 'draw', label: 'Drawing the diagram' });
    await nextFrame();
    return result;
  });
  view.busy = false;
  // the user may have moved on (leaving the view cancels the request): only apply it here
  if (!slot.isConnected) return;
  if (outcome.cancelled) {
    app.toast('Generation cancelled. Nothing was changed.');
    back();
    return;
  }
  if (!outcome.ok) {
    renderHead(view);
    return;
  }
  applyGeneration(state, outcome.result);
  // a draft is saved right away; a live automation only changes when its changes are published
  if (state.automation?.status !== 'active') {
    try {
      await save(view);
    } catch (e) {
      state.saveError = e.message;
    }
  }
  view.go('review');
}

/* ---------- Review ---------- */

/** "Generated by AI · refined by AI · edited ▾", with what it understood in a popover. */
function generatedByPill(view, holder) {
  const { state } = view;
  const generatedBy = state.automation?.generatedBy || state.generation?.generatedBy;
  if (!generatedBy) return null;
  const refinements = [...(state.automation?.refinements || []), ...(state.refinements || [])];
  const refinedBy = [...new Map(refinements.map((r) => r.refinedBy).filter(Boolean)
    .map((r) => [r.type === 'llm' ? 'AI' : 'rules (no AI)', r])).keys()];
  const generated = JSON.stringify(state.generation?.definition || state.baseline);
  const edited = Boolean(state.automation?.edited)
    || JSON.stringify(state.definition) !== generated;
  let label = generatedBy.type === 'llm' ? '✦ Generated by AI' : 'Generated by rules (no AI)';
  if (generatedBy.type === 'manual') label = 'Written by hand';
  const parts = [label, ...refinedBy.map((by) => `refined by ${by}`), edited ? 'edited' : null].filter(Boolean);
  const anchor = h('button', {
    type: 'button',
    class: `fa-genpill fa-genpill-${generatedBy.type === 'llm' ? 'ai' : 'rules'}`,
    dataset: { generatedBy: generatedBy.type },
    'aria-haspopup': 'dialog',
  }, parts.join(' · '), ' ▾');
  anchor.addEventListener('click', () => {
    const report = state.automation?.generation || state.generation;
    const placeholders = JSON.stringify(state.definition).match(/"service":\s*"[^"]+"/g)?.map((m) => m.split('"')[3]) || [];
    const shown = new Set((report?.sentences || []).flatMap((s) => s.unsupported));
    // notes that only repeat what the bar says (a service to connect) are left out
    const notes = (report?.notes || [])
      .filter((n) => !shown.has(n) && !placeholders.some((p) => n.includes(p)));
    openPopover(holder, anchor, h(
      'div',
      { class: 'fa-understood', dataset: { panel: 'understood' } },
      h('h4', {}, 'How it was made'),
      h('p', {}, generatorBadge(generatedBy, edited), ' ', generatedBy.label),
      generatedBy.fallbackReason ? h('p', { class: 'fa-muted' }, `The LLM was tried first: ${generatedBy.fallbackReason}`) : null,
      refinements.length ? [h('h4', {}, 'Changes you asked for'), h('ul', { class: 'fa-plain-list' }, refinements.map((r) => h('li', {}, refinedBadge(r.refinedBy), ` “${r.instruction}”`)))] : null,
      report?.sentences?.length ? [h('h4', {}, 'What it understood'), h('ul', { class: 'fa-sentences' }, report.sentences.map((s) => {
        const handled = s.matched.length > 0;
        return h(
          'li',
          { class: handled ? 'handled' : 'unhandled' },
          h('q', {}, s.text),
          h(
            'div',
            { class: 'fa-badges' },
            s.matched.map((m) => pill(`✓ ${m}`, 'positive')),
            s.unsupported.map((m) => pill(m, 'notice')),
            !handled && !s.unsupported.length ? pill('Not understood', 'negative') : null,
          ),
        );
      }))] : null,
      notes.length ? [h('h4', {}, 'Notes'), h('ul', { class: 'fa-notes' }, notes.map((n) => h('li', {}, n)))] : null,
    ));
  });
  return [anchor, generatedBy.fallback ? pill(`LLM failed (${generatedBy.fallback.reason}) → rules`, 'notice', { title: generatedBy.fallbackReason }) : null];
}

/** The Trigger's panel: which form field feeds each workflow input. */
function triggerPanel(view, editor, close) {
  const { state } = view;
  const { form } = state;
  const rows = Object.entries(state.definition.inputs || {}).map(([input, spec]) => {
    const select = h(
      'select',
      {
        class: 'fa-map-select', value: spec.field || '', dataset: { input }, 'aria-label': `Form field for ${spec.label || input}`,
      },
      h('option', { value: '' }, 'Not mapped'),
      form.fields.map((f) => h('option', { value: f.name }, `${f.label} (${f.name})`)),
    );
    const mark = () => select.classList.toggle('fa-invalid', Boolean(spec.required) && !select.value);
    mark();
    select.addEventListener('change', () => {
      mark();
      editor.apply((def) => {
        if (!def.inputs?.[input]) return null;
        const next = JSON.parse(JSON.stringify(def));
        next.inputs[input].field = select.value || null;
        return next;
      });
    });
    return h('tr', {}, h('td', {}, spec.label || input, spec.required ? h('span', { class: 'fa-required', title: 'Required' }, ' *') : null), h('td', { class: 'fa-arrow', 'aria-hidden': 'true' }, '←'), h('td', {}, select));
  });
  return h(
    'div',
    { class: 'fa-panel-body', dataset: { trigger: form.path } },
    h(
      'header',
      { class: 'fa-panel-head' },
      h('span', { class: 'fa-node-icon' }, icon('start')),
      h('div', {}, h('div', { class: 'fa-node-kicker' }, 'Trigger · Form fields'), h('h3', {}, `${form.title} is submitted`), h('p', { class: 'fa-muted' }, h('code', {}, form.path), ' ', kindPill(form))),
      h('button', {
        type: 'button', class: 'fa-icon-button', title: 'Close', 'aria-label': 'Close', onClick: close,
      }, '×'),
    ),
    h('p', { class: 'fa-muted' }, 'Mapped by field name, label and type. Change anything that\'s wrong. ', h('span', { class: 'fa-required' }, '*'), ' required'),
    h('table', { class: 'fa-table fa-mapping', dataset: { table: 'mapping' } }, h('thead', {}, h('tr', {}, h('th', {}, 'Workflow input'), h('th', {}), h('th', {}, 'Form field'))), h('tbody', {}, rows)),
    h('p', { class: 'fa-muted' }, `The form has ${plural(form.fields.length, 'field')}: ${form.fields.map((f) => f.label).join(', ')}.`),
  );
}

async function review(view) {
  const { app, state } = view;
  if (!state.definition) {
    view.go('describe');
    return null;
  }
  const { form } = state;
  // one list, shared with the editor and the diagram: refreshed in place after connecting
  const { connections } = await app.api.get('connections');
  if (!state.baseline) state.baseline = JSON.parse(JSON.stringify(state.definition));
  // eslint-disable-next-line prefer-const
  let editor;
  const automationName = () => state.name || state.definition.name;

  /** Connects a placeholder to a connection in place (the gateway picks tools or the action). */
  const bind = async (stepId, connection) => {
    const result = await app.api.post('automations/bind', {
      definition: state.definition,
      stepId,
      connectionId: connection.id,
      form: { path: form.path, title: form.title, fields: form.fields },
    });
    // the gateway maps inputs of the same name; the obvious rest come from the form (to → Email)
    const bound = locate(result.definition, result.stepId)?.step;
    const { definition, mapped } = result.type === 'call_action'
      ? autoMapStep(result.definition, result.stepId, {
        params: actionParams(connections, bound), formFields: form.fields, connections,
      })
      : { definition: result.definition, mapped: {} };
    editor.apply(() => definition, { structural: true, select: result.stepId });
    const matched = Object.entries(mapped).map(([name, label]) => `${name} → ${label}`);
    app.toast(`${result.summary}.${matched.length ? ` From the form: ${matched.join(', ')}.` : ''}`);
  };
  /** Connect a waiting step: with a matching connection at once, else the Add connection form. */
  const connect = async (step) => {
    const { service } = step.needsConnection;
    const [usable] = connectionsForService(service, connections);
    if (usable) {
      await bind(step.id, usable);
      return;
    }
    await connectInPlace(app, {
      service,
      stepName: step.name || step.id,
      automationName: automationName(),
      onConnected: async (connection) => {
        const fresh = (await app.api.get('connections')).connections;
        connections.splice(0, connections.length, ...fresh);
        try {
          await bind(step.id, connection);
        } catch (e) {
          app.toast(e.message, 'negative');
        }
      },
    });
  };
  const renderConnect = (step) => {
    const [usable] = connectionsForService(step.needsConnection.service, connections);
    const b = button(usable ? `Connect to ${usable.name}` : 'Connect', null, { kind: 'primary' });
    b.classList.add('fa-button-sm');
    b.dataset.connect = step.id;
    b.addEventListener('click', busy(b, () => connect(step), app));
    return b;
  };

  const regenerate = () => {
    const edited = JSON.stringify(state.definition) !== JSON.stringify(state.baseline);
    // eslint-disable-next-line no-alert
    if (edited && !window.confirm('Generating again replaces your edits to this workflow. Continue?')) return;
    view.generate();
  };
  const top = h('div', { class: 'fa-wz-top' });
  const renderTop = () => setContent(top, generatedByPill(view, top), editor.askEl);

  const updateBar = () => {
    renderHead(view);
    renderTop();
    const savedMatches = state.savedKey === definitionKey(state.name, state.definition);
    const status = reviewStatus({
      definition: state.definition,
      validation: editor.validation,
      formFields: form.fields,
      requirements: savedMatches ? state.automation?.requirements : null,
      llm: app.session.llm,
    });
    const statusNodes = [];
    const jump = (text, cls, onClick) => h('button', { type: 'button', class: `fa-wz-jump ${cls}`, onClick }, text);
    const select = (id) => editor.select(id);
    if (status.kind === 'invalid') {
      const problems = [
        ...(editor.validation.general || []).map((message) => ({ message })),
        ...Object.entries(editor.validation.errors || {})
          .flatMap(([stepId, list]) => list.map((message) => ({ stepId, message }))),
      ];
      const holder = h('span', { class: 'fa-wz-problems' });
      const anchor = jump(`✗ ${status.text}`, 'fa-bad', () => {
        if (status.stepId) select(status.stepId);
        openPopover(holder, anchor, h('ul', { class: 'fa-validation-list', dataset: { list: 'problems' } }, problems.map((p) => h(
          'li',
          {},
          p.stepId ? h('button', { type: 'button', class: 'fa-button-link fa-button', onClick: () => select(p.stepId) }, locate(state.definition, p.stepId)?.step.name || p.stepId) : null,
          p.stepId ? ': ' : null,
          p.message,
        ))));
      });
      holder.append(anchor);
      statusNodes.push(holder, h('span', { class: 'fa-muted' }, status.message || ''));
    } else if (status.kind === 'placeholder') {
      statusNodes.push(jump(`⚠ ${status.text}`, 'fa-warn', () => select(status.stepId)), status.groups.map((g) => {
        const step = locate(state.definition, g.steps[0].id)?.step;
        const b = button(`Connect ${g.service}`, null);
        b.classList.add('fa-button-sm');
        b.dataset.connectService = g.service;
        b.addEventListener('click', busy(b, () => connect(step), app));
        return b;
      }));
    } else if (status.kind === 'unmapped') {
      const map = button('Map fields', () => select(TRIGGER));
      map.classList.add('fa-button-sm');
      statusNodes.push(h('span', { class: 'fa-warn-text' }, `⚠ ${status.text}`), map);
    } else if (status.kind === 'requirement') {
      const { requirement } = status;
      let fix = null;
      if (status.stepId && locate(state.definition, status.stepId)) {
        fix = button('Fill in', () => select(status.stepId));
        fix.classList.add('fa-button-sm');
      } else if (['connection', 'tool'].includes(requirement.kind)) {
        fix = h('a', { class: 'fa-button fa-button-secondary fa-button-sm', href: '#connections' }, 'Open Connections');
      }
      statusNodes.push(h('span', { class: 'fa-warn-text' }, `⚠ ${status.text}`), fix);
    } else if (status.kind === 'checking') {
      statusNodes.push(h('span', { class: 'fa-muted' }, status.text));
    } else {
      statusNodes.push(h('span', { class: 'fa-ok-text' }, `✓ ${status.text}`));
    }
    if (status.warning && !status.blocking) {
      statusNodes.push(h('span', { class: 'fa-muted' }, ` · ${status.warning}`), button('LLM settings', () => document.querySelector('[data-panel="platform"]')?.click(), { kind: 'link' }));
    }
    if (state.saveError) statusNodes.push(h('span', { class: 'fa-bad-text', title: state.saveError }, ' · The draft wasn\'t saved'));
    const active = state.automation?.status === 'active';
    const dirty = !savedMatches || (state.refinementIds || []).length > 0
      || Boolean(state.pendingGenerationId);
    const next = primary(active && dirty ? 'Publish changes' : '→ Continue to test', null, {
      disabled: status.blocking,
      title: active && dirty ? `Redeploys the live workflow: new submissions use version ${(state.automation.version || 1) + 1}` : (status.blocking && status.text) || undefined,
    });
    next.dataset.action = active && dirty ? 'publish' : 'continue';
    next.addEventListener('click', busy(next, async () => {
      clearTimeout(view.autosaveTimer);
      await view.saving;
      if (!await editor.flush()) throw new Error('Fix the problems in the workflow first');
      if (active && dirty
        // eslint-disable-next-line no-alert
        && !window.confirm(`Publish these changes? The live workflow is redeployed: new submissions to "${form.title}" use version ${(state.automation.version || 1) + 1}.`)) return;
      if (dirty || !state.automation) await save(view);
      if (!state.automation.ready) {
        app.toast('Saved. A few things are still missing: see the bar below.', 'negative');
        updateBar();
        return;
      }
      if (active && dirty) app.toast('Published: new submissions use the new version.');
      view.go('test');
    }, app));
    setBar(view, { status: statusNodes, actions: [next], kind: status.kind });
    // eslint-disable-next-line no-use-before-define
    autosave();
  };

  /**
   * A draft is saved a moment after each valid change ("saved just now"), keeping Undo. A live
   * automation never is: its changes wait for Publish changes. Refinements are recorded when the
   * workflow is published or tested, so an undone one is never credited.
   */
  const autosave = () => {
    clearTimeout(view.autosaveTimer);
    const { automation } = state;
    const { validation } = editor;
    if (!automation || automation.status === 'active' || validation.pending || !validation.valid) return;
    if (state.savedKey === definitionKey(state.name, state.definition)) return;
    view.autosaveTimer = setTimeout(() => {
      view.saving = (view.saving || Promise.resolve()).then(async () => {
        const key = definitionKey(state.name, state.definition);
        if (state.savedKey === key) return;
        try {
          state.automation = await app.api.patch(`automations/${automation.id}`, {
            name: state.name || state.definition.name, definition: state.definition,
          });
          // the requirements are for this definition; a change made meanwhile is saved next
          if (definitionKey(state.name, state.definition) === key) state.savedKey = key;
          state.savedAt = new Date().toISOString();
          state.saveError = null;
        } catch (e) {
          state.saveError = e.message;
        }
        if (editor.el.isConnected) updateBar();
      });
    }, 1200);
  };

  editor = createWorkflowEditor({
    app,
    state,
    connections,
    form,
    renderConnect,
    renderTrigger: (close) => triggerPanel(view, editor, close),
    menuItems: [['Generate again', regenerate], ['Edit the description', () => view.go('describe')]],
    // the first change comes while the editor is being created
    onChange: () => editor && updateBar(),
  });
  renderTop();
  updateBar();
  return h('div', { class: 'fa-wz-review' }, top, editor.changeEl, editor.el);
}

/* ---------- Test and activate ---------- */

async function samplePhotos() {
  const files = await Promise.all(SAMPLE_PHOTOS.map(async (name) => {
    try {
      const response = await fetch(`${window.location.origin}/hackathon/demo/photos/${name}`);
      return response.ok ? new File([await response.blob()], name, { type: 'image/svg+xml' }) : null;
    } catch (e) {
      return null;
    }
  }));
  return files.filter(Boolean);
}

/** What Activate does to the form, for the confirmation. */
function bindDescription(app, form) {
  const local = app.content.mode === 'local';
  if (form.kind === 'sheet') {
    return [['writes the ', h('code', {}, 'submit-action-workflow'), ' tab of ', h('code', {}, form.path), '.'], local ? 'On the local dev server.' : 'Then previews and publishes the sheet: live on aem.page and aem.live right away.'];
  }
  const where = form.kind === 'document' || form.path.endsWith('.html') ? 'the form block of ' : '';
  return [['sets ', h('code', {}, 'fd:submit.workflow.automationId'), ` in ${where}`, h('code', {}, form.path), '.'],
    local ? 'On the local dev server.' : 'Then previews the page. Publish it when it\'s ready for everyone.'];
}

function confirmActivate(view, onActivated) {
  const { app, state } = view;
  const { automation, form } = state;
  const target = formTarget(form, view.automations || [], automation.id);
  const outcome = state.test?.outcome;
  const overlay = openOverlay(app.layer, { kind: 'modal', label: 'Activate this automation?', className: 'fa-modal-confirm' });
  const [bindWhat, bindThen] = bindDescription(app, form);
  const go = primary(target.kind === 'replaces' || target.kind === 'action' ? 'Activate and switch the form' : 'Activate', null);
  const body = h(
    'div',
    { class: 'fa-modal-body', dataset: { panel: 'activate' } },
    h('p', {}, 'Activating will:'),
    h(
      'ol',
      { class: 'fa-will' },
      h('li', { class: 'fa-will-item' }, h('div', {}, `Deploy the workflow to the ${app.session.engine?.label || 'engine'} and turn it on.`)),
      h('li', { class: 'fa-will-item' }, h('div', {}, 'Point ', h('strong', {}, form.title), ' at it: ', bindWhat, h('p', { class: 'fa-muted fa-will-note' }, bindThen))),
    ),
    target.kind === 'replaces' ? h(
      'div',
      { class: 'fa-alert fa-alert-notice', dataset: { panel: 'replaces' } },
      h('div', {}, h('p', { class: 'fa-alert-title' }, `Replaces “${target.name}” on this form`), h('p', {}, `${form.title} submits to that automation${target.status ? ` (${target.status})` : ''} today. After this it submits here; the other automation keeps its runs but gets no new submissions from this form.`)),
    ) : null,
    target.kind === 'action' ? h('div', { class: 'fa-alert fa-alert-notice' }, h('div', {}, `${form.title} submits with “${target.name}” today; after this it submits to this automation.`)) : null,
    outcome?.state === 'passed'
      ? h('div', { class: 'fa-alert fa-alert-positive', dataset: { panel: 'tested' } }, h('div', {}, h('strong', {}, 'Tested'), ` · run #${state.test.number || ''}: ${outcome.detail}.`))
      : h('div', { class: 'fa-alert fa-alert-notice', dataset: { panel: 'tested' } }, h('div', {}, outcome?.state === 'failed' ? `The last test failed (${outcome.detail}).` : 'Not tested.', ' You can activate anyway.')),
  );
  setContent(
    overlay.panel,
    h('div', { class: 'fa-modal-head' }, h('div', { class: 'fa-grow' }, h('h2', {}, 'Activate this automation?'), h('p', { class: 'fa-muted' }, automation.name)), h('button', {
      type: 'button', class: 'fa-icon-button', 'aria-label': 'Close', onClick: overlay.close,
    }, '×')),
    body,
    h('div', { class: 'fa-modal-foot' }, h('span', { class: 'fa-grow' }), button('Cancel', overlay.close, { kind: 'link' }), go),
  );
  go.addEventListener('click', async () => {
    const progress = createProgress({ title: 'Activating', kind: 'activate', expectedMs: 4000 }).start();
    setContent(body, progress.el);
    overlay.panel.querySelector('.fa-modal-foot').hidden = true;
    let bound = null;
    try {
      progress.phase({ id: 'deploy', label: `Deploying the workflow to the ${app.session.engine?.label || 'engine'} and turning it on` });
      state.automation = await app.api.post(`automations/${automation.id}/activate`);
      progress.phase({ id: 'form', label: `Pointing “${form.title}” at it`, detail: form.kind === 'sheet' ? 'submit-action-workflow tab' : 'fd:submit' });
      try {
        bound = await app.content.bindAutomation(form.path, automation.id);
      } catch (e) {
        bound = { error: e.message };
      }
      await progress.succeed();
    } catch (e) {
      const retry = () => {
        overlay.close();
        confirmActivate(view, onActivated);
      };
      progress.fail(e.message, { onRetry: retry, onDismiss: overlay.close });
      return;
    }
    overlay.close();
    onActivated(bound, target);
  });
}

async function test(view) {
  const { app, state } = view;
  if (!state.automation) {
    view.go(state.definition ? 'review' : 'describe');
    return null;
  }
  const { form } = state;
  if (!view.automations) view.automations = await app.api.get('automations').then((r) => r.automations).catch(() => []);
  const { automation } = state;
  const { definition } = automation;
  const inputs = definition.inputs || {};
  const photosField = inputs.photos?.field;
  state.scenario = state.scenario || SCENARIOS[0][0];
  state.sample = state.sample || sampleValues(definition, state.scenario);
  if (state.photos === undefined) state.photos = Boolean(photosField);
  if (photosField && !view.photos) view.photos = await samplePhotos();
  const photoCount = () => (state.photos && photosField ? (view.photos || []).length : 0);

  const runView = createRunView(app, { canvas: true, label: '' });
  runView.update({ definition, engineRun: null, formTitle: form.title });
  const canvasWrap = h('div', { class: 'fa-test-run fa-wz-run' }, runView.el);

  /* the sample: one line, Edit opens the fields */
  const summaryText = h('span', { class: 'fa-sample-text' });
  const editButton = button('Edit', null, { kind: 'link' });
  const sampleRow = h('div', { class: 'fa-sample', dataset: { panel: 'sample' } }, h('strong', {}, 'Sample'), summaryText, editButton);
  const sampleEdit = h('div', { class: 'fa-sample-edit', hidden: true, dataset: { panel: 'sample-edit' } });
  const refreshSummary = () => {
    summaryText.textContent = sampleSummary(state.sample, photoCount());
    summaryText.title = summaryText.textContent;
  };
  const renderSampleEdit = () => {
    const fields = form.fields.filter((f) => Object.hasOwn(state.sample, f.name) && f.fieldType !== 'file-input');
    const scenario = inputs.description?.field ? h(
      'select',
      { class: 'fa-scenario', 'aria-label': 'Scenario', value: state.scenario },
      SCENARIOS.map(([id, label]) => h('option', { value: id }, label)),
    ) : null;
    scenario?.addEventListener('change', () => {
      state.scenario = scenario.value;
      state.sample = { ...state.sample, ...sampleValues(definition, state.scenario) };
      renderSampleEdit();
      refreshSummary();
    });
    const json = h('textarea', {
      rows: 8, class: 'fa-code', spellcheck: 'false', hidden: true,
    });
    const grid = h('div', { class: 'fa-sample-grid' }, fields.map((f) => {
      const value = String(state.sample[f.name] ?? '');
      const input = h('input', { value, dataset: { sampleField: f.name } });
      input.addEventListener('input', () => {
        state.sample = { ...state.sample, [f.name]: input.value };
        refreshSummary();
      });
      const el = field(f.label, input);
      // long values (what happened) get the whole row
      if (value.length > 40 || f.fieldType === 'multiline-input') el.classList.add('fa-sample-wide');
      return el;
    }));
    const asJson = button('{ } Edit as JSON', () => {
      if (json.hidden) {
        json.value = JSON.stringify(state.sample, null, 2);
        json.hidden = false;
        grid.hidden = true;
        asJson.textContent = 'Edit as fields';
      } else {
        try {
          state.sample = JSON.parse(json.value);
        } catch (e) {
          app.toast('The sample must be valid JSON', 'negative');
          return;
        }
        renderSampleEdit();
        refreshSummary();
      }
    }, { kind: 'link' });
    json.addEventListener('change', () => {
      try {
        state.sample = JSON.parse(json.value);
        refreshSummary();
      } catch (e) {
        // checked again when the test runs
      }
    });
    const attach = h('input', { type: 'checkbox', checked: state.photos, disabled: !(view.photos || []).length });
    attach.addEventListener('change', () => {
      state.photos = attach.checked;
      refreshSummary();
    });
    setContent(
      sampleEdit,
      h('div', { class: 'fa-sample-head' }, h('strong', {}, 'Prefilled from the form\'s fields'), scenario),
      grid,
      json,
      photosField ? h(
        'div',
        { class: 'fa-field' },
        h('label', {}, form.fields.find((f) => f.name === photosField)?.label || 'Photos'),
        (view.photos || []).length
          ? h('div', { class: 'fa-sample-photos' }, view.photos.map((f) => h('img', { src: `${window.location.origin}/hackathon/demo/photos/${f.name}`, alt: f.name })), h('label', { class: 'fa-check' }, attach, ' Attach'))
          : h('p', { class: 'fa-muted' }, 'The sample damage photos aren\'t served here, so the test runs without photos.'),
      ) : null,
      h('p', { class: 'fa-help' }, asJson, ' Test calls are flagged; the mock apps mark them [TEST].'),
    );
  };
  editButton.addEventListener('click', () => {
    if (sampleEdit.hidden) renderSampleEdit();
    sampleEdit.hidden = !sampleEdit.hidden;
    let label = state.test ? 'Change the sample' : 'Edit';
    if (!sampleEdit.hidden) label = 'Done';
    editButton.textContent = label;
  });
  refreshSummary();

  const progressSlot = h('div', { class: 'fa-progress-slot fa-progress-compact' });
  const result = h('div', { class: 'fa-result-slot' });
  const activeLine = h('div', { class: 'fa-active-slot' });
  let current = null;
  let testing = false;

  const showActive = (bound, target) => {
    const replaced = target?.kind === 'replaces' ? ` “${target.name}” no longer gets submissions from this form.` : '';
    setContent(activeLine, h(
      'div',
      { class: `fa-active-line${bound?.error ? ' fa-active-line-error' : ''}`, dataset: { state: 'activated' } },
      h(
        'div',
        { class: 'fa-active-row' },
        h('span', { class: 'fa-active-title' }, bound?.error ? '⚠ Active, but the form couldn\'t be updated.' : `✓ Active. “${form.title}” now submits to this workflow.`),
        h('span', { class: 'fa-grow' }),
        h('a', { class: 'fa-button fa-button-primary', href: `#runs?automation=${state.automation.id}` }, 'Watch runs'),
        form.pageUrl ? h('a', {
          class: 'fa-button fa-button-link', href: form.pageUrl, target: '_blank', rel: 'noopener',
        }, 'Open the form ↗') : null,
        h('a', { class: 'fa-button fa-button-link', href: `#automations/${state.automation.id}` }, 'View automation'),
      ),
      h('p', { class: 'fa-muted' }, bound?.error ? `${bound.error}` : `${bound?.note || ''}${replaced}`, bound?.error ? [' ', button('Retry', async () => {
        try {
          showActive(await app.content.bindAutomation(form.path, state.automation.id), target);
        } catch (e) {
          app.toast(e.message, 'negative');
        }
      }, { kind: 'link' })] : null),
    ));
  };

  const renderResult = () => {
    const { test: run } = state;
    if (!run?.outcome || run.outcome.state === 'running') {
      result.replaceChildren();
      return;
    }
    const { outcome } = run;
    const detailsEl = h('div', { class: 'fa-result-details', hidden: true });
    const toggle = button('Details', () => {
      if (detailsEl.hidden) setContent(detailsEl, runView.details());
      detailsEl.hidden = !detailsEl.hidden;
      toggle.setAttribute('aria-expanded', String(!detailsEl.hidden));
    }, { kind: 'link' });
    toggle.setAttribute('aria-expanded', 'false');
    const failedStep = outcome.failedStep && locate(definition, outcome.failedStep)?.step;
    setContent(result, h(
      'div',
      { class: `fa-result fa-result-${outcome.state}`, dataset: { result: outcome.state } },
      h(
        'div',
        { class: 'fa-result-line' },
        h('span', { class: 'fa-result-icon', 'aria-hidden': 'true' }, outcome.state === 'passed' ? '✓' : '✗'),
        h('strong', {}, outcome.headline),
        h('span', { class: 'fa-result-detail' }, outcome.detail),
        h('span', { class: 'fa-grow' }),
        failedStep?.connection ? h('a', { class: 'fa-link', href: `#connections?open=${encodeURIComponent(failedStep.connection)}` }, 'Check the connection') : null,
        toggle,
        h('a', { class: 'fa-link', href: `#runs/${run.submissionId}` }, 'Open in Runs'),
      ),
      detailsEl,
    ));
  };

  // the progress follows the run: the step running now, finished steps, where it stopped
  const follow = (token, run) => {
    const { panel } = token;
    const { engineRun } = run;
    if (!panel || !engineRun) return;
    const overlay = runOverlay(run.definition || definition, engineRun);
    panel.setFraction(runFraction(overlay));
    const states = Object.entries(overlay.states);
    const nameOf = (id) => locate(run.definition || definition, id)?.step?.name || id;
    const count = (...kinds) => states.filter(([, x]) => kinds.includes(x.state)).length;
    const finished = `${count('done', 'failed', 'escalated', 'warning')} of ${plural(states.length, 'step')} ran`;
    const running = states.find(([, x]) => x.state === 'running');
    if (engineRun.status === 'running') {
      panel.phase({ id: 'steps', label: running ? `Running “${nameOf(running[0])}”` : 'Running the steps', detail: finished });
      return;
    }
    panel.phase({ id: 'steps', label: 'Ran the steps', detail: finished });
    token.panel = null;
    if (engineRun.status === 'failed') panel.fail(engineRun.error || 'The test run failed. The diagram shows where.');
    else {
      panel.phase({ id: 'end', label: engineRun.status === 'waiting' ? `Waiting at “${engineRun.waitingFor?.name || 'a review'}”` : 'Completed' });
      panel.succeed();
    }
  };

  // eslint-disable-next-line prefer-const
  let renderBar;
  const showRun = async (token) => {
    if (token !== current) return;
    const run = await app.api.get(`runs/${token.submissionId}`);
    if (token !== current) return;
    runView.update({ ...run, formTitle: form.title });
    if (run.engineRun?.number) runView.setLabel(`Test run #${run.engineRun.number}`);
    follow(token, run);
    const outcome = testOutcome(run.engineRun, run.definition || definition);
    state.test = {
      submissionId: token.submissionId, outcome, number: run.engineRun?.number,
    };
    if (outcome.state === 'running') {
      app.later(() => showRun(token), 1000);
      return;
    }
    testing = false;
    if (outcome.state === 'passed') progressSlot.replaceChildren();
    renderResult();
    renderBar();
  };

  const runTest = async () => {
    if (testing) return;
    const files = state.photos && photosField ? view.photos || [] : [];
    const body = new FormData();
    body.append('data', JSON.stringify({
      ...state.sample,
      ...(files.length && {
        [photosField]: files.map((f) => ({
          name: f.name, size: f.size, mediaType: f.type, data: '[object File]',
        })),
      }),
    }));
    body.append('submitMetadata', JSON.stringify({ lang: 'en' }));
    files.forEach((f) => body.append(`/${photosField}/${f.name}`, f, f.name));
    sampleEdit.hidden = true;
    editButton.textContent = 'Change the sample';
    current?.panel?.stop();
    const token = {};
    current = token;
    testing = true;
    state.test = null;
    renderResult();
    renderBar();
    const agents = JSON.stringify(definition).includes('"type":"agent"');
    token.panel = createProgress({
      title: 'Running the test',
      kind: 'test',
      phrases: TEST_PHRASES,
      expectedMs: agents && app.session.llm.configured ? 25000 : 4000,
      cancelLabel: 'Stop watching',
      onCancel: () => {
        token.panel?.cancelled('Stopped watching. The test run keeps going in the engine; Runs shows it.');
        token.panel = null;
        current = null;
        testing = false;
        renderBar();
      },
    }).start();
    progressSlot.replaceChildren(token.panel.el);
    token.panel.phase({ id: 'upload', label: `Sending the sample${files.length ? ` and ${plural(files.length, 'photo')}` : ''} to the gateway` });
    let started;
    try {
      started = await app.api.postForm(`automations/${state.automation.id}/test`, body);
    } catch (e) {
      token.panel?.fail(e.message, { onRetry: runTest });
      token.panel = null;
      testing = false;
      renderBar();
      return;
    }
    if (token !== current) return;
    token.panel?.phase({ id: 'started', label: 'The engine started the run', detail: started.submissionId });
    token.submissionId = started.submissionId;
    state.test = { submissionId: started.submissionId, outcome: { state: 'running' } };
    await showRun(token);
  };

  renderBar = () => {
    renderHead(view);
    const active = state.automation.status === 'active';
    const bound = state.activated || (active && form.automationId === state.automation.id);
    const target = formTarget(form, view.automations, state.automation.id);
    const outcome = state.test?.outcome;
    const runButton = (label, kind) => {
      const b = button(label, runTest, { kind });
      b.dataset.action = 'run-test';
      if (kind === 'primary') b.dataset.primary = '';
      return b;
    };
    const activate = (label, kind) => {
      const b = button(label, () => confirmActivate(view, (boundResult, replaced) => {
        state.activated = boundResult || {};
        form.automationId = state.automation.id;
        form.actionName = 'workflow';
        showActive(boundResult, replaced);
        renderBar();
      }), { kind });
      b.dataset.action = 'activate';
      if (kind === 'primary') b.dataset.primary = '';
      return b;
    };
    if (!state.automation.ready) {
      setBar(view, {
        status: [h('span', { class: 'fa-warn-text' }, '⚠ Not ready to test: '), (state.automation.requirements || []).filter((r) => !r.ok && r.blocking !== false).map((r) => `${r.name}: ${r.message}`).slice(0, 1)],
        actions: [primary('← Back to Review', () => view.go('review'))],
        kind: 'not-ready',
      });
      return;
    }
    if (testing) {
      setBar(view, { status: [h('span', { class: 'fa-muted' }, 'Testing with the sample. Each step lights up as it runs.')], actions: [primary('Testing…', null, { disabled: true })], kind: 'testing' });
      return;
    }
    if (bound) {
      // just activated: Watch runs is in the Active line above, so the bar has no primary
      const watch = state.activated ? null : h('a', { class: 'fa-button fa-button-primary', href: `#runs?automation=${state.automation.id}`, dataset: { primary: '' } }, 'Watch runs');
      setBar(view, {
        status: [h('span', { class: 'fa-ok-text' }, '● Active'), ` “${form.title}” submits to this automation.`],
        actions: [runButton(outcome ? 'Run test again' : 'Run test', 'link'), watch],
        kind: 'active',
      });
      return;
    }
    const switching = {
      replaces: `Activating switches “${form.title}” from “${target.name}” to this automation.`,
      action: `Activating switches “${form.title}” from “${target.name}” to this automation.`,
    }[target.kind] || `Activating points “${form.title}” at this automation.`;
    if (outcome?.state === 'passed') {
      setBar(view, { status: [h('span', { class: 'fa-ok-text' }, '✓ Test passed.'), ` ${switching}`], actions: [runButton('Run test again', 'link'), activate('Activate', 'primary')], kind: 'passed' });
    } else if (outcome?.state === 'failed') {
      setBar(view, { status: [h('span', { class: 'fa-bad-text' }, '✗ Test failed.'), ' Fix the step, then run it again, or activate anyway.'], actions: [activate('Activate anyway', 'link'), runButton('▷ Run test again', 'primary')], kind: 'failed' });
    } else {
      setBar(view, { status: [h('span', { class: 'fa-muted' }, 'Recommended: run it once with the sample before you activate.')], actions: [activate('Activate without testing', 'link'), runButton('▷ Run test', 'primary')], kind: 'untested' });
    }
  };

  if (state.activated) showActive(state.activated, null);
  renderBar();
  return h('div', { class: 'fa-wz-test' }, h('div', { class: 'fa-wz-top' }, sampleRow), sampleEdit, activeLine, progressSlot, result, canvasWrap);
}

/* ---------- wizard ---------- */

const RENDERERS = { describe, review, test };

export default async function renderWizard(app, root, automationId) {
  // a finished setup starts over when "New automation" is opened again
  if (!automationId && app.wizard?.key === 'new' && app.wizard.activated) app.wizard = null;
  if (!app.wizard || app.wizard.key !== (automationId || 'new')) {
    app.wizard = { key: automationId || 'new', step: 'describe' };
    if (automationId) {
      const automation = await app.api.get(`automations/${automationId}`);
      const requested = new URLSearchParams(window.location.hash.split('?')[1] || '').get('step');
      Object.assign(app.wizard, {
        automation,
        definition: automation.definition,
        baseline: automation.definition,
        name: automation.name,
        prompt: automation.prompt,
        form: await app.content.getForm(automation.form.path),
        step: stepFor(requested, automation),
        savedAt: automation.updatedAt,
        savedKey: definitionKey(automation.name, automation.definition),
      });
    }
  }
  const state = app.wizard;
  const view = {
    app,
    state,
    busy: false,
    head: h('div', { class: 'fa-wz-head' }),
    steps: h('div', { class: 'fa-wz-steps' }),
    body: h('div', { class: 'fa-wz-body' }),
    bar: h('div', { class: 'fa-wz-bar', role: 'region', 'aria-label': 'Next step' }),
  };
  view.generate = () => generate(view);
  view.go = async (step) => {
    state.step = step;
    view.shownStep = step;
    view.bar.hidden = true;
    renderHead(view);
    window.scrollTo(0, 0);
    view.body.replaceChildren(h('p', { class: 'fa-muted' }, 'Loading…'));
    try {
      const content = await RENDERERS[step](view);
      // a renderer may have moved on to another step meanwhile
      if (state.step === step && content) setContent(view.body, content);
    } catch (e) {
      view.body.replaceChildren(h('p', { class: 'fa-error' }, e.message));
    }
  };
  root.replaceChildren(h(
    'section',
    { class: 'fa-wizard', dataset: { wizard: state.key } },
    view.head,
    view.steps,
    view.body,
    view.bar,
  ));
  if (!state.form && state.step !== 'describe') state.step = 'describe';
  await view.go(state.step);
}
