// Flow diagram of a forms-workflow/v1 definition: boxes connected by arrows, decision branches
// as labeled paths that merge back. Dependency-free: nodes are positioned HTML elements over an
// SVG layer of orthogonal, rounded edges. Three modes:
//   view - read-only
//   edit - click a step to select it, "+" on an edge inserts a step
//   run  - overlays a run: per-step state, the path taken, live updates (setRun)
import { h } from '../dom.js';
import { continuationAfter, escalationTarget } from './workflow-edit.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const NODE_W = 236;
const NODE_H = 74;
const AGENT_H = 104; // agent steps also show their tools
// agent steps also show their tools; placeholders show how to connect them
const nodeHeight = (step) => (step?.type === 'agent' || step?.needsConnection ? AGENT_H : NODE_H);
const unbound = (step) => Boolean(step?.needsConnection) && ['agent', 'call_action'].includes(step?.type);
const TERMINAL_W = 188;
const TERMINAL_H = 50;
const GAP_Y = 50; // between steps of a sequence
const BUS = 26; // step bottom → branch bus
const DROP = 66; // branch bus → first step of a branch (room for the label and a "+")
const MERGE = 40; // lowest branch end → merge bus
const JUNCTION = 16; // merge bus → junction centre
const JR = 5; // junction radius
const GAP_X = 26;
const EMPTY_W = 120;
const PAD = 28;

export const TYPE_INFO = {
  update_status: { label: 'Status', icon: 'flag' },
  ai_assess: { label: 'Assessment', icon: 'assess' },
  lookup: { label: 'Lookup', icon: 'database' },
  agent: { label: 'Agent', icon: 'agent' },
  call_action: { label: 'REST action', icon: 'api' },
  decision: { label: 'Decision', icon: 'decision' },
  human_review: { label: 'Human review', icon: 'person' },
};

const ICONS = {
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  assess: 'M9 3h6v3H9zM8 4.5H5V21h14V4.5h-3M8.5 13.5l2.5 2.5 4.5-5',
  sparkle: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z',
  database: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  agent: 'M7 9h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM12 5v4M9.5 14h.01M14.5 14h.01M2 13v2M22 13v2',
  api: 'M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16',
  decision: 'M12 2.5l9.5 9.5-9.5 9.5L2.5 12z',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-4 3.6-6 8-6s8 2 8 6',
  send: 'M22 2L11 13M22 2l-7 20-4-9-9-4z',
  record: 'M14 3H6v18h12V7zM14 3v4h4M12 11v6M9 14h6',
  start: 'M13 2L4 14h7l-1 8 9-12h-7z',
  end: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM8 12l3 3 5-6',
};

const STATE_MARKS = {
  done: 'M5 12.5l4.5 4.5L19 7.5',
  failed: 'M6 6l12 12M18 6L6 18',
  waiting: 'M12 6v6l4 2',
  skipped: 'M6 12h12',
  error: 'M12 6v8M12 18h.01',
  escalated: 'M12 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6.5 19c0-3 2.5-4.5 5.5-4.5s5.5 1.5 5.5 4.5',
  warning: 'M12 6v8M12 18h.01',
};

export const STATE_LABELS = {
  escalated: 'Handed to a person',
  warning: 'Failed, continued',
  done: 'Done',
  running: 'Running',
  waiting: 'Waiting for a person',
  failed: 'Failed',
  skipped: 'Skipped',
  pending: 'Not reached',
};

const OPERATORS = {
  eq: '=', neq: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥', in: 'in', notIn: 'not in', exists: 'is set', notExists: 'is not set',
};

let instances = 0;

function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  Object.entries(attrs).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v);
  });
  children.flat().forEach((c) => c && el.append(c));
  return el;
}

export function icon(name, cls = 'fa-icon') {
  return svg('svg', {
    class: cls, viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false',
  }, svg('path', { d: ICONS[name] || STATE_MARKS[name] || '' }));
}

export const humanize = (key) => String(key).replace(/^on\./, '').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

// Shows template expressions compactly:
// "{{ steps.damage.output.estimate | usd }}" → "‹damage estimate›"
export function readable(text) {
  return String(text ?? '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, (m, expr) => {
    const path = expr.split('|')[0].trim().split('.');
    const meaningful = path[0] === 'steps' ? [path[1], path[path.length - 1]] : path.slice(1);
    return `‹${meaningful.join(' ')}›`;
  });
}

const formatValue = (value) => (typeof value === 'number' && Math.abs(value) >= 1000 ? value.toLocaleString('en-US') : JSON.stringify(value));

export function describeCondition(condition) {
  if (!condition || typeof condition !== 'object') return '';
  if (condition.all) return condition.all.map(describeCondition).join(' and ');
  if (condition.any) return `(${condition.any.map(describeCondition).join(' or ')})`;
  if (condition.not) return `not ${describeCondition(condition.not)}`;
  const path = String(condition.path || '').split('.');
  const subject = path[0] === 'steps' ? `${path[1]} ${path[path.length - 1]}` : path.slice(1).join(' ') || path[0];
  const value = condition.value === undefined || ['exists', 'notExists'].includes(condition.op) ? '' : ` ${formatValue(condition.value)}`;
  return `${subject} ${OPERATORS[condition.op] || condition.op}${value}`;
}

