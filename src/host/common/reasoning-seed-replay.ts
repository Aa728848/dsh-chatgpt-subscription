/**
 * Which historical reasoning a chat-wire line sends back as `reasoning_content`.
 *
 * DeepSeek and MiniMax keep every historical reasoning turn when tools are
 * present, so a line that drops it makes the model re-derive its plan each step.
 * Only the same line and model's own reasoning is replayed — another model's
 * trace would be adopted as the model's own style — plus the experimental seed.
 */

/** `replayState.response.kind` stamped on seed assistant turns. */
export const REASONING_SEED_SOURCE_KIND = 'reasoning-seed'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The seed reasoning text of one assistant message, or null for every other message.
 * @param message - one request message in harness shape.
 * @returns joined reasoning text when the message is a seed turn.
 */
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

/**
 * Reasoning to attach to one assistant message on a chat wire, or null.
 * @param message - one request message in harness shape.
 * @param provider - the line serializing the request.
 * @param model - the requested model id.
 * @returns seed reasoning, or the same line and DeepSeek model's own reasoning.
 */
export function chatReasoningReplayText(message: unknown, provider: string, model: string): string | null {
  const seed = reasoningSeedReplayText(message)
  if (seed !== null) return seed
  if (!isRecord(message) || message.role !== 'assistant') return null
  const source = isRecord(message.source) ? message.source : undefined
  if (source?.kind !== 'model' || source.provider !== provider || source.model !== model) return null
  // CodeArts forwards the whole assistant message object, so its gateway can
  // replay any model's own reasoning. Other chat wires still limit this to the
  // measured DeepSeek/MiniMax families to avoid adopting an unknown trace.
  const bare = bareModel(model)
  if (provider !== 'codearts' && !(bare.startsWith('deepseek') || bare.startsWith('minimax-m'))) return null
  const parts: string[] = []
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (isRecord(block) && block.type === 'reasoning' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
  }
  return parts.length === 0 ? null : parts.join('')
}
