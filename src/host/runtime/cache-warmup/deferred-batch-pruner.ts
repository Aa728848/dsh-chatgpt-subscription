/**
 * Deferred batch lossless pruning on cache-expiry / route-switch boundaries.
 *
 * Invariants:
 * 1. Never rewrites history while a session's prefix cache is warm (avoids cache thrashing).
 * 2. Never rewrites providers with thinking-signature validation (Claude / Anthropic lines).
 * 3. Preserves the most recent N tool results verbatim so active reasoning stays untouched.
 * 4. Offloads pruned results to `ref://` storage when available so no detail is permanently lost.
 */
import type {
  LosslessPruneOptions,
  PruneResult,
  SessionEventLike,
  SessionLike,
  ToolResultPruner,
} from '../../../entries/tool-result-pruner.ts'
import type { ResultReferenceStore } from './contracts.ts'
import { cacheWarmupHitRatio, cacheWarmupUsageReports } from './usage.ts'
import {
  evaluateSessionCacheLiveness,
  resolveEffectiveCacheTtl,
  type EffectiveCacheTtl,
} from '../../common/cache-liveness.ts'

/** Providers whose upstream validates earlier thinking-block signatures; rewriting breaks turns. */
export const THINKING_SIGNATURE_PROTECTED_PROVIDERS: ReadonlySet<string> = new Set([
  'claude',
  'claude-subscription',
  'claude-api',
  'anthropic',
  'dia',
])

export const DEFAULT_PRESERVE_RECENT_TOOL_RESULTS = 2

const MAX_TRACKED_SESSIONS = 256

export function isThinkingSignatureProtectedProvider(provider: string | undefined): boolean {
  if (typeof provider !== 'string') return false
  const normalized = provider.trim().toLowerCase()
  return normalized.length > 0 && THINKING_SIGNATURE_PROTECTED_PROVIDERS.has(normalized)
}

export type DeferredBatchSkipReason =
  | 'disabled'
  | 'thinking-signature-protected'
  | 'cache-still-warm'
  | 'unknown-cache-ttl'
  | 'no-stale-candidates'

export type DeferredBatchTriggerReason = 'cache-cold' | 'route-switched'

export interface DeferredBatchWindowInput {
  readonly enabled: boolean
  readonly provider?: string
  /** True when the provider has a known cache TTL (or explicit cold probe). */
  readonly hasKnownTtl?: boolean
  readonly cacheWarm: boolean
  readonly routeSwitched?: boolean
  readonly forcedCold?: boolean
}

export interface DeferredBatchWindowDecision {
  readonly eligible: boolean
  readonly reason: DeferredBatchTriggerReason | DeferredBatchSkipReason
}

/** Pure gate deciding whether a session is currently inside a safe cold-prefix batch-prune window. */
export function evaluateDeferredBatchWindow(
  input: DeferredBatchWindowInput,
): DeferredBatchWindowDecision {
  if (!input.enabled) {
    return { eligible: false, reason: 'disabled' }
  }
  if (isThinkingSignatureProtectedProvider(input.provider)) {
    return { eligible: false, reason: 'thinking-signature-protected' }
  }
  if (input.routeSwitched === true) {
    return { eligible: true, reason: 'route-switched' }
  }
  if (input.forcedCold === true) {
    return { eligible: true, reason: 'cache-cold' }
  }
  if (input.hasKnownTtl === false) {
    return { eligible: false, reason: 'unknown-cache-ttl' }
  }
  if (input.cacheWarm) {
    return { eligible: false, reason: 'cache-still-warm' }
  }
  return { eligible: true, reason: 'cache-cold' }
}

/**
 * Collect sequence numbers of older `tool/result` nodes eligible for deferred offloading,
 * strictly excluding the most recent `preserveRecent` tool results on the active surface.
 */
export function selectStaleToolResultSeqs(
  session: SessionLike,
  preserveRecent: number = DEFAULT_PRESERVE_RECENT_TOOL_RESULTS,
): Set<number> {
  const safeKeep = Number.isSafeInteger(preserveRecent) && preserveRecent >= 0
    ? preserveRecent
    : DEFAULT_PRESERVE_RECENT_TOOL_RESULTS
  const toolSeqs: number[] = []
  for (const seq of session.surface?.nodes ?? []) {
    const event: SessionEventLike | undefined = session.eventAt(seq)
    if (event?.type === 'tool/result') {
      toolSeqs.push(seq)
    }
  }
  const cutoff = Math.max(0, toolSeqs.length - safeKeep)
  const stale = new Set<number>()
  for (let i = 0; i < cutoff; i += 1) {
    stale.add(toolSeqs[i]!)
  }
  return stale
}

