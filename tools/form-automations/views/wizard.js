// New automation wizard: form → describe → review → check → test → activate.
import {
  badge, busy, button, definitionList, empty, field, generatorBadge, h, setContent,
} from '../dom.js';
import { runOverlay } from './diagram.js';
import {
  createProgress, nextFrame, runFraction, runWithProgress,
} from './progress.js';
import { createRunView } from './runs.js';
import { connectionsForService, locate, placeholderSteps } from './workflow-edit.js';
import { createWorkflowEditor, refinedBadge } from './workflow-editor.js';

export const DEMO_PROMPT = 'When a claim comes in, use AI to assess the damage photos and check the policy. '
  + 'Run Acme Fraud Check. If the estimate is under $2,000 and low risk, auto-approve. '
  + 'Otherwise ask an adjuster in Slack to approve. Create a Salesforce case and email the customer a PDF.';

const STEPS = [
  ['form', 'Pick a form'],
  ['describe', 'Describe'],
  ['review', 'Review'],
  ['check', 'Check'],
  ['test', 'Test'],
  ['activate', 'Activate'],
];

const SAMPLE_VALUES = {
  fullName: 'Maya Lopez',
  email: 'maya@example.com',
  policyNumber: 'P-88231',
  incidentDate: () => new Date().toISOString().slice(0, 10),
  description: 'Rear-ended at a traffic light. The rear bumper is dented and the tail light is cracked.',
};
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
  'The diagram below lights up as each step finishes.',
];

/** Runs generateWorkflow with the progress panel in `slot`; true when it finished. */
async function generateWithProgress(app, state, slot, retry) {
  const ai = app.session.llm.configured && state.generator !== 'template';
  const outcome = await runWithProgress(slot, {
    title: 'Generating your workflow',
    kind: 'generate',
    phrases: GENERATE_PHRASES,
    expectedMs: ai ? 30000 : 2000,
    skeleton: true,
    linger: 0,
    retry,
    cancelledText: 'Cancelled. Nothing was changed.',
  }, async ({ signal, phase }) => {
    phase({ id: 'send', label: 'Sending your description to the gateway' });
    // eslint-disable-next-line no-use-before-define
    const result = await generateWorkflow(app, state, { signal, onPhase: phase });
    phase({ id: 'draw', label: 'Drawing the diagram' });
    await nextFrame();
    return result;
  });
  // the user may have moved on (leaving the view cancels the request): only apply it here
  if (!outcome.ok || !slot.isConnected) return false;
  // eslint-disable-next-line no-use-before-define
  applyGeneration(state, outcome.result);
  return true;
}

function progress(current) {
  const index = STEPS.findIndex(([id]) => id === current);
  const stateOf = (i) => {
    if (i < index) return 'done';
    return i === index ? 'current' : '';
  };
  return h('ol', { class: 'fa-progress' }, STEPS.map(([, label], i) => h(
    'li',
    { class: stateOf(i), 'aria-current': i === index ? 'step' : null },
    label,
  )));
}

async function chooseForm(app, state, go) {
  const forms = await app.content.listForms();
  return [
    h('p', { class: 'fa-lead' }, `Forms from ${app.content.location}. The form keeps only a reference to the automation; secrets never go into form content.`),
    h('div', { class: 'fa-grid' }, forms.map((form) => h(
      'article',
      { class: 'fa-card', dataset: { form: form.path } },
      h(
        'header',
        { class: 'fa-card-head' },
        h('h3', {}, form.title),
        form.kind === 'sheet' ? badge('Sheet', 'neutral', 'A DA sheet form: Activate sets its submit-action-workflow tab') : null,
        form.resumeOnly ? badge('Review form', 'neutral', 'Opened from review links only') : null,
      ),
      h('p', {}, h('code', {}, form.path)),
      definitionList([
        ['Fields', form.fields.map((f) => f.label).join(', ')],
        ['Submits to', form.actionName === 'workflow' ? `workflow${form.automationId ? ` (${form.automationId})` : ''}` : form.actionName || 'default'],
      ]),
      h('div', { class: 'fa-actions' }, button('Select', () => {
        Object.assign(state, {
          form,
          reviewFormUrl: state.reviewFormUrl || forms.find((f) => f.resumeOnly)?.pageUrl || '',
        });
        go('describe');
      }, { kind: form.resumeOnly ? 'secondary' : 'primary' })),
    ))),
  ];
}

