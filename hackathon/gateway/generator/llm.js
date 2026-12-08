/*
 * LLM-backed workflow generation (opt-in, see lib/llm.js). The model gets the workflow schema,
 * the registered agents and connections, the form's fields and an example, and must return a
 * forms-workflow/v1 definition. Its output is validated like any other definition and checked
 * against what's actually registered; anything invalid is rejected, not repaired silently.
 */
import { LlmError } from '../../lib/llm.js';
import { validateDefinition, walkSteps } from '../../workflow/definition.js';
import { generateFromTemplate } from './claim-triage.js';
import { DEMO_FORM, DEMO_PROMPT, STATIC_AGENT } from './demo.js';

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
- agent: {"agent": "<registered agent id>", "agentName": string, "task": "<tool or task name>", "instructions": string,
  "data": object, "attachments"?: expression, "context"?: object}. Output: decision, confidence, summary, nextAction
  (continue|needs_human|request_more_info|reject), fields.
- decision: {"when": condition, "then": [steps], "else": [steps]}. Output: result, reasons.
- human_review: {"form": "<review form page URL>", "prefill": object, "assignee": string, "publicMessage": string,
  "notify": {"connection": "<connection id>", "to": string, "subject": string, "text": string, "linkText": string},
  "decisionField": "decision", "ackMessage": string, "on": {"approve": [steps], "reject": [steps], "request_more_info": [steps]}}.
  The run waits for the reviewer; the review form's values are available as review.data.<field>.
- notify: {"connection": "<connection id>", "to": string, "subject": string, "text": string}
- create_record: {"connection": "<connection id>", "object": string, "fields": object}
Expressions: "{{ path | filter: arg }}". Roots: submission (event data: submissionId, data, attachments), input (mapped
form fields), steps.<stepId>.output, steps.<stepId>.source, review (submissionId, data), run (number, test).
Filters: usd, plus, minus, times, atLeast, atMost, round, number, default, join, map, count, replace, lower, upper, json.
Conditions: {"all": [...]}, {"any": [...]}, {"not": ...}, or {"path": "<path>", "op": eq|neq|lt|lte|gt|gte|in|notIn|exists|notExists,
"value": any, "reason": "<shown when false>"}.`;

function exampleDefinition() {
  return generateFromTemplate({
    prompt: DEMO_PROMPT,
    form: DEMO_FORM,
    agents: [STATIC_AGENT],
    connections: [{ id: 'slack', type: 'slack' }, { id: 'email', type: 'email' }, { id: 'salesforce', type: 'salesforce' }],
    reviewFormUrl: 'https://example.com/review',
  }).definition;
}

/**
 * Checks references in an LLM-generated definition against what exists.
 * @returns {string[]} errors
 */
export function checkGeneratedReferences(definition, { agents, connections, form }) {
  const errors = [];
  const fieldNames = (form.fields || []).map((f) => f.name);
  Object.entries(definition.inputs || {}).forEach(([name, input]) => {
    if (input.field && !fieldNames.includes(input.field)) errors.push(`input "${name}" maps to unknown field "${input.field}"`);
  });
  walkSteps(definition.steps, (step) => {
    if (!step || typeof step !== 'object') return;
    if (step.type === 'agent' && step.agent && !agents.some((a) => a.id === step.agent)) errors.push(`step ${step.id}: unknown agent "${step.agent}"`);
    const connection = step.type === 'human_review' ? step.notify?.connection : step.connection;
    if (connection && !connections.some((c) => c.id === connection)) errors.push(`step ${step.id}: unknown connection "${connection}"`);
  });
  return errors;
}

export async function generateWithLlm(llm, {
  prompt, form = {}, agents = [], connections = [], reviewFormUrl,
}) {
  const system = `You turn a plain-language description of what should happen after an AEM form is submitted into a workflow definition.
${SCHEMA_GUIDE}

Rules:
- Use only the agent and connection ids listed below. If the description needs an agent that isn't registered, add an agent
  step without "agent" and with "agentName" set to the name used in the description.
- Map inputs to the form's field names listed below; use null when no field fits.
- Don't invent capabilities. List anything you couldn't express in "notes".
- Respond with a JSON object: {"definition": <definition>, "notes": [string]}.

Registered agents: ${JSON.stringify(agents.map((a) => ({
    id: a.id, name: a.name, description: a.description, task: a.tool || a.task,
  })))}
Connections: ${JSON.stringify(connections.map((c) => ({ id: c.id, type: c.type, name: c.name })))}
Form "${form.title || form.path}" fields: ${JSON.stringify((form.fields || []).map((f) => ({ name: f.name, label: f.label, type: f.fieldType })))}
Review form page URL: ${reviewFormUrl || '(none; omit human_review if you can)'}

Example definition for "${DEMO_PROMPT}":
${JSON.stringify(exampleDefinition())}`;

  const result = await llm.completeJson({ system, user: prompt });
  const { definition } = result;
  const errors = [
    ...validateDefinition(definition),
    ...(definition && typeof definition === 'object' ? checkGeneratedReferences(definition, { agents, connections, form }) : []),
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
  definition, instruction, form = {}, agents = [], connections = [],
}) {
  const system = `You edit workflow definitions that run after an AEM form is submitted.
${SCHEMA_GUIDE}

Apply the user's instruction to the current definition and change nothing else. Keep step ids of unchanged steps.
Use only the agent and connection ids listed below. Don't invent capabilities; list anything you couldn't do in "notes".
Respond with a JSON object: {"definition": <the complete updated definition>, "notes": [string]}.

Registered agents: ${JSON.stringify(agents.map((a) => ({ id: a.id, name: a.name, task: a.tool || a.task })))}
Connections: ${JSON.stringify(connections.map((c) => ({ id: c.id, type: c.type, name: c.name })))}
Form fields: ${JSON.stringify((form.fields || []).map((f) => ({ name: f.name, label: f.label, type: f.fieldType })))}

Current definition:
${JSON.stringify(definition)}`;

  const result = await llm.completeJson({ system, user: instruction });
  const next = result.definition;
  const errors = [
    ...validateDefinition(next),
    ...(next && typeof next === 'object' ? checkGeneratedReferences(next, { agents, connections, form }) : []),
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
