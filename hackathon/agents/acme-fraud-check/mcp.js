/*
 * Acme Fraud Check as an MCP server: the insurer's fraud check, claim history and policy lookup.
 */
import { createMcpServer } from '../../lib/mcp-server.js';
import {
  checkClaimFraud, getClaimHistory, getPolicy, SERVER,
} from './assess.js';

const POLICY_NUMBER = { type: 'string', description: 'Policy number, e.g. P-88231' };

export const TOOLS = [
  {
    name: 'check_claim_fraud',
    title: 'Check claim fraud',
    description: 'Rates the fraud risk of an auto insurance claim. Returns decision (low_risk, medium_risk or high_risk), '
      + 'confidence, riskScore, findings and nextAction (continue or needs_human).',
    inputSchema: {
      type: 'object',
      properties: {
        policyNumber: POLICY_NUMBER,
        incidentDate: { type: 'string', description: 'Date of the incident, YYYY-MM-DD' },
        amount: { type: 'number', description: 'Claimed or estimated amount in USD' },
        photoCount: { type: 'integer', description: 'Number of damage photos provided' },
        description: { type: 'string', description: 'What happened, in the customer\'s words' },
      },
      required: ['policyNumber'],
    },
    handler: (args) => checkClaimFraud(args),
  },
  {
    name: 'get_claim_history',
    title: 'Get claim history',
    description: 'Lists earlier claims on a policy and how many were made in the last 12 months.',
    inputSchema: { type: 'object', properties: { policyNumber: POLICY_NUMBER }, required: ['policyNumber'] },
    handler: (args) => getClaimHistory(args),
  },
  {
    name: 'get_policy',
    title: 'Get policy',
    description: 'Looks up a policy: found, status (active, lapsed), holder, deductible (USD) and vehicle.',
    inputSchema: { type: 'object', properties: { policyNumber: POLICY_NUMBER }, required: ['policyNumber'] },
    handler: (args) => getPolicy(args),
  },
];

export const server = createMcpServer({
  info: SERVER,
  instructions: 'Acme Insurance claims tools: fraud check, claim history and policy lookup. Mock data, no AI.',
  tools: TOOLS,
});
