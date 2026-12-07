/*
 * Automation config. Form definitions only reference an automationId; everything else lives
 * here. Secrets are never stored in this file: `secretRef` and `engineKeyRef` must be references
 * (`env:NAME`), and `target.url` may be one too, since engine webhook URLs often act as bearer
 * credentials. In production this is the Automation Config Store backed by a secrets manager.
 */
const REF_PREFIX = 'env:';

function isRef(value) {
  return typeof value === 'string' && value.startsWith(REF_PREFIX);
}

export function resolveRef(value, env) {
  return isRef(value) ? env[value.slice(REF_PREFIX.length)] : value;
}

export function normalizeFormPath(path) {
  return `/${String(path || '').replace(/^\/+/, '')}`.replace(/\.json$/, '');
}

/**
 * Validates the raw config. Throws on literal secrets or missing fields.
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
      if (!isRef(automation[field])) {
        throw new Error(`${where}: ${field} must reference a secret (e.g. "env:NAME"), never contain one`);
      }
    });
    automations.set(id, {
      enabled: true,
      ...automation,
      id,
      forms: (automation.forms || []).map(normalizeFormPath),
    });
  });
  return automations;
}

/**
 * Resolves an automation and its secrets for one request.
 * @returns {Object|null} Automation with `url`, `secret` and `engineKey`, or null if unusable.
 */
export function getAutomation(automations, id, env) {
  const automation = automations.get(id);
  if (!automation || automation.enabled === false) {
    return null;
  }
  const url = resolveRef(automation.target.url, env);
  const secret = resolveRef(automation.secretRef, env);
  const engineKey = resolveRef(automation.engineKeyRef, env);
  if (!url || !secret || !engineKey) {
    return null;
  }
  return {
    ...automation, url, secret, engineKey,
  };
}

export function isFormAllowed(automation, formPath) {
  return !automation.forms.length || automation.forms.includes(normalizeFormPath(formPath));
}

/**
 * Blocks deliveries to non-HTTPS or private-network targets (SSRF protection) unless
 * local targets are explicitly allowed, e.g. for the local engine simulator.
 */
export function checkTargetUrl(value, { allowLocal = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch (e) {
    return 'invalid URL';
  }
  if (allowLocal) {
    return ['http:', 'https:'].includes(url.protocol) ? null : 'unsupported protocol';
  }
  if (url.protocol !== 'https:') {
    return 'target must use HTTPS';
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const privateHost = host === 'localhost'
    || host.endsWith('.localhost')
    || /^(127|10|0)\./.test(host)
    || /^192\.168\./.test(host)
    || /^169\.254\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    || /^(::1?|f[cd][0-9a-f]{2}:.*|fe80:.*)$/i.test(host);
  return privateHost ? 'target resolves to a private address' : null;
}