/** The branches drawn below a step: [{key, label, steps}]. */
export function branchesOf(step) {
  if (step?.type === 'decision') {
    return [
      { key: 'then', label: step.labels?.then || 'Yes', steps: Array.isArray(step.then) ? step.then : [] },
      { key: 'else', label: step.labels?.else || 'No', steps: Array.isArray(step.else) ? step.else : [] },
    ];
  }
  if (step?.type === 'human_review') {
    const on = step.on && typeof step.on === 'object' ? step.on : {};
    const list = Object.entries(on).map(([key, steps]) => ({ key: `on.${key}`, label: humanize(key), steps: Array.isArray(steps) ? steps : [] }));
    if (Array.isArray(step.otherwise) && step.otherwise.length) list.push({ key: 'otherwise', label: 'Anything else', steps: step.otherwise });
    return list;
  }
  return [];
}

// ai_assess tasks with rule-based logic; the gateway's session says which (session.assess)
export const DEFAULT_RULE_TASKS = ['estimate_vehicle_damage'];

/**
 * What an assessment step will run on. Only says "rules if it fails" when the task has rules.
 * @param {Object} step - {mode, task}
 * @param {Object} llm - session.llm
 * @param {string[]} [ruleTasks] - tasks with rule-based logic
 */
export function assessLabel(step, llm, ruleTasks = DEFAULT_RULE_TASKS) {
  const rules = ruleTasks.includes(step.task);
  const mode = step.mode || 'auto';
  if (mode === 'rules') {
    return rules
      ? { text: 'rules (no AI)', kind: 'rules' }
      : { text: 'no rule-based logic', kind: 'negative', title: `"${step.task}" has no rule-based logic, so this step fails` };
  }
  if (!llm?.configured) {
    if (mode === 'llm') return { text: 'LLM not configured', kind: 'negative' };
    return rules
      ? { text: 'rules (no AI)', kind: 'rules', title: 'No LLM provider is configured, so this step runs on rule-based logic' }
      : { text: 'needs an LLM', kind: 'negative', title: `No LLM provider is configured and "${step.task}" has no rule-based logic` };
  }
  if (mode === 'llm') return { text: `AI only: ${llm.model}`, kind: 'ai', title: 'If the LLM call fails, the step fails' };
  return rules
    ? { text: `AI: ${llm.model}, rules if it fails`, kind: 'ai', title: 'If the LLM call fails, the rule-based logic runs and the run says so' }
    : { text: `AI: ${llm.model}`, kind: 'ai', title: `"${step.task}" has no rule-based logic: if the LLM call fails, the step fails` };
}

/** One-line summary of what a step does. */
/** An agent step's tools, per connection: [{id, name, tools, short}]. */
export function toolSummary(step, connections = []) {
  return (Array.isArray(step.tools) ? step.tools : []).map((t) => {
    const connection = connections.find((c) => c.id === t.connection);
    const names = Array.isArray(t.names) ? t.names : [];
    let tools = 'all tools';
    let short = tools;
    if (t.mode === 'selected') {
      tools = names.join(', ') || 'no tools';
      short = names.length > 1 ? `${names.length} tools` : tools;
    } else if (t.mode === 'except') {
      tools = `all but ${names.join(', ')}`;
      short = `all but ${names.length}`;
    }
    return {
      id: t.connection, name: connection?.name || t.connection, tools, short,
    };
  });
}

/** The REST action a call_action step runs, from the connections list. */
export function actionOf(step, connections = []) {
  const connection = connections.find((c) => c.id === step.connection);
  return (connection?.actions || []).find((a) => a.name === step.action) || null;
}

export function summarize(step, { connections = [] } = {}) {
  const connectionName = (id) => connections.find((c) => c.id === id)?.name?.split(' (')[0] || id || '—';
  if (unbound(step)) return `Not connected: needs ${step.needsConnection.service}`;
  switch (step.type) {
    case 'update_status': return `Sets ${String(step.status || '?').replace(/_/g, ' ').toLowerCase()}${step.publicMessage ? `: ${readable(step.publicMessage)}` : ''}`;
    case 'ai_assess': return humanize(step.task || 'assess');
    case 'lookup': return `${step.table || '?'} by ${readable(step.key) || '?'}`;
    case 'agent': return toolSummary(step, connections).map((t) => `${t.name}: ${t.tools}`).join('; ') || 'No tools (LLM only)';
    case 'call_action': {
      const action = actionOf(step, connections);
      return action ? `${action.method} ${action.path}` : `${step.action || '?'} in ${connectionName(step.connection)}`;
    }
    case 'decision': return describeCondition(step.when) || 'No condition';
    case 'human_review': return `${step.assignee || 'Reviewer'} via ${connectionName(step.notify?.connection)}`;
    default: return step.type;
  }
}

