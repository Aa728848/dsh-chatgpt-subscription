import { summaryTargetTokens } from '../../infra/hub/compaction-prompt.ts'
import { isObjectRecord as record } from '../guards/cache-guard-shared.ts'
import { isAssistantReply, toolPairingBalancedAfter, unreadStepIndex } from './tool-pairing.ts'

export interface StepSurface {
  readonly id: string
  readonly surface: { readonly nodes: readonly number[]; readonly replaceGeneration: number }
  requestHeader(): { config: { provider: string; model: string; maxTokens?: number } }
  eventAt(seq: number): { type: string; data?: unknown } | undefined
  deriveEventMessage?: ((event: unknown) => unknown) | undefined
}

export interface StepMeasurement {
  readonly totalTokens: number
  readonly nodes: readonly { seq: number; tokens: number }[]
}

export interface SelectStepRangeOptions {
  readonly keepUnread?: boolean | undefined
  readonly quoteTokens?: number | undefined
}

function isCheckpointUserEvent(event: { type: string; data?: unknown }): boolean {
  return event.type === 'user/message'
    && record(event.data)
    && record(event.data.source)
    && event.data.source.kind === 'compact-checkpoint'
}

/**
 * Keep the DSH tail (or unread trailing tool step in quote mode) in surface order.
 * Reject incomplete or mismatched tool batches before the host transaction.
 */
export function selectStepRange(
  session: StepSurface,
  measurement: StepMeasurement,
  retain: number,
  notesChars: number,
  options?: SelectStepRangeOptions,
) {
  const { nodes, totalTokens } = measurement
  const surface = session.surface.nodes
  if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0 || nodes.length < 2 || nodes.length !== surface.length) return
  if (!Number.isSafeInteger(notesChars) || notesChars < 0) return
  const head = session.eventAt(surface[0]!)?.type === 'system/message' ? 1 : 0
  const keepUnread = options?.keepUnread === true
  let keep = nodes.length
  if (!keepUnread) {
    if (!Number.isSafeInteger(retain) || retain < 0) return
    let tail = 0
    do {
      tail += nodes[--keep]!.tokens
    } while (keep > 0 && tail < retain)
    if (keep <= head) return
  }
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
      if (event.type === 'tool/result') {
        const message = record(event.data) ? event.data.message : undefined
        if (!record(message) || typeof message.toolCallId !== 'string' || !outstanding.delete(message.toolCallId)) return
      } else {
        if (outstanding.size) return
        const hasDerive = typeof session.deriveEventMessage === 'function'
        const message = hasDerive
          ? session.deriveEventMessage!(event)
          : record(event.data) ? event.data.message : undefined
        if (hasDerive && (message === null || message === undefined)) {
          // Empty truncated assistant replies are omitted from model requests and open no tool calls.
        } else {
          if (!record(message) || !Array.isArray(message.content)) return
          for (const block of message.content) {
            if (block?.type !== 'tool-call') continue
            if (typeof block.id !== 'string' || !block.id || outstanding.has(block.id)) return
            outstanding.add(block.id)
          }
        }
      }
    }
    if (!keepUnread && i >= head && i < keep) {
      priced += node.tokens
      if (!outstanding.size && toolPairingBalancedAfter(session, node.seq)) {
        end = i
        selected = priced
      }
    }
  }
  if (outstanding.size) return
  if (keepUnread) {
    const unreadIdx = unreadStepIndex(session, surface)
    let keepFromIdx = surface.length
    let retained = 0
    const safeRetain = Number.isSafeInteger(retain) && retain > 0 ? retain : 0
    while (keepFromIdx > head && (keepFromIdx > (unreadIdx ?? surface.length) || retained < safeRetain)) {
      keepFromIdx -= 1
      retained += nodes[keepFromIdx]!.tokens
    }
    while (keepFromIdx > head) {
      const seq = surface[keepFromIdx - 1]!
      const event = session.eventAt(seq)
      if (!event) return
      // The unread step's assistant reply has already answered the node before it unless that node is a checkpoint.
      const answered = isAssistantReply(session, event)
        || event.type === 'tool/result'
        || (keepFromIdx === unreadIdx && !isCheckpointUserEvent(event))
      if (answered && toolPairingBalancedAfter(session, seq)) break
      keepFromIdx -= 1
    }
    if (keepFromIdx <= head) return
    end = keepFromIdx - 1
    selected = 0
    for (let i = head; i <= end; i++) selected += nodes[i]!.tokens
  }
  if (end < head || !Number.isSafeInteger(selected) || selected <= 0 || selected > totalTokens) return
  const target = summaryTargetTokens(end - head + 1, undefined, selected)
  if (target === undefined) return
  let quoteCost = 0
  if (keepUnread) {
    const rawQuoteTokens = options?.quoteTokens
    const safeQuoteTokens = typeof rawQuoteTokens === 'number' && Number.isSafeInteger(rawQuoteTokens) && rawQuoteTokens > 0
      ? rawQuoteTokens
      : 0
    const quoteAllowance = Math.min(safeQuoteTokens, Math.floor(selected / 3))
    quoteCost = Math.min(quoteAllowance, Math.floor(Math.max(0, selected - target) / 2))
  }
  if (selected - target - quoteCost - notesChars - 1024 < totalTokens * 0.2) return
  return { start: surface[head]!, end: surface[end]! }
}
