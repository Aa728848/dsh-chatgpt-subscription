import { summaryTargetTokens } from '../../infra/hub/compaction-prompt.ts'
import { isObjectRecord as record } from '../guards/cache-guard-shared.ts'

export interface StepSurface {
  readonly id: string
  readonly surface: { readonly nodes: readonly number[]; readonly replaceGeneration: number }
  requestHeader(): { config: { provider: string; model: string; maxTokens?: number } }
  eventAt(seq: number): { type: string; data?: unknown } | undefined
}

export interface StepMeasurement {
  readonly totalTokens: number
  readonly nodes: readonly { seq: number; tokens: number }[]
}

/** Keep the DSH tail in surface order. Reject incomplete or mismatched tool batches before the host transaction. */
export function selectStepRange(session: StepSurface, measurement: StepMeasurement, retain: number, notesChars: number) {
  const { nodes, totalTokens } = measurement
  const surface = session.surface.nodes
  if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0 || nodes.length < 2 || nodes.length !== surface.length) return
  let keep = nodes.length
  let tail = 0
  do {
    tail += nodes[--keep]!.tokens
  } while (keep > 0 && tail < retain)
  if (keep <= 0) return
  const head = session.eventAt(surface[0]!)?.type === 'system/message' ? 1 : 0
  if (keep <= head) return
  const outstanding = new Set<string>()
  let selected = 0
  let end = head - 1
  let priced = 0
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    if (node.seq !== surface[i] || !Number.isSafeInteger(node.tokens) || node.tokens < 0) return
    const event = session.eventAt(node.seq)
    if (!event) return
    if (event.type === 'assistant/message' || event.type === 'tool/result') {
      const message = record(event.data) ? event.data.message : undefined
      if (!record(message)) return
      if (event.type === 'tool/result') {
        if (typeof message.toolCallId !== 'string' || !outstanding.delete(message.toolCallId)) return
      } else {
        if (!Array.isArray(message.content) || outstanding.size) return
        for (const block of message.content) {
          if (block?.type !== 'tool-call') continue
          if (typeof block.id !== 'string' || !block.id || outstanding.has(block.id)) return
          outstanding.add(block.id)
        }
      }
    }
    if (i >= head && i < keep) {
      priced += node.tokens
      if (!outstanding.size) {
        end = i
        selected = priced
      }
    }
  }
  if (outstanding.size || end < head || !Number.isSafeInteger(selected) || selected > totalTokens) return
  const target = summaryTargetTokens(end - head + 1, undefined, selected)
  if (target === undefined || selected - target - notesChars - 1024 < totalTokens * 0.2) return
  return { start: surface[head]!, end: surface[end]! }
}