export function formatDuration(ms) {
  if (ms === undefined || ms === null) return '';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${Math.round(s % 60)} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/* ---------- run overlay ---------- */

/** Every step with its owner ({id, key} of the branch it's in, null at the top level). */
function eachStep(steps, owner = null) {
  return (steps || []).filter((step) => step && typeof step === 'object').flatMap((step) => [
    { step, owner },
    ...branchesOf(step).flatMap((b) => eachStep(b.steps, { id: step.id, key: b.key })),
  ]);
}

/**
 * Maps an engine run's trace onto the definition.
 * @returns {{states: Object<string, {state, entries, entry, branch}>, status: string}}
 *   state: done | running | waiting | failed | skipped | pending
 */
export function runOverlay(definition, engineRun) {
  const trace = new Map();
  (engineRun?.steps || []).forEach((entry) => {
    if (!trace.has(entry.stepId)) trace.set(entry.stepId, []);
    trace.get(entry.stepId).push(entry);
  });
  const states = {};
  const all = [...eachStep(definition?.steps)];
  all.forEach(({ step }) => {
    const entries = trace.get(step.id) || [];
    if (!entries.length) return;
    const last = entries[entries.length - 1];
    let state = 'done';
    let { branch } = last;
    if (entries.some((e) => e.status === 'failed')) state = 'failed';
    else if (last.status === 'escalated') state = 'escalated';
    else if (last.status === 'error') state = 'warning';
    else if (step.type === 'human_review') {
      const decided = entries.find((e) => e.status === 'ok'
        && (e.branch || / decision received$/.test(e.name || '')));
      if (decided) branch = decided.branch;
      else state = last.status === 'running' ? 'running' : 'waiting';
    } else if (last.status === 'running') state = 'running';
    else if (last.status === 'waiting') state = 'waiting';
    // older runs don't record the branch: infer it from which branch has visited steps
    if (!branch && state === 'done') {
      branch = branchesOf(step)
        .find((b) => eachStep(b.steps).some(({ step: s }) => trace.has(s.id)))?.key;
    }
    const first = entries.find((e) => e.status !== 'ok' || !/ decision received$/.test(e.name || ''));
    states[step.id] = {
      state, entries, entry: first || last, branch,
    };
  });
  // a step in a branch that wasn't taken was skipped; anything else unvisited wasn't reached (yet)
  const entryOf = (id) => all.find(({ step }) => step.id === id);
  const skippedOwners = (owner) => {
    if (!owner) return false;
    const decided = states[owner.id];
    if (decided?.branch && decided.branch !== owner.key) return true;
    // done without a branch: the branch taken was empty
    if (decided && !decided.branch && decided.state === 'done') return true;
    return skippedOwners(entryOf(owner.id)?.owner);
  };
  // an agent step that handed the run to a person skipped everything after it that can't run
  // after the review: the steps up to the review and the other branches around it
  const escalations = all.filter(({ step }) => states[step.id]?.state === 'escalated')
    .map(({ step }) => ({ from: step.id, ...states[step.id].entry.escalation }))
    .filter((e) => e.to);
  const order = all.map(({ step }) => step.id);
  const skippedBy = ({ from, to }) => {
    const target = entryOf(to)?.step;
    if (!target) return [];
    const reachable = new Set([target, ...continuationAfter(definition, to)]
      .flatMap((s) => eachStep([s]).map(({ step }) => step.id)));
    return order.slice(order.indexOf(from) + 1).filter((id) => !reachable.has(id));
  };
  const jumped = new Set(escalations.flatMap(skippedBy));
  all.forEach(({ step, owner }) => {
    if (states[step.id]) return;
    if (skippedOwners(owner)) states[step.id] = { state: 'skipped', entries: [] };
    else if (jumped.has(step.id)) states[step.id] = { state: 'skipped', jumped: true, entries: [] };
    else states[step.id] = { state: 'pending', entries: [] };
  });
  return { states, status: engineRun?.status || null, escalations };
}

/* ---------- layout ---------- */

function roundedPath(points, radius = 10) {
  const same = (a, b) => a[0] === b[0] && a[1] === b[1];
  const pts = points.filter((p, i) => i === 0 || !same(p, points[i - 1]));
  if (pts.length < 2) return '';
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const [px, py] = pts[i - 1];
    const [x, y] = pts[i];
    const [nx, ny] = pts[i + 1];
    const inLen = Math.hypot(x - px, y - py);
    const outLen = Math.hypot(nx - x, ny - y);
    const r = Math.min(radius, inLen / 2, outLen / 2);
    const ax = x - ((x - px) / inLen) * r;
    const ay = y - ((y - py) / inLen) * r;
    const bx = x + ((nx - x) / outLen) * r;
    const by = y + ((ny - y) / outLen) * r;
    d += ` L${ax},${ay} Q${x},${y} ${bx},${by}`;
  }
  const [lx, ly] = pts[pts.length - 1];
  return `${d} L${lx},${ly}`;
}

