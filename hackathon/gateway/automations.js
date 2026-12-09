/*
 * Automation registry: config-file automations (read-only, env references) plus automations
 * created in the Form Automations app (stored records, secret-store references).
 */
import { collectReferences } from '../workflow/definition.js';
import { migrated } from '../workflow/migrate.js';
import { isEnvRef, parseAutomations, resolveRef } from './config.js';

const SECRET_PREFIX = 'secret:';

export function createAutomations({
  config, store, secrets, env, presetOf = () => null,
}) {
  // definitions written for the old app connections are read in today's form (workflow/migrate.js)
  const current = (record) => (record?.definition ? { ...record, definition: migrated(record.definition, { presetOf }) } : record);
  const statics = parseAutomations(config);
  const key = (id) => `automation:${id}`;

  async function resolveValue(value) {
    if (typeof value === 'string' && value.startsWith(SECRET_PREFIX)) {
      return secrets.reveal(value.slice(SECRET_PREFIX.length));
    }
    return isEnvRef(value) ? resolveRef(value, env) : value;
  }

  /**
   * Connections and MCP tools the automation may use, from its definition (both sources).
   * toolPolicy: {<connection>: {all, allow: [names], deny: [names]}}, the union over its steps.
   */
  function permissions(automation) {
    const refs = collectReferences(automation.definition);
    const toolPolicy = {};
    refs.tools.forEach(({ connection, tool, filter }) => {
      const policy = toolPolicy[connection] || { all: false, allow: [], deny: null };
      if (tool) policy.allow.push(tool);
      else if (filter.mode === 'selected') policy.allow.push(...filter.names);
      else if (filter.mode === 'except') policy.deny = policy.deny ? policy.deny.filter((n) => filter.names.includes(n)) : [...filter.names];
      else policy.all = true;
      toolPolicy[connection] = policy;
    });
    return {
      connectionIds: [...new Set([...refs.connections, ...(automation.source === 'config' ? automation.connections || [] : [])])],
      toolPolicy,
    };
  }

  const api = {
    SECRET_PREFIX,

    async getRecord(id) {
      if (statics.has(id)) return current(statics.get(id));
      return current(await store.get(key(id)));
    },

    /**
     * Resolves an automation and its secrets for one request.
     * @param {string} id
     * @param {Object} [options]
     * @param {boolean} [options.requireEnabled] - Return null for paused or draft automations
     * @returns {Promise<Object|null>} Automation with url, secret, engineKey, agentIds and
     *   connectionIds, or null if it doesn't exist or can't be used
     */
    async resolve(id, { requireEnabled = false } = {}) {
      const automation = typeof id === 'string' ? await api.getRecord(id) : null;
      if (!automation || (requireEnabled && automation.enabled === false)) return null;
      const [url, secret, engineKey] = await Promise.all([
        resolveValue(automation.target?.url),
        resolveValue(automation.secretRef),
        resolveValue(automation.engineKeyRef),
      ]);
      if (requireEnabled && (!url || !secret || !engineKey)) return null;
      return {
        ...automation,
        url,
        secret,
        engineKey,
        ...permissions(automation),
      };
    },

    async list() {
      const dynamic = await store.list('automation:');
      return [...statics.values(), ...dynamic].map(current);
    },

    isStatic: (id) => statics.has(id),

    async save(record) {
      if (statics.has(record.id)) throw new Error('Config-file automations are read-only');
      await store.put(key(record.id), record);
      return record;
    },

    async update(id, fn) {
      if (statics.has(id)) throw new Error('Config-file automations are read-only');
      return store.update(key(id), fn);
    },

    async remove(id) {
      return store.delete(key(id));
    },

    staticIds: () => [...statics.keys()],
  };
  return api;
}
