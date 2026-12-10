/*
 * Storage used by the gateway: a key/value store for submissions and resume links, plus a
 * blob store for attachments. The interface is async so it can be backed by edge storage
 * (e.g. a KV namespace or Durable Object for records and an object bucket for blobs).
 *
 * `update(key, fn)` must apply `fn` atomically; the in-memory version does so because it
 * never awaits between reading and writing. `create(key, value)` is a conditional put (only if
 * the key doesn't exist): it's what makes processing a submission idempotent. `list(prefix)`
 * maps to a prefix listing (KV list, or a DynamoDB query on the record type).
 */
export default class MemoryStore {
  constructor({ records = {}, onChange } = {}) {
    this.records = new Map(Object.entries(records));
    this.blobs = new Map();
    this.onChange = onChange;
  }

  async get(key) {
    const value = this.records.get(key);
    return value === undefined ? null : structuredClone(value);
  }

  async put(key, value) {
    this.records.set(key, structuredClone(value));
    this.onChange?.(this);
  }

  /** Adds one to a counter (starting from `start`) and returns the new value, atomically. */
  async increment(key, start = 0) {
    const value = (this.records.get(key)?.value ?? start) + 1;
    this.records.set(key, { value });
    this.onChange?.(this);
    return value;
  }

  /** Stores `value` only if `key` doesn't exist (a conditional put). Returns whether it did. */
  async create(key, value) {
    if (this.records.has(key)) return false;
    this.records.set(key, structuredClone(value));
    this.onChange?.(this);
    return true;
  }

  async update(key, fn) {
    const current = this.records.get(key);
    if (current === undefined) {
      return null;
    }
    const next = fn(structuredClone(current));
    this.records.set(key, structuredClone(next));
    this.onChange?.(this);
    return next;
  }

  async delete(key) {
    const existed = this.records.delete(key);
    if (existed) this.onChange?.(this);
    return existed;
  }

  /** Values whose key starts with `prefix`. */
  async list(prefix) {
    return [...this.records.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => structuredClone(value));
  }

  async putBlob(key, bytes, meta) {
    this.blobs.set(key, { bytes: new Uint8Array(bytes), meta });
  }

  async getBlob(key) {
    return this.blobs.get(key) || null;
  }

  toJSON() {
    return Object.fromEntries(this.records);
  }
}
