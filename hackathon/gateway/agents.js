/*
 * Agent registry: customer-owned agents exposed over MCP or HTTP, called with the agent task
 * contract:
 *   request  {task, instructions, submission: {id, form, data, attachments[]}, context}
 *   response {decision, confidence, summary, fields, nextAction, audit}
 * Credentials live in the secret store. Engines call agents through the gateway
 * (POST /agents/{id}/invoke), so agent credentials never reach the engine.
 */
import { connectMcp } from '../lib/mcp-client.js';
import {
  HttpError, iso, isPlainObject, randomId,
} from './http.js';

export const NEXT_ACTIONS = ['continue', 'needs_human', 'request_more_info', 'reject'];
export const PROTOCOLS = ['mcp', 'http'];
export const AUTH_TYPES = ['bearer', 'header', 'none'];

export function checkTaskRequest(request) {
  const errors = [];
  if (!isPlainObject(request)) return ['request must be an object'];
  if (typeof request.task !== 'string' || !request.task) errors.push('task is required');
  if (!isPlainObject(request.submission) || !isPlainObject(request.submission.data)) errors.push('submission.data is required');
  if (request.context !== undefined && !isPlainObject(request.context)) errors.push('context must be an object');
  return errors;
}

/** Contract problems in an agent's response, as warnings. */
export function checkTaskResponse(response) {
  if (!isPlainObject(response)) return ['response is not an object'];
  const warnings = [];
  if (typeof response.decision !== 'string') warnings.push('decision is missing');
  if (typeof response.confidence !== 'number' || response.confidence < 0 || response.confidence > 1) warnings.push('confidence should be a number from 0 to 1');
  if (typeof response.summary !== 'string') warnings.push('summary is missing');
  if (!NEXT_ACTIONS.includes(response.nextAction)) warnings.push(`nextAction should be one of ${NEXT_ACTIONS.join(', ')}`);
  return warnings;
}

function authHeaders(agent, secret) {
  if (agent.auth?.type === 'bearer' && secret) return { authorization: `Bearer ${secret}` };
  if (agent.auth?.type === 'header' && secret) return { [agent.auth.header || 'x-api-key']: secret };
  return {};
}

/**
 * Calls an agent with a task request. Throws HttpError(502) when the agent fails.
 * @returns {Promise<{response: Object, warnings: string[], durationMs: number}>}
 */
export async function callAgent(agent, secret, request, { fetchImpl, checkUrl }) {
  const blocked = checkUrl(agent.url);
  if (blocked) throw new HttpError(400, 'blocked_target', `Agent URL refused: ${blocked}`);
  const started = Date.now();
  let response;
  try {
    if (agent.protocol === 'mcp') {
      if (!agent.tool) throw new Error('No MCP tool selected; discover the tools first');
      const session = await connectMcp(agent.url, { headers: authHeaders(agent, secret), fetchImpl });
      response = await session.callTool(agent.tool, request);
    } else {
      const reply = await fetchImpl(agent.url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
        headers: { 'content-type': 'application/json', ...authHeaders(agent, secret) },
        body: JSON.stringify(request),
      });
      if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
      response = await reply.json();
    }
  } catch (e) {
    throw new HttpError(502, 'agent_failed', `Agent "${agent.name}" failed: ${e.message}`);
  }
  return { response, warnings: checkTaskResponse(response), durationMs: Date.now() - started };
}

