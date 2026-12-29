import { isRecord } from '../../common/json-utils.ts'
import { type FlashGenerationResolver } from './match.ts'

const AUXILIARY = new Set(['session-title', 'advisor', 'compaction', 'goal-summary'])

/** Character lengths are a conservative diagnostic for near-empty prompts, not a tokenizer or a fix. */
export function observeShortFlashPrompts(generationOf: FlashGenerationResolver, report: (purpose: string) => void) {
  const reported = new Set<string>()
  return (request: unknown): void => {
    if (!isRecord(request) || typeof request.purpose !== 'string' || !AUXILIARY.has(request.purpose) || reported.has(request.purpose)) return
    if (typeof request.model !== 'string' || typeof request.provider !== 'string'
      || generationOf({ model: request.model, provider: request.provider }) !== '1214') return
    if (request.system !== undefined && typeof request.system !== 'string') return
    let chars = request.system?.length ?? 0
    if (!Array.isArray(request.messages) || request.messages.length > 32 || chars > 64) return
    for (const message of request.messages) {
      if (!isRecord(message) || message.role !== 'system') continue
      if (!Array.isArray(message.content) || message.content.length > 16) return
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return
        chars += block.text.length
        if (chars > 64) return
      }
    }
    reported.add(request.purpose)
    report(request.purpose)
  }
}
