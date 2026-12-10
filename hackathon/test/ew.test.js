// Experience Workspace: browser access from da.live and aem.page, and IMS sign-in with DA tokens.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuthenticator, readClaims } from '../gateway/auth.js';
import { createGateway } from '../gateway/handler.js';
import { parseOrigins } from '../gateway/http.js';
import MemoryStore from '../packages/workflow-runtime/src/store.js';
import { generateKey } from '../packages/workflow-runtime/src/crypto-box.js';

const NOW = Date.parse('2026-03-02T10:00:00Z');
const ENV = {
  GATEWAY_SIGNING_SECRET: 'sign',
  GATEWAY_PUBLIC_URL: 'https://gw.test',
  SECRETS_MASTER_KEY: generateKey(),
  ADMIN_DEV_TOKEN: 'dev-token',
};
const IMS_ENV = { IMS_CLIENT_ID: 'darkalley', ADMIN_ALLOWED_EMAIL_DOMAINS: 'adobe.com' };

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** An IMS-shaped access token (the signature isn't checked locally: IMS checks it). */
function imsToken(claims = {}) {
  return [encode({ alg: 'RS256', kid: 'ims_na1-key-at-1' }), encode({
    type: 'access_token', client_id: 'darkalley', user_id: 'u1@AdobeID', created_at: String(NOW - 60000), expires_in: '86400000', ...claims,
  }), 'signature'].join('.');
}

function fakeIms({ status = 200, profile = { email: 'raj@adobe.com', name: 'Raj Patel', userId: 'u1@AdobeID' } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization });
    return status === 200 ? Response.json(profile) : Response.json({ error: 'invalid_token' }, { status });
  };
  return { calls, fetchImpl };
}

const request = (token) => new Request('https://gw.test/x', { headers: token ? { authorization: `Bearer ${token}` } : {} });

async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

test('CORS origins accept exact origins and wildcard labels and ports', () => {
  const origins = parseOrigins('https://da.live, https://*.aem.page,http://localhost:*');
  assert.equal(origins.any, false);
  assert.deepEqual(
    ['https://da.live', 'https://main--forms-workflow--ravise5.aem.page', 'http://localhost:3000', 'http://localhost']
      .map(origins.allows),
    [true, true, true, true],
  );
  assert.deepEqual(
    ['https://evil.da.live', 'https://a.b.aem.page', 'https://aem.page.evil.test', 'http://localhost.evil.test:3000', 'http://da.live']
      .map(origins.allows),
    [false, false, false, false, false],
  );
  assert.equal(parseOrigins('*').any, true);
});

test('preflights from da.live and aem.page allow the private network request to the local gateway', async () => {
  const gateway = await createGateway({
    config: { automations: {} }, store: new MemoryStore(), env: { ...ENV, CORS_ALLOWED_ORIGINS: 'https://da.live,https://*.aem.page' }, llm: null,
  });
  const preflight = (origin) => gateway.handle(new Request('https://gw.test/adobe/forms/af/admin/session', {
    method: 'OPTIONS',
    headers: {
      origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization', 'access-control-request-private-network': 'true',
    },
  }));
  const allowed = await preflight('https://main--forms-workflow--ravise5.aem.page');
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://main--forms-workflow--ravise5.aem.page');
  assert.equal(allowed.headers.get('access-control-allow-private-network'), 'true');
  assert.match(allowed.headers.get('access-control-allow-headers'), /authorization/);
  const other = await preflight('https://elsewhere.test');
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  assert.equal(other.headers.get('access-control-allow-private-network'), null);
});

test('a DA (darkalley) IMS token signs in through the IMS profile', async () => {
  const ims = fakeIms();
  const auth = createAuthenticator({ env: { ...ENV, ...IMS_ENV }, fetchImpl: ims.fetchImpl, now: () => NOW });
  const token = imsToken();
  const user = await auth.authenticate(request(token));
  assert.deepEqual(user, {
    id: 'u1@AdobeID', name: 'Raj Patel', email: 'raj@adobe.com', method: 'ims',
  });
  assert.equal(ims.calls[0].url, 'https://ims-na1.adobelogin.com/ims/profile/v1', 'no client_id parameter, like da-admin');
  assert.equal(ims.calls[0].authorization, `Bearer ${token}`);
  await auth.authenticate(request(token));
  assert.equal(ims.calls.length, 1, 'validated users are cached');
  assert.equal((await auth.authenticate(request('dev-token'))).method, 'dev', 'the dev token still works');
});

test('rejected sign-ins explain why, without the token', async () => {
  const check = async (token, { env = IMS_ENV, ims = fakeIms() } = {}) => {
    const auth = createAuthenticator({ env: { ...ENV, ...env }, fetchImpl: ims.fetchImpl, now: () => NOW });
    const error = await rejection(auth.authenticate(request(token)));
    assert.ok(!JSON.stringify(error.details).includes(token || '-'), 'the token never appears in the details');
    return {
      status: error.status, message: error.message, checks: error.details.checks.join(' '), ims,
    };
  };

  const wrongClient = await check(imsToken({ client_id: 'other-app' }));
  assert.equal(wrongClient.status, 401);
  assert.match(wrongClient.checks, /issued to the IMS client "other-app".*add darkalley/);
  assert.equal(wrongClient.ims.calls.length, 0, 'IMS is not called for a token that fails the local checks');

  const expired = await check(imsToken({ created_at: String(NOW - 90000000) }));
  assert.match(expired.checks, /expired at 2026-03-02T09:00/);

  const outsider = await check(imsToken(), { ims: fakeIms({ profile: { email: 'someone@example.com', name: 'X' } }) });
  assert.equal(outsider.status, 403);
  assert.match(outsider.checks, /domain is example\.com; the gateway allows adobe\.com/);

  const invalid = await check(imsToken(), { ims: fakeIms({ status: 401 }) });
  assert.equal(invalid.status, 401);
  assert.match(invalid.checks, /HTTP 401 \(invalid_token\)/);

  const disabled = await check(imsToken(), { env: {} });
  assert.match(disabled.message, /IMS sign-in is not enabled/);
  assert.match(disabled.checks, /IMS_CLIENT_ID=darkalley/);

  assert.match((await check('not-a-jwt')).checks, /neither the gateway's ADMIN_DEV_TOKEN nor an IMS access token/);
  assert.equal(readClaims(imsToken()).client_id, 'darkalley');
});

test('GET admin/session returns the rejection reasons; other admin routes don\'t', async () => {
  const gateway = await createGateway({
    config: { automations: {} },
    store: new MemoryStore(),
    env: { ...ENV, ...IMS_ENV },
    fetchImpl: fakeIms().fetchImpl,
    llm: null,
    now: () => NOW,
  });
  const get = async (path) => {
    const response = await gateway.handle(new Request(`https://gw.test/adobe/forms/af/admin/${path}`, {
      headers: { authorization: `Bearer ${imsToken({ client_id: 'other-app' })}` },
    }));
    return { status: response.status, body: await response.json() };
  };
  const session = await get('session');
  assert.equal(session.status, 401);
  assert.equal(session.body.details.token.clientId, 'other-app');
  assert.deepEqual(session.body.details.ims, { enabled: true, clientIds: ['darkalley'], emailDomains: ['adobe.com'] });
  const automations = await get('automations');
  assert.equal(automations.status, 401);
  assert.equal(automations.body.details, undefined);
});