export function createAgents({
  store, secrets, checkUrl, fetchImpl = (...args) => fetch(...args), now = () => Date.now(),
}) {
  const key = (id) => `agent:${id}`;

  async function present(record) {
    const credential = record.credentialId ? await secrets.get(record.credentialId) : null;
    return {
      ...record,
      credential: credential && { id: credential.id, masked: credential.masked, updatedAt: credential.updatedAt },
    };
  }

  async function load(id) {
    const record = await store.get(key(id));
    if (!record) throw new HttpError(404, 'agent_not_found', 'Agent not found');
    return record;
  }

  function readFields(body, existing = {}) {
    const fields = {};
    if (body.name !== undefined || !existing.name) {
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120) throw new HttpError(400, 'invalid_body', 'name is required (max 120 characters)');
      fields.name = body.name.trim();
    }
    if (body.description !== undefined) fields.description = String(body.description).slice(0, 500);
    if (body.protocol !== undefined || !existing.protocol) {
      if (!PROTOCOLS.includes(body.protocol)) throw new HttpError(400, 'invalid_body', `protocol must be one of ${PROTOCOLS.join(', ')}`);
      fields.protocol = body.protocol;
    }
    if (body.url !== undefined || !existing.url) {
      let url;
      try {
        url = new URL(body.url);
      } catch (e) {
        throw new HttpError(400, 'invalid_body', 'url must be an http(s) URL');
      }
      if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'invalid_body', 'url must be an http(s) URL');
      const blocked = checkUrl(url.href);
      if (blocked) throw new HttpError(400, 'blocked_target', `Agent URL refused: ${blocked}`);
      fields.url = url.href;
    }
    if (body.auth !== undefined || !existing.auth) {
      const auth = body.auth || { type: 'none' };
      if (!AUTH_TYPES.includes(auth.type)) throw new HttpError(400, 'invalid_body', `auth.type must be one of ${AUTH_TYPES.join(', ')}`);
      if (auth.type === 'header' && !/^[a-z0-9-]{1,60}$/i.test(auth.header || '')) throw new HttpError(400, 'invalid_body', 'auth.header must be a header name');
      fields.auth = { type: auth.type, ...(auth.type === 'header' && { header: auth.header.toLowerCase() }) };
    }
    if (body.tool !== undefined) fields.tool = body.tool ? String(body.tool).slice(0, 120) : null;
    return fields;
  }

  async function storeCredential(record, value, user) {
    if (record.credentialId && await secrets.get(record.credentialId)) {
      return secrets.rotate(record.credentialId, value, user?.name);
    }
    return secrets.create({
      name: `Agent ${record.name}: API key`, kind: 'api-key', owner: { type: 'agent', id: record.id }, value, user: user?.name,
    });
  }

  const api = {
    async list() {
      const records = await store.list('agent:');
      return Promise.all(records.sort((a, b) => a.name.localeCompare(b.name)).map(present));
    },

    async get(id) {
      return present(await load(id));
    },

    async register(body, user) {
      const at = iso(now());
      const record = {
        id: randomId('agt', 10),
        description: '',
        tool: null,
        tools: [],
        server: null,
        credentialId: null,
        lastTest: null,
        ...readFields(body),
        registeredBy: user?.name || null,
        createdAt: at,
        updatedAt: at,
      };
      const existing = await store.list('agent:');
      if (existing.some((a) => a.name.toLowerCase() === record.name.toLowerCase())) {
        throw new HttpError(409, 'exists', `An agent named "${record.name}" is already registered`);
      }
      if (body.credential) record.credentialId = (await storeCredential(record, body.credential, user)).id;
      await store.put(key(record.id), record);
      return present(record);
    },

    async update(id, body, user) {
      const record = await load(id);
      const fields = readFields(body, record);
      let { credentialId } = record;
      if (body.credential) credentialId = (await storeCredential(record, body.credential, user)).id;
      return present(await store.update(key(id), (r) => ({
        ...r, ...fields, credentialId, updatedAt: iso(now()),
      })));
    },

    async remove(id) {
      const record = await load(id);
      if (record.credentialId) await secrets.delete(record.credentialId);
      await store.delete(key(id));
      return { deleted: true };
    },

    /** Lists an MCP agent's tools and selects one if none is selected yet. */
    async discover(id) {
      const record = await load(id);
      if (record.protocol !== 'mcp') throw new HttpError(400, 'not_mcp', 'Only MCP agents can be discovered; HTTP agents are called directly');
      const blocked = checkUrl(record.url);
      if (blocked) throw new HttpError(400, 'blocked_target', `Agent URL refused: ${blocked}`);
      let server;
      let tools;
      try {
        const session = await connectMcp(record.url, {
          headers: authHeaders(record, await secrets.reveal(record.credentialId)), fetchImpl,
        });
        server = session.serverInfo;
        tools = (await session.listTools()).map((t) => ({
          name: t.name,
          title: t.title || null,
          description: t.description || '',
          inputSchema: t.inputSchema || null,
          hasOutputSchema: Boolean(t.outputSchema),
        }));
      } catch (e) {
        throw new HttpError(502, 'discovery_failed', `Couldn't list the agent's tools: ${e.message}`);
      }
      const tool = tools.some((t) => t.name === record.tool) ? record.tool : (tools[0]?.name || null);
      return present(await store.update(key(id), (r) => ({
        ...r,
        server: { name: server.name || null, title: server.title || null, version: server.version || null },
        tools,
        tool,
        discoveredAt: iso(now()),
        updatedAt: iso(now()),
      })));
    },

    /** Calls a registered agent. */
    async call(id, request) {
      const errors = checkTaskRequest(request);
      if (errors.length) throw new HttpError(400, 'invalid_task_request', errors.join('; '));
      const record = await load(id);
      return callAgent(record, await secrets.reveal(record.credentialId), request, { fetchImpl, checkUrl });
    },

    /** Test call from the app; remembers the outcome. */
    async test(id, request) {
      let result;
      let lastTest;
      try {
        result = await api.call(id, request);
        lastTest = {
          at: iso(now()),
          ok: true,
          decision: result.response?.decision ?? null,
          confidence: result.response?.confidence ?? null,
          nextAction: result.response?.nextAction ?? null,
          durationMs: result.durationMs,
          warnings: result.warnings,
        };
      } catch (e) {
        lastTest = { at: iso(now()), ok: false, error: e.message };
        await store.update(key(id), (r) => ({ ...r, lastTest }));
        throw e;
      }
      await store.update(key(id), (r) => ({ ...r, lastTest }));
      return { ...result, agent: await api.get(id) };
    },
  };
  return api;
}