/** Computes positions for every step, edge, branch label, junction and insertion point. */
export function layout(definition) {
  const sizes = new Map();
  const measureList = (steps) => {
    if (!steps.length) return { w: EMPTY_W, h: 0 };
    // eslint-disable-next-line no-use-before-define
    const all = steps.map(measureStep);
    const height = all.reduce((sum, s) => sum + s.h, 0) + GAP_Y * (steps.length - 1);
    return { w: Math.max(...all.map((s) => s.w)), h: height };
  };
  const measureStep = (step) => {
    if (sizes.has(step)) return sizes.get(step);
    const branches = branchesOf(step);
    let size = { w: NODE_W, h: nodeHeight(step) };
    if (branches.length) {
      const cols = branches.map((b) => measureList(b.steps));
      size = {
        w: Math.max(NODE_W, cols.reduce((sum, c) => sum + c.w, 0) + GAP_X * (cols.length - 1)),
        h: nodeHeight(step) + BUS + DROP + Math.max(...cols.map((c) => c.h))
          + MERGE + JUNCTION + JR,
      };
    }
    sizes.set(step, size);
    return size;
  };

  const model = {
    nodes: [], edges: [], labels: [], junctions: [], inserts: [],
  };
  const edge = (e) => model.edges.push(e);
  const insert = (list, index, x, y) => model.inserts.push({
    list, index, x, y,
  });

  const placeList = (steps, cx, top, list) => {
    let y = top;
    let prev = null;
    steps.forEach((step, index) => {
      if (prev) {
        edge({
          kind: 'seq', from: prev.key, to: step.id, points: [[cx, prev.bottom], [cx, y]], arrow: true,
        });
        insert(list, index, cx, (prev.bottom + y) / 2);
      }
      // eslint-disable-next-line no-use-before-define
      prev = placeStep(step, cx, y, list, index);
      y += measureStep(step).h + GAP_Y;
    });
    return prev;
  };

  const placeStep = (step, cx, top, list, index) => {
    model.nodes.push({
      key: step.id, step, x: cx - NODE_W / 2, y: top, w: NODE_W, h: nodeHeight(step), list, index,
    });
    const branches = branchesOf(step);
    if (!branches.length) return { key: step.id, bottom: top + nodeHeight(step) };
    const cols = branches.map((b) => measureList(b.steps));
    const total = cols.reduce((sum, c) => sum + c.w, 0) + GAP_X * (cols.length - 1);
    const busY = top + nodeHeight(step) + BUS;
    const firstTop = busY + DROP;
    const mergeY = firstTop + Math.max(...cols.map((c) => c.h)) + MERGE;
    const joinY = mergeY + JUNCTION;
    const join = `${step.id}:join`;
    let x = cx - total / 2;
    branches.forEach((branch, i) => {
      const colX = x + cols[i].w / 2;
      x += cols[i].w + GAP_X;
      const ref = { owner: step.id, key: branch.key };
      model.labels.push({
        x: colX, y: busY + 17, text: branch.label, owner: step.id, key: branch.key,
      });
      const from = [[cx, top + nodeHeight(step)], [cx, busY], [colX, busY]];
      if (branch.steps.length) {
        edge({
          kind: 'branch', owner: step.id, key: branch.key, from: step.id, to: branch.steps[0].id, points: [...from, [colX, firstTop]], arrow: true,
        });
        insert(ref, 0, colX, firstTop - 19);
        const last = placeList(branch.steps, colX, firstTop, ref);
        insert(ref, branch.steps.length, colX, last.bottom + 19);
        edge({
          kind: 'merge', owner: step.id, key: branch.key, from: last.key, to: join, points: [[colX, last.bottom], [colX, mergeY], [cx, mergeY], [cx, joinY - JR]],
        });
      } else {
        edge({
          kind: 'branch', owner: step.id, key: branch.key, from: step.id, to: join, empty: true, points: [...from, [colX, mergeY], [cx, mergeY], [cx, joinY - JR]],
        });
        insert(ref, 0, colX, busY + 45);
      }
    });
    model.junctions.push({
      key: join, owner: step.id, x: cx, y: joinY,
    });
    return { key: join, bottom: joinY + JR };
  };

  const steps = Array.isArray(definition?.steps) ? definition.steps : [];
  const body = measureList(steps);
  const width = Math.max(body.w, TERMINAL_W) + PAD * 2;
  const cx = width / 2;
  const top = { owner: null, key: 'steps' };
  model.nodes.push({
    key: ':start', terminal: 'start', x: cx - TERMINAL_W / 2, y: PAD, w: TERMINAL_W, h: TERMINAL_H,
  });
  const firstTop = PAD + TERMINAL_H + GAP_Y;
  let bottom = PAD + TERMINAL_H;
  let lastKey = ':start';
  if (steps.length) {
    edge({
      kind: 'seq', from: ':start', to: steps[0].id, points: [[cx, bottom], [cx, firstTop]], arrow: true,
    });
    insert(top, 0, cx, (bottom + firstTop) / 2);
    const last = placeList(steps, cx, firstTop, top);
    bottom = last.bottom;
    lastKey = last.key;
  }
  const endTop = bottom + GAP_Y;
  edge({
    kind: 'seq', from: lastKey, to: ':end', points: [[cx, bottom], [cx, endTop]], arrow: true,
  });
  insert(top, steps.length, cx, (bottom + endTop) / 2);
  model.nodes.push({
    key: ':end', terminal: 'end', x: cx - TERMINAL_W / 2, y: endTop, w: TERMINAL_W, h: TERMINAL_H,
  });
  model.edges.forEach((e) => { e.d = roundedPath(e.points); });
  return { ...model, width, height: endTop + TERMINAL_H + PAD };
}

/* ---------- rendering ---------- */

const VISITED = ['done', 'running', 'waiting', 'failed', 'escalated', 'warning'];

