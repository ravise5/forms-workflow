/*
 * Form Automations: an Experience Workspace fullscreen app (DA App SDK) for setting up what
 * happens after an AEM form is submitted.
 *
 * Modes:
 *  - Experience Workspace: inside da.live/app/{org}/{site}/tools/form-automations. The DA App
 *    SDK provides the IMS token (sent to the gateway and the DA admin API) and the site context.
 *  - Local: the page opened directly (e.g. from `npm start` in hackathon/). Signs in with the
 *    gateway's admin dev token, passed as #token=… once and kept in sessionStorage.
 * The gateway URL: see resolveGateway() in ew.js. If it can't be reached, the app asks for it
 * and keeps the answer in localStorage.
 */
import { createApi, createContent } from './api.js';
import {
  badge, button, closeOverlays, field, h,
} from './dom.js';
import { checkGatewayUrl, LOCAL_GATEWAY, resolveGateway } from './ew.js';
import renderAutomations from './views/automations.js';
import renderConnections, { attentionCount } from './views/connections.js';
import { platformChip } from './views/platform.js';
import renderRuns from './views/runs.js';
import renderWizard from './views/wizard.js';

const TOKEN_KEY = 'form-automations-dev-token';
// Experience Workspace: the gateway's admin token, used instead of the IMS token when the gateway
// doesn't accept IMS sign-in (the DA calls keep using the IMS token)
const EW_TOKEN_KEY = 'form-automations-ew-dev-token';
const GATEWAY_KEY = 'form-automations-gateway';
// the meta tag is only set by the local dev server in smoke tests (a stand-in for da.live)
const SDK_URL = document.querySelector('meta[name="da-sdk"]')?.content || 'https://da.live/nx/utils/sdk.js';

const TABS = [
  ['automations', 'Automations'],
  ['connections', 'Connections'],
  ['runs', 'Runs'],
];

async function loadSdk() {
  if (window.self === window.top) return null;
  try {
    const { default: sdk } = await import(SDK_URL);
    const timeout = new Promise((resolve) => { setTimeout(() => resolve(null), 5000); });
    return await Promise.race([sdk, timeout]);
  } catch (e) {
    return null;
  }
}

const storage = {
  get: (key) => {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  },
  set: (key, value) => {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch (e) {
      // storage can be unavailable in a third-party iframe; the URL then lasts for this page
    }
  },
};

let gatewayOverride = null;

function gatewayUrl() {
  return resolveGateway({
    query: new URLSearchParams(window.location.search).get('gateway'),
    meta: document.querySelector('meta[name="workflow-gateway"]')?.content,
    saved: gatewayOverride || storage.get(GATEWAY_KEY),
  });
}

function readDevToken() {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get('token');
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#automations`);
  }
  return sessionStorage.getItem(TOKEN_KEY);
}

function signIn(root, message, onToken) {
  const input = h('input', { type: 'password', autocomplete: 'off' });
  root.replaceChildren(h(
    'section',
    { class: 'fa-signin' },
    h('h1', {}, 'Form Automations'),
    h('p', {}, message),
    field('Admin token', input, 'ADMIN_DEV_TOKEN from hackathon/.env. `npm start` prints a link that signs you in.'),
    button('Sign in', () => {
      sessionStorage.setItem(TOKEN_KEY, input.value.trim());
      onToken();
    }, { kind: 'primary' }),
  ));
}

/** The gateway can't be reached: explain why that usually happens, and let the user set its URL. */
function unreachable(root, error, retry) {
  const current = gatewayUrl();
  const saved = gatewayOverride || storage.get(GATEWAY_KEY);
  const input = h('input', {
    type: 'url', value: current, spellcheck: 'false', autocomplete: 'off', dataset: { field: 'gateway' },
  });
  const problem = h('p', { class: 'fa-error', role: 'alert' });
  const use = (url) => {
    gatewayOverride = url;
    storage.set(GATEWAY_KEY, url);
    retry();
  };
  const save = button('Save and retry', () => {
    const url = checkGatewayUrl(input.value, { typed: true });
    if (!url) {
      problem.textContent = `Enter a localhost URL such as ${LOCAL_GATEWAY}, or an https URL.`;
      return;
    }
    use(url);
  }, { kind: 'primary' });
  root.replaceChildren(h(
    'section',
    { class: 'fa-signin', dataset: { state: 'unreachable' } },
    h('h1', {}, 'Form Automations'),
    h('p', { class: 'fa-error' }, error.message),
    h(
      'ul',
      { class: 'fa-hints' },
      h('li', {}, 'Start the gateway: ', h('code', {}, 'npm start'), ' in hackathon/.'),
      h('li', {}, 'Chrome may ask to let this site access apps and services on your device. Allow it.'),
      h('li', {}, 'Safari and other WebKit browsers block https pages from calling http://localhost. Use Chrome, or reach the gateway through an HTTPS tunnel.'),
    ),
    field('Gateway URL', input, 'A localhost URL, or an https URL you trust, such as a tunnel. Your sign-in token is sent to it.'),
    problem,
    h(
      'div',
      { class: 'fa-actions' },
      save,
      button('Retry', retry),
      saved ? button('Use the default', () => use(null), { kind: 'quiet' }) : null,
    ),
  ));
}

