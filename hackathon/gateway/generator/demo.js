// Demo inputs shared by the static claims workflow, the app's suggestions and the tests.
import { presetFor } from '../presets.js';

export const DEMO_PROMPT = 'When a claim comes in, use AI to assess the damage photos and check the policy. '
  + 'Run Acme Fraud Check. If the estimate is under $2,000 and low risk, auto-approve. '
  + 'Otherwise ask an adjuster in Slack to approve. Create a Salesforce case and email the customer a PDF.';

export const DEMO_FORM = {
  path: '/hackathon/demo/forms/claim.json',
  title: 'Report a car claim',
  fields: [
    { name: 'fullName', label: 'Full name', fieldType: 'text-input' },
    { name: 'email', label: 'Email', fieldType: 'email' },
    { name: 'policyNumber', label: 'Policy number', fieldType: 'text-input' },
    { name: 'incidentDate', label: 'Date of the incident', fieldType: 'date-input' },
    { name: 'description', label: 'What happened?', fieldType: 'multiline-input' },
    { name: 'photos', label: 'Photos of the damage', fieldType: 'file-input' },
  ],
};

// The demo's connections (seeded by scripts/seed.js), as generators see them. The pre-configured
// automation's workflow (workflows/claims-triage.json) is generated with these.
// Slack, Email and Salesforce are REST presets.
const preset = (id) => {
  const {
    preset: name, type, name: label, description, actions,
  } = presetFor(id, { MOCKS_URL: 'http://localhost:8792' });
  return {
    id, type, preset: name, name: label, description, connected: true, tools: [], actions,
  };
};

export const DEMO_CONNECTIONS = [
  preset('slack'),
  preset('email'),
  preset('salesforce'),
  {
    id: 'acme-fraud-check',
    type: 'mcp',
    name: 'Acme Fraud Check',
    connected: true,
    tools: [
      { name: 'check_claim_fraud', description: 'Rates the fraud risk of an auto insurance claim.' },
      { name: 'get_claim_history', description: 'Lists earlier claims on a policy.' },
      { name: 'get_policy', description: 'Looks up a policy.' },
    ],
  },
];

// The mock HubSpot MCP server, once connected in the app.
export const HUBSPOT_CONNECTION = {
  id: 'hubspot',
  type: 'mcp',
  name: 'HubSpot',
  connected: true,
  tools: [
    { name: 'search_contacts', description: 'Finds contacts whose email or name contains the query.' },
    { name: 'create_contact', description: 'Creates a contact.' },
  ],
};
