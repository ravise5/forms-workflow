/*
 * `ai_assess` and `lookup` step implementations for the local engine.
 *
 * ai_assess modes:
 *   auto   the LLM when one is configured, otherwise the task's rule-based logic. If the LLM call
 *          fails (HTTP error, timeout, invalid output), the rule-based logic runs instead and the
 *          result says so: "LLM failed (HTTP 400) → Rule-based estimator (no AI)".
 *   llm    the LLM only; a failed call fails the step.
 *   rules  the rule-based logic only.
 * Nothing here presents rule-based output as AI.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LlmError, llmFailureReason } from './llm.js';
import { own } from './own.js';
import { bytesToBase64 } from './util.js';

export const RULES_SOURCE = { type: 'rules', label: 'Rule-based estimator (no AI)' };

/** Source of a result the rules produced because the LLM call failed. */
export function fallbackSource(llm, error) {
  const reason = llmFailureReason(error);
  return {
    type: 'rules',
    label: `LLM failed (${reason}) → ${RULES_SOURCE.label}`,
    fallback: {
      from: 'llm', model: llm.model, host: llm.host, reason, message: String(error?.message || '').slice(0, 300),
    },
  };
}

const PARTS = [
  { pattern: /bumper/, label: 'rear bumper dent', cost: 2200 },
  { pattern: /tail ?light/, label: 'cracked tail light', cost: 1200 },
  { pattern: /windshield|windscreen/, label: 'windshield chip', cost: 450 },
  { pattern: /mirror/, label: 'broken side mirror', cost: 350 },
  { pattern: /door/, label: 'scratched door', cost: 900 },
];

/** Keyword-based repair estimate from the description. Doesn't look at photos. */
export function estimateDamageByRules(input = {}) {
  const text = String(input.description || '').toLowerCase();
  const found = PARTS.filter(({ pattern }) => pattern.test(text));
  const items = (found.length ? found : [{ label: 'minor body damage', cost: 800 }])
    .map(({ label, cost }) => ({ damage: label, cost }));
  const estimate = items.reduce((sum, item) => sum + item.cost, 0);
  const parts = items.map(({ damage }) => damage).join(' + ');
  return {
    estimate,
    items,
    summary: `${parts[0].toUpperCase()}${parts.slice(1)}. Est. $${estimate.toLocaleString('en-US')}.`,
    basis: 'Keywords in the description; photos were not analyzed.',
  };
}

// keep in sync with RULE_ASSESS_TASKS in workflow/definition.js (a test checks)
export const RULE_TASKS = { estimate_vehicle_damage: estimateDamageByRules };

const OUTPUT_SHAPES = {
  estimate_vehicle_damage: {
    prompt: 'Return {"estimate": <total USD as a number>, "summary": "<one sentence>", '
      + '"items": [{"damage": "<part and damage>", "cost": <USD number>}]}.',
    check: (o) => Number.isFinite(o.estimate) && o.estimate >= 0 && typeof o.summary === 'string',
  },
};

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export async function imageParts(attachments, fetchImpl) {
  const parts = [];
  await Promise.all((attachments || []).slice(0, 4).map(async (file) => {
    if (!file?.url || !IMAGE_TYPES.includes(file.contentType)) return;
    try {
      const response = await fetchImpl(file.url, { signal: AbortSignal.timeout(10000) });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!response.ok || bytes.byteLength > 5 * 1024 * 1024) return;
      parts.push({ type: 'image_url', image_url: { url: `data:${file.contentType};base64,${bytesToBase64(bytes)}` } });
    } catch (e) {
      // skip images that can't be fetched
    }
  }));
  return parts;
}

/**
 * @param {Object} options
 * @param {Object|null} options.llm - Provider from createLlm(), or null
 * @param {Function} [options.log]
 */
export function createAssessor({ llm, fetchImpl = (...args) => fetch(...args), log = () => {} }) {
  async function assessWithLlm({
    task, instructions, input, attachments,
  }) {
    const shape = own(OUTPUT_SHAPES, task);
    const images = llm.vision ? await imageParts(attachments, fetchImpl) : [];
    const output = await llm.completeJson({
      system: 'You are a careful assistant inside a business workflow. Follow the instructions and '
        + `respond with a JSON object only. ${shape?.prompt || ''}`,
      user: [
        { type: 'text', text: `Instructions: ${instructions || task}\n\nInput:\n${JSON.stringify(input, null, 2)}` },
        ...images,
      ],
    });
    if (shape && !shape.check(output)) {
      throw new LlmError(`The LLM returned an output that doesn't match "${task}"`, { reason: 'invalid output' });
    }
    const photos = images.length ? `, ${images.length} photo(s) sent` : ', photos not sent';
    return {
      output,
      source: {
        type: 'llm', label: `AI: ${llm.model} via ${llm.host}${photos}`, model: llm.model, host: llm.host,
      },
    };
  }

  return async function assess(request) {
    const {
      task, input, attachments, mode = 'auto',
    } = request;
    const rule = own(RULE_TASKS, task);
    if (mode === 'llm' || (mode === 'auto' && llm)) {
      if (!llm) throw new Error('This step requires an LLM provider, but none is configured');
      try {
        return await assessWithLlm(request);
      } catch (e) {
        if (mode !== 'auto' || !rule) throw e;
        log(`ai_assess ${task}: LLM failed (${llmFailureReason(e)}), used the rule-based logic instead`, { error: e.message });
        return { output: rule(input, attachments), source: fallbackSource(llm, e) };
      }
    }
    if (!rule) {
      throw new Error(`No LLM provider is configured and "${task}" has no rule-based fallback`);
    }
    return { output: rule(input, attachments), source: RULES_SOURCE };
  };
}

/**
 * Lookup in a JSON data table ({key, rows}): from a folder of `{table}.json` files, or from a
 * loader, async (table) → {key, rows} or null (e.g. `table:{name}` records in DynamoDB).
 */
export function createLookup(source) {
  const load = typeof source === 'function'
    ? source
    : async (table) => JSON.parse(await readFile(join(source, `${table}.json`), 'utf8'));
  return async function lookup(table, key) {
    if (!/^[a-z0-9_-]+$/i.test(table)) throw new Error(`Invalid table name "${table}"`);
    let data;
    try {
      data = await load(table);
    } catch (e) {
      data = null;
    }
    if (!data || !Array.isArray(data.rows)) throw new Error(`Table "${table}" not found`);
    const wanted = String(key ?? '').trim().toUpperCase();
    const row = data.rows.find((r) => String(r[data.key]).toUpperCase() === wanted);
    return {
      output: row ? { found: true, ...row } : { found: false, status: 'not_found', [data.key]: key },
      source: { type: 'table', label: `Mock data table "${table}"` },
    };
  };
}
