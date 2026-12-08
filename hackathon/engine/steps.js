/*
 * `ai_assess` and `lookup` step implementations for the local engine.
 *
 * ai_assess uses the configured LLM provider (lib/llm.js). Without one, it falls back to a
 * rule-based implementation for the tasks that have one, and labels the result as such.
 * Nothing here presents rule-based output as AI.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { own } from '../lib/own.js';
import { bytesToBase64 } from '../lib/webhooks.js';

export const RULES_SOURCE = { type: 'rules', label: 'Rule-based estimator (no AI)' };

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

const RULE_TASKS = { estimate_vehicle_damage: estimateDamageByRules };

const OUTPUT_SHAPES = {
  estimate_vehicle_damage: {
    prompt: 'Return {"estimate": <total USD as a number>, "summary": "<one sentence>", '
      + '"items": [{"damage": "<part and damage>", "cost": <USD number>}]}.',
    check: (o) => Number.isFinite(o.estimate) && o.estimate >= 0 && typeof o.summary === 'string',
  },
};

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

async function imageParts(attachments, fetchImpl) {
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
 */
export function createAssessor({ llm, fetchImpl = (...args) => fetch(...args) }) {
  return async function assess({
    task, instructions, input, attachments, mode = 'auto',
  }) {
    if (mode === 'llm' || (mode === 'auto' && llm)) {
      if (!llm) throw new Error('This step requires an LLM provider, but none is configured');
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
        throw new Error(`The LLM returned an output that doesn't match "${task}"`);
      }
      const photos = images.length ? `, ${images.length} photo(s) sent` : ', photos not sent';
      return {
        output,
        source: {
          type: 'llm', label: `AI: ${llm.model} via ${llm.host}${photos}`, model: llm.model, host: llm.host,
        },
      };
    }
    const rule = own(RULE_TASKS, task);
    if (!rule) {
      throw new Error(`No LLM provider is configured and "${task}" has no rule-based fallback`);
    }
    return { output: rule(input, attachments), source: RULES_SOURCE };
  };
}

/** Lookup in a JSON data table ({key, rows}) from the tables directory. */
export function createLookup(tablesDir) {
  return async function lookup(table, key) {
    if (!/^[a-z0-9_-]+$/i.test(table)) throw new Error(`Invalid table name "${table}"`);
    let data;
    try {
      data = JSON.parse(await readFile(join(tablesDir, `${table}.json`), 'utf8'));
    } catch (e) {
      throw new Error(`Table "${table}" not found`);
    }
    const wanted = String(key ?? '').trim().toUpperCase();
    const row = data.rows.find((r) => String(r[data.key]).toUpperCase() === wanted);
    return {
      output: row ? { found: true, ...row } : { found: false, status: 'not_found', [data.key]: key },
      source: { type: 'table', label: `Mock data table "${table}"` },
    };
  };
}
