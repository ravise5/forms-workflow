/*
 * Admin API authentication.
 *  - Local development: `Authorization: Bearer <ADMIN_DEV_TOKEN>`.
 *  - Experience Workspace: the IMS access token the DA App SDK hands the app (da.live signs users
 *    in with the IMS client `darkalley`, on production IMS). Enabled by IMS_CLIENT_ID, the
 *    comma-separated client ids a token may be issued to. Validation:
 *      1. the token's claims (a JWT, read without trusting them): type access_token, not expired,
 *         client_id on the IMS_CLIENT_ID list;
 *      2. IMS itself: GET /ims/profile/v1 with the token, no client_id parameter (how da-admin
 *         validates DA tokens). IMS checks the signature and expiry; the profile gives the email;
 *      3. the email's domain must be in ADMIN_ALLOWED_EMAIL_DOMAINS (required with IMS: without
 *         it, any Adobe user would be an admin).
 *    A rejection carries `details.checks`, readable reasons for GET admin/session. They never
 *    contain the token, only claims about it (type, client, expiry) and the email's domain.
 */
import {
  bearerToken, HttpError, safeEqual, sha256,
} from './http.js';

const CACHE_MS = 5 * 60 * 1000;

const list = (value) => String(value || '').split(',').map((v) => v.trim()).filter(Boolean);

/** The claims of an IMS access token (a JWT); null if it isn't one. Not verified: IMS does that. */
export function readClaims(token) {
  const [, payload] = String(token).split('.');
  if (!payload) return null;
  try {
    const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    return claims && typeof claims === 'object' ? claims : null;
  } catch (e) {
    return null;
  }
}

function describeClaims(claims, now) {
  const created = Number(claims.created_at);
  const lifetime = Number(claims.expires_in);
  const expiresAt = Number.isFinite(created) && Number.isFinite(lifetime) ? created + lifetime : null;
  return {
    type: claims.type || null,
    clientId: claims.client_id || null,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    expired: expiresAt ? expiresAt <= now : null,
  };
}

export function createAuthenticator({ env, fetchImpl = (...args) => fetch(...args), now = () => Date.now() }) {
  const cache = new Map();
  const imsBase = (env.IMS_BASE_URL || 'https://ims-na1.adobelogin.com').replace(/\/$/, '');
  const clientIds = list(env.IMS_CLIENT_ID);
  const allowedDomains = list(env.ADMIN_ALLOWED_EMAIL_DOMAINS).map((d) => d.toLowerCase());
  if (clientIds.length && !allowedDomains.length) {
    throw new Error('IMS_CLIENT_ID is set but ADMIN_ALLOWED_EMAIL_DOMAINS is empty: every IMS user would be an admin');
  }

  const reject = (status, message, checks, token = null) => new HttpError(
    status,
    status === 403 ? 'forbidden' : 'unauthorized',
    message,
    {
      checks,
      ...(token && { token }),
      ims: { enabled: Boolean(clientIds.length), clientIds, emailDomains: allowedDomains },
    },
  );

  async function profileOf(token, summary) {
    let response;
    try {
      response = await fetchImpl(`${imsBase}/ims/profile/v1`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      throw reject(401, 'IMS could not be reached to check your sign-in', [`The gateway couldn't reach ${imsBase} (${e.message}).`], summary);
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const reason = [body.error, body.error_description].filter(Boolean).join(': ');
      throw reject(401, 'IMS did not accept your sign-in', [
        `${imsBase}/ims/profile/v1 answered HTTP ${response.status}${reason ? ` (${reason})` : ''}.`,
        'Sign out of da.live and in again, then reload the app.',
      ], summary);
    }
    return response.json();
  }

  async function fromIms(token) {
    const cacheKey = await sha256(token);
    const cached = cache.get(cacheKey);
    if (cached && cached.expires > now()) return cached.user;
    const claims = readClaims(token);
    if (!claims) {
      throw reject(401, 'This is not an IMS access token', [
        'The token is neither the gateway\'s ADMIN_DEV_TOKEN nor an IMS access token (a JWT).',
      ]);
    }
    const summary = describeClaims(claims, now());
    const problems = [];
    if (summary.type !== 'access_token') problems.push(`The token's type is "${summary.type}"; an access_token is required.`);
    if (summary.expired) problems.push(`The token expired at ${summary.expiresAt}. Reload da.live to get a new one.`);
    if (!clientIds.includes(summary.clientId)) {
      problems.push(`The token was issued to the IMS client "${summary.clientId}", which isn't in IMS_CLIENT_ID (${clientIds.join(', ')}). For Experience Workspace (da.live) tokens, add darkalley.`);
    }
    if (problems.length) throw reject(401, 'Your sign-in token was rejected', problems, summary);

    const profile = await profileOf(token, summary);
    const email = String(profile.email || '').toLowerCase();
    if (!email) {
      throw reject(403, 'IMS returned no email address for this user', ['The profile has no email, so ADMIN_ALLOWED_EMAIL_DOMAINS can\'t be checked.'], summary);
    }
    const domain = email.split('@').pop();
    if (!allowedDomains.some((d) => domain === d)) {
      throw reject(403, 'This user is not allowed to manage automations', [
        `Your email domain is ${domain}; the gateway allows ${allowedDomains.join(', ')} (ADMIN_ALLOWED_EMAIL_DOMAINS).`,
      ], summary);
    }
    const user = {
      id: profile.userId || email, name: profile.name || profile.displayName || email, email, method: 'ims',
    };
    const expiresAt = summary.expiresAt ? Date.parse(summary.expiresAt) : Infinity;
    cache.set(cacheKey, { user, expires: Math.min(now() + CACHE_MS, expiresAt) });
    return user;
  }

  return {
    imsEnabled: Boolean(clientIds.length),
    /**
     * @returns {Promise<{id, name, email?, method}>}
     */
    async authenticate(request) {
      const token = bearerToken(request);
      if (!token) throw reject(401, 'Sign in to manage automations', ['The request has no Authorization: Bearer token.']);
      if (env.ADMIN_DEV_TOKEN && safeEqual(token, env.ADMIN_DEV_TOKEN)) {
        return { id: 'dev', name: env.ADMIN_DEV_USER_NAME || 'Local admin', method: 'dev' };
      }
      if (clientIds.length) return fromIms(token);
      const claims = readClaims(token);
      throw reject(401, 'Invalid token. IMS sign-in is not enabled on this gateway (IMS_CLIENT_ID is not set).', [
        claims ? 'This looks like an IMS token, but the gateway doesn\'t accept IMS sign-in.' : 'The token is not the gateway\'s ADMIN_DEV_TOKEN.',
        'To accept Experience Workspace sign-in, set IMS_CLIENT_ID=darkalley and ADMIN_ALLOWED_EMAIL_DOMAINS in hackathon/.env and restart.',
      ], claims ? describeClaims(claims, now()) : null);
    },
  };
}
