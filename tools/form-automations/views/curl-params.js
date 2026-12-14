// The values of an action's request (imported from cURL, or written by hand): every value in its
// path, query and body, each either filled in per automation (a {{parameter}}, the sample kept as
// its example) or fixed, and switching a value either way. Pure functions on the action draft;
// the editor re-renders from the result.

const PLACEHOLDER = /\{\{\s*[A-Za-z_]\w*\s*\}\}/;
const WHOLE = /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/;
// credentials aren't offered as parameters (their value would become a visible example)
const SECRETISH = /authorization|api[-_]?key|token|secret|password|cookie|^key$|^sig(nature)?$/i;

const typeOf = (value) => {
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'string';
};

const camel = (words) => words.filter(Boolean).map((w, i) => {
  const clean = String(w).replace(/[^A-Za-z0-9]+/g, '');
  const first = i ? clean.charAt(0).toUpperCase() : clean.charAt(0).toLowerCase();
  return first + clean.slice(1);
}).join('') || 'value';

const singular = (word) => String(word).replace(/ies$/, 'y').replace(/s$/, '');

/** Values a user may turn into parameters: [{id, where, label, value, path}]. */
export function literals(action) {
  const found = [];
  const segments = String(action.path || '').split('/');
  segments.forEach((segment, i) => {
    // ids, not resource names: segments with a digit, e.g. 12345 or AC0123456789
    if (segment && !PLACEHOLDER.test(segment) && /\d/.test(segment) && !/^v\d+$/i.test(segment)) {
      found.push({
        id: `path:${i}`,
        where: 'path',
        label: `path: ${segment}`,
        // ids stay text: 00123 or 1234567890123456789 must not become numbers
        value: segment,
        path: [i],
        before: segments[i - 1],
      });
    }
  });
  Object.entries(action.query || {}).forEach(([key, value]) => {
    if (!PLACEHOLDER.test(String(value)) && !SECRETISH.test(key)) {
      found.push({
        id: `query:${key}`, where: 'query', label: `query ${key}: ${value}`, value, path: [key],
      });
    }
  });
  const walk = (value, path) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, [...path, i]));
    else if (value && typeof value === 'object') {
      Object.entries(value).forEach(([k, v]) => !SECRETISH.test(k) && walk(v, [...path, k]));
    } else if (value !== null && value !== undefined && !PLACEHOLDER.test(String(value))) {
      const label = path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${p}`)).join('').replace(/^\./, '');
      found.push({
        id: `body:${JSON.stringify(path)}`, where: 'body', label: `${label}: ${JSON.stringify(value)}`, value, path,
      });
    }
  };
  if (action.body !== undefined) walk(action.body, []);
  return found;
}

/** A free parameter name for a literal: to[0].email → toEmail, /Accounts/AC1 → accountId. */
export function suggestName(item, taken = []) {
  let base;
  if (item.where === 'path') {
    base = item.before && !/\d/.test(item.before) ? camel([singular(item.before), 'id']) : 'id';
  } else if (item.where === 'query') base = camel([item.path[0]]);
  else {
    const words = item.path.filter((p) => typeof p !== 'number');
    base = camel(words.slice(-2));
  }
  let name = /^[A-Za-z_]/.test(base) ? base : `p${base}`;
  let n = 2;
  while (taken.includes(name)) {
    name = `${base}${n}`;
    n += 1;
  }
  return name;
}

/** The action with the literal replaced by {{name}} and a parameter for it (pure). */
export function makeParameter(action, item, name) {
  const next = JSON.parse(JSON.stringify(action));
  const placeholder = `{{${name}}}`;
  if (item.where === 'path') {
    const segments = next.path.split('/');
    segments[item.path[0]] = placeholder;
    next.path = segments.join('/');
  } else if (item.where === 'query') {
    next.query[item.path[0]] = placeholder;
  } else if (!item.path.length) {
    next.body = placeholder;
  } else {
    const parent = item.path.slice(0, -1).reduce((v, key) => v[key], next.body);
    parent[item.path[item.path.length - 1]] = placeholder;
  }
  next.params = [...(next.params || []).filter((p) => p.name !== name), {
    name, type: typeOf(item.value), required: true, description: '', example: item.value,
  }];
  return next;
}

/** The request an action sends, {{placeholders}} as they are (no values, no credential). */
export function previewRequest(baseUrl, action) {
  const query = Object.entries(action.query || {}).map(([k, v]) => `${k}=${v}`).join('&');
  const url = `${String(baseUrl || '').replace(/\/+$/, '')}${action.path || ''}${query ? `?${query}` : ''}`;
  let body = '';
  if (action.body !== undefined && action.method !== 'GET') {
    body = action.bodyEncoding === 'form'
      ? Object.entries(action.body || {}).map(([k, v]) => `${k}=${v}`).join('&')
      : JSON.stringify(action.body, null, 2);
  }
  const contentType = action.bodyEncoding === 'form' ? 'application/x-www-form-urlencoded' : 'application/json';
  return [
    `${action.method || 'GET'} ${url}`,
    ...Object.entries(action.headers || {}).map(([k, v]) => `${k}: ${v}`),
    body ? `content-type: ${contentType}` : null,
    body ? `\n${body}` : null,
  ].filter((line) => line !== null).join('\n');
}

const keyLabel = (path) => path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${p}`)).join('').replace(/^\./, '');

