/*
 * LLM-backed workflow generation (opt-in, see packages/workflow-runtime/src/llm.js). The model gets the workflow schema,
 * the registered agents and connections, the form's fields and an example, and must return a
 * forms-workflow/v1 definition. Its output is validated like any other definition and checked
 * against what's actually registered; anything invalid is rejected, not repaired silently.
 */
import { LlmError } from '../../packages/workflow-runtime/src/llm.js';
import { isPlaceholder, validateDefinition, walkSteps } from '../../packages/workflow-runtime/src/definition.js';
import { migrated } from '../../packages/workflow-runtime/src/migrate.js';
import { PRESET_IDS, presetFor } from '../presets.js';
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
  Agent steps are the only way to use MCP connections (third-party tools). They can also use the actions of REST
  connectors as tools ("tools": [{"connection": "<rest connection id>", "mode": "selected", "names": ["<action>"]}]).
- call_action: one action of a REST connector (type rest), run deterministically without an LLM:
  {"connection": "<rest connection id>", "action": "<action name>", "input": {"<param>": expression, ...},
  "onError"?: "fail"|"continue"|"human_review"}. Give every required parameter a value. Output: the action's response
  fields (listed under "returns") and httpStatus, as steps.<id>.output.<field>. Prefer call_action over an agent step
  when the description asks for one specific operation whose inputs are known (e.g. "look up the policy in X",
  "add a note in X"); use an agent step when the work needs judgment or several calls.
  Emails, Slack messages and Salesforce records are call_action steps on the REST presets: "email" send_email {to,
  subject, text}, "slack" post_message {channel, text}, "salesforce" create_case {subject, description, origin, status}
  or create_record {object, fields}.
- Placeholder for a service that isn't connected: an agent step with "needsConnection": {"service": "<name as the user
  wrote it>", "purpose": "<the sentence it comes from>"}, "tools": [] and instructions saying what to do with it. Put it
  where the description implies (checks before the decision, updates after the review). The user connects it later;
  until then the workflow can be saved but not tested or activated (a placeholder never runs or gets skipped).
- decision: {"when": condition, "then": [steps], "else": [steps]}. Output: result, reasons.
- human_review: {"form": "<review form page URL>", "prefill": object, "assignee": string, "publicMessage": string,
  "notify": {"connection": "<REST connection id>", "action": "<action>", "input": {"<param>": expression}},
  "decisionField": "decision", "ackMessage": string, "on": {"approve": [steps], "reject": [steps], "request_more_info": [steps]}}.
  "notify" sends the reviewer the review link, {{ link.url }}, without an LLM: e.g. {"connection": "slack", "action":
  "post_message", "input": {"channel": "#claims-review", "text": "...\n<{{ link.url }}|Review claim>"}}, or "email"
  send_email with the link in "text". An MCP tool works too: {"connection": "<MCP id>", "tool": "<tool>",
  "arguments": {...}}. The run waits for the reviewer; the review form's values are available as review.data.<field>.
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
    // placeholders name a service that isn't connected yet
    if (isPlaceholder(step)) return;
    // a REST action: call_action, or a review request ({connection, action, input})
    const call = step.type === 'human_review' ? step.notify : step;
    const connection = call?.connection;
    // a preset's id is fine before it's connected (the user connects it before testing)
    const target = connections.find((c) => c.id === connection) || (PRESET_IDS.includes(connection) ? presetFor(connection) : null);
    if (connection && !target) errors.push(`step ${step.id}: unknown connection "${connection}"`);
    if (step.type === 'call_action' || (step.type === 'human_review' && call?.action)) {
      if (target && target.type !== 'rest') errors.push(`step ${step.id}: "${connection}" isn't a REST connector`);
      const action = (target?.actions || []).find((a) => a.name === call.action);
      if (target?.type === 'rest' && !action) errors.push(`step ${step.id}: "${connection}" has no action "${call.action}"`);
      const missing = (action?.params || []).filter((p) => p.required && p.default === undefined && [undefined, null, ''].includes(call.input?.[p.name])).map((p) => p.name);
      if (missing.length) errors.push(`step ${step.id}: give a value for ${missing.join(', ')}`);
    }
    if (step.type !== 'agent') return;
    (Array.isArray(step.tools) ? step.tools : []).forEach((t) => {
      const provider = connections.find((c) => c.id === t?.connection);
      if (!provider) errors.push(`step ${step.id}: unknown connection "${t?.connection}"`);
      else if (!['mcp', 'rest'].includes(provider.type)) errors.push(`step ${step.id}: "${t.connection}" isn't an MCP server or REST connector`);
      else {
        const known = provider.type === 'rest' ? (provider.actions || []).map((a) => a.name) : (provider.tools || []).map((tool) => tool.name);
        const unknown = (t.names || []).filter((n) => !known.includes(n));
        if (unknown.length) errors.push(`step ${step.id}: "${t.connection}" has no tool ${unknown.join(', ')}`);
      }
    });
  });
  return errors;
}

/** "channel: string (default "#claims-review")", "text: string", "subject: string (optional)" */
function paramText(p) {
  if (p.default !== undefined) return `${p.name}: ${p.type} (default ${JSON.stringify(p.default)})`;
  return `${p.name}: ${p.type}${p.required ? '' : ' (optional)'}`;
}