/** Generates the workflow from state.prompt (the state isn't changed: see applyGeneration). */
function generateWorkflow(app, state, { signal, onPhase } = {}) {
  const { form } = state;
  return app.api.stream('automations/generate', {
    prompt: state.prompt,
    form: { path: form.path, title: form.title, fields: form.fields },
    reviewFormUrl: state.reviewFormUrl || undefined,
    generator: state.generator,
  }, { signal, onPhase });
}

/** Makes a generated workflow the current one; a saved draft keeps its id (updated on save). */
function applyGeneration(state, result) {
  const draftId = state.automation?.id || state.draftId || null;
  Object.assign(state, {
    generation: result,
    definition: result.definition,
    baseline: result.definition,
    name: result.definition.name,
    automation: null,
    draftId,
    test: null,
    history: [],
    refinementIds: [],
    refinements: [],
    selected: null,
  });
}

function describe(app, state, go) {
  const { llm } = app.session;
  const prompt = h('textarea', { rows: 6, placeholder: DEMO_PROMPT, class: 'fa-prompt-input' });
  prompt.value = state.prompt || '';
  const generator = h(
    'select',
    { value: state.generator || 'auto' },
    h('option', { value: 'auto' }, llm.configured ? `Automatic: AI (${llm.model}), rule-based template as fallback` : 'Automatic: rule-based template (no LLM configured)'),
    h('option', { value: 'template' }, 'Rule-based template (no AI)'),
    h('option', { value: 'llm', disabled: !llm.configured }, llm.configured ? `AI only (${llm.model})` : 'AI (not configured)'),
  );
  const reviewUrl = h('input', { type: 'url', value: state.reviewFormUrl || '' });
  const generate = button('Generate workflow', null, { kind: 'primary' });
  const slot = h('div', { class: 'fa-progress-slot' });
  const run = async () => {
    if (!prompt.value.trim()) {
      app.toast('Describe what should happen', 'negative');
      return;
    }
    Object.assign(state, {
      prompt: prompt.value, generator: generator.value, reviewFormUrl: reviewUrl.value,
    });
    generate.disabled = true;
    const done = await generateWithProgress(app, state, slot, run);
    generate.disabled = false;
    if (done) go('review');
  };
  generate.addEventListener('click', run);
  return [
    h('p', { class: 'fa-lead' }, `What should happen when "${state.form.title}" is submitted?`),
    field('Describe the workflow in plain language', prompt),
    h('div', { class: 'fa-actions' }, button('Use the demo description', () => { prompt.value = DEMO_PROMPT; })),
    field('Generator', generator, llm.configured
      ? `AI generation uses ${llm.label}. If the call fails, the rule-based template is used and the result says so.`
      : 'No LLM provider is configured, so the rule-based template reads your description with keyword rules and reports which sentences it understood. Nothing is labeled as AI.'),
    field('Review form page', reviewUrl, 'Where reviewers decide. The workflow sends them a prefilled link to this page.'),
    h('div', { class: 'fa-actions' }, button('Back', () => go('form')), generate),
    slot,
  ];
}

function sentenceReport(generation) {
  if (!generation?.sentences?.length) return null;
  return h('ul', { class: 'fa-sentences' }, generation.sentences.map((s) => {
    const handled = s.matched.length > 0;
    return h(
      'li',
      { class: handled ? 'handled' : 'unhandled' },
      h('q', {}, s.text),
      h(
        'div',
        { class: 'fa-badges' },
        s.matched.map((m) => badge(m, 'positive')),
        s.unsupported.map((m) => badge(m, 'notice')),
        !handled && !s.unsupported.length ? badge('Not understood', 'negative') : null,
      ),
    );
  }));
}

