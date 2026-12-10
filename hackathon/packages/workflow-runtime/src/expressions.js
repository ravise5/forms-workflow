/*
 * Expression language for workflow definitions. Deliberately small and side-effect free:
 * no eval, only property paths, literals and a fixed set of filters.
 *
 *   "{{ steps.damage.output.estimate }}"            raw value (number stays a number)
 *   "Claim #{{ run.number }}"                        string interpolation
 *   "{{ review.data.approvedAmount | minus: steps.policy.output.deductible | atLeast: 0 | usd }}"
 *
 * Conditions are JSON, so they can be validated and generated safely:
 *   { "all": [ { "path": "steps.fraud.output.nextAction", "op": "eq", "value": "continue",
 *               "reason": "fraud check: {{ steps.fraud.output.decision }}" } ] }
 */
import { isSafeKey, own } from './own.js';

// escalation: why an agent step handed the run to a person; link: the review link (review requests)
export const ROOTS = ['submission', 'input', 'steps', 'review', 'run', 'escalation', 'link'];
export const OPERATORS = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'in', 'notIn', 'exists', 'notExists'];

const num = (v) => Number(v ?? 0);

// null prototype and frozen: only these names are filters, and nothing can add or replace one
export const FILTERS = Object.freeze(Object.assign(Object.create(null), {
  usd: (v) => `$${num(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
  plus: (v, a) => num(v) + num(a),
  minus: (v, a) => num(v) - num(a),
  times: (v, a) => num(v) * num(a),
  atLeast: (v, a) => Math.max(num(v), num(a)),
  atMost: (v, a) => Math.min(num(v), num(a)),
  round: (v) => Math.round(num(v)),
  number: (v) => num(v),
  default: (v, a) => (v === undefined || v === null || v === '' ? a : v),
  join: (v, sep = ', ') => (Array.isArray(v) ? v.join(sep) : v),
  map: (v, key) => (Array.isArray(v) ? v.map((item) => own(item, key)) : v),
  count: (v) => (Array.isArray(v) ? v.length : 0),
  replace: (v, a, b = '') => String(v ?? '').split(String(a)).join(String(b)),
  lower: (v) => String(v ?? '').toLowerCase(),
  upper: (v) => String(v ?? '').toUpperCase(),
  json: (v) => JSON.stringify(v),
}));

const EXPRESSION = /\{\{\s*([\s\S]+?)\s*\}\}/g;
const WHOLE = /^\{\{\s*((?:(?!\{\{|\}\})[\s\S])+?)\s*\}\}$/;

// Splits on a delimiter outside quotes.
function splitOutside(text, delimiter) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      current += c;
      if (c === '\\') {
        current += text[i + 1] ?? '';
        i += 1;
      } else if (c === quote) {
        quote = null;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === delimiter) {
      parts.push(current.trim());
      current = '';
    } else {
      current += c;
    }
  }
  parts.push(current.trim());
  return parts;
}

function parseTerm(term) {
  if (/^-?\d+(\.\d+)?$/.test(term)) return { literal: Number(term) };
  if (term === 'true' || term === 'false') return { literal: term === 'true' };
  if (term === 'null') return { literal: null };
  const quoted = /^(['"])([\s\S]*)\1$/.exec(term);
  if (quoted) {
    const unescaped = quoted[2].replace(/\\(.)/g, (m, c) => ({ n: '\n', t: '\t' }[c] ?? c));
    return { literal: unescaped };
  }
  if (/^[A-Za-z_$][\w$]*(\.[\w$-]+)*$/.test(term)) {
    if (!term.split('.').every(isSafeKey)) throw new Error(`Invalid path "${term}"`);
    return { path: term };
  }
  throw new Error(`Invalid term "${term}"`);
}

/**
 * Parses an expression (the part between the braces).
 * @returns {{head: Object, filters: Array<{name: string, args: Object[]}>}}
 */
export function parseExpression(expression) {
  const [head, ...filters] = splitOutside(expression, '|');
  return {
    head: parseTerm(head),
    filters: filters.map((filter) => {
      const colon = filter.indexOf(':');
      const name = (colon === -1 ? filter : filter.slice(0, colon)).trim();
      if (!own(FILTERS, name)) throw new Error(`Unknown filter "${name}"`);
      const args = colon === -1 ? [] : splitOutside(filter.slice(colon + 1), ',').map(parseTerm);
      return { name, args };
    }),
  };
}

/** Reads a dotted path through own properties only. */
export function getPath(vars, path) {
  return path.split('.').reduce((value, key) => own(value, key), vars);
}

const termValue = (term, vars) => ('literal' in term ? term.literal : getPath(vars, term.path));

export function evaluateExpression(expression, vars) {
  const { head, filters } = parseExpression(expression);
  return filters.reduce(
    (value, { name, args }) => FILTERS[name](value, ...args.map((a) => termValue(a, vars))),
    termValue(head, vars),
  );
}

/**
 * Renders templates anywhere inside a value (strings, arrays, objects).
 */
export function render(value, vars) {
  if (typeof value === 'string') {
    const whole = WHOLE.exec(value);
    if (whole) return evaluateExpression(whole[1], vars);
    return value.replace(EXPRESSION, (m, expression) => {
      const result = evaluateExpression(expression, vars);
      if (result === undefined || result === null) return '';
      return typeof result === 'object' ? JSON.stringify(result) : String(result);
    });
  }
  if (Array.isArray(value)) return value.map((item) => render(item, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, vars)]));
  }
  return value;
}

/** Lists the expressions used in a template value, for validation. */
export function listExpressions(value, found = []) {
  if (typeof value === 'string') {
    [...value.matchAll(EXPRESSION)].forEach((m) => found.push(m[1]));
  } else if (Array.isArray(value)) {
    value.forEach((item) => listExpressions(item, found));
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach((item) => listExpressions(item, found));
  }
  return found;
}

/** Returns validation errors for an expression: syntax, unknown roots or filters. */
export function checkExpression(expression) {
  try {
    const { head, filters } = parseExpression(expression);
    const paths = [head, ...filters.flatMap((f) => f.args)].filter((t) => t.path).map((t) => t.path);
    const badRoot = paths.find((p) => !ROOTS.includes(p.split('.')[0]));
    return badRoot ? [`"${badRoot}" must start with one of ${ROOTS.join(', ')}`] : [];
  } catch (e) {
    return [e.message];
  }
}

function compare(op, actual, expected) {
  switch (op) {
    case 'eq': return actual === expected;
    case 'neq': return actual !== expected;
    case 'lt': return num(actual) < num(expected);
    case 'lte': return num(actual) <= num(expected);
    case 'gt': return num(actual) > num(expected);
    case 'gte': return num(actual) >= num(expected);
    case 'in': return Array.isArray(expected) && expected.includes(actual);
    case 'notIn': return Array.isArray(expected) && !expected.includes(actual);
    case 'exists': return actual !== undefined && actual !== null && actual !== '';
    case 'notExists': return actual === undefined || actual === null || actual === '';
    default: throw new Error(`Unknown operator "${op}"`);
  }
}

/**
 * Evaluates a condition. `reasons` lists the rendered `reason` of every leaf condition that
 * failed, which explains why a decision went the way it did; `checks` lists every leaf with the
 * value it compared.
 * @returns {{result: boolean, reasons: string[], checks: Array}}
 */
export function evaluateCondition(condition, vars) {
  if (condition.all) {
    const results = condition.all.map((c) => evaluateCondition(c, vars));
    return {
      result: results.every((r) => r.result),
      reasons: results.flatMap((r) => r.reasons),
      checks: results.flatMap((r) => r.checks),
    };
  }
  if (condition.any) {
    const results = condition.any.map((c) => evaluateCondition(c, vars));
    const result = results.some((r) => r.result);
    return { result, reasons: result ? [] : results.flatMap((r) => r.reasons), checks: results.flatMap((r) => r.checks) };
  }
  if (condition.not) {
    const inner = evaluateCondition(condition.not, vars);
    return {
      result: !inner.result,
      reasons: inner.result ? [render(condition.reason || 'condition was true', vars)] : [],
      checks: inner.checks.map((c) => ({ ...c, negated: true })),
    };
  }
  const actual = getPath(vars, condition.path);
  const expected = render(condition.value, vars);
  const result = compare(condition.op, actual, expected);
  const reason = condition.reason ? render(condition.reason, vars) : `${condition.path} ${condition.op} ${JSON.stringify(condition.value)}`;
  return {
    result,
    reasons: result ? [] : [reason],
    checks: [{
      path: condition.path, op: condition.op, value: expected, actual: actual ?? null, ok: result, reason: result ? null : reason,
    }],
  };
}

/** Returns validation errors for a condition. */
export function checkCondition(condition, where = 'condition') {
  if (!condition || typeof condition !== 'object') return [`${where} must be an object`];
  if (condition.all || condition.any) {
    const list = condition.all || condition.any;
    if (!Array.isArray(list) || !list.length) return [`${where}: all/any must be a non-empty array`];
    return list.flatMap((c, i) => checkCondition(c, `${where}[${i}]`));
  }
  if (condition.not) return checkCondition(condition.not, `${where}.not`);
  const errors = [];
  if (typeof condition.path !== 'string') errors.push(`${where}: path is required`);
  else errors.push(...checkExpression(condition.path).map((e) => `${where}: ${e}`));
  if (!OPERATORS.includes(condition.op)) errors.push(`${where}: op must be one of ${OPERATORS.join(', ')}`);
  listExpressions([condition.value, condition.reason])
    .forEach((e) => errors.push(...checkExpression(e).map((m) => `${where}: ${m}`)));
  return errors;
}
