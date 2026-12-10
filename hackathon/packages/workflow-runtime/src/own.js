/*
 * Own-property lookups for keys that come from input (URLs, definitions, expressions).
 * Plain `object[key]` follows the prototype chain, so keys like "constructor" or "__proto__"
 * would reach Object, Function and their methods.
 */
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeKey(key) {
  return !FORBIDDEN_KEYS.has(String(key));
}

/** object[key] if it's an own property and the key is safe; otherwise undefined. */
export function own(object, key) {
  if (object === null || object === undefined || !isSafeKey(key)) return undefined;
  return Object.hasOwn(Object(object), key) ? object[key] : undefined;
}