const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** The MCP connections that look like they're for a named service. */
function connectionsFor(name, connections) {
  const key = squash(name);
  return connections.filter((c) => ['mcp', 'rest'].includes(c.type) && [squash(c.name), squash(c.id)]
    .some((n) => n && (n.includes(key) || (key.length > 4 && key.includes(n)))));
}

/**
 * "Connect with MCP", "Add custom REST connector" and "Import from cURL" links, prefilled with the
 * service name.
 * onClick runs before navigating (the wizard remembers which placeholder to connect).
 */
export function connectLinks(name, suggestions = [], { bind, onClick } = {}) {
  const link = (kind, label) => {
    const suggestion = suggestions.find((sg) => (sg.type || 'mcp') === kind
      && (squash(sg.name).includes(squash(name)) || squash(sg.id).includes(squash(name))));
    const query = new URLSearchParams({
      add: suggestion?.id || '', kind, name, from: 'new', ...(bind && { bind }),
    });
    return h('a', {
      href: `#connections?${query}`, class: 'fa-link', dataset: { addConnection: name, kind }, onClick,
    }, label);
  };
  return h(
    'span',
    { class: 'fa-connect-links' },
    link('mcp', 'Connect with MCP'),
    h('span', { class: 'fa-muted' }, ' or '),
    link('rest', 'Add custom REST connector'),
    h('span', { class: 'fa-muted' }, ' or '),
    link('curl', 'Import from cURL'),
  );
}

/** Services the description names, with links to connect the missing ones. */
function servicesCard(app, state, connections, regenerate, { connectFor, bindButton }) {
  const services = state.generation?.services || [];
  if (!services.length) return null;
  const used = new Set(JSON.stringify(state.definition).match(/"connection":\s*"[^"]+"/g)
    ?.map((m) => m.split('"')[3]) || []);
  const suggestions = app.session.suggestions?.connections || [];
  const rows = services.map((service) => {
    const matches = connectionsFor(service.name, connections);
    const usable = matches.filter((c) => c.connected);
    const inUse = usable.some((c) => used.has(c.id));
    const legacy = !usable.length && service.connected;
    if (inUse || legacy) {
      return h('li', { class: 'ok', dataset: { service: service.name } }, '✓ ', h('strong', {}, service.name), legacy ? ' connected' : ` used through ${usable.filter((c) => used.has(c.id)).map((c) => c.name).join(', ')}`);
    }
    const waiting = placeholderSteps(state.definition)
      .filter((s) => squash(s.needsConnection.service) === squash(service.name));
    if (usable.length) {
      return h(
        'li',
        { class: 'warning', dataset: { service: service.name } },
        '! ',
        h('strong', {}, service.name),
        ` is connected now (${usable.map((c) => c.name).join(', ')}) but the workflow doesn't use it yet. `,
        waiting.length ? waiting.map((s) => bindButton(s, usable[0])) : null,
        waiting.length ? h('span', { class: 'fa-muted' }, ' or ') : null,
        regenerate,
      );
    }
    return h(
      'li',
      { class: 'missing', dataset: { service: service.name } },
      '✗ ',
      h('strong', {}, service.name),
      waiting.length ? ` isn't connected: “${waiting[0].name || waiting[0].id}” is a placeholder → ` : ' isn\'t connected → ',
      waiting.length ? connectFor(waiting[0]) : connectLinks(service.name, suggestions),
      h('span', { class: 'fa-muted' }, ', then generate again.'),
    );
  });
  return h(
    'div',
    { class: 'fa-card fa-services', dataset: { panel: 'services' } },
    h('h3', {}, 'Services in your description'),
    h('ul', { class: 'fa-requirements' }, rows),
  );
}