/**
 * The gateway rejected the sign-in: show its reasons (never the token). In Experience Workspace,
 * the gateway's admin token can be used instead, for this browser tab.
 */
function rejected(root, error, { mode, retry }) {
  const checks = error.body?.details?.checks || [];
  const usingDevToken = Boolean(sessionStorage.getItem(EW_TOKEN_KEY));
  const input = h('input', { type: 'password', autocomplete: 'off' });
  root.replaceChildren(h(
    'section',
    { class: 'fa-signin', dataset: { state: 'rejected' } },
    h('h1', {}, 'Form Automations'),
    h('p', { class: 'fa-error' }, error.message),
    checks.length ? h('ul', { class: 'fa-hints', dataset: { list: 'checks' } }, checks.map((c) => h('li', {}, c))) : null,
    h('p', { class: 'fa-muted' }, `Gateway: ${gatewayUrl()}`),
    mode === 'ew' ? h(
      'details',
      { class: 'fa-signin-alt', open: usingDevToken },
      h('summary', {}, usingDevToken ? 'The admin token was not accepted' : 'Use the gateway\'s admin token instead'),
      field('Admin token', input, 'ADMIN_DEV_TOKEN from hackathon/.env. Kept for this tab only; DA still uses your Adobe sign-in.'),
      h(
        'div',
        { class: 'fa-actions' },
        button('Sign in', () => {
          sessionStorage.setItem(EW_TOKEN_KEY, input.value.trim());
          retry();
        }, { kind: 'primary' }),
        usingDevToken ? button('Use my Adobe sign-in', () => {
          sessionStorage.removeItem(EW_TOKEN_KEY);
          retry();
        }, { kind: 'quiet' }) : null,
      ),
    ) : null,
  ));
}

function header(app) {
  const { session, context } = app;
  const right = h('div', { class: 'fa-header-right' });
  const initials = session.user.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2)
    .toUpperCase();
  const site = context?.org && context?.repo ? `${context.org}/${context.repo}` : null;
  right.append(
    app.mode === 'ew'
      ? badge(site ? `Experience Workspace · ${site}` : 'Experience Workspace', 'neutral', `Site: ${site || 'unknown'}. Gateway: ${app.api.base}`)
      : badge('Local mode', 'neutral'),
    // the LLM and the engine; the AI label stays visible on every tab
    platformChip(app, right),
    h('span', { class: 'fa-user' }, h('span', { class: 'fa-avatar', 'aria-hidden': 'true' }, initials), session.user.name),
  );
  return h(
    'header',
    { class: 'fa-header' },
    h('div', {}, h('h1', {}, 'Form Automations'), h('p', { class: 'fa-muted' }, 'AEM Forms · what happens after submit')),
    right,
  );
}

/** The tabs; Connections shows how many connections need attention (errors, needed services). */
function nav(current, app) {
  return h('nav', { class: 'fa-tabs', 'aria-label': 'Sections' }, TABS.map(([id, label]) => h(
    'a',
    {
      href: `#${id}`, class: current === id ? 'active' : '', 'aria-current': current === id ? 'page' : null, dataset: { tab: id },
    },
    label,
    id === 'connections' && app.attention ? h('span', { class: 'fa-tab-count', title: `${app.attention} need attention` }, String(app.attention)) : null,
  )));
}

