import { isRecord } from '../../common/json-utils.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'

/**
 * One-shot tool reminders/nudges that only apply to the turn they were injected into.
 * Cross-turn instructions (plan policy, board-off notices, timeline rules, state anchors,
 * goals) are deliberately excluded so clearing never revives superseded guidance.
 */
export const TURN_SCOPED_REMINDER_SOURCE_KINDS: readonly string[] = Object.freeze([
  'progress-updates-nudge',
  'kimi-repeat-breaker',
  'minimax-direct-call-reminder',
  'minimax-runaway-guard',
  'deepseek-v41-flash-runaway',
  'open-model-guard-notice',
])

// Tool-argument recovery shares PLUGIN_MESSAGE_SOURCE_KIND with persistent notices; its summary prefix isolates it.
const TURN_SCOPED_SHARED_SUMMARY_PREFIXES: readonly string[] = Object.freeze([
  'Runaway tool arguments:',
  'Oversized tool arguments:',
])

/** Pure source check: only a function of message.source, never of mutable loop state. */
export function isTurnScopedReminderSource(source: unknown): boolean {
  if (!isRecord(source)) return false
  const kind = source.kind
  if (typeof kind !== 'string') return false
  if (TURN_SCOPED_REMINDER_SOURCE_KINDS.includes(kind)) return true
  if (kind !== PLUGIN_MESSAGE_SOURCE_KIND) return false
  const summary = source.summary
  return typeof summary === 'string' && TURN_SCOPED_SHARED_SUMMARY_PREFIXES.some(prefix => summary.startsWith(prefix))
}