async function review(app, state, go) {
  const { connections } = await app.api.get('connections');
  const suggestions = app.session.suggestions?.connections || [];
  // eslint-disable-next-line prefer-const
  let editor;
  /** Connects a placeholder to a connection in place (the gateway picks tools or the action). */
  const bind = async (stepId, connection) => {
    const result = await app.api.post('automations/bind', {
      definition: state.definition,
      stepId,
      connectionId: connection.id,
      form: { path: state.form.path, title: state.form.title, fields: state.form.fields },
    });
    editor.apply(() => result.definition, { structural: true, select: result.stepId });
    app.toast(`${result.summary}. Check its inputs.`);
  };
  const bindButton = (step, connection) => {
    const b = button(`Connect “${step.name || step.id}” to ${connection.name}`, null, { kind: 'primary' });
    b.dataset.bind = step.id;
    b.addEventListener('click', busy(b, () => bind(step.id, connection), app));
    return b;
  };
  const connectFor = (step) => connectLinks(step.needsConnection.service, suggestions, {
    bind: step.id,
    onClick: () => {
      state.pendingBind = { stepId: step.id, service: step.needsConnection.service };
    },
  });
  /** On a placeholder node and in its panel: use a matching connection, or add one. */
  const renderConnect = (step) => {
    const usable = connectionsForService(step.needsConnection.service, connections);
    return h(
      'div',
      { class: 'fa-connect-choices' },
      usable.length ? bindButton(step, usable[0]) : connectFor(step),
    );
  };
  const { generation, form } = state;
  if (!state.baseline) state.baseline = JSON.parse(JSON.stringify(state.definition));
  const generatedBy = state.automation?.generatedBy || generation?.generatedBy;
  const name = h('input', { value: state.name || state.definition.name });
  const save = button(state.automation ? 'Save and continue' : 'Save draft and continue', null, { kind: 'primary' });
  const banner = h('div', {
    class: `fa-banner fa-banner-${generatedBy?.type === 'llm' ? 'ai' : 'rules'}`,
    dataset: { generatedBy: generatedBy?.type },
  });
  const renderBanner = () => {
    const generated = JSON.stringify(generation?.definition || state.baseline);
    const edited = Boolean(state.automation?.edited)
      || JSON.stringify(state.definition) !== generated;
    const refinedBy = [...state.automation?.refinements || [], ...state.refinements || []]
      .map((r) => r.refinedBy).filter(Boolean);
    const distinct = [...new Map(refinedBy.map((r) => [r.label, r])).values()];
    setContent(
      banner,
      generatorBadge(generatedBy, edited),
      distinct.map((r) => [' ', refinedBadge(r)]),
      h('span', {}, ` ${generatedBy?.label || ''}`),
      generatedBy?.fallbackReason ? h('p', {}, `The LLM was tried first: ${generatedBy.fallbackReason}`) : null,
    );
  };
  const mapping = h('table', { class: 'fa-table', dataset: { table: 'mapping' } });
  let mappedInputs = null;
  // follows the definition, which undo, reset and refine can change too
  const renderMapping = () => {
    const key = JSON.stringify(state.definition.inputs || {});
    if (key === mappedInputs) return;
    mappedInputs = key;
    setContent(mapping, h('thead', {}, h('tr', {}, ['Workflow input', 'Form field'].map((c) => h('th', {}, c)))), h('tbody', {}, Object.entries(state.definition.inputs || {}).map(([input, spec]) => {
      const select = h(
        'select',
        { value: spec.field || '', dataset: { input } },
        h('option', { value: '' }, 'Not mapped'),
        form.fields.map((f) => h('option', { value: f.name }, `${f.label} (${f.name})`)),
      );
      // eslint-disable-next-line no-use-before-define
      select.addEventListener('change', () => editor.apply((def) => {
        if (!def.inputs?.[input]) return null;
        const next = JSON.parse(JSON.stringify(def));
        next.inputs[input].field = select.value || null;
        return next;
      }));
      return h('tr', {}, h('td', {}, spec.label || input, spec.required ? [' ', badge('required', 'neutral')] : null), h('td', {}, select));
    })));
  };
  editor = createWorkflowEditor({
    app,
    state,
    connections,
    renderConnect,
    form,
    onChange: ({ valid, pending }) => {
      save.disabled = !valid || pending;
      save.title = valid ? '' : 'Fix the problems in the workflow first';
      renderBanner();
      renderMapping();
    },
  });
  renderMapping();
  save.addEventListener('click', busy(save, async () => {
    if (!await editor.flush()) throw new Error('Fix the problems in the workflow first');
    state.name = name.value;
    const { definition } = state;
    let saved;
    if (state.automation) {
      saved = await app.api.patch(`automations/${state.automation.id}`, { name: state.name, definition, refinementIds: state.refinementIds });
    } else if (state.draftId) {
      // generated again after the draft was saved: update that draft
      saved = await app.api.patch(`automations/${state.draftId}`, {
        name: state.name,
        definition,
        refinementIds: state.refinementIds,
        generationId: generation?.generationId,
      });
    }
    state.automation = saved || await app.api.post('automations', {
      name: state.name,
      form: { path: form.path, title: form.title, fields: form.fields },
      prompt: state.prompt,
      definition,
      generationId: generation?.generationId,
      refinementIds: state.refinementIds,
    });
    Object.assign(state, {
      definition: state.automation.definition,
      baseline: state.automation.definition,
      refinementIds: [],
      refinements: [],
      history: [],
    });
    go('check');
  }, app));
  renderBanner();
  const report = state.automation?.generation || generation;
  const shown = new Set((report?.sentences || []).flatMap((s) => s.unsupported));
  const notes = (report?.notes || []).filter((n) => !shown.has(n));
  const regenerate = button('Generate again', null, { kind: 'primary' });
  const progressSlot = h('div', { class: 'fa-progress-slot' });
  const runAgain = async (confirmed = false) => {
    const edited = JSON.stringify(state.definition) !== JSON.stringify(state.baseline);
    // eslint-disable-next-line no-alert
    if (!confirmed && edited && !window.confirm('Generating again replaces your edits to this workflow. Continue?')) return;
    regenerate.disabled = true;
    save.disabled = true;
    const done = await generateWithProgress(app, state, progressSlot, () => runAgain(true));
    regenerate.disabled = false;
    save.disabled = !editor.valid;
    if (done) go('review');
  };
  regenerate.addEventListener('click', () => runAgain());
  // back from Connections after adding the connection a placeholder needed: connect it in place
  const pending = state.pendingBind;
  if (pending && locate(state.definition, pending.stepId)?.step?.needsConnection) {
    const [match] = connectionsForService(pending.service, connections);
    if (match) {
      state.pendingBind = null;
      try {
        await bind(pending.stepId, match);
      } catch (e) {
        app.toast(e.message, 'negative');
      }
    }
  }
  return [
    banner,
    progressSlot,
    servicesCard(app, state, connections, regenerate, { connectFor, bindButton }),
    sentenceReport(report),
    notes.length ? h('ul', { class: 'fa-notes' }, notes.map((n) => h('li', {}, n))) : null,
    h('h3', {}, 'Workflow'),
    editor.el,
    h('h3', {}, 'Field mapping'),
    h('p', { class: 'fa-muted' }, 'Mapped automatically by field name, label and type. Change anything that\'s wrong.'),
    mapping,
    field('Automation name', name),
    h('div', { class: 'fa-actions' }, button('Back', () => go('describe')), save),
  ];
}