async function start(root, options) {
  const {
    mode, getToken, contentToken = getToken, context,
  } = options;
  const site = context?.org && context?.repo ? `${context.org}/${context.repo}` : undefined;
  const api = createApi(`${gatewayUrl()}admin/`, getToken, { site });
  let session;
  const again = () => start(root, options);
  try {
    session = await api.get('session');
  } catch (e) {
    if (e.status === 0) unreachable(root, e, again);
    else if (mode === 'local' && e.status === 401) {
      signIn(root, getToken() ? 'That token was not accepted.' : 'Sign in with the local admin token.', again);
    } else if (e.status === 401 || e.status === 403) rejected(root, e, { mode, retry: again });
    else {
      root.replaceChildren(h('section', { class: 'fa-signin' }, h('h1', {}, 'Form Automations'), h('p', { class: 'fa-error' }, e.message)));
    }
    return;
  }

  const timers = new Set();
  const toasts = h('div', { class: 'fa-toasts', role: 'status', 'aria-live': 'polite' });
  const main = h('main', { class: 'fa-main' });
  // drawers, modals and popovers: outside <main>, which views re-render (Runs every few seconds);
  // fa-main so the views' styles apply inside them
  const layer = h('div', { class: 'fa-main fa-layer' });
  const app = {
    mode,
    api,
    session,
    context,
    gateway: {
      saved: Boolean(gatewayOverride || storage.get(GATEWAY_KEY)),
      /** Saves another gateway URL (null: the default) and reloads; false if not acceptable. */
      change(value) {
        const url = value === null ? null : checkGatewayUrl(value, { typed: true });
        if (value !== null && !url) return false;
        gatewayOverride = url;
        storage.set(GATEWAY_KEY, url);
        window.location.reload();
        return true;
      },
    },
    content: createContent({
      mode, getToken: contentToken, context, formsPath: new URLSearchParams(window.location.search).get('forms') || undefined,
    }),
    wizard: null,
    main,
    layer,
    // connections that need attention (errors, services automations wait for): the tab's count
    attention: 0,
    setAttention(count) {
      app.attention = count;
      const tab = document.querySelector('.fa-tabs [data-tab="connections"]');
      if (!tab) return;
      tab.querySelector('.fa-tab-count')?.remove();
      if (count) tab.append(h('span', { class: 'fa-tab-count', title: `${count} need attention` }, String(count)));
    },
    navigate: (hash) => {
      if (window.location.hash === `#${hash}`) window.dispatchEvent(new HashChangeEvent('hashchange'));
      else window.location.hash = hash;
    },
    toast(message, kind = 'positive') {
      const toast = h('div', { class: `fa-toast fa-toast-${kind}` }, message);
      toasts.append(toast);
      setTimeout(() => toast.remove(), kind === 'negative' ? 9000 : 5000);
    },
    // timers tied to the current view; cleared on navigation
    later(fn, ms) {
      const timer = setTimeout(async () => {
        timers.delete(timer);
        if (document.body.contains(main)) await fn();
      }, ms);
      timers.add(timer);
    },
  };

  try {
    app.attention = attentionCount(await api.get('connections'));
  } catch (e) {
    // the count is a hint; the Connections tab shows the details
  }
  const shell = h('div', { class: 'fa-shell' });
  const route = async () => {
    timers.forEach(clearTimeout);
    timers.clear();
    const [path] = window.location.hash.slice(1).split('?');
    const [view = 'automations', id] = path.split('/');
    const tab = view === 'new' ? 'automations' : view;
    closeOverlays();
    layer.replaceChildren();
    shell.replaceChildren(header(app), nav(tab, app), main, layer, toasts);
    main.replaceChildren(h('p', { class: 'fa-muted' }, 'Loading…'));
    try {
      if (view === 'new') await renderWizard(app, main, id);
      else if (view === 'connections') await renderConnections(app, main);
      else if (view === 'runs') await renderRuns(app, main, id);
      else await renderAutomations(app, main, id);
    } catch (e) {
      main.replaceChildren(h('p', { class: 'fa-error' }, e.message));
    }
  };
  window.addEventListener('hashchange', route);
  root.replaceChildren(shell);
  await route();
}

(async function init() {
  const root = document.getElementById('app');
  const sdk = await loadSdk();
  if (sdk) {
    // da.live passes its own hash (#/{org}/{site} from the Apps page): not one of the app's routes
    if (window.location.hash.startsWith('#/')) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#automations`);
    }
    await start(root, {
      mode: 'ew',
      getToken: () => sessionStorage.getItem(EW_TOKEN_KEY) || sdk.token,
      contentToken: () => sdk.token,
      context: sdk.context,
    });
  } else {
    readDevToken();
    await start(root, { mode: 'local', getToken: () => sessionStorage.getItem(TOKEN_KEY) || '' });
  }
}());
