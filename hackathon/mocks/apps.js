/*
 * Mock third-party apps for the demo. Each checks the credential the gateway's connection sends,
 * so stored connection secrets matter, and the inbox page shows what each received. Not connected
 * to real accounts; no AI.
 * App APIs (used by the Slack, Email and Salesforce REST presets, gateway/presets.js):
 *   POST /slack/api/chat.postMessage                     Slack Web API (Bearer MOCK_SLACK_WEBHOOK_TOKEN);
 *                                                        <url|label> in the text becomes a button
 *   POST /email/v1/send                                  HTTP email API (Bearer MOCK_EMAIL_API_KEY)
 *   POST /salesforce/services/data/v{ver}/sobjects/{o}/  Salesforce REST create (Bearer MOCK_SALESFORCE_TOKEN)
 * MCP servers (Streamable HTTP, Bearer token; used by MCP connections and agent steps):
 *   POST /slack/mcp        post_message, list_channels           (MOCK_SLACK_WEBHOOK_TOKEN)
 *   POST /email/mcp        send_email                            (MOCK_EMAIL_API_KEY)
 *   POST /salesforce/mcp   create_case, create_record            (MOCK_SALESFORCE_TOKEN)
 *   POST /hubspot/mcp      search_contacts, create_contact       (MOCK_HUBSPOT_TOKEN)
 * REST API only, no MCP server (for custom REST connectors; x-api-key: MOCK_POLICY_ADMIN_KEY):
 *   GET  /policy-admin/v1/policies/{policyNumber}        Acme Policy Admin: a policy, or 404
 *   POST /policy-admin/v1/claims/{claimId}/notes          add a note to a claim {text, author?, policyNumber?}
 *   POST /api/send/{inboxId}                              Mailtrap-style email sending API (Bearer MOCK_EMAIL_API_KEY)
 * A request with X-Adobe-Forms-Test: true is a test call (shown as TEST).
 * Inbox:
 *   GET  /api/messages     everything received, as JSON
 *   GET  /                 inbox page
 */
import { timingSafeEqual } from 'node:crypto';
import { createMcpServer, mcpHttpHandler } from '../lib/mcp-server.js';

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

const text = (value, max = 4000) => String(value ?? '').slice(0, max);

function matches(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  return Boolean(expected) && a.length === b.length && timingSafeEqual(a, b);
}

const bearer = (request) => (request.headers.get('authorization') || '').replace(/^Bearer /, '');
const testText = (value) => String(value || '').startsWith('[TEST]');
const string = (description) => ({ type: 'string', description });

export const MOCK_SERVICES = ['slack', 'email', 'salesforce', 'hubspot', 'policyAdmin'];

/**
 * @param {Object} options
 * @param {Array} [options.policies] - Policy records for the Acme Policy Admin API
 */
