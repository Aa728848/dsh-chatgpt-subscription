import { isObjectRecord } from '../guards/cache-guard-shared.ts'

const DEFAULT_QUOTE_TOKENS = 32_768
const DEFAULT_QUOTE_RATIO = 0.16
const SUMMARY_MARGIN_TOKENS = 32_768
const SUMMARY_MARGIN_ROOM_SHARE = 4

export interface PairingEvent {
  readonly type?: unknown
  readonly seq?: unknown
  readonly data?: unknown
}

export interface PairingSession {
  readonly surface?: { readonly nodes?: readonly number[]; readonly replaceGeneration?: number } | undefined
  eventAt(seq: number): PairingEvent | undefined
  deriveEventMessage?: ((event: unknown) => unknown) | undefined
}

function readEvent(session: PairingSession, seq: number): PairingEvent | undefined {
  if (!Number.isSafeInteger(seq) || seq < 0) return undefined
  const event = session.eventAt(seq)
  if (!isObjectRecord(event)) return undefined
  if (typeof event.seq === 'number' && event.seq !== seq) return undefined
  return event
}

function assistantMessageOf(session: PairingSession, event: PairingEvent): Record<string, unknown> | undefined {
  if (typeof session.deriveEventMessage === 'function') {
    const derived = session.deriveEventMessage(event)
    return isObjectRecord(derived) ? derived : undefined
  }
  if (!isObjectRecord(event.data) || !isObjectRecord(event.data.message)) return undefined
  return event.data.message
}

function assistantToolCallCount(session: PairingSession, event: PairingEvent): number {
  const message = assistantMessageOf(session, event)
  if (!message || !Array.isArray(message.content)) return 0
  let count = 0
  for (const block of message.content) {
    if (isObjectRecord(block) && block.type === 'tool-call') count += 1
  }
  return count
}

/**
 * Whether an event is an assistant reply carried in the model request.
 * Empty truncated assistant messages are omitted by the request projection and do not read tool results.
 */
export function isAssistantReply(session: PairingSession, event: PairingEvent | undefined): boolean {
  if (!session || !isObjectRecord(event) || event.type !== 'assistant/message') return false
  if (typeof session.deriveEventMessage === 'function') {
    const derived = session.deriveEventMessage(event)
    return derived !== null && derived !== undefined
  }
  if (!isObjectRecord(event.data) || !isObjectRecord(event.data.message)) return false
  const content = event.data.message.content
  return Array.isArray(content) && content.length > 0
}

function cutBalancedOnSurface(
  session: PairingSession,
  surfaceNodes: readonly number[] | undefined,
  seq: number,
  offset: 0 | 1,
): boolean {
  if (!session || typeof session.eventAt !== 'function' || !Array.isArray(surfaceNodes) || surfaceNodes.length === 0) {
    return false
  }
  if (!Number.isSafeInteger(seq) || seq < 0) return false
  const targetIndex = surfaceNodes.indexOf(seq)
  if (targetIndex < 0) return false
  let inProgressToolCalls = 0
  let targetBalanced = false
  for (let i = 0; i < surfaceNodes.length; i += 1) {
    if (offset === 0 && i === targetIndex) targetBalanced = inProgressToolCalls === 0
    const event = readEvent(session, surfaceNodes[i]!)
    if (!event) return false
    if (event.type === 'assistant/message') {
      inProgressToolCalls += assistantToolCallCount(session, event)
    } else if (event.type === 'tool/result') {
      inProgressToolCalls -= 1
      if (inProgressToolCalls < 0) return false
    }
    if (offset === 1 && i === targetIndex) targetBalanced = inProgressToolCalls === 0
  }
  return targetBalanced
}

/** Whether the cut immediately before `seq` on the session surface has no open tool calls. */
export function toolPairingBalancedBefore(session: PairingSession, seq: number): boolean {
  return cutBalancedOnSurface(session, session?.surface?.nodes, seq, 0)
}

