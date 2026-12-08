/*
 * Step-level diff of two forms-workflow/v1 definitions, for showing what a refinement changed.
 * Steps are matched by id. Each change says what happened to a step: added, removed, moved
 * (to another branch or position) and/or changed (with the settings that differ).
 */
import { childLists } from './definition.js';

const MAX_VALUE = 200;

function index(definition) {
  const steps = new Map();
  const visit = (list, parent) => (list || []).forEach((step, position) => {
    if (!step || typeof step !== 'object') return;
    steps.set(step.id, { step, parent, position });
    childLists(step).forEach(([name, children]) => visit(children, `${step.id}.${name}`));
  });
  visit(definition?.steps, 'steps');
  return steps;
}

const BRANCH_KEYS = { decision: ['then', 'else'], human_review: ['on', 'otherwise'] };

/** Leaf values of a step's own settings (child step lists excluded), keyed by path. */
function flatten(value, prefix = '', out = {}) {
  if (Array.isArray(value)) {
    if (!value.length) out[prefix] = [];
    value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  } else if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (!entries.length && prefix) out[prefix] = {};
    entries.forEach(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k, out));
  } else {
    out[prefix] = value;
  }
  return out;
}

function settings(step) {
  const skip = BRANCH_KEYS[step.type] || [];
  return flatten(Object.fromEntries(Object.entries(step).filter(([k]) => !skip.includes(k))));
}

const shorten = (value) => {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE - 1)}…` : text;
};

function compareSettings(before, after) {
  const a = settings(before);
  const b = settings(after);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((path) => JSON.stringify(a[path]) !== JSON.stringify(b[path]))
    .map((path) => ({ path, before: shorten(a[path]), after: shorten(b[path]) }));
}

/** Longest increasing subsequence of positions: the steps that kept their relative order. */
function kept(positions) {
  const best = positions.map(() => 1);
  const previous = positions.map(() => -1);
  positions.forEach((p, i) => {
    for (let j = 0; j < i; j += 1) {
      if (positions[j] < p && best[j] + 1 > best[i]) {
        best[i] = best[j] + 1;
        previous[i] = j;
      }
    }
  });
  const result = new Set();
  let i = best.indexOf(Math.max(0, ...best));
  while (i >= 0) {
    result.add(i);
    i = previous[i];
  }
  return result;
}

/** Ids of steps that changed places among the siblings kept in the same list. */
function reordered(before, after) {
  const moved = new Set();
  const lists = new Map();
  after.forEach(({ parent, position }, id) => {
    const old = before.get(id);
    if (!old || old.parent !== parent) return;
    if (!lists.has(parent)) lists.set(parent, []);
    lists.get(parent).push({ id, now: position, was: old.position });
  });
  lists.forEach((entries) => {
    const ordered = entries.sort((x, y) => x.now - y.now);
    const stay = kept(ordered.map((e) => e.was));
    ordered.forEach((e, i) => {
      if (!stay.has(i)) moved.add(e.id);
    });
  });
  return moved;
}

/**
 * @returns {{steps: Array<{stepId, name, type, kinds: string[], from?, to?, settings?}>,
 *   general: Array<{path, before, after}>}}
 */
export function diffDefinitions(before, after) {
  const a = index(before);
  const b = index(after);
  const reorderedIds = reordered(a, b);
  const steps = [];
  b.forEach(({ step, parent }, id) => {
    const old = a.get(id);
    if (!old) {
      steps.push({
        stepId: id, name: step.name || id, type: step.type, kinds: ['added'], to: parent,
      });
      return;
    }
    const kinds = [];
    const change = { stepId: id, name: step.name || id, type: step.type };
    if (old.parent !== parent) Object.assign(change, { from: old.parent, to: parent });
    if (old.parent !== parent || reorderedIds.has(id)) kinds.push('moved');
    const changed = compareSettings(old.step, step);
    if (changed.length) {
      kinds.push('changed');
      change.settings = changed;
    }
    if (kinds.length) steps.push({ ...change, kinds });
  });
  a.forEach(({ step, parent }, id) => {
    if (!b.has(id)) {
      steps.push({
        stepId: id, name: step.name || id, type: step.type, kinds: ['removed'], from: parent,
      });
    }
  });
  const general = compareSettings(
    { name: before?.name, description: before?.description, inputs: before?.inputs },
    { name: after?.name, description: after?.description, inputs: after?.inputs },
  );
  return { steps, general };
}

/** One line per change, for logs and plain-text summaries. */
export function describeDiff({ steps, general }) {
  return [
    ...steps.map((s) => {
      const what = s.kinds.map((k) => (k === 'moved' && s.to && s.from ? `moved from ${s.from} to ${s.to}` : k)).join(', ');
      const values = (s.settings || []).map((c) => `${c.path}: ${c.before ?? '(none)'} → ${c.after ?? '(none)'}`).join('; ');
      return `${s.name} (${s.stepId}): ${what}${values ? ` (${values})` : ''}`;
    }),
    ...general.map((c) => `${c.path}: ${c.before ?? '(none)'} → ${c.after ?? '(none)'}`),
  ];
}
