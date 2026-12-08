/*
 * Text-to-workflow generation and refinement. Uses the LLM provider when one is configured,
 * otherwise the rule-based template and refiner. The result always says which one produced it
 * (`generatedBy`, `refinedBy`). In automatic mode a failed LLM call (HTTP error, timeout, invalid
 * output) falls back to the rules, and the label says so: "LLM failed (HTTP 400) → …".
 */
import { llmFailureReason } from '../../lib/llm.js';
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

export function createGenerator({ llm }) {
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
      if (generator === 'llm' || (generator === 'auto' && llm)) {
        try {
          return await generateWithLlm(llm, request);
        } catch (e) {
          if (generator === 'llm') throw new HttpError(502, 'llm_failed', `The LLM couldn't generate a valid workflow: ${e.message}`);
          const result = generateFromTemplate(request);
          result.generatedBy = markFallback(result.generatedBy, llm, e);
          result.notes.unshift(`The LLM couldn't generate a valid workflow (${e.message}), so the rule-based template was used.`);
          return result;
        }
      }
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
      const rules = () => refineWithRules(request.definition, request.instruction, request);
      if (generator === 'llm' || (generator === 'auto' && llm)) {
        try {
          return await refineWithLlm(llm, request);
        } catch (e) {
          if (generator === 'llm') throw new HttpError(502, 'llm_failed', `The LLM couldn't apply the change: ${e.message}`);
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