/** Whether the cut immediately after `seq` on the session surface has no open tool calls. */
export function toolPairingBalancedAfter(session: PairingSession, seq: number): boolean {
  return cutBalancedOnSurface(session, session?.surface?.nodes, seq, 1)
}

/**
 * Index of the assistant reply whose tool results no later assistant reply has read,
 * or `undefined` when the trailing tool step is absent or still missing results.
 */
export function unreadStepIndex(
  session: PairingSession,
  surfaceNodes: readonly number[] | undefined,
): number | undefined {
  if (!session || typeof session.eventAt !== 'function' || !Array.isArray(surfaceNodes) || surfaceNodes.length === 0) {
    return undefined
  }
  let assistantIdx = -1
  let resultIdx = -1
  for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
    const event = readEvent(session, surfaceNodes[i]!)
    if (!event) continue
    if (assistantIdx < 0 && isAssistantReply(session, event)) assistantIdx = i
    if (resultIdx < 0 && event.type === 'tool/result') resultIdx = i
    if (assistantIdx >= 0 && resultIdx >= 0) break
  }
  if (assistantIdx < 0 || resultIdx < assistantIdx) return undefined
  return cutBalancedOnSurface(session, surfaceNodes, surfaceNodes[resultIdx]!, 1) ? assistantIdx : undefined
}

/**
 * Mirror DSH `compaction-basic` output cap fitting: hold back one quarter of the
 * remaining room (capped at 32,768 tokens) for input estimate error.
 */
export function fittedSummaryOutputCap(maxTokens: number, contextWindow: number, inputTokens: number): number {
  if (!Number.isFinite(maxTokens) || !Number.isFinite(contextWindow) || !Number.isFinite(inputTokens)) return 0
  if (maxTokens <= 0 || contextWindow <= 0) return 0
  const room = contextWindow - Math.max(0, inputTokens)
  return Math.min(maxTokens, Math.floor(room - Math.min(SUMMARY_MARGIN_TOKENS, room / SUMMARY_MARGIN_ROOM_SHARE)))
}

function findRoutePolicy(
  config: Record<string, unknown>,
  route: { readonly provider?: string | undefined; readonly model?: string | undefined },
): Record<string, unknown> | undefined {
  if (!route.provider || !route.model || !Array.isArray(config.modelPolicies)) return undefined
  const found: unknown = config.modelPolicies.find(
    row => isObjectRecord(row) && row.provider === route.provider && row.model === route.model,
  )
  return isObjectRecord(found) ? found : undefined
}

/**
 * Compute the engine's recent-dialogue quote budget when `retainTail` resolves to `false`.
 * Legacy engines without a boolean `retainTail` and tail-retaining routes always return `0`.
 */
export function resolveEngineQuoteTokens(
  config: Record<string, unknown>,
  route: { readonly provider?: string | undefined; readonly model?: string | undefined },
  contextWindow?: number,
): number {
  if (!isObjectRecord(config)) return 0
  const local = findRoutePolicy(config, route)
  const retainTail = typeof local?.retainTail === 'boolean'
    ? local.retainTail
    : typeof config.retainTail === 'boolean'
      ? config.retainTail
      : undefined
  if (retainTail !== false) return 0
  const rawQuoteTokens = local?.quoteTokens ?? config.quoteTokens
  const quoteTokens = typeof rawQuoteTokens === 'number' && Number.isSafeInteger(rawQuoteTokens) && rawQuoteTokens >= 0
    ? rawQuoteTokens
    : DEFAULT_QUOTE_TOKENS
  if (contextWindow === undefined) return quoteTokens
  if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return 0
  const rawQuoteRatio = local?.quoteRatio ?? config.quoteRatio
  const quoteRatio = typeof rawQuoteRatio === 'number' && Number.isFinite(rawQuoteRatio) && rawQuoteRatio > 0 && rawQuoteRatio <= 1
    ? rawQuoteRatio
    : DEFAULT_QUOTE_RATIO
  return Math.min(quoteTokens, Math.floor(contextWindow * quoteRatio))
}