function edgeState(e, overlay, reached = new Set()) {
  if (!overlay) return '';
  const { states, status } = overlay;
  const visited = (key) => {
    if (key === ':start') return true;
    if (key === ':end') return status === 'succeeded';
    if (key.endsWith(':join')) {
      const owner = key.slice(0, -5);
      return reached.has(key) || (states[owner]?.state === 'done' && Boolean(states[owner].branch));
    }
    return VISITED.includes(states[key]?.state);
  };
  const live = (key) => {
    const state = states[key]?.state;
    if (state === 'waiting') return 'waiting';
    return state === 'running' ? 'active' : null;
  };
  if (e.kind === 'branch') {
    const owner = states[e.owner];
    if (owner?.branch === e.key) return live(e.to) || 'taken';
    return (owner?.branch || owner?.state === 'skipped') ? 'skipped' : '';
  }
  if (e.kind === 'merge') {
    // a branch can also be reached by an escalation, without its decision
    const fromDone = e.from.endsWith(':join') ? visited(e.from) : ['done', 'warning'].includes(states[e.from]?.state);
    if (fromDone) return 'taken';
    const owner = states[e.owner];
    return ((owner?.branch && owner.branch !== e.key) || owner?.state === 'skipped') ? 'skipped' : '';
  }
  if (visited(e.from) && visited(e.to)) return live(e.to) || 'taken';
  if (states[e.to]?.state === 'skipped') return 'skipped';
  return '';
}

function terminalContent(node, options) {
  const start = node.terminal === 'start';
  return [
    h('span', { class: 'fa-node-icon' }, icon(start ? 'start' : 'end')),
    h(
      'span',
      { class: 'fa-node-body' },
      h('span', { class: 'fa-node-kicker' }, start ? 'Trigger' : 'End'),
      h('span', { class: 'fa-node-title' }, start ? 'Form submitted' : 'Done'),
      start && options.formTitle ? h('span', { class: 'fa-node-sub' }, options.formTitle) : null,
    ),
  ];
}

/** "AI: <model>, rules if it fails" → "AI", the rest in the tooltip (the header has the model). */
function compactChip(chip) {
  if (!chip || chip.kind !== 'ai') return chip;
  return {
    ...chip,
    text: /^AI only/.test(chip.text) ? 'AI only' : 'AI',
    title: [chip.text, chip.title].filter(Boolean).join('. '),
  };
}

function fullChipFor(step, entry, options) {
  if (unbound(step)) return { text: 'Not connected', kind: 'negative', title: `Needs a connection to ${step.needsConnection.service}` };
  if (step.type === 'ai_assess') {
    const source = entry?.source;
    if (source?.type === 'llm') return { text: `AI: ${source.model || 'LLM'}`, kind: 'ai', title: source.label };
    if (source?.fallback) return { text: 'LLM failed → rules (no AI)', kind: 'notice', title: source.label };
    if (source) return { text: 'rules (no AI)', kind: 'rules', title: source.label };
    return assessLabel(step, options.llm, options.ruleTasks);
  }
  if (step.type === 'agent') {
    const source = entry?.source;
    if (source?.type === 'llm') return { text: `AI: ${source.model}`, kind: 'ai', title: source.label };
    if (entry?.error?.reason === 'no LLM') return { text: 'no LLM', kind: 'negative', title: 'No LLM was configured, so the agent didn\'t run' };
    if (options.llm?.configured) return { text: `AI: ${options.llm.model}`, kind: 'ai', title: 'Runs on the configured LLM' };
    return { text: 'needs an LLM', kind: 'negative', title: 'Agent steps need an LLM; none is configured' };
  }
  if (step.type === 'lookup') return { text: 'mock data', kind: 'neutral' };
  if (step.type === 'call_action') {
    const connection = (options.connections || []).find((c) => c.id === step.connection);
    const status = entry?.http?.status;
    if (status) return { text: `HTTP ${status}`, kind: entry.status === 'ok' ? 'positive' : 'negative', title: 'Response status' };
    if (!connection && options.connections) return { text: 'not connected', kind: 'negative', title: `No connection "${step.connection}"` };
    return { text: 'no AI', kind: 'rules', title: `${connection?.name || step.connection}: runs the same request every time` };
  }
  return null;
}

function chipFor(step, entry, options) {
  const chip = fullChipFor(step, entry, options);
  return options.compactAi ? compactChip(chip) : chip;
}

/**
 * @param {Object} options
 * @param {Object} options.definition
 * @param {'view'|'edit'|'run'} options.mode
 * @param {Object} [options.llm] - session.llm, for honest AI/rules labels
 * @param {string[]} [options.ruleTasks] - session.assess.ruleTasks
 * @param {Array} [options.connections] - For connection names on agent steps
 * @param {string} [options.formTitle]
 * @param {Function} [options.onSelect] - (stepId|null) => void
 * @param {Function} [options.onTrigger] - () => void: makes the Trigger node a button (its
 *   field mapping), selected as ':start'
 * @param {boolean} [options.compactAi] - AI chips say "AI", with the model in the tooltip
 * @param {'full'|'compact'} [options.legend] - run mode: every state, or the four main ones
 * @param {Element} [options.toolbarStart] - replaces the legend or hint on the toolbar's left
 * @param {string} [options.label] - before the run legend, e.g. "Test run #12"
 * @param {Function} [options.onInsert] - ({list, index}, anchorElement) => void
 * @returns {{el, update(definition), setRun(engineRun), select(id), setMarks(marks)}}
 */