function check(app, state, go) {
  const { automation } = state;
  const recheck = button('Re-check', null);
  recheck.addEventListener('click', busy(recheck, async () => {
    // saving again picks up connections and tools added since the workflow was generated
    state.automation = await app.api.patch(`automations/${automation.id}`, { definition: automation.definition });
    state.definition = state.automation.definition;
    go('check');
  }, app));
  const linkFor = (r) => {
    if (r.ok) return null;
    if (r.kind === 'connection' || r.kind === 'tool') return h('a', { href: '#connections' }, r.kind === 'tool' ? 'Check its tools' : 'Connect it');
    // the LLM is in the header's platform chip
    if (r.kind === 'llm') {
      return h('button', {
        type: 'button', class: 'fa-button fa-button-link', onClick: () => document.querySelector('[data-panel="platform"]')?.click(),
      }, 'LLM settings');
    }
    if (r.kind === 'placeholder') {
      return h('a', {
        href: '',
        onClick: (e) => {
          e.preventDefault();
          state.selected = r.stepId;
          go('review');
        },
      }, 'Connect it');
    }
    return h('a', { href: '', onClick: (e) => { e.preventDefault(); go('review'); } }, 'Map it');
  };
  const KIND_LABELS = {
    field: 'Field', connection: 'Connection', tool: 'Tool', llm: 'LLM', placeholder: 'Not connected',
  };
  const mark = (r) => {
    if (r.ok) return { cls: 'ok', text: '✓ ' };
    return r.blocking === false ? { cls: 'missing warning', text: '! ' } : { cls: 'missing', text: '✗ ' };
  };
  return [
    h('p', { class: 'fa-lead' }, 'Everything the workflow needs: form fields, MCP connections and their tools, and an LLM for agent steps.'),
    h('ul', { class: 'fa-requirements', dataset: { list: 'requirements' } }, automation.requirements.map((r) => h(
      'li',
      { class: mark(r).cls, dataset: { kind: r.kind } },
      mark(r).text,
      h('strong', {}, `${KIND_LABELS[r.kind] || r.kind}: ${r.name}`),
      ` ${r.message} `,
      linkFor(r),
    ))),
    automation.ready ? null : h('p', { class: 'fa-notice' }, `Fix the items above, then re-check. Your draft is saved; continue later from Automations → ${automation.name}.`),
    h('div', { class: 'fa-actions' }, button('Back', () => go('review')), recheck, button('Continue to test', () => go('test'), { kind: 'primary', disabled: !automation.ready })),
  ];
}