export interface DeferredBatchPruneRunOptions {
  readonly enabled: boolean
  readonly provider?: string
  readonly sessionId?: string
  readonly hasKnownTtl?: boolean
  readonly cacheWarm: boolean
  readonly routeSwitched?: boolean
  readonly forcedCold?: boolean
  readonly preserveRecent?: number
  readonly refStore?: Pick<ResultReferenceStore, 'put'>
}

export interface DeferredBatchPruneOutcome extends PruneResult {
  readonly eligible: boolean
  readonly reason: DeferredBatchTriggerReason | DeferredBatchSkipReason
}

/**
 * Run one lossless deferred batch pruning pass when a session enters a cold-prefix window.
 */
export async function runDeferredBatchPrune(
  pruner: Pick<ToolResultPruner, 'pruneSessionLossless'>,
  session: SessionLike,
  options: DeferredBatchPruneRunOptions,
): Promise<DeferredBatchPruneOutcome> {
  const decision = evaluateDeferredBatchWindow({
    enabled: options.enabled,
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.hasKnownTtl === undefined ? {} : { hasKnownTtl: options.hasKnownTtl }),
    cacheWarm: options.cacheWarm,
    ...(options.routeSwitched === undefined ? {} : { routeSwitched: options.routeSwitched }),
    ...(options.forcedCold === undefined ? {} : { forcedCold: options.forcedCold }),
  })
  if (!decision.eligible) {
    return { eligible: false, reason: decision.reason, pruned: [], charsRemoved: 0 }
  }

  const staleSeqs = selectStaleToolResultSeqs(session, options.preserveRecent)
  if (staleSeqs.size === 0) {
    return { eligible: true, reason: 'no-stale-candidates', pruned: [], charsRemoved: 0 }
  }

  const pruneOptions: LosslessPruneOptions = {
    bypassProviderSkip: true,
    includeSeq: (seq) => staleSeqs.has(seq),
    ...(options.refStore === undefined ? {} : { refStore: options.refStore }),
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  }
  const result = await pruner.pruneSessionLossless(session, pruneOptions)
  return {
    eligible: true,
    reason: decision.reason,
    pruned: result.pruned,
    charsRemoved: result.charsRemoved,
  }
}

interface TrackedRouteRecord {
  provider: string
  model: string
  lastSeenAt: number
}

export interface DeferredBatchPrunerContext {
  on?(event: string, listener: (...args: never[]) => unknown): () => void
  logger?: { info?(message: string): void; warn?(message: string): void }
}

export interface DeferredBatchPrunerDeps {
  readonly enabled: () => boolean
  readonly getSession: (sessionId: string) => SessionLike | undefined
  readonly getPruner: () => Pick<ToolResultPruner, 'pruneSessionLossless'> | undefined
  readonly getRefStore: () => Pick<ResultReferenceStore, 'put'> | undefined
  readonly cacheTtlMs: (provider: string, model?: string) => number | undefined
  readonly resolveEffectiveTtl?: (provider: string, model?: string) => EffectiveCacheTtl
  readonly lastActiveAt: (sessionId: string, provider: string, model?: string) => number | undefined
  readonly now?: () => number
}

/**
 * Listen on `llm/stream` boundaries to trigger lossless deferred pruning ONLY right before
 * a cold-prefix request (cache TTL expired or provider/model changed), keeping warm caches intact.
 */
