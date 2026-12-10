/*
 * Config-file automations (config/automations.json) and helpers shared with app-created ones.
 * Form definitions only reference an automationId. Secrets are never stored in the config file:
 * `secretRef` and `engineKeyRef` must be references (`env:NAME`), and
 * `target.url` may be one too, since engine webhook URLs often act as bearer credentials.
 * App-created automations (automations.js) use `secret:<id>` references to the secret store.
 */
const REF_PREFIX = 'env:';

export function isEnvRef(value) {
  return typeof value === 'string' && value.startsWith(REF_PREFIX);
}

export function resolveRef(value, env) {
  return isEnvRef(value) ? env[value.slice(REF_PREFIX.length)] : value;
}

/** /forms/claim.json, /forms/claim.html (a DA document) and /forms/claim are the same form. */
export function normalizeFormPath(path) {
  return `/${String(path || '').replace(/^\/+/, '')}`.replace(/\.(json|html)$/, '');
}

/**
 * Validates the config file. Throws on literal secrets or missing fields.
 * @param {{automations: Object<string, Object>}} config
 * @returns {Map<string, Object>}
 */
export function parseAutomations(config) {
  const automations = new Map();
  Object.entries(config?.automations || {}).forEach(([id, automation]) => {
    const where = `automation "${id}"`;
    if (!automation?.target?.url) {
      throw new Error(`${where}: target.url is required`);
    }
    ['secretRef', 'engineKeyRef'].forEach((field) => {
      if (!isEnvRef(automation[field])) {
        throw new Error(`${where}: ${field} must reference a secret (e.g. "env:NAME"), never contain one`);
      }
    });
    automations.set(id, {
      enabled: true,
      connections: [],
      ...automation,
      id,
      source: 'config',
      forms: (automation.forms || []).map(normalizeFormPath),
    });
  });
  return automations;
}

export function isFormAllowed(automation, formPath) {
  return !automation.forms.length || automation.forms.includes(normalizeFormPath(formPath));
}
