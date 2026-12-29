import { isRecord } from '../../common/json-utils.ts'

export type DeliveryIssue = 'empty-limit' | 'partial-limit' | 'truncated-claim' | 'empty-stop'
export type RecoveryKind = Exclude<DeliveryIssue, 'partial-limit'>

function streamFinishKind(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  for (let index = value.length - 1; index >= 0; index -= 1) {
    const record = value[index]
    if (!isRecord(record) || record['type'] !== 'chunk' || !isRecord(record['chunk'])) continue
    const chunk = record['chunk']
    if (chunk['type'] === 'finish' && isRecord(chunk['reason']) && typeof chunk['reason']['kind'] === 'string') return chunk['reason']['kind']
  }
  return undefined
}

export function assistantOutput(last: Record<string, unknown> | undefined, capped?: boolean) {
  const content = isRecord(last?.['message']) ? last['message']['content'] : undefined
  const text = Array.isArray(content) ? content.map(block => isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string' ? block['text'] : '').join('\n') : ''
  const finishReason = streamFinishKind(last?.['stream'])
  const issue = deliveryIssue(capped ?? (finishReason === 'max-tokens'), finishReason, content, text)
  return { text, finishReason, issue }
}

const LIMIT_CLAIM = /(?:truncat(?:ed|ion)|cut off|截断|截短|被截)[^\n]{0,72}(?:token|length|limit|system|platform|上限|限制|系统|平台)|(?:token|length|system|platform|长度|上限|限制|系统|平台)[^\n]{0,72}(?:truncated|cut off|截断|截短|被截)/i

/** A stop alone, an ordinary TODO, or prose discussing limits is not an incomplete artifact. */
function unfinishedCode(text: string): boolean {
  const tail = text.slice(-768).trimEnd()
  const line = tail.slice(tail.lastIndexOf('\n') + 1).trim()
  if (!/^(?:\/\/|#|\/\*|<!--|\[)/.test(line) || !LIMIT_CLAIM.test(line)) return false
  // A bare source artifact needs an explicit omission marker, not just a comment about limits.
  const fence = text.lastIndexOf('```')
  if (fence < 0) {
    return /^(?:<!doctype html|<html|import |export |function |def |class |const |let )/i.test(text.slice(0, 96).trimStart())
      && /(?:remaining code omitted|rest omitted|余下代码省略|剩余代码省略)/i.test(line)
  }
  const opening = text.slice(fence + 3, fence + 70)
  return /^[a-z0-9_+.#-]{1,40}[ \t]*\r?\n/i.test(opening)
}

/** A capped turn is sticky in DSH. Only the last assistant step can justify resuming it. */
function deliveryIssue(capped: boolean, finish: string | undefined, content: unknown, text: string): DeliveryIssue | undefined {
  if (!Array.isArray(content) || content.some(b => !isRecord(b)
    || (b.type === 'text' ? typeof b.text !== 'string' : b.type !== 'reasoning'))) return undefined
  if (capped) return finish === 'max-tokens' ? (text.trim() ? 'partial-limit' : 'empty-limit') : undefined
  if (finish !== 'stop') return undefined
  if (!text.trim() && content.some(b => b.type === 'reasoning')) return 'empty-stop'
  return unfinishedCode(text) ? 'truncated-claim' : undefined
}

export function recoveryText(kind: RecoveryKind): string {
  const signal = kind === 'empty-limit'
    ? 'The last step reached its output limit with no visible answer.'
    : kind === 'empty-stop'
      ? 'The last step stopped after reasoning without delivering an answer.'
      : 'The response stopped normally but ended with a truncation marker in unfinished code. Verify what is missing; do not assume the server cut it off.'
  return `[Delivery check] ${signal} Give the missing answer concisely from confirmed results. Do not restart analysis or replay actions. Respect the original scope and permissions. If blocked, report the gap.`
}

const usageKeys = ['totalTokens', 'outputTokens', 'reasoningTokens'] as const
export type ReportedUsage = Partial<Record<typeof usageKeys[number], number>>

/** Only sum counters present on every committed message. Never add reasoning to output. */
export function accumulateUsage(prior: ReportedUsage | undefined, value: unknown): ReportedUsage {
  const sums: ReportedUsage = {}
  if (!isRecord(value)) return sums
  for (const key of usageKeys) {
    const n = value[key]
    const before = prior === undefined ? 0 : prior[key]
    if (before !== undefined && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && Number.isSafeInteger(before + n)) {
      sums[key] = before + n
    }
  }
  return sums
}