async function samplePhotos() {
  const files = await Promise.all(SAMPLE_PHOTOS.map(async (name) => {
    const response = await fetch(`${window.location.origin}/hackathon/demo/photos/${name}`);
    return response.ok ? new File([await response.blob()], name, { type: 'image/svg+xml' }) : null;
  }));
  return files.filter(Boolean);
}

function test(app, state, go) {
  const { automation } = state;
  const inputs = automation.definition.inputs || {};
  const photosField = inputs.photos?.field;
  const sample = Object.fromEntries(Object.entries(inputs)
    .filter(([name, spec]) => spec.field && SAMPLE_VALUES[name])
    .map(([name, spec]) => [spec.field, typeof SAMPLE_VALUES[name] === 'function' ? SAMPLE_VALUES[name]() : SAMPLE_VALUES[name]]));
  const data = h('textarea', { rows: 9, class: 'fa-code', spellcheck: 'false' });
  data.value = state.sample || JSON.stringify(sample, null, 2);
  const photos = h('input', { type: 'checkbox', checked: Boolean(photosField) });
  const result = h('div', { class: 'fa-test-run' });
  const progressSlot = h('div', { class: 'fa-progress-slot' });
  let view = null;
  // the run being shown: an earlier run's polls stop once another test starts
  let current = null;
  // the panel follows the run: the step running now, finished steps, where it stopped
  const follow = (token, run) => {
    const { panel } = token;
    const { engineRun } = run;
    if (!panel || !engineRun) return;
    const overlay = runOverlay(run.definition || automation.definition, engineRun);
    panel.setFraction(runFraction(overlay));
    const states = Object.entries(overlay.states);
    const nameOf = (id) => locate(run.definition || automation.definition, id)?.step?.name || id;
    const count = (...kinds) => states.filter(([, x]) => kinds.includes(x.state)).length;
    const finished = `${count('done', 'failed', 'escalated', 'warning')} of ${states.length} steps ran, ${count('skipped')} skipped`;
    const running = states.find(([, x]) => x.state === 'running');
    if (engineRun.status === 'running') {
      panel.phase({ id: 'steps', label: running ? `Running "${nameOf(running[0])}"` : 'Running the steps', detail: finished });
      return;
    }
    panel.phase({ id: 'steps', label: 'Ran the steps', detail: finished });
    token.panel = null;
    if (engineRun.status === 'failed') {
      panel.fail(engineRun.error || 'The test run failed. The diagram below shows where.');
      return;
    }
    panel.phase({
      id: 'end',
      label: engineRun.status === 'waiting' ? `Waiting at "${engineRun.waitingFor?.name || 'a review'}"` : 'Completed',
      detail: engineRun.status === 'waiting' ? 'A person decides here, so the test stops' : null,
    });
    panel.succeed();
  };
  const showRun = async (token) => {
    if (token !== current) return;
    const run = await app.api.get(`runs/${token.submissionId}`);
    if (token !== current) return;
    if (!view) {
      view = createRunView(app);
      result.replaceChildren(view.el);
    }
    view.update(run);
    follow(token, run);
    if (!run.engineRun || run.engineRun.status === 'running') app.later(() => showRun(token), 1000);
  };
  const next = button(state.test ? 'Continue to activate' : 'Skip to activate', () => go('activate'), { kind: state.test ? 'primary' : 'secondary' });
  const run = button('Run test', null, { kind: 'primary' });
  run.addEventListener('click', busy(run, async () => {
    let values;
    try {
      values = JSON.parse(data.value);
    } catch (e) {
      throw new Error('The sample must be valid JSON');
    }
    state.sample = data.value;
    const files = photos.checked && photosField ? await samplePhotos() : [];
    const body = new FormData();
    body.append('data', JSON.stringify({
      ...values,
      ...(files.length && {
        [photosField]: files.map((f) => ({
          name: f.name, size: f.size, mediaType: f.type, data: '[object File]',
        })),
      }),
    }));
    body.append('submitMetadata', JSON.stringify({ lang: 'en' }));
    files.forEach((f) => body.append(`/${photosField}/${f.name}`, f, f.name));
    view = null;
    result.replaceChildren();
    const agents = JSON.stringify(automation.definition).includes('"type":"agent"');
    current?.panel?.stop();
    const token = {};
    current = token;
    token.panel = createProgress({
      title: 'Running the test',
      kind: 'test',
      phrases: TEST_PHRASES,
      expectedMs: agents && app.session.llm.configured ? 25000 : 4000,
      cancelLabel: 'Stop watching',
      cancelNote: 'Stop watching hides this panel; the test run itself keeps going in the engine (see Runs).',
      onCancel: () => {
        token.panel?.cancelled('Stopped watching. The test run keeps going in the engine; Runs shows it.');
        token.panel = null;
      },
    }).start();
    progressSlot.replaceChildren(token.panel.el);
    token.panel.phase({ id: 'upload', label: `Sending the sample${files.length ? ` and ${files.length} photos` : ''} to the gateway` });
    let outcome;
    try {
      outcome = await app.api.postForm(`automations/${automation.id}/test`, body);
    } catch (e) {
      token.panel?.fail(e.message, { onRetry: () => run.click() });
      token.panel = null;
      return;
    }
    if (token !== current) return;
    state.test = outcome;
    next.textContent = 'Continue to activate';
    next.className = 'fa-button fa-button-primary';
    token.panel?.phase({ id: 'started', label: 'The engine started the run', detail: outcome.submissionId });
    token.submissionId = outcome.submissionId;
    await showRun(token);
  }, app));
  return [
    h('p', { class: 'fa-lead' }, 'Runs the workflow once in the engine with sample data, before it goes live. Agent steps really run on the LLM and call MCP tools; the tool calls are marked as a test, and the mock apps show them as [TEST].'),
    field('Sample submission', data),
    photosField ? h('label', { class: 'fa-check' }, photos, ' Attach the sample damage photos') : null,
    h('div', { class: 'fa-actions' }, button('Back', () => go('check')), run, next),
    progressSlot,
    result,
  ];
}