export function createMockApps({ env, log = () => {}, policies = [] }) {
  const inbox = {
    slack: [], email: [], salesforce: [], hubspot: [], policyAdmin: [],
  };
  let noteNumber = 0;
  const contacts = [{
    id: 'hs_1001', email: 'sam.lee@example.com', firstname: 'Sam', lastname: 'Lee', createdAt: '2026-01-10T09:00:00Z',
  }];
  let caseNumber = 1000;
  let contactNumber = 1001;
  const at = () => new Date().toISOString();

  const slack = createMcpServer({
    info: { name: 'mock-slack', title: 'Slack (mock workspace)', version: '1.0.0' },
    instructions: 'Post messages to channels of the Acme Slack workspace (mock).',
    tools: [
      {
        name: 'post_message',
        title: 'Post message',
        description: 'Posts a message to a Slack channel. Supports Slack mrkdwn (*bold*) and an optional link button.',
        inputSchema: {
          type: 'object',
          properties: {
            channel: string('Channel name, e.g. #claims-review'),
            text: string('Message text (mrkdwn)'),
            link: string('Optional URL for a button under the message'),
            link_text: string('Button label, default "Open"'),
          },
          required: ['channel', 'text'],
        },
        handler(args, { test }) {
          const message = {
            tool: 'post_message', channel: text(args.channel, 80), text: text(args.text), link: args.link || null, linkText: args.link_text || null, test, at: at(),
          };
          inbox.slack.unshift(message);
          log(`slack ${message.channel}: ${message.text.split('\n')[0]}`);
          return { ok: true, channel: message.channel, ts: `${Date.now() / 1000}` };
        },
      },
      {
        name: 'list_channels',
        title: 'List channels',
        description: 'Lists the channels the app can post to.',
        inputSchema: { type: 'object', properties: {} },
        handler: () => ({ channels: ['#claims-review', '#claims-team', '#general'] }),
      },
    ],
  });

  const email = createMcpServer({
    info: { name: 'mock-email', title: 'Email (mock service)', version: '1.0.0' },
    instructions: 'Sends plain-text email from claims@acme-insurance.example (mock).',
    tools: [{
      name: 'send_email',
      title: 'Send email',
      description: 'Sends a plain-text email from claims@acme-insurance.example.',
      inputSchema: {
        type: 'object',
        properties: { to: string('Recipient email address'), subject: string('Subject line'), text: string('Plain-text body') },
        required: ['to', 'subject', 'text'],
      },
      handler(args, { test }) {
        if (!/^[^@\s]+@[^@\s]+$/.test(String(args.to))) throw new Error(`"${args.to}" is not an email address`);
        const message = {
          tool: 'send_email', id: `msg_${inbox.email.length + 1}`, from: 'claims@acme-insurance.example', to: text(args.to, 320), subject: text(args.subject, 300), text: text(args.text), test, at: at(),
        };
        inbox.email.unshift(message);
        log(`email to ${message.to}: ${message.subject}`);
        return { id: message.id, status: 'queued' };
      },
    }],
  });

  const record = (object, fields, test) => {
    caseNumber += 1;
    const created = {
      id: `500MOCK${String(caseNumber).padStart(11, '0')}`, object, number: String(caseNumber).padStart(8, '0'), fields, test, at: at(),
    };
    inbox.salesforce.unshift(created);
    log(`salesforce ${object} ${created.number}: ${fields.Subject || fields.Name || ''}`);
    return created;
  };
  const created = (entry, tool) => {
    Object.assign(entry, { tool });
    return { id: entry.id, success: true, ...(entry.object === 'Case' && { caseNumber: entry.number }) };
  };
  const salesforce = createMcpServer({
    info: { name: 'mock-salesforce', title: 'Salesforce (mock org)', version: '1.0.0' },
    instructions: 'Creates records in the Acme Salesforce org (mock).',
    tools: [
      {
        name: 'create_case',
        title: 'Create case',
        description: 'Creates a Case. Extra fields (custom fields such as Policy_Number__c) go in "fields".',
        inputSchema: {
          type: 'object',
          properties: {
            subject: string('Case subject'),
            description: string('Case description'),
            status: string('New, Working, Escalated or Closed'),
            origin: string('Web, Email or Phone'),
            fields: { type: 'object', description: 'Other Case fields, by API name' },
          },
          required: ['subject'],
        },
        handler(args, { test }) {
          return created(record('Case', {
            Subject: text(args.subject, 255),
            ...(args.description && { Description: text(args.description) }),
            Status: text(args.status || 'New', 40),
            Origin: text(args.origin || 'Web', 40),
            ...(args.fields && typeof args.fields === 'object' ? args.fields : {}),
          }, test), 'create_case');
        },
      },
      {
        name: 'create_record',
        title: 'Create record',
        description: 'Creates a record of any sObject type with the given fields.',
        inputSchema: {
          type: 'object',
          properties: { object: string('sObject API name, e.g. Case or Account'), fields: { type: 'object', description: 'Fields by API name' } },
          required: ['object', 'fields'],
        },
        handler(args, { test }) {
          if (!/^[A-Za-z]\w{0,80}$/.test(String(args.object))) throw new Error('object must be an sObject API name');
          return created(record(args.object, args.fields && typeof args.fields === 'object' ? args.fields : {}, test), 'create_record');
        },
      },
    ],
  });

  const hubspot = createMcpServer({
    info: { name: 'mock-hubspot', title: 'HubSpot (mock portal)', version: '1.0.0' },
    instructions: 'Search and create contacts in the Acme HubSpot CRM (mock).',
    tools: [
      {
        name: 'search_contacts',
        title: 'Search contacts',
        description: 'Finds contacts whose email or name contains the query.',
        inputSchema: { type: 'object', properties: { query: string('Email or name to look for') }, required: ['query'] },
        handler({ query }) {
          const q = String(query).toLowerCase();
          const results = contacts.filter((c) => [c.email, c.firstname, c.lastname].some((v) => String(v || '').toLowerCase().includes(q)));
          return { total: results.length, results };
        },
      },
      {
        name: 'create_contact',
        title: 'Create contact',
        description: 'Creates a contact. Fails if a contact with that email already exists.',
        inputSchema: {
          type: 'object',
          properties: {
            email: string('Email address'),
            firstname: string('First name'),
            lastname: string('Last name'),
            phone: string('Phone number'),
            lifecyclestage: string('e.g. customer, lead'),
            notes: string('Free-text note on the contact'),
          },
          required: ['email'],
        },
        handler(args, { test }) {
          const address = text(args.email, 320).toLowerCase();
          if (contacts.some((c) => c.email === address)) throw new Error(`A contact with email ${address} already exists`);
          contactNumber += 1;
          const contact = {
            id: `hs_${contactNumber}`,
            email: address,
            firstname: text(args.firstname, 100),
            lastname: text(args.lastname, 100),
            ...(args.phone && { phone: text(args.phone, 40) }),
            lifecyclestage: text(args.lifecyclestage || 'customer', 40),
            ...(args.notes && { notes: text(args.notes, 1000) }),
            createdAt: at(),
          };
          // test runs show the contact in the inbox but don't keep it, so the real run can create it
          if (!test) contacts.push(contact);
          inbox.hubspot.unshift({
            tool: 'create_contact', ...contact, test, at: contact.createdAt,
          });
          log(`hubspot contact ${contact.id}: ${contact.email}`);
          return { id: contact.id, email: contact.email, created: true };
        },
      },
    ],
  });

  const endpoints = {
    slack: mcpHttpHandler(slack, env.MOCK_SLACK_WEBHOOK_TOKEN),
    email: mcpHttpHandler(email, env.MOCK_EMAIL_API_KEY),
    salesforce: mcpHttpHandler(salesforce, env.MOCK_SALESFORCE_TOKEN),
    hubspot: mcpHttpHandler(hubspot, env.MOCK_HUBSPOT_TOKEN),
  };

  async function body(request) {
    try {
      return await request.json();
    } catch (e) {
      return null;
    }
  }

  // App APIs, for the Slack, Email and Salesforce REST presets
  const testCall = (request, value) => request.headers.get('x-adobe-forms-test') === 'true' || testText(value);

  async function slackPostMessage(request) {
    // Slack answers HTTP 200 with ok: false; the mock uses status codes, so connectors can tell
    if (!matches(bearer(request), env.MOCK_SLACK_WEBHOOK_TOKEN)) return json(401, { ok: false, error: 'invalid_auth' });
    const payload = await body(request);
    if (!payload?.text) return json(400, { ok: false, error: 'no_text' });
    // Slack mrkdwn links: <https://…|label>; the first one is shown as a button
    const linkMatch = /<(https?:\/\/[^|>\s]+)\|([^>]+)>/.exec(payload.text);
    const message = {
      tool: 'chat.postMessage',
      channel: text(payload.channel || '#claims-review', 80),
      text: text(linkMatch ? payload.text.replace(linkMatch[0], '').trimEnd() : payload.text),
      link: linkMatch?.[1] || null,
      linkText: linkMatch?.[2] || null,
      test: testCall(request, payload.text),
      at: at(),
    };
    inbox.slack.unshift(message);
    log(`slack ${message.channel}: ${String(message.text).split('\n')[0]}`);
    return json(200, { ok: true, channel: message.channel, ts: `${Date.now() / 1000}` });
  }

  async function emailApi(request) {
    if (!matches(bearer(request), env.MOCK_EMAIL_API_KEY)) return json(401, { error: 'invalid_api_key' });
    const payload = await body(request);
    if (!payload?.to || !payload?.subject) return json(400, { error: 'to and subject are required' });
    const message = {
      tool: 'email API', id: `msg_${inbox.email.length + 1}`, from: payload.from, to: payload.to, subject: payload.subject, text: payload.text, test: testCall(request, payload.subject), at: at(),
    };
    inbox.email.unshift(message);
    log(`email to ${message.to}: ${message.subject}`);
    return json(202, { id: message.id });
  }

  async function salesforceRest(request, object) {
    if (!matches(bearer(request), env.MOCK_SALESFORCE_TOKEN)) {
      return json(401, [{ errorCode: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }]);
    }
    const fields = await body(request);
    if (!fields || typeof fields !== 'object') return json(400, [{ errorCode: 'JSON_PARSER_ERROR', message: 'Invalid JSON' }]);
    const entry = record(object, fields, testCall(request, fields.Subject));
    entry.tool = 'REST API';
    return json(201, { id: entry.id, success: true, errors: [] });
  }

  // Acme Policy Admin: a plain REST API with an API key header (no MCP server)
  async function policyAdmin(request, url, parts) {
    const test = request.headers.get('x-adobe-forms-test') === 'true';
    const logCall = (status, extra) => {
      inbox.policyAdmin.unshift({
        tool: `${request.method} ${url.pathname.replace('/policy-admin', '')}`, status, test, at: at(), ...extra,
      });
      log(`policy admin ${request.method} ${url.pathname}: ${status}`);
    };
    if (!matches(request.headers.get('x-api-key'), env.MOCK_POLICY_ADMIN_KEY)) {
      logCall(401);
      return json(401, { error: 'invalid_api_key', message: 'Send the API key in the x-api-key header' });
    }
    const [, version, resource, id, sub] = parts;
    if (version !== 'v1') return json(404, { error: 'not_found' });
    if (request.method === 'GET' && resource === 'policies' && id && !sub) {
      const policy = policies.find((p) => p.policyNumber === decodeURIComponent(id));
      logCall(policy ? 200 : 404, { policyNumber: decodeURIComponent(id) });
      return policy
        ? json(200, { ...policy, coverage: policy.deductible >= 1000 ? 'standard' : 'comprehensive', currency: 'USD' })
        : json(404, { error: 'policy_not_found', message: `No policy ${decodeURIComponent(id)}` });
    }
    if (request.method === 'POST' && resource === 'claims' && id && sub === 'notes' && parts.length === 5) {
      const payload = await body(request);
      if (!payload?.text) {
        logCall(422);
        return json(422, { error: 'invalid_note', message: 'text is required' });
      }
      noteNumber += 1;
      const note = {
        id: `note_${noteNumber}`, claimId: decodeURIComponent(id), text: text(payload.text, 2000), author: text(payload.author || 'API', 100), createdAt: at(),
      };
      logCall(201, {
        claimId: note.claimId,
        note: note.text,
        author: note.author,
        ...(payload.policyNumber && { policyNumber: text(payload.policyNumber, 40) }),
      });
      return json(201, { id: note.id, claimId: note.claimId, createdAt: note.createdAt });
    }
    logCall(404);
    return json(404, { error: 'not_found' });
  }

  // the same request shape as Mailtrap's sending API, for "paste the API's cURL" demos
  async function mailtrapSend(request, inboxId) {
    if (!matches(bearer(request), env.MOCK_EMAIL_API_KEY)) return json(401, { success: false, errors: ['Unauthorized'] });
    const payload = await body(request);
    const to = Array.isArray(payload?.to) ? payload.to.map((t) => t?.email).filter(Boolean) : [];
    if (!payload?.from?.email || !to.length || !payload.subject) return json(400, { success: false, errors: ["'from', 'to' and 'subject' are required"] });
    const message = {
      tool: `Mailtrap-style API (inbox ${text(inboxId, 40)})`,
      id: `msg_${inbox.email.length + 1}`,
      from: payload.from.name ? `${text(payload.from.name, 100)} <${text(payload.from.email, 320)}>` : text(payload.from.email, 320),
      to: to.map((t) => text(t, 320)).join(', '),
      subject: text(payload.subject, 300),
      text: text(payload.text || payload.html),
      test: request.headers.get('x-adobe-forms-test') === 'true',
      at: at(),
    };
    inbox.email.unshift(message);
    log(`mailtrap-style email to ${message.to}: ${message.subject}`);
    return json(200, { success: true, message_ids: [message.id] });
  }

  async function route(request) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    if (request.method === 'POST' && parts[0] === 'api' && parts[1] === 'send' && parts.length === 3) return mailtrapSend(request, decodeURIComponent(parts[2]));
    if (parts[0] === 'policy-admin') return policyAdmin(request, url, parts);
    if (url.pathname === '/health') return json(200, { ok: true });
    if (request.method === 'GET' && url.pathname === '/api/messages') return json(200, inbox);
    if (request.method === 'GET' && url.pathname === '/') {
      // eslint-disable-next-line no-use-before-define
      return new Response(renderPage(inbox), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (parts.length === 2 && parts[1] === 'mcp' && Object.hasOwn(endpoints, parts[0])) return endpoints[parts[0]](request);
    if (request.method === 'POST' && url.pathname === '/slack/api/chat.postMessage') return slackPostMessage(request);
    if (request.method === 'POST' && url.pathname === '/email/v1/send') return emailApi(request);
    if (request.method === 'POST' && parts[0] === 'salesforce' && parts[1] === 'services' && parts[2] === 'data' && parts[4] === 'sobjects' && parts[5]) {
      return salesforceRest(request, parts[5]);
    }
    return json(404, { error: 'not_found' });
  }

  return {
    handle: route,
    inbox,
    servers: {
      slack, email, salesforce, hubspot,
    },
  };
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Minimal Slack mrkdwn: *bold* and line breaks.
const mrkdwn = (value) => escapeHtml(value).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
const testBadge = (m) => (m.test ? '<span class="test">TEST</span> ' : '');
const meta = (m, label) => `<div class="meta">${testBadge(m)}${escapeHtml(label)} · <code>${escapeHtml(m.tool)}</code> · ${escapeHtml(m.at.slice(11, 19))}</div>`;
const fieldList = (fields) => `<dl>${Object.entries(fields).map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(typeof v === 'object' ? JSON.stringify(v) : v)}</dd>`).join('')}</dl>`;

function renderPage(inbox) {
  const slack = inbox.slack.map((m) => `
    <li>${meta(m, m.channel)}<p>${mrkdwn(m.text)}</p>
      ${m.link ? `<a class="button slack" href="${escapeHtml(m.link)}" target="_blank" rel="noopener">${escapeHtml(m.linkText || 'Open')}</a>` : ''}</li>`).join('');
  const email = inbox.email.map((m) => `
    <li>${meta(m, `To ${m.to}`)}<strong>${escapeHtml(m.subject)}</strong><p>${mrkdwn(m.text)}</p></li>`).join('');
  const salesforce = inbox.salesforce.map((r) => `
    <li>${meta(r, `${r.object} ${r.number}`)}<strong>${escapeHtml(r.fields.Subject || r.fields.Name || r.id)}</strong>
      ${fieldList(Object.fromEntries(Object.entries(r.fields).filter(([k]) => k !== 'Subject')))}</li>`).join('');
  const policyAdmin = inbox.policyAdmin.map((c) => `
    <li><div class="meta">${testBadge(c)}HTTP ${escapeHtml(c.status)} · ${escapeHtml(c.at.slice(11, 19))}</div><code>${escapeHtml(c.tool)}</code>
      ${fieldList(Object.fromEntries(Object.entries(c).filter(([k]) => !['tool', 'status', 'test', 'at'].includes(k))))}</li>`).join('');
  const hubspot = inbox.hubspot.map((c) => `
    <li>${meta(c, `Contact ${c.id}`)}<strong>${escapeHtml([c.firstname, c.lastname].filter(Boolean).join(' ') || c.email)}</strong>
      ${fieldList({
    email: c.email, lifecyclestage: c.lifecyclestage, ...(c.phone && { phone: c.phone }), ...(c.notes && { notes: c.notes }),
  })}</li>`).join('');
  const empty = '<li class="empty">Nothing yet.</li>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3">
<title>Mock apps: Slack, email, Salesforce, HubSpot, Acme Policy Admin</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 1.5rem; color: #222; }
  h1 { font-size: 1.3rem; margin: 0 0 0.25rem; } .note { color: #666; margin: 0 0 1rem; }
  main { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 1.25rem; }
  h2 { font-size: 1.05rem; } h2 small { color: #777; font-weight: normal; font-size: 0.8rem; } ul { list-style: none; padding: 0; }
  ul > li { border: 1px solid #ddd; border-radius: 6px; padding: 0.75rem; margin-bottom: 0.75rem; overflow-wrap: anywhere; }
  .slack-col li { border-left: 4px solid #4a154b; } .email-col li { border-left: 4px solid #1a73e8; }
  .sf-col li { border-left: 4px solid #00a1e0; } .hs-col li { border-left: 4px solid #ff7a59; }
  .pa-col li { border-left: 4px solid #2d6a4f; }
  .meta { color: #666; font-size: 0.85rem; } code { font-size: 0.8rem; } p { margin: 0.4rem 0; } .empty { color: #777; }
  .test { background: #fff3e0; color: #9a5b00; border-radius: 3px; padding: 0 4px; font-weight: 600; font-size: 0.75rem; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 0.1rem 0.6rem; font-size: 0.85rem; margin: 0.4rem 0 0; } dt { color: #666; }
  .button { display: inline-block; color: #fff; padding: 0.4rem 0.8rem; border-radius: 4px; text-decoration: none; }
  .button.slack { background: #4a154b; }
</style></head>
<body><h1>Mock apps</h1><p class="note">Local mocks of Slack, an email service, Salesforce and HubSpot (app APIs and MCP servers), and Acme Policy Admin (a REST API with no MCP server). Each entry shows how it arrived (API call or MCP tool). Not connected to real accounts.</p>
<main>
  <section class="slack-col"><h2>Slack <small>#claims-review</small></h2><ul id="slack">${slack || empty}</ul></section>
  <section class="email-col"><h2>Email</h2><ul id="email">${email || empty}</ul></section>
  <section class="sf-col"><h2>Salesforce <small>records</small></h2><ul id="salesforce">${salesforce || empty}</ul></section>
  <section class="hs-col"><h2>HubSpot <small>contacts</small></h2><ul id="hubspot">${hubspot || empty}</ul></section>
  <section class="pa-col"><h2>Acme Policy Admin <small>REST calls</small></h2><ul id="policy-admin">${policyAdmin || empty}</ul></section>
</main></body></html>`;
}
