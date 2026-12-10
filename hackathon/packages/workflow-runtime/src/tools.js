/*
 * Calling third parties for workflow steps: MCP tools and REST connector actions, with the
 * connection's stored credential, and the per-automation scope of what a workflow may call.
 * Used by the gateway (laptop demo: the engine calls tools through the gateway's broker routes)
 * and by the runtime (AWS: the workflow Lambda calls tools itself). Credentials are read from the
 * secret store at call time and never leave this module, except in the request sent to the third
 * party.
 */
import { collectReferences } from './definition.js';
import { connectMcp } from './mcp-client.js';
import { own } from './own.js';
import { actionTool, createTokenCache, executeAction } from './rest.js';
import { HttpError, isPlainObject } from './util.js';

export const MAX_TOOLS = 100;
const MAX_RESULT = 20000;

/** Truncates big tool results, so traces and model prompts stay bounded. */
export function boundResult(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if ((text || '').length <= MAX_RESULT) return value;
  return { truncated: true, text: text.slice(0, MAX_RESULT) };
}

/** Keeps what's useful about a discovered tool, and bounds its size. */
export function readTool(tool) {
  return {
    name: String(tool.name).slice(0, 120),
    title: tool.title ? String(tool.title).slice(0, 200) : null,
    description: String(tool.description || '').slice(0, 1000),
    inputSchema: isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
  };
}

/** Whether a tool filter ({mode: all | selected | except, names}) lets a tool through. */
export function toolAllowed(filter, name) {
  const names = Array.isArray(filter?.names) ? filter.names : [];
  if (filter?.mode === 'selected') return names.includes(name);
  if (filter?.mode === 'except') return !names.includes(name);
  return true;
}

/**
 * Connections and tools a workflow may use, from its definition.
 * toolPolicy: {<connection>: {all, allow: [names], deny: [names]}}, the union over its steps.
 * @returns {{connectionIds: string[], toolPolicy: Object}}
 */
export function permissionsOf(definition) {
  const refs = collectReferences(definition);
  const toolPolicy = {};
  refs.tools.forEach(({ connection, tool, filter }) => {
    const policy = toolPolicy[connection] || { all: false, allow: [], deny: null };
    if (tool) policy.allow.push(tool);
    else if (filter.mode === 'selected') policy.allow.push(...filter.names);
    else if (filter.mode === 'except') policy.deny = policy.deny ? policy.deny.filter((n) => filter.names.includes(n)) : [...filter.names];
    else policy.all = true;
    toolPolicy[connection] = policy;
  });
  return { connectionIds: [...new Set(refs.connections)], toolPolicy };
}

/**
 * The tools of a connection a workflow may call: (name) => boolean.
 * @throws {HttpError} 403 when the workflow may not use the connection at all
 */
export function toolScope(toolPolicy, connectionId) {
  const policy = own(toolPolicy, connectionId);
  if (!policy) throw new HttpError(403, 'connection_not_allowed', 'This automation may not use that connection');
  return (name) => policy.all || policy.allow.includes(name)
    || (Array.isArray(policy.deny) && toolAllowed({ mode: 'except', names: policy.deny }, name));
}

/**
 * @param {Object} options
 * @param {Object} options.secrets - {get(id) → metadata, reveal(id) → value}
 * @param {Function} options.checkUrl - (url) → reason it's refused, or null
 * @param {Function} [options.checkHost] - async (hostname) → reason it's refused, or null
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.now]
 * @param {Object} [options.tokens] - OAuth token cache (rest.js createTokenCache)
 */
export function createToolExecutor({
  secrets, checkUrl, checkHost = async () => null, fetchImpl = (...args) => fetch(...args), now = () => Date.now(),
  tokens = createTokenCache({ now }),
}) {
  async function mcpSession(record) {
    const blocked = checkUrl(record.url) || await checkHost(new URL(record.url).hostname);
    if (blocked) throw new HttpError(400, 'blocked_target', `MCP server URL refused: ${blocked}`);
    let headers = {};
    if (record.auth?.type !== 'none') {
      const secret = record.credentialId ? await secrets.reveal(record.credentialId) : null;
      if (!secret) throw new HttpError(409, 'not_connected', `Connection "${record.name}" has no credential`);
      headers = record.auth.type === 'bearer' ? { authorization: `Bearer ${secret}` } : JSON.parse(secret);
    }
    return connectMcp(record.url, { headers, fetchImpl });
  }

  /** Runs `use(session)` in an MCP session, and ends the session afterwards. */
  async function withMcp(record, use) {
    const mcp = await mcpSession(record);
    try {
      return await use(mcp);
    } finally {
      await mcp.close();
    }
  }

  /** Runs a REST action with the stored credential: {ok, status, output, error, request (masked), response, durationMs}. */
  async function runAction(record, actionName, input, { test = false, idempotencyKey } = {}) {
    if (record.type !== 'rest') {
      throw new HttpError(400, 'unsupported_action', `"${record.name}" has no actions: it's an MCP server`);
    }
    const action = (record.actions || []).find((a) => a.name === actionName);
    if (!action) throw new HttpError(404, 'action_not_found', `"${record.name}" has no action "${actionName}"`);
    const credential = record.credentialId ? await secrets.get(record.credentialId) : null;
    const secret = record.auth?.type === 'none' ? null : await secrets.reveal(record.credentialId);
    return executeAction({
      connection: record,
      action,
      input,
      secret,
      secretVersion: credential?.updatedAt || '',
      checkUrl,
      checkHost,
      fetchImpl,
      tokens,
      idempotencyKey,
      test,
      now,
    });
  }

  return {
    withMcp,

    /** An MCP server's tools (as discovered, or live), or a REST connector's actions as tools. */
    async listTools(record) {
      if (record.type === 'rest') return (record.actions || []).map(actionTool);
      if (record.type !== 'mcp') throw new HttpError(400, 'not_mcp', `"${record.name}" has no tools`);
      if (record.discoveredAt) return record.tools;
      return withMcp(record, async (mcp) => (await mcp.listTools()).slice(0, MAX_TOOLS).map(readTool));
    },

    runAction,

    /**
     * Calls a tool: an MCP tool, or a REST action used as an agent's tool. Tool errors are
     * returned (isError), not thrown, so an agent can react to them.
     * @returns {Promise<{isError: boolean, result, durationMs: number, http?}>}
     */
    async callTool(record, tool, args, { test = false, idempotencyKey } = {}) {
      if (args !== undefined && args !== null && !isPlainObject(args)) throw new HttpError(400, 'invalid_body', 'arguments must be an object');
      if (record.type === 'rest') {
        const outcome = await runAction(record, tool, args || {}, { test, idempotencyKey });
        return {
          isError: !outcome.ok,
          result: outcome.ok ? outcome.output : { error: outcome.error, status: outcome.status, body: outcome.response?.body ?? null },
          durationMs: outcome.durationMs,
          http: { method: outcome.request.method, url: outcome.request.url, status: outcome.status },
        };
      }
      if (record.type !== 'mcp') throw new HttpError(400, 'not_mcp', `"${record.name}" has no tools`);
      if (typeof tool !== 'string' || !tool) throw new HttpError(400, 'invalid_body', 'tool is required');
      const started = now();
      let outcome;
      try {
        outcome = await withMcp(record, (mcp) => mcp.callTool(tool, args || {}, { meta: test ? { 'com.adobe.forms/test': true } : undefined }));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(502, 'tool_call_failed', `${record.name}: ${e.message}`);
      }
      return { isError: outcome.isError, result: boundResult(outcome.result), durationMs: now() - started };
    },
  };
}
