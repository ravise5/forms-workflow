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

/** The IPv4 address an IPv6 address embeds (::ffff:a.b.c.d, ::ffff:7f00:1, ::7f00:1), if any. */
function embeddedIpv4(host) {
  const dotted = /^(?:0*:)*:?(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
  if (dotted) return dotted[1];
  const hex = /^(?:0*:)*:(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return [Math.floor(hi / 256), hi % 256, Math.floor(lo / 256), lo % 256].join('.');
}

/**
 * Whether an IP address (or a host name like localhost) is private, loopback, link-local or
 * otherwise reserved: the gateway never calls those unless local targets are allowed.
 */
export function isPrivateAddress(value) {
  const host = String(value || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : embeddedIpv4(host);
  if (v4) {
    const [a, b] = v4.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127) // carrier-grade NAT
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19));
  }
  if (host.includes(':')) {
    return /^(::1?|f[cd][0-9a-f]{0,2}:.*|fe[89ab][0-9a-f]:.*|ff[0-9a-f]{2}:.*|0*:0*:.*)$/i.test(host)
      || host === '::';
  }
  return false;
}

/**
 * Blocks deliveries to non-HTTPS or private-network targets (SSRF protection) unless
 * local targets are explicitly allowed, e.g. for the local engine simulator. Host names are
 * checked by name here; checkResolvedHost() also checks what they resolve to (where DNS is
 * available).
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
  return isPrivateAddress(url.hostname) ? 'target resolves to a private address' : null;
}

/**
 * Checks the addresses a host name resolves to (DNS rebinding to private addresses).
 * @param {string} hostname
 * @param {Function} resolve - async (hostname) => [address, ...]
 * @returns {Promise<string|null>} Why the host must not be called, or null
 */
export async function checkResolvedHost(hostname, resolve) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  if (!resolve || /^[\d.]+$/.test(host) || host.includes(':')) return null;
  let addresses;
  try {
    addresses = await resolve(host);
  } catch (e) {
    return `can't resolve ${host}`;
  }
  return addresses.some(isPrivateAddress) ? 'target resolves to a private address' : null;
}
