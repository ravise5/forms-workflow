/*
 * Experience Workspace helpers: where the workflow gateway is, and forms stored as DA documents.
 */

// Hackathon: the gateway runs on the developer's machine (`npm start` in hackathon/). In
// production this would be the Forms Submission Service.
export const LOCAL_GATEWAY = 'http://localhost:8787/adobe/forms/af/';

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Normalizes a gateway base URL, or returns null when it isn't acceptable. Loopback URLs are always
 * accepted; other https URLs (e.g. a tunnel) only when the user typed them, because the user's
 * sign-in token is sent to the gateway and a link must not be able to redirect it.
 * @param {string} value
 * @param {{typed?: boolean, trusted?: boolean}} [options] - trusted: set by the server that
 *   served the app (meta tag)
 */
export function checkGatewayUrl(value, { typed = false, trusted = false } = {}) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch (e) {
    return null;
  }
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (!trusted && !loopback && !(typed && url.protocol === 'https:')) return null;
  url.search = '';
  url.hash = '';
  if (url.pathname === '/') url.pathname = '/adobe/forms/af/';
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}

/**
 * The gateway base URL: ?gateway= (loopback only; da.live passes its own query to the app), the
 * URL the user saved on the "gateway unreachable" screen, the `workflow-gateway` meta tag (added by
 * the local dev server), then the local default.
 */
export function resolveGateway({ query, meta, saved } = {}) {
  return checkGatewayUrl(query) || checkGatewayUrl(saved, { typed: true })
    || checkGatewayUrl(meta, { trusted: true }) || LOCAL_GATEWAY;
}

/** An adaptive form definition, not a DA sheet or other JSON. */
export function isFormDefinition(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
  if (json[':type'] === 'sheet' || json[':type'] === 'multi-sheet' || json[':names']) return false;
  return json.fieldType === 'form' || Array.isArray(json.items) || Array.isArray(json[':itemsOrder']);
}

/*
 * Forms as DA documents. Adaptive Forms authoring in DA isn't supported by AEM Forms (Universal
 * Editor is); this works because the form block also renders a definition embedded in the block
 * as code: a `form` block whose cell is <pre><code>{the form JSON}</code></pre>.
 */

const escapeHtml = (text) => String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * A DA document holding a form: the form block, then page metadata (title, and e.g.
 * workflow-gateway, which the form block reads).
 * @param {Object} definition - Adaptive form JSON
 * @param {Object<string, string>} [metadata]
 */
export function formDocument(definition, metadata = {}) {
  const rows = Object.entries(metadata).filter(([, value]) => value)
    .map(([key, value]) => `<div><div><p>${escapeHtml(key)}</p></div><div><p>${escapeHtml(value)}</p></div></div>`);
  return [
    '<body>',
    '  <header></header>',
    '  <main>',
    '    <div>',
    `      <div class="form"><div><div><pre><code>${escapeHtml(JSON.stringify(definition))}</code></pre></div></div></div>`,
    rows.length ? `      <div class="metadata">${rows.join('')}</div>` : null,
    '    </div>',
    '  </main>',
    '  <footer></footer>',
    '</body>',
  ].filter((line) => line !== null).join('\n');
}

function formCode(doc) {
  return [...doc.querySelectorAll('.form pre code, .form code')][0] || null;
}

/** The form definition embedded in a DA document, or null. */
export function readFormDocument(html) {
  const code = formCode(new DOMParser().parseFromString(html, 'text/html'));
  if (!code) return null;
  try {
    return JSON.parse(code.textContent);
  } catch (e) {
    return null;
  }
}

/** The DA document with its embedded form definition replaced; everything else is kept. */
export function writeFormDocument(html, definition) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const code = formCode(doc);
  if (!code) throw new Error('The document has no form block with an embedded form definition');
  code.textContent = JSON.stringify(definition);
  return doc.body.outerHTML;
}

/**
 * The branch whose code renders the site's pages: from the app's own host when it's served by
 * AEM ({ref}--{site}--{org}.aem.page|live), else the `pages-ref` meta tag (local dev server,
 * EW_PAGES_REF), else main. Content is shared by all branches; the code isn't.
 */
export function pagesRef(hostname, meta) {
  const [, ref] = /^([a-z0-9-]+?)--[a-z0-9-]+--[a-z0-9-]+\.aem\.(?:page|live)$/i.exec(hostname || '') || [];
  return ref || meta || 'main';
}
