/*
 * LLM-backed workflow generation (opt-in, see lib/llm.js). The model gets the workflow schema,
 * the registered agents and connections, the form's fields and an example, and must return a
 * forms-workflow/v1 definition. Its output is validated like any other definition and checked
 * against what's actually registered; anything invalid is rejected, not repaired silently.
 */
import { LlmError } from '../../lib/llm.js';
import { validateDefinition, walkSteps } from '../../workflow/definition.js';
import { generateFromTemplate } from './claim-triage.js';
import { DEMO_CONNECTIONS, DEMO_FORM, DEMO_PROMPT } from './demo.js';

const SCHEMA_GUIDE = `A workflow definition is JSON:
{
  "schema": "forms-workflow/v1",
  "name": string,
  "description": string,
  "inputs": { "<inputName>": { "field": "<form field name or null>", "label": string, "required": boolean } },
  "steps": [ step, ... ]
}
Every step has "id" (letters, digits, _; unique), "type" and "name". Types:
- update_status: {"status": PROCESSING|AWAITING_INPUT|IN_REVIEW|COMPLETED|REJECTED|FAILED, "publicMessage": string, "outputs"?: object}
- ai_assess: {"task": string, "mode": "auto", "instructions": string, "input": object, "attachments"?: expression}.
  Only task "estimate_vehicle_damage" has a non-AI fallback; output fields: estimate, summary, items.
- lookup: {"table": "policies", "key": expression}. Output fields: found, status, deductible, vehicle, holder.
- agent: an LLM that uses MCP tools: {"instructions": string, "input": object (the data it works on),
  "tools": [{"connection": "<MCP connection id>", "mode": "all"|"selected"|"except", "names": ["<tool>"]}],
  "output": {"fields": {"<name>": {"type": "string"|"number"|"integer"|"boolean"|"array"|"object", "description": string}}},
  "maxToolCalls"?: number, "timeoutSeconds"?: number, "onError"?: "human_review"|"fail"|"continue"}.
  Output: decision, confidence, summary, nextAction (continue|needs_human|request_more_info|reject), fields.<name>.
  needs_human or request_more_info hands the run to the next human_review step; so does a failure when onError is
  human_review (the default). Use onError "continue" for steps after the review, e.g. updating a CRM.
  Agent steps are the only way to use MCP connections (third-party tools).
- decision: {"when": condition, "then": [steps], "else": [steps]}. Output: result, reasons.
- human_review: {"form": "<review form page URL>", "prefill": object, "assignee": string, "publicMessage": string,
  "notify": {"connection": "<connection id>", "to": string, "subject": string, "text": string, "linkText": string},
  "decisionField": "decision", "ackMessage": string, "on": {"approve": [steps], "reject": [steps], "request_more_info": [steps]}}.
  The run waits for the reviewer; the review form's values are available as review.data.<field>.
- notify: {"connection": "<connection id>", "to": string, "subject": string, "text": string}
- create_record: {"connection": "<connection id>", "object": string, "fields": object}
Expressions: "{{ path | filter: arg }}". Roots: submission (event data: submissionId, data, attachments), input (mapped
form fields), steps.<stepId>.output (agent steps: steps.<id>.output.fields.<name>, .decision, .summary, .nextAction),
steps.<stepId>.source, review (submissionId, data), run (number, test), escalation (reason, fromName: why an agent step
handed the run to a person; use it in review prefill and messages, e.g. {{ escalation.reason | default: ... }}).
Filters: usd, plus, minus, times, atLeast, atMost, round, number, default, join, map, count, replace, lower, upper, json.
Conditions: {"all": [...]}, {"any": [...]}, {"not": ...}, or {"path": "<path>", "op": eq|neq|lt|lte|gt|gte|in|notIn|exists|notExists,
"value": any, "reason": "<shown when false>"}.`;

function exampleDefinition() {
  return generateFromTemplate({
    prompt: DEMO_PROMPT,
    form: DEMO_FORM,
    connections: DEMO_CONNECTIONS,
    reviewFormUrl: 'https://example.com/review',
  }).definition;
}

/**
 * Checks references in an LLM-generated definition against what exists.
 * @returns {string[]} errors
 */
export function checkGeneratedReferences(definition, { connections, form }) {
  const errors = [];
  const fieldNames = (form.fields || []).map((f) => f.name);
  Object.entries(definition.inputs || {}).forEach(([name, input]) => {
    if (input.field && !fieldNames.includes(input.field)) errors.push(`input "${name}" maps to unknown field "${input.field}"`);
  });
  walkSteps(definition.steps, (step) => {
    if (!step || typeof step !== 'object') return;
    const connection = step.type === 'human_review' ? step.notify?.connection : step.connection;
    if (connection && !connections.some((c) => c.id === connection)) errors.push(`step ${step.id}: unknown connection "${connection}"`);
    if (step.type !== 'agent') return;
    (Array.isArray(step.tools) ? step.tools : []).forEach((t) => {
      const mcp = connections.find((c) => c.id === t?.connection);
      if (!mcp) errors.push(`step ${step.id}: unknown connection "${t?.connection}"`);
      else if (mcp.type !== 'mcp') errors.push(`step ${step.id}: "${t.connection}" isn't an MCP server`);
      else {
        const unknown = (t.names || []).filter((n) => !(mcp.tools || []).some((tool) => tool.name === n));
        if (unknown.length) errors.push(`step ${step.id}: "${t.connection}" has no tool ${unknown.join(', ')}`);
      }
    });
  });
  return errors;
}

