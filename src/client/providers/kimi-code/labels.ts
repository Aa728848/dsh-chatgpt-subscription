/** Labels and ladders the two Kimi Code cards must agree on. The wire and the thinking ladder are
 * facts about the model, not about the card, so they live here once and are rendered from the
 * same dictionary key everywhere.
 */
import type {
  KimiCodeModelOption,
  KimiCodeReasoningEffort,
  KimiCodeWire,
} from '../../../shared/kimi-code-contracts.ts'
import { KIMI_CODE_REASONING_EFFORTS } from '../../../shared/kimi-code-contracts.ts'
import type { KimiCodeDict } from './locales.ts'

/** Name of the request/response dialect a model is served over.
 */
export function wireLabel(wire: KimiCodeWire, t: KimiCodeDict): string {
  return wire === 'anthropic' ? t.wireAnthropic : t.wireOpenai
}

/** Human label for one thinking level. */
export function effortLabel(effort: KimiCodeReasoningEffort, t: KimiCodeDict): string {
  switch (effort) {
    case 'low': return t.effortLow
    case 'high': return t.effortHigh
    case 'max': return t.effortMax
    case 'none': return t.effortNone
    default: return effort
  }
}

/** Thinking levels one model publishes, in the order the card renders them.
 * `none` is dropped for a thinking-only model; a host or catalog that omits thinking must not put “thinking off” back on a menu the service answers with HTTP 400.
 */
export function effortLadder(model: KimiCodeModelOption): KimiCodeReasoningEffort[] {
  const declared = model.reasoningEfforts ?? []
  // Levels outside this set are never sent by the adapter, so offering one here
  // would promise a level the request builder refuses to put on the wire.
  const known = KIMI_CODE_REASONING_EFFORTS.filter((effort) => declared.includes(effort))
  return model.thinkingType === 'only' ? known.filter((effort) => effort !== 'none') : known
}

/** Whether one model may be asked to stop reasoning. Read from the model's own declaration rather
 * than assumed: `only` is the one value that makes the question a hard no — the service answers a
 * disabled-thinking request with HTTP 400 and names the model — while `no` describes a model that
 * never reasons, so there is no switch to offer either.
 */
export function canDisableThinking(model: KimiCodeModelOption): boolean {
  return model.thinkingType !== 'only' && model.thinkingType !== 'no'
}

/** Thinking levels a conversation can actually be set to. The setting is one level for the whole
 * line, so the three thinking levels are the union of what the CHECKED models declare: a level no
 * checked model declares would be stored and then rejected on the first turn.
 */
export function effortOptions(models: readonly KimiCodeModelOption[]): KimiCodeReasoningEffort[] {
  const enabled = models.filter((model) => model.enabled)
  if (enabled.length === 0) return [...KIMI_CODE_REASONING_EFFORTS]
  const declared = new Set(enabled.flatMap((model) => effortLadder(model)))
  const switchable = enabled.some((model) => canDisableThinking(model))
  return KIMI_CODE_REASONING_EFFORTS.filter((effort) =>
    effort === 'none' ? switchable : declared.has(effort))
}

/** Models that reason at every level, and so have no "thinking off". */
export function thinkingOnlyModels(models: readonly KimiCodeModelOption[]): KimiCodeModelOption[] {
  return models.filter((model) => model.thinkingType === 'only')
}