function activate(app, state) {
  const { automation, form } = state;
  const done = h('div', {});
  const go = button('Activate', null, { kind: 'primary' });
  go.addEventListener('click', busy(go, async () => {
    state.automation = await app.api.post(`automations/${automation.id}/activate`);
    let bound;
    try {
      bound = await app.content.bindAutomation(form.path, automation.id);
    } catch (e) {
      done.replaceChildren(h('p', { class: 'fa-error' }, `The automation is active, but the form couldn't be updated: ${e.message}`));
      return;
    }
    app.toast('Form now submits to workflow');
    go.replaceWith(badge('Active', 'positive'));
    done.replaceChildren(h(
      'div',
      { class: 'fa-banner fa-banner-success', dataset: { state: 'activated' } },
      h('strong', {}, `"${form.title}" now submits to this workflow. `),
      bound.note,
      h(
        'div',
        { class: 'fa-actions' },
        form.pageUrl ? h('a', {
          class: 'fa-button fa-button-secondary', href: form.pageUrl, target: '_blank', rel: 'noopener',
        }, 'Open the form') : null,
        h('a', { class: 'fa-button fa-button-secondary', href: `#runs?automation=${automation.id}` }, 'Watch runs'),
        h('a', { class: 'fa-button fa-button-secondary', href: `#automations/${automation.id}` }, 'View automation'),
      ),
    ));
  }, app));
  return [
    h('p', { class: 'fa-lead' }, 'Activating deploys the workflow to the engine, turns it on and points the form at it.'),
    definitionList([
      ['Automation', automation.name],
      ['Form', `${form.title} (${form.path})`],
      ['Generated by', [generatorBadge(automation.generatedBy, automation.edited), ' ', automation.generatedBy?.label]],
      ['Engine', app.session.engine.label],
      ['Tested', state.test ? `yes (${state.test.submissionId})` : 'no'],
    ]),
    h('div', { class: 'fa-actions' }, go),
    done,
  ];
}