export function createDiagram(options) {
  instances += 1;
  const uid = `fa-d${instances}`;
  let { definition } = options;
  let overlay = null;
  let selected = null;
  let marks = { errors: {}, changed: {} };
  let zoom = null;

  const canvas = h('div', { class: 'fa-diagram-canvas' });
  const sizer = h('div', { class: 'fa-diagram-sizer' }, canvas);
  const viewport = h('div', { class: 'fa-diagram-viewport', tabindex: '-1' }, sizer);
  const zoomLabel = h('span', { class: 'fa-zoom-label' }, '100%');
  let size = { width: 0, height: 0 };

  const applyZoom = () => {
    const z = zoom ?? Math.max(0.6, Math.min(1, (viewport.clientWidth - 8) / size.width || 1));
    canvas.style.transform = `scale(${z})`;
    sizer.style.width = `${Math.ceil(size.width * z)}px`;
    sizer.style.height = `${Math.ceil(size.height * z)}px`;
    zoomLabel.textContent = `${Math.round(z * 100)}%`;
    return z;
  };
  const zoomBy = (factor) => {
    zoom = Math.max(0.4, Math.min(1.6, (zoom ?? applyZoom()) * factor));
    applyZoom();
  };

  const compactLegend = options.legend === 'compact';
  const states = compactLegend ? ['done', 'running', 'waiting', 'failed'] : ['done', 'running', 'waiting', 'escalated', 'warning', 'failed', 'skipped', 'pending'];
  const runLabel = h('strong', { class: 'fa-legend-label' }, options.label || '');
  let legend = options.mode === 'run'
    ? h(
      'ul',
      { class: `fa-legend${compactLegend ? ' fa-legend-compact' : ''}` },
      options.label !== undefined ? h('li', {}, runLabel) : null,
      states.map((state) => h(
        'li',
        { class: `fa-legend-${state}` },
        h('span', { class: 'fa-legend-swatch' }),
        compactLegend && state === 'waiting' ? 'Waiting for a person' : STATE_LABELS[state],
      )),
      compactLegend ? null : h('li', { class: 'fa-legend-path' }, h('span', { class: 'fa-legend-line' }), 'Path taken'),
    )
    : h('p', { class: 'fa-legend-hint' }, options.mode === 'edit' ? 'Click a step to edit it. Use + on an arrow to add a step.' : 'Click a step to see its settings.');
  if (options.toolbarStart) legend = options.toolbarStart;

  const toolbar = h(
    'div',
    { class: 'fa-diagram-toolbar' },
    legend,
    h(
      'div',
      { class: 'fa-zoom', role: 'group', 'aria-label': 'Zoom' },
      h('button', {
        type: 'button', class: 'fa-zoom-button', title: 'Zoom out', 'aria-label': 'Zoom out', onClick: () => zoomBy(1 / 1.15),
      }, '−'),
      zoomLabel,
      h('button', {
        type: 'button', class: 'fa-zoom-button', title: 'Zoom in', 'aria-label': 'Zoom in', onClick: () => zoomBy(1.15),
      }, '+'),
      h('button', {
        type: 'button',
        class: 'fa-zoom-button fa-zoom-fit',
        title: 'Fit to width',
        onClick: () => {
          zoom = null;
          applyZoom();
        },
      }, 'Fit'),
    ),
  );
  const el = h('div', { class: `fa-diagram fa-diagram-${options.mode}`, dataset: { diagram: options.mode } }, toolbar, viewport);

  const nodeState = (key) => (overlay ? overlay.states[key]?.state || 'pending' : null);

  function renderNode(node) {
    const { step } = node;
    let state = null;
    let content;
    let label;
    let timing = '';
    if (node.terminal) {
      if (overlay) {
        if (node.terminal === 'start') state = 'done';
        else state = { succeeded: 'done', failed: 'failed' }[overlay.status] || 'pending';
      }
      content = terminalContent(node, options);
      label = node.terminal === 'start' ? 'Trigger: form submitted' : 'End';
    } else {
      const info = TYPE_INFO[step.type] || { label: step.type, icon: 'record' };
      const run = overlay?.states[step.id];
      state = nodeState(step.id);
      const chip = chipFor(step, run?.entry, options);
      const useAi = step.type === 'ai_assess' && chip?.kind === 'ai';
      const waited = run?.entries.find((e) => e.waitedMs !== undefined)?.waitedMs;
      if (waited !== undefined) timing = `waited ${formatDuration(waited)}`;
      else if (run?.entry && state === 'done') timing = formatDuration(run.entry.durationMs);
      const sub = run?.entry?.detail && ['done', 'failed', 'waiting', 'running', 'escalated', 'warning'].includes(state)
        ? run.entry.detail
        : summarize(step, options);
      let extra = null;
      if (unbound(step)) {
        extra = h(
          'span',
          { class: 'fa-node-sub fa-node-needs' },
          `Needs ${step.needsConnection.service}`,
        );
      } else if (step.type === 'call_action' && !(run?.entry?.detail && state !== 'pending')) {
        const action = actionOf(step, options.connections);
        const connection = (options.connections || []).find((c) => c.id === step.connection);
        extra = h(
          'span',
          { class: 'fa-node-sub fa-node-request', title: connection ? `${connection.name}: ${connection.baseUrl}` : '' },
          action ? h('span', { class: `fa-method fa-method-${action.method.toLowerCase()}` }, action.method) : null,
          action ? ` ${action.path}` : `${step.action || '?'} · ${connection?.name || step.connection || 'no connection'}`,
        );
      }
      if (step.type === 'agent' && !unbound(step)) {
        const target = escalationTarget(definition, step);
        const onError = step.onError || 'human_review';
        const calls = run?.entry?.toolCalls?.length;
        let footer = `On error: ${onError === 'continue' ? 'continue' : 'fail'}`;
        if (target && onError === 'human_review') footer = `⤳ ${target.name || target.id} if it needs a person or fails`;
        else if (target) footer = `⤳ ${target.name || target.id} if it needs a person · on error: ${onError}`;
        extra = [
          h('span', { class: 'fa-tool-row' }, toolSummary(step, options.connections).map((t) => h(
            'span',
            { class: 'fa-tool-chip', title: `${t.name}: ${t.tools}` },
            h('strong', {}, t.name),
            ` · ${t.short}`,
          )), !(step.tools || []).length ? h('span', { class: 'fa-tool-chip fa-tool-chip-none' }, 'no tools') : null),
          h('span', { class: 'fa-node-foot' }, (() => {
            if (calls) return `${calls} tool call${calls === 1 ? '' : 's'} · ${readable(sub)}`;
            return run?.entry ? readable(sub) : footer;
          })()),
        ];
      }
      content = [
        h('span', { class: 'fa-node-icon' }, icon(useAi ? 'sparkle' : info.icon)),
        h(
          'span',
          { class: 'fa-node-body' },
          h(
            'span',
            { class: 'fa-node-kicker' },
            h('span', { class: 'fa-node-type' }, info.label),
            chip ? h('span', { class: `fa-chip fa-chip-${chip.kind}`, title: chip.title }, chip.text) : null,
          ),
          h('span', { class: 'fa-node-title' }, step.name || step.id),
          extra || h('span', { class: 'fa-node-sub' }, readable(sub)),
        ),
      ];
      label = `${info.label}: ${step.name || step.id}${state ? ` (${STATE_LABELS[state]})` : ''}`;
    }
    const errors = !node.terminal && marks.errors[step.id];
    const changed = !node.terminal && marks.changed[step.id];
    const classes = [
      'fa-node',
      node.terminal ? `fa-node-terminal fa-node-${node.terminal}` : `fa-node-type-${step.type.replace(/_/g, '-')}`,
      !node.terminal && unbound(step) ? 'fa-node-unbound' : '',
      state ? `fa-node-state-${state}` : '',
      errors ? 'fa-node-invalid' : '',
      changed ? `fa-node-changed fa-node-${changed}` : '',
      selected && selected === node.key ? 'fa-node-selected' : '',
    ].filter(Boolean).join(' ');
    const trigger = node.terminal === 'start' && options.onTrigger;
    const clickable = (!node.terminal && options.onSelect) || trigger;
    const title = [
      node.terminal ? null : summarize(step, options),
      ...(errors || []),
    ].filter(Boolean).join('\n');
    const nodeEl = h(
      clickable ? 'button' : 'div',
      {
        class: classes,
        type: clickable ? 'button' : null,
        style: `left:${node.x}px;top:${node.y}px;width:${node.w}px;height:${node.h}px`,
        dataset: node.terminal ? { terminal: node.terminal } : { stepId: step.id, stepType: step.type, state: state || '' },
        'aria-label': trigger ? 'Trigger: form submitted. Its field mapping' : label,
        'aria-pressed': clickable ? String(selected === node.key) : null,
        title: (trigger ? 'Form fields: which field feeds each workflow input' : title) || null,
        onClick: (trigger && (() => options.onTrigger()))
          || (clickable ? () => options.onSelect(step.id) : null),
      },
      content,
      timing ? h('span', { class: 'fa-node-time', title: 'Duration' }, timing) : null,
      state && state !== 'pending' ? h('span', { class: 'fa-node-mark', 'aria-hidden': 'true' }, state === 'running' ? h('span', { class: 'fa-spinner' }) : icon(state, 'fa-mark-icon')) : null,
      errors ? h('span', { class: 'fa-node-mark fa-node-mark-error', 'aria-hidden': 'true' }, icon('error', 'fa-mark-icon')) : null,
      changed ? h('span', { class: 'fa-node-ribbon' }, changed === 'added' ? 'new' : 'changed') : null,
    );
    return nodeEl;
  }

  function render() {
    const model = layout(definition);
    size = { width: model.width, height: model.height };
    canvas.style.width = `${model.width}px`;
    canvas.style.height = `${model.height}px`;
    const marker = (name) => svg('marker', {
      id: `${uid}-${name}`,
      class: `fa-marker fa-marker-${name}`,
      viewBox: '0 0 10 10',
      refX: '9',
      refY: '5',
      markerUnits: 'userSpaceOnUse',
      markerWidth: '11',
      markerHeight: '11',
      orient: 'auto-start-reverse',
    }, svg('path', { d: 'M0,1 L9,5 L0,9 z' }));
    // joins reached through a branch (also one entered by an escalation)
    const reached = new Set();
    const merges = model.edges.filter((e) => e.kind === 'merge');
    const taken = () => merges.filter((e) => edgeState(e, overlay, reached) === 'taken');
    for (let pass = 0; overlay && pass < 6; pass += 1) taken().forEach((e) => reached.add(e.to));
    const edges = model.edges.map((e) => ({ ...e, state: edgeState(e, overlay, reached) }));
    // dashed arrows from agent steps that handed the run to a person to that review
    const nodeOf = (key) => model.nodes.find((n) => n.key === key);
    const jumps = (overlay?.escalations || []).map((esc) => {
      const from = nodeOf(esc.from);
      const to = nodeOf(esc.to);
      if (!from || !to) return null;
      const x = Math.max(from.x + from.w, to.x + to.w) + 22;
      const y1 = from.y + from.h / 2;
      const y2 = to.y + to.h / 2;
      return {
        ...esc,
        d: roundedPath([[from.x + from.w, y1], [x, y1], [x, y2], [to.x + to.w + 2, y2]]),
        label: { x, y: (y1 + y2) / 2, text: esc.cause === 'error' ? 'error → person' : 'needs a person' },
      };
    }).filter(Boolean);
    // draw the path taken on top
    const order = {
      '': 0, skipped: 0, taken: 2, active: 3, waiting: 3,
    };
    edges.sort((a, b) => order[a.state] - order[b.state]);
    const layer = svg(
      'svg',
      {
        class: 'fa-diagram-edges', width: model.width, height: model.height, viewBox: `0 0 ${model.width} ${model.height}`, 'aria-hidden': 'true',
      },
      svg('defs', {}, ['default', 'taken', 'active', 'waiting', 'skipped', 'escalation'].map(marker)),
      edges.map((e) => svg('path', {
        class: `fa-edge fa-edge-${e.kind}${e.state ? ` fa-edge-${e.state}` : ''}`,
        d: e.d,
        'marker-end': e.arrow ? `url(#${uid}-${e.state || 'default'})` : null,
      })),
      model.junctions.map((j) => {
        const owner = overlay?.states[j.owner];
        return svg('circle', {
          class: `fa-junction${(owner?.state === 'done' && owner.branch) || reached.has(j.key) ? ' fa-junction-taken' : ''}`, cx: j.x, cy: j.y, r: JR,
        });
      }),
      jumps.map((j) => svg('path', {
        class: 'fa-edge fa-edge-escalation', d: j.d, 'marker-end': `url(#${uid}-escalation)`, 'data-escalation': j.from,
      })),
    );
    const jumpLabels = jumps.map((j) => h('span', {
      class: 'fa-edge-label fa-edge-label-escalation', style: `left:${j.label.x}px;top:${j.label.y}px`, title: j.reason || '', dataset: { escalation: j.from },
    }, j.label.text));
    const labels = model.labels.map((l) => {
      const owner = overlay?.states[l.owner];
      let state = '';
      if (owner?.branch) state = owner.branch === l.key ? 'taken' : 'skipped';
      else if (owner?.state === 'skipped') state = 'skipped';
      return h('span', {
        class: `fa-edge-label${state ? ` fa-edge-label-${state}` : ''}`,
        style: `left:${l.x}px;top:${l.y}px`,
        dataset: { branch: l.key, owner: l.owner },
      }, l.text);
    });
    const inserts = options.mode === 'edit' && options.onInsert ? model.inserts.map((p) => {
      const button = h('button', {
        type: 'button',
        class: 'fa-insert',
        style: `left:${p.x}px;top:${p.y}px`,
        title: 'Add a step here',
        'aria-label': `Add a step${p.list.owner ? ` in branch ${humanize(p.list.key)} of ${p.list.owner}` : ''} at position ${p.index + 1}`,
        dataset: { insertOwner: p.list.owner || '', insertKey: p.list.key, insertIndex: String(p.index) },
      }, '+');
      button.addEventListener('click', () => options.onInsert({ list: p.list, index: p.index }, button));
      return button;
    }) : [];
    const nodes = model.nodes.map(renderNode);
    // "Connect with MCP / Add custom REST connector" on placeholder nodes (outside the node button)
    const waiting = options.renderConnect && !overlay
      ? model.nodes.filter((n) => !n.terminal && unbound(n.step)) : [];
    const connects = waiting.map((n) => {
      const content = options.renderConnect(n.step);
      return content ? h('div', {
        class: 'fa-node-connect',
        style: `left:${n.x + 10}px;top:${n.y + n.h - 34}px;width:${n.w - 20}px`,
        dataset: { connectStep: n.step.id },
      }, content) : null;
    }).filter(Boolean);
    canvas.replaceChildren(layer, ...labels, ...jumpLabels, ...nodes, ...connects, ...inserts);
    applyZoom();
  }

  const resize = new ResizeObserver(() => {
    if (!el.isConnected) resize.disconnect();
    else if (zoom === null) applyZoom();
  });
  resize.observe(viewport);

  render();
  return {
    el,
    update(next) {
      definition = next;
      render();
    },
    setRun(engineRun) {
      overlay = runOverlay(definition, engineRun);
      render();
      return overlay;
    },
    select(id) {
      selected = id;
      render();
      if (id) canvas.querySelector(`[data-step-id="${CSS.escape(id)}"]`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    },
    setMarks(next) {
      marks = { errors: {}, changed: {}, ...next };
      render();
    },
    /** The text before the run legend (legend label option). */
    setLabel(text) {
      runLabel.textContent = text || '';
    },
    get overlay() {
      return overlay;
    },
  };
}
