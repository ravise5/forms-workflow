/*
 * Form Automations: an Experience Workspace fullscreen app (DA App SDK) for setting up what
 * happens after an AEM form is submitted.
 *
 * Modes:
 *  - Experience Workspace: inside da.live/app/{org}/{site}/tools/form-automations. The DA App
 *    SDK provides the IMS token (sent to the gateway and the DA admin API) and the site context.
 *  - Local: the page opened directly (e.g. from `npm start` in hackathon/). Signs in with the
 *    gateway's admin dev token, passed as #token=… once and kept in sessionStorage.
 * The gateway URL comes from ?gateway=…, the `workflow-gateway` meta tag (injected by the local
 * dev server), or defaults to the Forms Submission Service.
 */
import { createApi, createContent } from './api.js';
import {
  badge, button, closeOverlays, field, h,
} from './dom.js';
import renderAutomations from './views/automations.js';
import renderConnections, { attentionCount } from './views/connections.js';
import { platformChip } from './views/platform.js';
import renderRuns from './views/runs.js';
import renderWizard from './views/wizard.js';

const DEFAULT_GATEWAY = 'https://forms.adobe.com/adobe/forms/af/';
const TOKEN_KEY = 'form-automations-dev-token';
const SDK_URL = 'https://da.live/nx/utils/sdk.js';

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

function gatewayUrl() {
  const fromQuery = new URLSearchParams(window.location.search).get('gateway');
  const fromMeta = document.querySelector('meta[name="workflow-gateway"]')?.content;
  const url = fromQuery || fromMeta || DEFAULT_GATEWAY;
  return url.endsWith('/') ? url : `${url}/`;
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

function header(app) {
  const { session } = app;
  const right = h('div', { class: 'fa-header-right' });
  const initials = session.user.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2)
    .toUpperCase();
  right.append(
    badge(app.mode === 'ew' ? 'Experience Workspace' : 'Local mode', 'neutral'),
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

async function start(root, { mode, getToken, context }) {
  const api = createApi(`${gatewayUrl()}admin/`, getToken);
  let session;
  try {
    session = await api.get('session');
  } catch (e) {
    if (mode === 'local' && e.status === 401) {
      signIn(root, getToken() ? 'That token was not accepted.' : 'Sign in with the local admin token.', () => start(root, { mode, getToken, context }));
    } else {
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
    content: createContent({
      mode, getToken, context, formsPath: new URLSearchParams(window.location.search).get('forms') || undefined,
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
    await start(root, { mode: 'ew', getToken: () => sdk.token, context: sdk.context });
  } else {
    readDevToken();
    await start(root, { mode: 'local', getToken: () => sessionStorage.getItem(TOKEN_KEY) || '' });
  }
}());
