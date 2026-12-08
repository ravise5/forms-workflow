/*
 * Mock third-party apps for the demo. Each checks the credential the gateway's connection sends,
 * so stored connection secrets matter, and shows what it received.
 *   POST /slack/services/T0MOCK/B0MOCK/{token}          Slack incoming webhook (Block Kit payload)
 *   POST /email/v1/send                                  HTTP email API (Bearer key)
 *   POST /salesforce/services/data/v{ver}/sobjects/{o}/  Salesforce REST create (Bearer token)
 *   GET  /api/messages                                   everything received, as JSON
 *   GET  /                                               inbox page (Slack, email, Salesforce)
 */
import { timingSafeEqual } from 'node:crypto';

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

function matches(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  return Boolean(expected) && a.length === b.length && timingSafeEqual(a, b);
}

const bearer = (request) => (request.headers.get('authorization') || '').replace(/^Bearer /, '');

export function createMockApps({ env, log = () => {} }) {
  const inbox = { slack: [], email: [], salesforce: [] };
  let caseNumber = 1000;
  const at = () => new Date().toISOString();

  async function body(request) {
    try {
      return await request.json();
    } catch (e) {
      return null;
    }
  }

  async function slack(request, token) {
    if (!matches(token, env.MOCK_SLACK_WEBHOOK_TOKEN)) return new Response('no_service', { status: 404 });
    const payload = await body(request);
    if (!payload?.text && !payload?.blocks) return new Response('no_text', { status: 400 });
    const button = (payload.blocks || []).flatMap((b) => b.elements || []).find((e) => e.type === 'button');
    const message = {
      channel: '#claims-review',
      text: payload.text,
      blocks: payload.blocks || [],
      link: button?.url || null,
      linkText: button?.text?.text || null,
      at: at(),
    };
    inbox.slack.unshift(message);
    log(`slack ${message.channel}: ${String(message.text).split('\n')[0]}`);
    return new Response('ok', { headers: { 'content-type': 'text/plain' } });
  }

  async function email(request) {
    if (!matches(bearer(request), env.MOCK_EMAIL_API_KEY)) return json(401, { error: 'invalid_api_key' });
    const payload = await body(request);
    if (!payload?.to || !payload?.subject) return json(400, { error: 'to and subject are required' });
    const message = {
      id: `msg_${inbox.email.length + 1}`, from: payload.from, to: payload.to, subject: payload.subject, text: payload.text, at: at(),
    };
    inbox.email.unshift(message);
    log(`email to ${message.to}: ${message.subject}`);
    return json(202, { id: message.id });
  }

  async function salesforce(request, object) {
    if (!matches(bearer(request), env.MOCK_SALESFORCE_TOKEN)) {
      return json(401, [{ errorCode: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }]);
    }
    const fields = await body(request);
    if (!fields || typeof fields !== 'object') return json(400, [{ errorCode: 'JSON_PARSER_ERROR', message: 'Invalid JSON' }]);
    caseNumber += 1;
    const record = {
      id: `500MOCK${String(caseNumber).padStart(11, '0')}`, object, CaseNumber: String(caseNumber).padStart(8, '0'), fields, at: at(),
    };
    inbox.salesforce.unshift(record);
    log(`salesforce ${object} ${record.CaseNumber}: ${fields.Subject || ''}`);
    return json(201, { id: record.id, success: true, errors: [] });
  }

  async function route(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    const { method } = request;
    if (url.pathname === '/health') return json(200, { ok: true });
    if (method === 'GET' && url.pathname === '/api/messages') return json(200, inbox);
    if (method === 'GET' && url.pathname === '/') {
      // eslint-disable-next-line no-use-before-define
      return new Response(renderPage(inbox), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (method === 'POST' && parts[0] === 'slack' && parts[1] === 'services' && parts.length === 5) return slack(request, parts[4]);
    if (method === 'POST' && url.pathname === '/email/v1/send') return email(request);
    if (method === 'POST' && parts[0] === 'salesforce' && parts[1] === 'services' && parts[2] === 'data' && parts[4] === 'sobjects' && parts[5]) {
      return salesforce(request, parts[5]);
    }
    return json(404, { error: 'not_found' });
  }

  return { handle: route, inbox };
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Minimal Slack mrkdwn: *bold* and line breaks.
const mrkdwn = (text) => escapeHtml(text).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/\n/g, '<br>');

function renderPage(inbox) {
  const slack = inbox.slack.map((m) => `
    <li><div class="meta">${escapeHtml(m.channel)} · ${escapeHtml(m.at.slice(11, 19))}</div>
      <p>${mrkdwn(m.text)}</p>
      ${m.link ? `<a class="button slack" href="${escapeHtml(m.link)}" target="_blank" rel="noopener">${escapeHtml(m.linkText || 'Open')}</a>` : ''}</li>`).join('');
  const email = inbox.email.map((m) => `
    <li><div class="meta">To ${escapeHtml(m.to)} · ${escapeHtml(m.at.slice(11, 19))}</div>
      <strong>${escapeHtml(m.subject)}</strong><p>${escapeHtml(m.text)}</p></li>`).join('');
  const cases = inbox.salesforce.map((r) => `
    <li><div class="meta">${escapeHtml(r.object)} ${escapeHtml(r.CaseNumber)} · ${escapeHtml(r.at.slice(11, 19))}</div>
      <strong>${escapeHtml(r.fields.Subject)}</strong>
      <dl>${Object.entries(r.fields).filter(([k]) => k !== 'Subject').map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl></li>`).join('');
  const empty = '<li class="empty">Nothing yet.</li>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3">
<title>Mock apps: Slack, email, Salesforce</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 1.5rem; color: #222; }
  h1 { font-size: 1.3rem; margin: 0 0 0.25rem; } .note { color: #666; margin: 0 0 1rem; }
  main { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.5rem; }
  h2 { font-size: 1.05rem; } ul { list-style: none; padding: 0; }
  ul > li { border: 1px solid #ddd; border-radius: 6px; padding: 0.75rem; margin-bottom: 0.75rem; }
  .slack-col li { border-left: 4px solid #4a154b; } .email-col li { border-left: 4px solid #1a73e8; } .sf-col li { border-left: 4px solid #00a1e0; }
  .meta { color: #666; font-size: 0.85rem; } p { margin: 0.4rem 0; } .empty { color: #777; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 0.1rem 0.6rem; font-size: 0.85rem; margin: 0.4rem 0 0; } dt { color: #666; }
  .button { display: inline-block; color: #fff; padding: 0.4rem 0.8rem; border-radius: 4px; text-decoration: none; }
  .button.slack { background: #4a154b; }
</style></head>
<body><h1>Mock apps</h1><p class="note">Local mocks of Slack, an email service and Salesforce. Not connected to real accounts.</p>
<main>
  <section class="slack-col"><h2>Slack · #claims-review</h2><ul id="slack">${slack || empty}</ul></section>
  <section class="email-col"><h2>Email</h2><ul id="email">${email || empty}</ul></section>
  <section class="sf-col"><h2>Salesforce · Cases</h2><ul id="salesforce">${cases || empty}</ul></section>
</main></body></html>`;
}