export function installDeferredBatchPruner(
  ctx: DeferredBatchPrunerContext,
  deps: DeferredBatchPrunerDeps,
): () => void {
  if (typeof ctx.on !== 'function') return () => undefined
  const clock = deps.now ?? Date.now
  const seenRoutes = new Map<string, TrackedRouteRecord>()
  const inFlight = new Set<string>()

  const touchRoute = (sessionId: string, provider: string, model: string, at: number): boolean => {
    const prev = seenRoutes.get(sessionId)
    const switched = prev !== undefined && (prev.provider !== provider || (prev.model !== '' && model !== '' && prev.model !== model))
    seenRoutes.set(sessionId, { provider, model, lastSeenAt: at })
    if (seenRoutes.size > MAX_TRACKED_SESSIONS) {
      const oldest = seenRoutes.keys().next().value
      if (typeof oldest === 'string') seenRoutes.delete(oldest)
    }
    return switched
  }

  const dispose = ctx.on('llm/stream', ((
    request: { readonly provider?: unknown; readonly model?: unknown; readonly sessionId?: unknown; readonly purpose?: unknown } | undefined,
    next: () => unknown,
  ): unknown => {
    if (request === undefined || request.purpose !== undefined) return next()
    const provider = typeof request.provider === 'string' ? request.provider.trim() : ''
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
    const model = typeof request.model === 'string' ? request.model.trim() : ''
    if (provider === '' || sessionId === '') return next()

    const now = clock()
    const lastSeen = seenRoutes.get(sessionId)
    const routeSwitched = touchRoute(sessionId, provider, model, now)

    if (!deps.enabled() || inFlight.has(sessionId) || isThinkingSignatureProtectedProvider(provider)) {
      return next()
    }
    // Never prune on the very first turn of a brand-new session with no prior activity.
    const recordedAt = deps.lastActiveAt(sessionId, provider, model) ?? lastSeen?.lastSeenAt
    if (recordedAt === undefined && !routeSwitched) {
      return next()
    }

    const ttl: EffectiveCacheTtl = deps.resolveEffectiveTtl !== undefined
      ? deps.resolveEffectiveTtl(provider, model || undefined)
      : (() => {
          const explicit = deps.cacheTtlMs(provider, model || undefined)
          return explicit !== undefined
            ? { ttlMs: explicit, source: 'policy' as const }
            : resolveEffectiveCacheTtl({ provider, model: model || undefined })
        })()
    const reports = cacheWarmupUsageReports(sessionId, provider, model)
    const latestReport = reports.length > 0 ? reports[reports.length - 1] : undefined
    const previousReport = reports.length > 1 ? reports[reports.length - 2] : undefined
    const latestPromptTokens = latestReport !== undefined
      ? latestReport.inputTokens + latestReport.cacheReadTokens
      : undefined
    const liveness = evaluateSessionCacheLiveness({
      ttl,
      lastActiveAt: recordedAt,
      now,
      routeSwitched,
      latestHitRatio: latestReport !== undefined ? cacheWarmupHitRatio(latestReport) : undefined,
      previousHitRatio: previousReport !== undefined ? cacheWarmupHitRatio(previousReport) : undefined,
      latestPromptTokens,
    })
    const hasKnownTtl = ttl.infinite === true || ttl.ttlMs !== undefined
    const cacheWarm = liveness.state === 'warm' || liveness.state === 'expiring'
    const forcedCold = liveness.state === 'cold' && liveness.reason === 'observed-miss-drop'
    const decision = evaluateDeferredBatchWindow({
      enabled: true,
      provider,
      hasKnownTtl,
      cacheWarm,
      routeSwitched,
      forcedCold,
    })
    if (!decision.eligible) return next()

    const session = deps.getSession(sessionId)
    const pruner = deps.getPruner()
    if (session === undefined || pruner === undefined) return next()

    const runPrune = async (): Promise<void> => {
      if (inFlight.has(sessionId)) return
      inFlight.add(sessionId)
      try {
        const outcome = await runDeferredBatchPrune(pruner, session, {
          enabled: true,
          provider,
          sessionId,
          hasKnownTtl,
          cacheWarm,
          routeSwitched,
          forcedCold,
          refStore: deps.getRefStore(),
        })
        if (outcome.pruned.length > 0) {
          ctx.logger?.info?.(
            `[dsh-chatgpt-subscription] deferred batch offload (${outcome.reason}): `
            + `session=${sessionId} pruned=${outcome.pruned.length} charsRemoved=${outcome.charsRemoved}`,
          )
        }
      } catch {
        // Best-effort cold-window cleanup must never break the underlying LLM stream.
      } finally {
        inFlight.delete(sessionId)
      }
    }

    // Complete cold-window shadow appends before opening the stream so pruning never
    // races with live turn event writes on the same session.
    return (async function* () {
      await runPrune()
      const stream = next()
      if (stream !== null && typeof stream === 'object' && Symbol.asyncIterator in stream) {
        return yield* stream as AsyncIterable<unknown>
      }
      return stream
    })()
  }) as never)

  return () => {
    dispose?.()
    seenRoutes.clear()
    inFlight.clear()
  }
}
