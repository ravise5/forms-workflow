/*
 * Minimal MCP server logic (JSON-RPC 2.0) for the Acme Fraud Check agent.
 * Exposes one tool whose arguments are the agent task request and whose structured result
 * is the agent task response.
 */
import {
  AGENT, checkClaimFraud, REQUEST_SCHEMA, RESPONSE_SCHEMA,
} from './assess.js';

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const TOOL = {
  name: 'check_claim_fraud',
  title: 'Check claim fraud',
  description: 'Assesses fraud risk for an auto insurance claim. Arguments follow the agent task '
    + 'contract (task, instructions, submission, context); the result is an agent task response.',
  inputSchema: REQUEST_SCHEMA,
  outputSchema: RESPONSE_SCHEMA,
};

const result = (id, value) => ({ jsonrpc: '2.0', id, result: value });
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/**
 * Handles one JSON-RPC message.
 * @returns {Object|null} Response, or null for notifications
 */
export function handleRpc(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return error(message?.id ?? null, -32600, 'Invalid Request');
  }
  const { id, method, params } = message;
  if (id === undefined) {
    return null;
  }
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      return result(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: AGENT.name, title: 'Acme Fraud Check', version: AGENT.version },
        instructions: 'Call check_claim_fraud with the agent task request for a claim submission.',
      });
    }
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, { tools: [TOOL] });
    case 'tools/call': {
      if (params?.name !== TOOL.name) {
        return error(id, -32602, `Unknown tool: ${params?.name}`);
      }
      try {
        const response = checkClaimFraud(params.arguments || {});
        return result(id, {
          content: [{ type: 'text', text: JSON.stringify(response) }],
          structuredContent: response,
          isError: false,
        });
      } catch (e) {
        return result(id, { content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    default:
      return error(id, -32601, `Method not found: ${method}`);
  }
}
