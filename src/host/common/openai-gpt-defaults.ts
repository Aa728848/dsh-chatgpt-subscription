/**
 * Codex-style context defaults for OpenAI GPT routes.
 *
 * OpenAI-compatible GPT routes advertise a total context that is not the same as the
 * completion budget DSH plans compaction against. These helpers keep the default
 * window on the Codex scale and reserve a smaller planning budget; a user context
 * override still wins at each provider seam.
 */
import { CODEX_MODEL_CATALOG } from '../../shared/model-catalog.ts'

/** Common Codex window for GPT-5/6 models that do not state a smaller tier. */
export const OPENAI_GPT_DEFAULT_CONTEXT_WINDOW = 272_000

/** Shared GPT-6.2/6.3 tier. */
export const OPENAI_GPT_62_63_CONTEXT_WINDOW = 500_000

/** Planning reservation used for a GPT completion. */
export const OPENAI_GPT_DEFAULT_OUTPUT_TOKENS = 32_768

function bareModelId(model: string): string {
  const normalized = model.trim().toLowerCase()
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}

/**
 * The context window a GPT route should expose by default.
 *
 * GPT-6.2 and GPT-6.3 intentionally share the larger 500k tier. Other exact Codex
 * models keep their catalog value (6.1 is 500k, 5.3-Codex-Spark is 258k), and an
 * unknown GPT-5/6 model falls back to the common 272k watermark. GPT-4o and non-GPT
 * models return undefined so their vendor facts stay untouched.
 */
export function openAiGptContextWindow(model: string): number | undefined {
  const id = bareModelId(model)
  if (/^gpt-6\.[23](?:[.-]|$)/.test(id)) return OPENAI_GPT_62_63_CONTEXT_WINDOW
  const exact = CODEX_MODEL_CATALOG.find((entry) => entry.id === id)
  if (exact !== undefined) return exact.contextWindow
  return /^gpt-(?:5|6)(?:[.-]|$)/.test(id) ? OPENAI_GPT_DEFAULT_CONTEXT_WINDOW : undefined
}

/**
 * The completion reservation a GPT route should plan with.
 *
 * The declared maximum may be larger (GPT-6 models advertise 128k), but reserving all
 * of it against the Codex-scale window would leave little room for history before
 * automatic compaction. The reservation is host metadata, not a wire cap: an explicit
 * request maxTokens still wins.
 */
export function openAiGptReservedOutputTokens(
  model: string,
  declaredMaxTokens: number | undefined,
): number | undefined {
  if (openAiGptContextWindow(model) === undefined) return declaredMaxTokens
  const declared = typeof declaredMaxTokens === 'number' && Number.isFinite(declaredMaxTokens) && declaredMaxTokens > 0
    ? Math.floor(declaredMaxTokens)
    : OPENAI_GPT_DEFAULT_OUTPUT_TOKENS
  return Math.min(declared, OPENAI_GPT_DEFAULT_OUTPUT_TOKENS)
}
