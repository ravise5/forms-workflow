/*
 * Engine simulator: a local stand-in for the workflow engine (e.g. a Workfront Fusion custom
 * webhook scenario) so the runtime path can be demoed end to end.
 *   POST /webhook    receives signed CloudEvents from the gateway (Standard Webhooks)
 *   GET  /           "inbox": Slack/email messages the workflow sent, plus execution traces
 *   GET  /api/inbox  the same as JSON
 */
import http from 'node:http';
import { verify } from '../lib/webhooks.js';
import {
  bindHost, createLogger, loadEnv, readBody, requireEnv, sendJson,
} from '../lib/node.js';
import callMcpTool from './mcp-client.js';
import createClaimsWorkflow from './claims-workflow.js';

loadEnv();
const log = createLogger('engine-sim');
const port = Number(process.env.SIM_PORT || 8790);
const webhookSecret = requireEnv('AUTO_CLAIMS_FNOL_WEBHOOK_SECRET');
const engineKey = requireEnv('AUTO_CLAIMS_FNOL_ENGINE_KEY');
const gatewayApi = `${(process.env.GATEWAY_PUBLIC_URL || 'http://localhost:8787').replace(/\/$/, '')}/adobe/forms/af`;
const stepDelayMs = Number(process.env.SIM_STEP_DELAY_MS ?? 1500);

const executions = [];
const messages = [];
const seenMessageIds = new Map();

async function gatewayCall(method, path, body) {
  const response = await fetch(`${gatewayApi}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${engineKey}` },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${method} ${path} failed: HTTP ${response.status} ${result.message || ''}`);
  }
  return result;
}

const workflow = createClaimsWorkflow({
  updateSubmission: (id, patch) => gatewayCall('PATCH', `/submissions/${id}`, patch),
  createResumeLink: (body) => gatewayCall('POST', '/resume-links', body),
  checkFraud: (args) => callMcpTool(process.env.ACME_FRAUD_MCP_URL || 'http://localhost:8791/mcp', {
    name: 'check_claim_fraud', args, apiKey: process.env.ACME_FRAUD_API_KEY,
  }),
  notify: (message) => {
    messages.unshift({ ...message, at: new Date().toISOString() });
    log(`${message.channel} to ${message.to}: ${message.subject}`, message.link ? { link: message.link } : undefined);
  },
  reviewFormUrl: process.env.REVIEW_FORM_URL || 'http://localhost:3001/hackathon/demo/review.html',
  pause: () => new Promise((resolve) => { setTimeout(resolve, stepDelayMs); }),
});

async function execute(event, execution) {
  const step = (name, detail) => {
    execution.steps.push({ name, detail, at: new Date().toISOString() });
    log(`${execution.id} ${name}`, detail ? { detail } : undefined);
  };
  try {
    await workflow.run(event, step);
    execution.status = 'succeeded';
  } catch (e) {
    execution.status = 'failed';
    step('Error', e.message);
    const submissionId = event.data?.correlation?.resumeOf || event.data?.submissionId;
    await gatewayCall('PATCH', `/submissions/${submissionId}`, {
      status: 'FAILED',
      publicMessage: "We couldn't finish processing automatically. Our team will contact you.",
    }).catch((err) => log('could not report failure', { message: err.message }));
  }
}

async function onWebhook(req, res) {
  const body = (await readBody(req, 5 * 1024 * 1024)).toString('utf8');
  try {
    await verify(webhookSecret, req.headers, body);
  } catch (e) {
    log('rejected webhook', { reason: e.message });
    sendJson(res, 401, { error: 'invalid_signature' });
    return;
  }
  const messageId = req.headers['webhook-id'];
  if (seenMessageIds.has(messageId)) {
    sendJson(res, 200, { executionId: seenMessageIds.get(messageId), duplicate: true });
    return;
  }
  let event;
  try {
    event = JSON.parse(body);
  } catch (e) {
    sendJson(res, 400, { error: 'invalid_json' });
    return;
  }
  const execution = {
    id: `sim_exec_${executions.length + 1}`,
    type: event.type,
    submissionId: event.data?.submissionId,
    status: 'running',
    startedAt: new Date().toISOString(),
    steps: [],
  };
  seenMessageIds.set(messageId, execution.id);
  executions.unshift(execution);
  log(`received ${event.type} (signature verified)`, {
    submissionId: execution.submissionId, idempotencyKey: req.headers['idempotency-key'],
  });
  sendJson(res, 202, { executionId: execution.id });
  execute(event, execution);
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function renderInbox() {
  const messageHtml = messages.map((m) => `
    <li class="${m.channel}">
      <div class="meta">${m.channel === 'slack' ? 'Slack' : 'Email'} to ${escapeHtml(m.to)} · ${escapeHtml(m.at.slice(11, 19))}</div>
      <strong>${escapeHtml(m.subject)}</strong>
      <p>${escapeHtml(m.text)}</p>
      ${m.link ? `<a class="button" href="${escapeHtml(m.link)}" target="_blank">Review claim</a>` : ''}
    </li>`).join('') || '<li class="empty">No messages yet.</li>';
  const executionHtml = executions.map((e) => `
    <li>
      <strong>${escapeHtml(e.id)}</strong> ${escapeHtml(e.type.split('.').pop())} · ${escapeHtml(e.submissionId)} · ${escapeHtml(e.status)}
      <ol>${e.steps.map((s) => `<li><b>${escapeHtml(s.name)}</b> ${escapeHtml(s.detail)}</li>`).join('')}</ol>
    </li>`).join('') || '<li class="empty">No executions yet.</li>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3">
<title>Engine simulator: inbox</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; color: #222; display: grid; grid-template-columns: 1fr 1fr; gap: 2rem; }
  h1 { grid-column: span 2; margin: 0; font-size: 1.4rem; }
  ul { list-style: none; padding: 0; } ul > li { border: 1px solid #ddd; border-radius: 6px; padding: 0.75rem; margin-bottom: 0.75rem; }
  li.slack { border-left: 4px solid #4a154b; } li.email { border-left: 4px solid #1a73e8; } li.empty { color: #777; }
  .meta { color: #666; font-size: 0.85rem; } p { margin: 0.4rem 0; } ol { margin: 0.5rem 0 0; padding-left: 1.2rem; font-size: 0.9rem; }
  .button { display: inline-block; background: #4a154b; color: #fff; padding: 0.4rem 0.8rem; border-radius: 4px; text-decoration: none; }
</style></head>
<body><h1>Engine simulator</h1>
<section><h2>Inbox (Slack and email)</h2><ul id="messages">${messageHtml}</ul></section>
<section><h2>Executions</h2><ul id="executions">${executionHtml}</ul></section>
</body></html>`;
}

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    if (pathname === '/webhook' && req.method === 'POST') {
      await onWebhook(req, res);
    } else if (pathname === '/api/inbox') {
      sendJson(res, 200, { messages, executions });
    } else if (pathname === '/health') {
      sendJson(res, 200, { ok: true });
    } else if (pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(renderInbox());
    } else {
      sendJson(res, 404, { error: 'not_found' });
    }
  } catch (e) {
    log('request failed', { message: e.message });
    sendJson(res, e.status || 500, { error: 'internal_error' });
  }
}).listen(port, bindHost(), () => log(`webhook http://localhost:${port}/webhook, inbox http://localhost:${port}/`));
