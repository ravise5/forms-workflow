// Progress panel for slow operations (Generate, Refine, Test): a bar that eases toward
// completion over the expected time and completes on the answer, the phases that are actually
// happening (reported by the gateway, or by the app for its own work), rotating tips, the
// elapsed time, an optional skeleton diagram, Cancel, and Retry on error. Fast answers (the
// rule-based generator) finish before the panel would appear, so nothing flashes.
import { badge, button, h } from '../dom.js';

const CAP = 0.95;

/**
 * How full the bar is after `elapsedMs` when the operation usually takes `expectedMs`: fast at
 * first, about 80% at the expected time, never full until the answer arrives.
 */
export function easedProgress(elapsedMs, expectedMs) {
  if (!(expectedMs > 0) || elapsedMs <= 0) return 0;
  return CAP * (1 - Math.exp((-1.7 * elapsedMs) / expectedMs));
}

/** A test run's progress from the diagram overlay: finished steps out of all steps. */
export function runFraction(overlay) {
  const states = Object.values(overlay?.states || {});
  if (!states.length) return 0;
  const finished = states.filter((s) => !['pending', 'running', 'waiting'].includes(s.state));
  return finished.length / states.length;
}

export function formatElapsed(ms) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function skeleton() {
  const node = (extra = '') => h('div', { class: `fa-skel-node${extra}` });
  const edge = () => h('div', { class: 'fa-skel-edge' });
  return h(
    'div',
    { class: 'fa-skeleton', 'aria-hidden': 'true' },
    node(),
    edge(),
    node(),
    edge(),
    node(' fa-skel-decision'),
    h(
      'div',
      { class: 'fa-skel-branches' },
      h('div', { class: 'fa-skel-branch' }, edge(), node(), edge(), node()),
      h('div', { class: 'fa-skel-branch' }, edge(), node(' fa-skel-wide')),
    ),
  );
}

/**
 * @param {Object} options
 * @param {string} options.title - e.g. "Generating your workflow"
 * @param {string} [options.kind] - data-progress value, for tests and styling
 * @param {string[]} [options.phrases] - rotating tips; true statements, not progress claims
 * @param {number} [options.expectedMs] - until a phase says otherwise
 * @param {boolean} [options.skeleton] - show a placeholder diagram
 * @param {string} [options.cancelLabel]
 * @param {string} [options.cancelNote] - e.g. what cancelling doesn't stop
 * @param {Function} [options.onCancel]
 * @param {number} [options.showAfterMs] - answers faster than this never show the panel
 * @param {Function} [options.onDetached] - called when the panel leaves the page while running
 */
