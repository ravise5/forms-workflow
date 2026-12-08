// Demo inputs shared by the static claims workflow, the app's suggestions and the tests.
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

// The agent the pre-configured automation (config/automations.json) declares inline.
export const STATIC_AGENT = { id: 'acme-fraud-check', name: 'Acme Fraud Check', task: 'check_claim_fraud' };
