/*
 * Text-to-workflow generation and refinement. Uses the LLM provider when one is configured,
 * otherwise the rule-based template and refiner. The result always says which one produced it
 * (`generatedBy`, `refinedBy`). In automatic mode a failed LLM call (HTTP error, timeout, invalid
 * output) falls back to the rules, and the label says so: "LLM failed (HTTP 400) → …".
 * Requests may carry `onPhase(phase)`, told what is actually happening (for the app's progress
 * panel), and `signal`: a cancelled request stops the LLM call and doesn't fall back.
 */
import { llmFailureReason } from '../../packages/workflow-runtime/src/llm.js';
import { HttpError } from '../http.js';
import { generateFromTemplate, TEMPLATE } from './claim-triage.js';
import { generateWithLlm, refineWithLlm } from './llm.js';
import { REFINER, refineWithRules } from './refine.js';

export const GENERATORS = ['auto', 'template', 'llm'];

/** Marks a rule-based result as a fallback from a failed LLM call. */
function markFallback(by, llm, error) {
  const reason = llmFailureReason(error);
  return {
    ...by,
    label: `LLM failed (${reason}) → ${by.label}`,
    fallbackReason: error.message,
    fallback: {
      from: 'llm', model: llm.model, host: llm.host, reason,
    },
  };
}

// how long LLM calls usually take before any were measured (Claude on Bedrock: 20-40 s)
const DEFAULT_EXPECTED_MS = { generate: 30000, refine: 20000 };

const cancelled = () => new HttpError(499, 'cancelled', 'Cancelled');

export function createGenerator({ llm, now = () => Date.now() }) {
  // recent successful LLM call durations in this process, for the progress bar's estimate
  const timings = { generate: [], refine: [] };
  const expected = (kind) => {
    const recent = timings[kind];
    return recent.length ? Math.round(recent.reduce((a, b) => a + b, 0) / recent.length) : DEFAULT_EXPECTED_MS[kind];
  };
  const timed = async (kind, work) => {
    const started = now();
    const result = await work();
    timings[kind] = [...timings[kind], now() - started].slice(-5);
    return result;
  };
  const failed = (request, error) => {
    if (request.signal?.aborted) throw cancelled();
    request.onPhase?.({
      id: 'fallback', label: `The LLM failed (${llmFailureReason(error)}): using the rule-based logic (no AI)`, tone: 'notice',
    });
  };
  return {
    describe() {
      return {
        llm: llm ? {
          configured: true, label: `AI: ${llm.model} via ${llm.host} (${llm.api})`, model: llm.model, api: llm.api,
        } : { configured: false, label: 'No LLM provider configured' },
        template: { ...TEMPLATE },
        refiner: { ...REFINER },
        default: llm ? 'llm' : 'template',
      };
    },

    /**
     * @param {Object} request - {prompt, form, agents, connections, reviewFormUrl, generator}
     */
    async generate(request) {
      const generator = request.generator || 'auto';
      if (!GENERATORS.includes(generator)) throw new HttpError(400, 'invalid_body', `generator must be one of ${GENERATORS.join(', ')}`);
      if (typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 4000) {
        throw new HttpError(400, 'invalid_body', 'Describe the workflow (at most 4000 characters)');
      }
      if (generator === 'llm' && !llm) {
        throw new HttpError(400, 'llm_not_configured', 'No LLM provider is configured on the gateway (set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL)');
      }
      const phase = request.onPhase || (() => {});
      if (generator === 'llm' || (generator === 'auto' && llm)) {
        try {
          return await timed('generate', () => generateWithLlm(llm, { ...request, onPhase: phase, expectedMs: expected('generate') }));
        } catch (e) {
          if (request.signal?.aborted) throw cancelled();
          if (generator === 'llm') throw new HttpError(502, 'llm_failed', `The LLM couldn't generate a valid workflow: ${e.message}`);
          failed(request, e);
          phase({ id: 'rules', label: 'Reading your description with keyword rules (no AI)' });
          const result = generateFromTemplate(request);
          result.generatedBy = markFallback(result.generatedBy, llm, e);
          result.notes.unshift(`The LLM couldn't generate a valid workflow (${e.message}), so the rule-based template was used.`);
          return result;
        }
      }
      phase({ id: 'rules', label: 'Reading your description with keyword rules (no AI)' });
      return generateFromTemplate(request);
    },

    /**
     * Applies a follow-up instruction to a definition.
     * @param {Object} request - {definition, instruction, form, agents, connections, generator}
     */
    async refine(request) {
      const generator = request.generator || 'auto';
      if (!GENERATORS.includes(generator)) throw new HttpError(400, 'invalid_body', `generator must be one of ${GENERATORS.join(', ')}`);
      if (typeof request.instruction !== 'string' || !request.instruction.trim() || request.instruction.length > 2000) {
        throw new HttpError(400, 'invalid_body', 'Say what to change (at most 2000 characters)');
      }
      if (generator === 'llm' && !llm) {
        throw new HttpError(400, 'llm_not_configured', 'No LLM provider is configured on the gateway (set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL)');
      }
      const phase = request.onPhase || (() => {});
      const rules = () => {
        phase({ id: 'rules', label: 'Matching your instruction with keyword rules (no AI)' });
        return refineWithRules(request.definition, request.instruction, request);
      };
      if (generator === 'llm' || (generator === 'auto' && llm)) {
        try {
          return await timed('refine', () => refineWithLlm(llm, { ...request, onPhase: phase, expectedMs: expected('refine') }));
        } catch (e) {
          if (request.signal?.aborted) throw cancelled();
          if (generator === 'llm') throw new HttpError(502, 'llm_failed', `The LLM couldn't apply the change: ${e.message}`);
          failed(request, e);
          const result = rules();
          result.refinedBy = markFallback(result.refinedBy, llm, e);
          result.notes.unshift(`The LLM couldn't apply the change (${e.message}), so the rule-based refiner was used.`);
          return result;
        }
      }
      return rules();
    },
  };
}
