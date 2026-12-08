/*
 * Admin API authentication.
 *  - Local development: `Authorization: Bearer <ADMIN_DEV_TOKEN>`.
 *  - Experience Workspace: the IMS access token from the DA App SDK. Validated by calling the IMS
 *    profile endpoint when IMS_CLIENT_ID is set (UNVERIFIED: not tested against IMS in this
 *    project; confirm the endpoint, client id and required scopes before relying on it).
 *    ADMIN_ALLOWED_EMAIL_DOMAINS is required with IMS: without it, any IMS user would be an admin.
 */
import {
  bearerToken, HttpError, safeEqual, sha256,
} from './http.js';

const CACHE_MS = 5 * 60 * 1000;

export function createAuthenticator({ env, fetchImpl = (...args) => fetch(...args), now = () => Date.now() }) {
  const cache = new Map();
  const imsBase = (env.IMS_BASE_URL || 'https://ims-na1.adobelogin.com').replace(/\/$/, '');
  const allowedDomains = (env.ADMIN_ALLOWED_EMAIL_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
  if (env.IMS_CLIENT_ID && !allowedDomains.length) {
    throw new Error('IMS_CLIENT_ID is set but ADMIN_ALLOWED_EMAIL_DOMAINS is empty: every IMS user would be an admin');
  }

  async function fromIms(token) {
    const cacheKey = await sha256(token);
    const cached = cache.get(cacheKey);
    if (cached && cached.expires > now()) return cached.user;
    let profile;
    try {
      const response = await fetchImpl(`${imsBase}/ims/profile/v1?client_id=${encodeURIComponent(env.IMS_CLIENT_ID)}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      profile = await response.json();
    } catch (e) {
      throw new HttpError(401, 'unauthorized', 'The IMS token could not be validated');
    }
    const email = String(profile.email || '').toLowerCase();
    if (!allowedDomains.some((d) => email.endsWith(`@${d}`))) {
      throw new HttpError(403, 'forbidden', 'This user is not allowed to manage automations');
    }
    const user = {
      id: profile.userId || email, name: profile.name || profile.displayName || email, email, method: 'ims',
    };
    cache.set(cacheKey, { user, expires: now() + CACHE_MS });
    return user;
  }

  return {
    imsEnabled: Boolean(env.IMS_CLIENT_ID),
    /**
     * @returns {Promise<{id, name, email?, method}>}
     */
    async authenticate(request) {
      const token = bearerToken(request);
      if (!token) throw new HttpError(401, 'unauthorized', 'Sign in to manage automations');
      if (env.ADMIN_DEV_TOKEN && safeEqual(token, env.ADMIN_DEV_TOKEN)) {
        return { id: 'dev', name: env.ADMIN_DEV_USER_NAME || 'Local admin', method: 'dev' };
      }
      if (env.IMS_CLIENT_ID) return fromIms(token);
      throw new HttpError(401, 'unauthorized', 'Invalid token. IMS sign-in is not enabled on this gateway (IMS_CLIENT_ID is not set).');
    },
  };
}
