/**
 * DeepSeek and MiniMax keep historical reasoning when tools are present, so a
 * line that drops it forces the model to re-derive its plan. Replay only the same
 * line and model's own reasoning; another model's trace would teach its style.
 */

export const REASONING_SEED_SOURCE_KIND = 'reasoning-seed'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Seed reasoning text of one assistant message, or null for other messages. */
export function reasoningSeedReplayText(message: unknown): string | null {
  if (!isRecord(message) || message.role !== 'assistant') return null
  const source = isRecord(message.source) ? message.source : undefined
  const state = isRecord(source?.replayState) ? source.replayState : undefined
  const response = isRecord(state?.response) ? state.response : undefined
  if (response?.kind !== REASONING_SEED_SOURCE_KIND) return null
  const parts: string[] = []
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (isRecord(block) && block.type === 'reasoning' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.length === 0 ? null : parts.join('')
}

function bareModel(model: string): string {
  const trimmed = model.trim().toLowerCase()
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

/** Seed reasoning, or the same line and DeepSeek model's own reasoning. */
export function chatReasoningReplayText(message: unknown, provider: string, model: string): string | null {
  const seed = reasoningSeedReplayText(message)
  if (seed !== null) return seed
  if (!isRecord(message) || message.role !== 'assistant') return null
  const source = isRecord(message.source) ? message.source : undefined
  if (source?.kind !== 'model' || source.provider !== provider || source.model !== model) return null
  // CodeArts can replay any model's own reasoning because it forwards the whole
  // assistant message; other chat wires stay limited to measured DeepSeek/MiniMax.

  const bare = bareModel(model)
  if (provider !== 'codearts' && !(bare.startsWith('deepseek') || bare.startsWith('minimax-m'))) return null
  const parts: string[] = []
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (isRecord(block) && block.type === 'reasoning' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.length === 0 ? null : parts.join('')
}
