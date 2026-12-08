/*
 * Automation registry: config-file automations (read-only, env references) plus automations
 * created in the Form Automations app (stored records, secret-store references).
 */
import { collectReferences } from '../workflow/definition.js';
import { isEnvRef, parseAutomations, resolveRef } from './config.js';

const SECRET_PREFIX = 'secret:';

export function createAutomations({
  config, store, secrets, env,
}) {
  const statics = parseAutomations(config);
  const key = (id) => `automation:${id}`;

  async function resolveValue(value) {
    if (typeof value === 'string' && value.startsWith(SECRET_PREFIX)) {
      return secrets.reveal(value.slice(SECRET_PREFIX.length));
    }
    return isEnvRef(value) ? resolveRef(value, env) : value;
  }

  function staticAgents(automation) {
    return Object.fromEntries(Object.entries(automation.agents || {}).map(([id, agent]) => [id, {
      ...agent,
      id,
      url: resolveRef(agent.url, env),
      credentialRef: agent.credentialRef,
    }]));
  }

  /** Agents and connections the automation may use (from its definition or config). */
  function permissions(automation) {
    if (automation.source === 'config') {
      return {
        agentIds: Object.keys(automation.agents || {}),
        connectionIds: automation.connections || [],
      };
    }
    const refs = collectReferences(automation.definition);
    return {
      agentIds: refs.agents.map((a) => a.id).filter(Boolean),
      connectionIds: refs.connections,
    };
  }

  const api = {
    SECRET_PREFIX,

    async getRecord(id) {
      if (statics.has(id)) return statics.get(id);
      return store.get(key(id));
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
        inlineAgents: automation.source === 'config' ? staticAgents(automation) : {},
        ...permissions(automation),
      };
    },

    /** Secret of an inline (config-file) agent. */
    resolveInlineCredential(agent) {
      return agent.credentialRef ? resolveRef(agent.credentialRef, env) : null;
    },

    async list() {
      const dynamic = await store.list('automation:');
      return [...statics.values(), ...dynamic];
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