/**
 * Every value of the request, in order (path ids, query, body): [{id, where, path, key, value,
 * param}]. `param` is the parameter's name when a whole {{parameter}} fills it in per automation
 * (`value` is then its example, if any); null when it's fixed. Credentials aren't listed.
 */
export function requestFields(action) {
  const examples = Object.fromEntries((action.params || []).map((p) => [p.name, p.example]));
  const row = (where, path, key, raw) => {
    const name = WHOLE.exec(String(raw))?.[1] || null;
    return {
      id: `${where}:${JSON.stringify(path)}`, where, path, key, param: name, value: name ? examples[name] : raw,
    };
  };
  const rows = [];
  const segments = String(action.path || '').split('/');
  segments.forEach((segment, i) => {
    if (WHOLE.test(segment) || (segment && /\d/.test(segment) && !/^v\d+$/i.test(segment) && !PLACEHOLDER.test(segment))) {
      rows.push({ ...row('path', [i], `path /${segments[i - 1] || ''}/…`, segment), before: segments[i - 1] });
    }
  });
  Object.entries(action.query || {}).forEach(([key, value]) => {
    if (!SECRETISH.test(key) && (WHOLE.test(String(value)) || !PLACEHOLDER.test(String(value)))) rows.push(row('query', [key], `?${key}`, value));
  });
  const walk = (value, path) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, [...path, i]));
    else if (value && typeof value === 'object') {
      Object.entries(value).forEach(([k, v]) => !SECRETISH.test(k) && walk(v, [...path, k]));
    } else if (value !== null && value !== undefined
      && (WHOLE.test(String(value)) || !PLACEHOLDER.test(String(value)))) {
      rows.push(row('body', path, keyLabel(path) || 'body', value));
    }
  };
  if (action.body !== undefined) walk(action.body, []);
  return rows;
}

const uses = (action, name) => {
  const re = new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`);
  return re.test(JSON.stringify([action.path, action.query, action.headers, action.body]));
};

/**
 * The action with a filled-in value fixed again: its example put back where the {{parameter}}
 * was, and the parameter removed once nothing uses it (pure). Needs the parameter's example.
 */
export function fixParameter(action, field) {
  if (!field.param || field.value === undefined) return action;
  const next = JSON.parse(JSON.stringify(action));
  const { value } = field;
  if (field.where === 'path') {
    const segments = next.path.split('/');
    segments[field.path[0]] = String(value);
    next.path = segments.join('/');
  } else if (field.where === 'query') {
    next.query[field.path[0]] = String(value);
  } else if (!field.path.length) {
    next.body = value;
  } else {
    const parent = field.path.slice(0, -1).reduce((v, key) => v[key], next.body);
    parent[field.path[field.path.length - 1]] = value;
  }
  if (!uses(next, field.param)) {
    next.params = (next.params || []).filter((p) => p.name !== field.param);
  }
  return next;
}

/** The action with a parameter renamed everywhere it's used (pure). */
export function renameParameter(action, from, to) {
  const re = new RegExp(`\\{\\{\\s*${from}\\s*\\}\\}`, 'g');
  const swap = (value) => {
    if (typeof value === 'string') return value.replace(re, `{{${to}}}`);
    if (Array.isArray(value)) return value.map(swap);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v)]));
    return value;
  };
  return {
    ...action,
    path: swap(action.path),
    query: swap(action.query || {}),
    headers: swap(action.headers || {}),
    ...(action.body !== undefined && { body: swap(action.body) }),
    params: (action.params || []).map((p) => (p.name === from ? { ...p, name: to } : p)),
  };
}
