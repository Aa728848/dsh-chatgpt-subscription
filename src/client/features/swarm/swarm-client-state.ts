/** Structural decoders shared by the native chat card, its event definition, and the session panel. */
import type { SwarmState } from '../../../shared/swarm-types.ts'

export function asSwarmState(value: unknown): SwarmState | undefined {
  const state = value as SwarmState | null | undefined
  if (state === null || state === undefined || typeof state !== 'object') return undefined
  if (typeof state.stage !== 'string' || !Array.isArray(state.tasks) || !Array.isArray(state.criteria)) return undefined
  return state
}
/** Accept only a complete successful swarm_board payload, never a failed tool rejection. */
export function parseSwarmPayload(value: unknown): SwarmState | undefined {
  const payload = value as { ok?: unknown; state?: unknown } | null | undefined
  if (payload?.ok !== true) return undefined
  return asSwarmState(payload.state)
}
export function parseSwarmText(text: string): SwarmState | undefined {
  if (text.trim() === '') return undefined
  try { return parseSwarmPayload(JSON.parse(text)) } catch { return undefined }
}
export function snapshotFromContent(content: unknown): SwarmState | undefined {
  if (!Array.isArray(content)) return undefined
  const text = content.map((block) => {
    const record = block as { type?: unknown; text?: unknown } | null
    return record?.type === 'text' && typeof record.text === 'string' ? record.text : ''
  }).join('\n').trim()
  return parseSwarmText(text)
}
