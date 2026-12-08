/*
 * Minimal MCP server (Streamable HTTP transport, JSON responses, no SSE stream) for the local mock
 * services. Tools are plain objects:
 *   {name, title, description, inputSchema, outputSchema?, handler(args, {test}) → result}
 * The result is returned as structuredContent and as JSON text. A handler that throws, or arguments
 * missing a required property, give a tool result with isError: true (a tool error, not a protocol
 * error), as the MCP spec recommends.
 */
import { timingSafeEqual } from 'node:crypto';

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
// set by the gateway on calls made during test runs: mocks mark what they receive as [TEST]
export const TEST_META = 'com.adobe.forms/test';

const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

function missingArguments(schema, args) {
  return (schema?.required || []).filter((name) => args[name] === undefined || args[name] === null || args[name] === '');
}

/**
 * @param {Object} server
 * @param {Object} server.info - {name, title, version}
 * @param {string} [server.instructions]
 * @param {Array} server.tools
 */
export function createMcpServer({ info, instructions, tools }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const listed = tools.map(({ handler, ...tool }) => tool);

  /**
   * Handles one JSON-RPC message.
   * @returns {Promise<Object|null>} Response, or null for notifications
   */
  async function handleRpc(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return error(message?.id ?? null, -32600, 'Invalid Request');
    }
    const { id, method, params } = message;
    if (id === undefined) return null;
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        return result(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: info,
          ...(instructions && { instructions }),
        });
      }
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, { tools: listed });
      case 'tools/call': {
        const tool = typeof params?.name === 'string' ? byName.get(params.name) : null;
        if (!tool) return error(id, -32602, `Unknown tool: ${params?.name}`);
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const missing = missingArguments(tool.inputSchema, args);
        if (missing.length) {
          return result(id, { content: [{ type: 'text', text: `Missing required arguments: ${missing.join(', ')}` }], isError: true });
        }
        try {
          // eslint-disable-next-line no-underscore-dangle
          const value = await tool.handler(args, { test: Boolean(params._meta?.[TEST_META]) });
          return result(id, { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
        } catch (e) {
          return result(id, { content: [{ type: 'text', text: e.message }], isError: true });
        }
      }
      default:
        return error(id, -32601, `Method not found: ${method}`);
    }
  }

  return { handleRpc, tools: listed, info };
}

function matches(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Web handler (Request → Response) for an MCP endpoint that requires a Bearer token.
 * @param {Object} server - createMcpServer()
 * @param {string} [token] - Expected Bearer token; when empty, calls aren't authenticated
 */
export function mcpHttpHandler(server, token) {
  return async (request) => {
    if (token) {
      const header = request.headers.get('authorization') || '';
      if (!matches(header.startsWith('Bearer ') ? header.slice(7) : '', token)) {
        return Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
      }
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    let message;
    try {
      message = await request.json();
    } catch (e) {
      return Response.json(error(null, -32700, 'Parse error'), { status: 400 });
    }
    const reply = await server.handleRpc(message);
    return reply ? Response.json(reply) : new Response(null, { status: 202 });
  };
}
