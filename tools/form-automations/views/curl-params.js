// "Make parameter" for actions imported from cURL: the literal values in an action's path, query
// and body, and turning one into a {{parameter}} (type from the literal, the literal kept as its
// example). Pure functions on the action draft; the editor re-renders from the result.

const PLACEHOLDER = /\{\{\s*[A-Za-z_]\w*\s*\}\}/;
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
