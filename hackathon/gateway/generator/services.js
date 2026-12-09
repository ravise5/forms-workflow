/*
 * Third-party services a workflow description names, and whether a connection exists for each.
 * Deterministic (keyword rules, no AI), so the wizard can say "HubSpot isn't connected → Add MCP
 * connection" whichever generator produced the workflow.
 */

const KNOWN = [
  ['Slack', /\bslack\b/],
  ['Salesforce', /\bsalesforce\b/],
  ['HubSpot', /\bhub ?spot\b/],
  ['Zendesk', /\bzendesk\b/],
  ['Jira', /\bjira\b/],
  ['ServiceNow', /\bservice ?now\b/],
  ['Microsoft Teams', /\b(microsoft|ms) teams\b|\bin teams\b|\bteams channel\b/],
  ['Gmail', /\bgmail\b/],
  ['Outlook', /\boutlook\b/],
  ['Twilio', /\btwilio\b/],
  ['SAP', /\bsap\b/],
  ['Workday', /\bworkday\b/],
  ['Marketo', /\bmarketo\b/],
  ['Shopify', /\bshopify\b/],
  ['Stripe', /\bstripe\b/],
  ['Google Sheets', /\bgoogle sheets?\b/],
  ['Notion', /\bnotion\b/],
  ['Asana', /\basana\b/],
  ['Trello', /\btrello\b/],
  ['DocuSign', /\bdocu ?sign\b/],
  ['Dropbox', /\bdropbox\b/],
  ['Mailchimp', /\bmailchimp\b/],
  ['Intercom', /\bintercom\b/],
  ['Freshdesk', /\bfreshdesk\b/],
  ['Pipedrive', /\bpipedrive\b/],
  ['Dynamics 365', /\bdynamics( 365)?\b/],
  ['Airtable', /\bairtable\b/],
  ['GitHub', /\bgithub\b/],
];

const NOT_SERVICES = new Set(['ai', 'llm', 'gpt', 'it', 'the', 'otherwise', 'email', 'an adjuster', 'a reviewer']);

const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Connections that look like they're for this service (by name or id). */
function connectionsFor(name, connections) {
  const key = squash(name);
  return connections.filter((c) => {
    const names = [squash(c.name), squash(c.id)];
    return names.some((n) => n && (n.includes(key) || (key.length > 4 && key.includes(n))));
  });
}

/**
 * @param {string} text - The description (or a refinement instruction)
 * @param {Array} connections - [{id, name, type, connected}]
 * @returns {Array<{name, connected: boolean, connectionIds: string[], mcp: boolean, rest: boolean}>}
 *   mcp: one of the connections is an MCP server (agent steps can use its tools)
 *   rest: one of them is a custom REST connector (call_action steps, or tools for agent steps)
 */
export function detectServices(text, connections = []) {
  const lower = String(text || '').toLowerCase();
  const names = KNOWN.filter(([, pattern]) => pattern.test(lower)).map(([name]) => name);
  // "Run Acme Fraud Check", "check with Contoso Rating": capitalized names of other services
  const verbs = '[Rr]un|[Cc]all|[Uu]se|[Cc]heck with|[Ss]end (?:it )?to|[Aa]dd (?:it|them|the \\w+) to';
  const named = new RegExp(`\\b(?:${verbs})\\s+(?:the\\s+|our\\s+)?((?:[A-Z][\\w-]*\\s?){1,4})`, 'g');
  // "a note in Acme Policy Admin", "the policy from Contoso Core": names of two or more words
  const where = /\b(?:in|into|with|from)\s+(?:the\s+|our\s+)?([A-Z][\w-]*(?:\s[A-Z][\w-]*){1,3})/g;
  const add = (raw) => {
    const name = raw.trim();
    if (!NOT_SERVICES.has(name.toLowerCase()) && !names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name);
  };
  [...String(text || '').matchAll(named)].forEach(([, raw]) => add(raw));
  [...String(text || '').matchAll(where)].forEach(([, raw]) => add(raw));
  return names.map((name) => {
    const matches = connectionsFor(name, connections);
    const usable = matches.filter((c) => c.connected);
    return {
      name,
      connected: usable.length > 0,
      connectionIds: matches.map((c) => c.id),
      mcp: usable.some((c) => c.type === 'mcp'),
      rest: usable.some((c) => c.type === 'rest'),
    };
  });
}