/** Connections as the prompts list them: MCP servers with their tools, app connections with their actions. */
function describeConnections(connections) {
  return JSON.stringify(connections.filter((c) => c.connected !== false).map((c) => (c.type === 'mcp'
    ? {
      id: c.id, type: 'mcp', name: c.name, description: c.description, tools: (c.tools || []).map((t) => ({ name: t.name, description: t.description })),
    }
    : {
      id: c.id, type: c.type, name: c.name, use: c.type === 'salesforce' ? 'create_record steps' : 'notify steps and human_review notify',
    })));
}

export async function generateWithLlm(llm, {
  prompt, form = {}, connections = [], reviewFormUrl,
}) {
  const system = `You turn a plain-language description of what should happen after an AEM form is submitted into a workflow definition.
${SCHEMA_GUIDE}

Rules:
- Use only the connections listed below. Third-party tools are reached through agent steps with MCP connections; pick
  the tools a step needs ("selected") from the connection's tool list. App connections (slack, email, salesforce types)
  are used by notify, create_record and human_review steps.
- If the description needs a service that isn't listed (for example HubSpot when no HubSpot connection exists), don't
  add a step for it; say in "notes" that it isn't connected.
- Map inputs to the form's field names listed below; use null when no field fits.
- Don't invent capabilities. List anything you couldn't express in "notes".
- Respond with a JSON object: {"definition": <definition>, "notes": [string]}.

Connections: ${describeConnections(connections)}
Form "${form.title || form.path}" fields: ${JSON.stringify((form.fields || []).map((f) => ({ name: f.name, label: f.label, type: f.fieldType })))}
Review form page URL: ${reviewFormUrl || '(none; omit human_review if you can)'}

Example definition for "${DEMO_PROMPT}":
${JSON.stringify(exampleDefinition())}`;

  const result = await llm.completeJson({ system, user: prompt });
  const { definition } = result;
  const errors = [
    ...validateDefinition(definition),
    ...(definition && typeof definition === 'object' ? checkGeneratedReferences(definition, { connections, form }) : []),
  ];
  if (errors.length) {
    throw new LlmError(`invalid definition: ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (+${errors.length - 3} more)` : ''}`, { reason: 'invalid workflow' });
  }
  return {
    definition,
    generatedBy: {
      type: 'llm', label: `AI: ${llm.model} via ${llm.host}`, model: llm.model, host: llm.host,
    },
    sentences: [],
    notes: (Array.isArray(result.notes) ? result.notes : []).map((n) => `From the LLM: ${String(n).slice(0, 300)}`),
  };
}

/**
 * Applies a follow-up instruction to an existing definition with the LLM. The result is
 * validated and reference-checked like a generated one.
 */
export async function refineWithLlm(llm, {
  definition, instruction, form = {}, connections = [],
}) {
  const system = `You edit workflow definitions that run after an AEM form is submitted.
${SCHEMA_GUIDE}

Apply the user's instruction to the current definition and change nothing else. Keep step ids of unchanged steps.
Use only the connections listed below; third-party tools are reached through agent steps with MCP connections. If the
instruction needs a service that isn't listed, don't add a step for it; say in "notes" that it isn't connected.
Don't invent capabilities; list anything you couldn't do in "notes".
Respond with a JSON object: {"definition": <the complete updated definition>, "notes": [string]}.

Connections: ${describeConnections(connections)}
Form fields: ${JSON.stringify((form.fields || []).map((f) => ({ name: f.name, label: f.label, type: f.fieldType })))}

Current definition:
${JSON.stringify(definition)}`;

  const result = await llm.completeJson({ system, user: instruction });
  const next = result.definition;
  const errors = [
    ...validateDefinition(next),
    ...(next && typeof next === 'object' ? checkGeneratedReferences(next, { connections, form }) : []),
  ];
  if (errors.length) {
    throw new LlmError(`invalid definition: ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (+${errors.length - 3} more)` : ''}`, { reason: 'invalid workflow' });
  }
  return {
    definition: next,
    refinedBy: {
      type: 'llm', label: `AI: ${llm.model} via ${llm.host}`, model: llm.model, host: llm.host,
    },
    sentences: [],
    notes: (Array.isArray(result.notes) ? result.notes : []).map((n) => `From the LLM: ${String(n).slice(0, 300)}`),
  };
}