const RENDERERS = {
  form: chooseForm, describe, review, check, test, activate,
};

export default async function renderWizard(app, root, automationId) {
  if (!app.wizard || app.wizard.key !== (automationId || 'new')) {
    app.wizard = { key: automationId || 'new', step: 'form' };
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
        step: (Object.hasOwn(RENDERERS, requested) && requested !== 'form' && requested) || (automation.ready ? 'test' : 'check'),
      });
    }
  }
  const state = app.wizard;
  const body = h('div', { class: 'fa-wizard-body' });
  const go = async (step) => {
    state.step = step;
    window.scrollTo(0, 0);
    body.replaceChildren(h('p', { class: 'fa-muted' }, 'Loading…'));
    try {
      setContent(body, await RENDERERS[step](app, state, go));
    } catch (e) {
      body.replaceChildren(h('p', { class: 'fa-error' }, e.message));
    }
    root.querySelector('.fa-progress')?.replaceWith(progress(step));
  };
  root.replaceChildren(h(
    'section',
    { class: 'fa-wizard', dataset: { wizard: state.key } },
    h('p', {}, h('a', { href: '#automations' }, '← Automations')),
    h('h2', {}, state.automation ? `Set up: ${state.automation.name}` : 'New automation'),
    progress(state.step),
    state.form ? h('p', { class: 'fa-muted' }, `Form: ${state.form.title} (${state.form.path})`) : null,
    body,
  ));
  if (!state.form && state.step !== 'form') state.step = 'form';
  await go(state.step);
  if (!body.childElementCount) body.append(empty('Nothing to show.'));
}