/** Connections as the prompts list them: MCP servers with their tools, REST connectors with their actions. */
function describeConnections(connections) {
  return JSON.stringify(connections.filter((c) => c.connected !== false).map((c) => {
    if (c.type === 'mcp') {
      return {
        id: c.id, type: 'mcp', name: c.name, description: c.description, tools: (c.tools || []).map((t) => ({ name: t.name, description: t.description })),
      };
    }
    if (c.type === 'rest') {
      return {
        id: c.id,
        type: 'rest',
        name: c.name,
        description: c.description,
        use: 'call_action steps, or tools for agent steps',
        actions: (c.actions || []).map((a) => ({
          name: a.name,
          description: a.description,
          request: `${a.method} ${a.path}`,
          params: (a.params || []).map(paramText),
          returns: [...Object.keys(a.response?.fields || {}), 'httpStatus'],
        })),
      };
    }
    return null;
  }).filter(Boolean));
}

/** The REST presets that aren't connected: usable by id, with their actions. */
function describePresets(connections) {
  const missing = PRESET_IDS.filter((id) => !connections.some((c) => c.id === id || c.preset === id));
  if (!missing.length) return 'none';
  return JSON.stringify(missing.map((id) => {
    const preset = presetFor(id);
    return {
      id,
      type: 'rest',
      name: preset.name,
      actions: preset.actions.map((a) => ({
        name: a.name, params: a.params.map(paramText),
      })),
    };
  }));
}

export async function generateWithLlm(llm, {
  prompt, form = {}, connections = [], reviewFormUrl, signal, onPhase = () => {}, expectedMs,
}) {
  const system = `You turn a plain-language description of what should happen after an AEM form is submitted into a workflow definition.
${SCHEMA_GUIDE}

Rules:
- Use only the connections listed below, and the REST presets slack, email and salesforce (listed under "Presets
  not connected yet" when they aren't connected: use their ids anyway; the user connects them before testing).
  Third-party tools are reached through agent steps with MCP connections; pick the tools a step needs ("selected")
  from the connection's tool list. REST connectors (type rest) are used by call_action steps (one action, no LLM),
  human_review notify, or as agent tools.
- If the description needs a service that isn't listed (for example HubSpot when no HubSpot connection exists), still
  add its step as a placeholder (see "Placeholder" above), never leave it out, and say in "notes" that it isn't
  connected yet.
- Map inputs to the form's field names listed below; use null when no field fits.
- Don't invent capabilities. List anything you couldn't express in "notes".
- Respond with a JSON object: {"definition": <definition>, "notes": [string]}.

Connections: ${describeConnections(connections)}
Presets not connected yet: ${describePresets(connections)}
Form "${form.title || form.path}" fields: ${JSON.stringify((form.fields || []).map((f) => ({ name: f.name, label: f.label, type: f.fieldType })))}
Review form page URL: ${reviewFormUrl || '(none; omit human_review if you can)'}

Example definition for "${DEMO_PROMPT}":
${JSON.stringify(exampleDefinition())}`;

  onPhase({
    id: 'llm', label: 'Understanding your description and choosing steps and connections', detail: `${llm.model} is writing the workflow`, ai: true, expectedMs,
  });
  const result = await llm.completeJson({ system, user: prompt, signal });
  onPhase({ id: 'validate', label: 'Validating the workflow', detail: 'forms-workflow/v1, step references, connections and tools' });
  const definition = migrated(result.definition, { presetOf: (id) => connections.find((c) => c.id === id)?.preset ?? null });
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
  definition, instruction, form = {}, connections = [], signal, onPhase = () => {}, expectedMs,
}) {
  const system = `You edit workflow definitions that run after an AEM form is submitted.
${SCHEMA_GUIDE}

Apply the user's instruction to the current definition and change nothing else. Keep step ids of unchanged steps.
Use only the connections listed below and the REST presets slack, email and salesforce (their ids work before they're
connected); third-party tools are reached through agent steps with MCP connections, and REST
connectors through call_action steps (or as agent tools). If the
instruction needs a service that isn't listed, add its step as a placeholder (see "Placeholder" above) and say in
"notes" that it isn't connected yet. Keep existing placeholders unless the instruction removes them.
Don't invent capabilities; list anything you couldn't do in "notes".
Respond with a JSON object: {"definition": <the complete updated definition>, "notes": [string]}.

Connections: ${describeConnections(connections)}
Presets not connected yet: ${describePresets(connections)}
Form fields: ${JSON.stringify((form.fields || []).map((f) => ({ name: f.name, label: f.label, type: f.fieldType })))}

Current definition:
${JSON.stringify(definition)}`;

  onPhase({
    id: 'llm', label: 'Applying your change', detail: `${llm.model} is editing the workflow`, ai: true, expectedMs,
  });
  const result = await llm.completeJson({ system, user: instruction, signal });
  onPhase({ id: 'validate', label: 'Validating the workflow', detail: 'forms-workflow/v1, step references, connections and tools' });
  const next = migrated(result.definition, { presetOf: (id) => connections.find((c) => c.id === id)?.preset ?? null });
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