export function createProgress({
  title, kind = 'work', phrases = [], expectedMs = 3000, skeleton: withSkeleton = false,
  cancelLabel = 'Cancel', cancelNote = null, onCancel = null, showAfterMs = 400, onDetached = null,
}) {
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const fill = h('div', { class: 'fa-progress-fill' });
  const track = h('div', {
    class: 'fa-progress-track', role: 'progressbar', 'aria-label': title, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0',
  }, fill);
  const elapsed = h('span', { class: 'fa-progress-elapsed', title: 'Elapsed time' }, '0:00');
  const expectation = h('span', { class: 'fa-progress-expected' });
  const list = h('ol', { class: 'fa-phase-list', 'aria-live': 'polite' });
  const phrase = h('p', { class: 'fa-progress-phrase', 'aria-hidden': 'true' });
  const message = h('div', { class: 'fa-progress-message' });
  const cancel = onCancel ? button(cancelLabel, () => onCancel(), { kind: 'quiet' }) : null;
  const skel = withSkeleton ? skeleton() : null;
  const el = h(
    'section',
    {
      class: 'fa-progress-panel', role: 'region', 'aria-label': title, dataset: { progress: kind, state: 'running' }, hidden: true,
    },
    h(
      'header',
      { class: 'fa-progress-head' },
      h('span', { class: 'fa-spinner', 'aria-hidden': 'true' }),
      h('strong', {}, title),
      h('span', { class: 'fa-progress-time' }, elapsed, expectation),
      cancel,
    ),
    track,
    list,
    phrases.length ? phrase : null,
    cancelNote ? h('p', { class: 'fa-help fa-progress-note' }, cancelNote) : null,
    message,
    skel,
  );

  const started = Date.now();
  let shown = false;
  let finished = false;
  let floor = 0;
  // the easing restarts from the current value when the expected time changes
  let base = { at: started, from: 0, expected: expectedMs };
  let phraseIndex = 0;
  const timers = [];

  const value = () => {
    const now = Date.now();
    const share = easedProgress(now - base.at, base.expected) / CAP;
    const eased = base.from + (CAP - base.from) * share;
    return Math.max(floor, Math.min(CAP, eased));
  };
  const setBar = (fraction) => {
    const percent = Math.round(fraction * 100);
    fill.style.width = `${percent}%`;
    track.setAttribute('aria-valuenow', String(percent));
  };
  const stop = () => {
    timers.forEach((t) => clearInterval(t));
    timers.length = 0;
  };
  const show = () => {
    if (shown) return;
    shown = true;
    el.hidden = false;
  };
  let attached = false;
  const tick = () => {
    if (el.isConnected) attached = true;
    else if (attached) {
      // the user moved on: stop, and let the owner cancel the work
      stop();
      if (!finished) onDetached?.();
      return;
    }
    if (finished) return;
    setBar(value());
    elapsed.textContent = formatElapsed(Date.now() - started);
  };
  const rotate = () => {
    if (!phrases.length || finished) return;
    phrase.classList.remove('fa-phrase-in');
    // restart the fade (no animation with reduced motion: the CSS turns it off)
    phrase.getBoundingClientRect?.();
    phrase.textContent = phrases[phraseIndex % phrases.length];
    phrase.classList.add('fa-phrase-in');
    phraseIndex += 1;
  };
  const setExpected = (ms) => {
    if (!(ms > 0)) return;
    base = { at: Date.now(), from: value(), expected: ms };
    expectation.textContent = ` · usually about ${Math.max(1, Math.round(ms / 1000))} s`;
  };

  const current = () => list.querySelector('li.current');
  const finishCurrent = (state = 'done') => {
    const li = current();
    if (li) li.className = li.classList.contains('notice') ? 'notice' : state;
  };

  return {
    el,
    reduced,
    start() {
      rotate();
      timers.push(setInterval(tick, reduced ? 1000 : 200));
      if (phrases.length > 1) timers.push(setInterval(rotate, 4500));
      setTimeout(() => {
        if (!finished) show();
      }, showAfterMs);
      return this;
    },
    /** A phase that started, or an update to one (same id): {id, label, detail?, ai?, tone?,
     *  expectedMs?}. */
    phase(p) {
      if (finished) return;
      const existing = list.querySelector(`li[data-phase="${CSS.escape(p.id)}"]`);
      const content = [
        h('span', { class: 'fa-phase-mark', 'aria-hidden': 'true' }),
        h('span', { class: 'fa-phase-label' }, p.label),
        p.ai ? [' ', badge('AI', 'ai', 'Done by the LLM')] : null,
        p.detail ? h('span', { class: 'fa-phase-detail' }, p.detail) : null,
      ];
      if (existing) {
        existing.replaceChildren(...content.flat().filter(Boolean));
      } else {
        finishCurrent();
        list.append(h('li', { class: `current${p.tone === 'notice' ? ' notice' : ''}`, dataset: { phase: p.id } }, content));
      }
      if (p.expectedMs) setExpected(p.expectedMs);
      tick();
    },
    /** Known progress (0..1), e.g. a test run's finished steps; the bar never goes back. */
    setFraction(fraction) {
      floor = Math.max(floor, Math.min(CAP, fraction));
      tick();
    },
    setExpected,
    /** Done: fills the bar. Resolves after a moment if the panel is visible, at once otherwise. */
    async succeed({ linger = 250 } = {}) {
      if (finished) return;
      finished = true;
      stop();
      finishCurrent();
      setBar(1);
      el.dataset.state = 'done';
      cancel?.remove();
      phrase.remove();
      el.querySelector('.fa-progress-note')?.remove();
      if (shown && linger && !reduced) {
        await new Promise((resolve) => { setTimeout(resolve, linger); });
      }
    },
    fail(text, { onRetry, onDismiss } = {}) {
      finished = true;
      stop();
      finishCurrent('failed');
      el.dataset.state = 'failed';
      cancel?.remove();
      skel?.remove();
      phrase.remove();
      show();
      message.replaceChildren(
        h('p', { class: 'fa-error', role: 'alert' }, text),
        h(
          'div',
          { class: 'fa-actions' },
          onRetry ? button('Retry', onRetry, { kind: 'primary' }) : null,
          button('Dismiss', () => (onDismiss ? onDismiss() : el.remove())),
        ),
      );
    },
    cancelled(text = 'Cancelled.') {
      finished = true;
      stop();
      finishCurrent('cancelled');
      el.dataset.state = 'cancelled';
      cancel?.remove();
      skel?.remove();
      phrase.remove();
      message.replaceChildren(h('p', { class: 'fa-muted', role: 'status' }, text), button('Dismiss', () => el.remove()));
    },
    stop,
  };
}

/**
 * Runs `work({signal, phase, progress})` with a progress panel in `slot`. options: those of
 * createProgress, plus retry and onDismiss (a failure's buttons), cancelledText and linger.
 * @returns {Promise<{ok: boolean, result?, cancelled?: boolean, error?}>}
 */
export async function runWithProgress(slot, options, work) {
  const controller = new AbortController();
  const progress = createProgress({
    ...options, onCancel: () => controller.abort(), onDetached: () => controller.abort(),
  });
  slot.replaceChildren(progress.el);
  progress.start();
  try {
    const result = await work({
      signal: controller.signal, phase: (p) => progress.phase(p), progress,
    });
    await progress.succeed({ linger: options.linger });
    return { ok: true, result, progress };
  } catch (e) {
    if (controller.signal.aborted) {
      progress.cancelled(options.cancelledText);
      return { ok: false, cancelled: true };
    }
    progress.fail(e.message, { onRetry: options.retry, onDismiss: options.onDismiss });
    return { ok: false, error: e };
  }
}

export const nextFrame = () => new Promise((resolve) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
  else resolve();
});
