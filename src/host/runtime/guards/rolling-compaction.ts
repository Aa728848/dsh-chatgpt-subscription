import { AsyncLocalStorage } from 'node:async_hooks'
import { OBSERVED_WARM_HIT_RATIO, type SessionCacheLiveness } from '../../common/cache-liveness.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import type { PromptMessage, PromptStreamOptions } from '../../infra/hub/compaction-prompt.ts'
import type { CacheWarmupUsage } from '../cache-warmup/contracts.ts'
import { cacheWarmupHitRatio } from '../cache-warmup/usage.ts'
import { dshPressureThreshold } from '../compaction-gate.ts'
import { checkpointData, startsNewTask } from '../compaction/task-evidence.ts'
import {
  fittedSummaryOutputCap,
  isAssistantReply,
  resolveEngineQuoteTokens,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '../compaction/tool-pairing.ts'
import { isObjectRecord, serviceOf } from './cache-guard-shared.ts'

// Keep early history a minority of the effective pressure budget, not of the advertised window.
const PREFIX_SHARES = [0.15, 0.10, 0.05] as const
const MAX_PREFIX_TOKENS = 32_768
const MIN_SAVING = 8192
const SHRINK_RETRY_MARKERS = [
  '[... earlier messages omitted ...]',
  '[... tool result middle pruned ...]',
] as const

function textHasShrinkMarker(text: string): boolean {
  return SHRINK_RETRY_MARKERS.some(marker => text.includes(marker))
}

function hasShrinkRetryMarker(messages: readonly PromptMessage[] | undefined): boolean {
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    if (!isObjectRecord(message)) continue
    const content = message.content
    if (typeof content === 'string') {
      if (textHasShrinkMarker(content)) return true
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (isObjectRecord(block) && typeof block.text === 'string' && textHasShrinkMarker(block.text)) return true
    }
  }
  return false
}

export function rollingCacheBudget(
  provider: string,
  override: PromptCacheOverride | undefined,
  liveness: SessionCacheLiveness,
  usage: CacheWarmupUsage | undefined,
): number | undefined {
  if (liveness.state !== 'warm' || usage === undefined || usage.provider !== provider
    || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0
    || !Number.isSafeInteger(usage.cacheReadTokens) || usage.cacheReadTokens < MIN_SAVING
    || cacheWarmupHitRatio(usage) < OBSERVED_WARM_HIT_RATIO) return undefined
  // A TTL override alone is not evidence of prefix reuse on an unknown or multi-upstream route.
  const base = promptCachePolicyOf(provider)
  const policy = override === undefined ? base : promptCachePolicyOf(provider, override)
  if (base.mode !== 'automatic' || !base.staticPrefix || !base.ttlMs
    || policy.mode !== 'automatic' || !policy.staticPrefix || !policy.ttlMs) return undefined
  return usage.cacheReadTokens
}

type Budget = (sessionId: string, provider: string, model: string) => number | undefined

interface Plan {
  roll: number
  sessionId: string
  provider: string
  model: string
  start: number
  retainedTokens: number
  prefix: readonly PromptMessage[]
}

interface Session {
  id: string
  surface: { nodes: readonly number[]; replaceGeneration: number }
  requestHeader(): { config: { provider: string; model: string; maxTokens?: number } }
  eventAt(seq: number): { type: string; data?: unknown }
  deriveEventMessage(event: unknown): PromptMessage | null
}

interface TokenMeter {
  estimateMessage(message: unknown): number
  measure(session: Session): { totalTokens: number; nodes: readonly { seq: number; tokens: number }[] }
}

export interface PressureModel {
  provider: string
  model: string
  contextWindow: number
  defaultMaxTokens: number
}

interface Span {
  meter: TokenMeter
  nodes: ReturnType<TokenMeter['measure']>['nodes']
  first: number
  last: number
  totalTokens: number
  selectedTokens: number
}

/** Use live surface order: a checkpoint can have a larger sequence number than its tail. */
function measureSpan(engine: unknown, session: Session, start: unknown, end: unknown): Span | undefined {
  if (!isObjectRecord(engine)) return
  const meter = serviceOf<TokenMeter>(engine.ctx, 'tokenMeter')
  if (!meter) return
  const { nodes, totalTokens } = meter.measure(session)
  const surface = session.surface.nodes
  if (!Number.isSafeInteger(totalTokens) || !nodes?.length || nodes.length !== surface.length) return
  const first = nodes.findIndex(node => node.seq === start)
  const last = nodes.findIndex(node => node.seq === end)
  if (first < 0 || last < first) return
  let selectedTokens = 0
  for (let i = 0; i <= last; i++) {
    const node = nodes[i]!
    if (node.seq !== surface[i] || !Number.isSafeInteger(node.tokens) || node.tokens < 0) return
    if (i >= first) selectedTokens += node.tokens
  }
  if (!Number.isSafeInteger(selectedTokens) || selectedTokens <= 0 || selectedTokens > totalTokens) return
  return { meter, nodes, first, last, totalTokens, selectedTokens }
}

function planRegion(
  engine: unknown, session: Session, span: Span, budget: Budget, info: PressureModel,
): Plan | undefined {
  if (!isObjectRecord(engine) || !isObjectRecord(engine.config) || typeof engine.summarize !== 'function') return
  const { provider, model, maxTokens: requestMax } = session.requestHeader().config
  if (info.provider !== provider || info.model !== model) return
  const { modelPolicies, summarizationProvider, maxTokens } = engine.config
  if (!session.id || !provider || !model || summarizationProvider !== '' || !Array.isArray(modelPolicies)) return
  const matches = (entry: { provider: string; model: string }) => entry.provider === provider && entry.model === model
  // Explicit policies live in the array; the guard's synthetic defaults are exposed only through find().
  if (modelPolicies.some(matches)) return
  const cached = budget(session.id, provider, model)
  if (cached === undefined || !Number.isSafeInteger(cached) || cached < MIN_SAVING) return
  const policy = modelPolicies.find(matches)
  const output = policy?.maxTokens ?? maxTokens
  if (!Number.isSafeInteger(output) || output <= 0) return
  const isV2Engine = typeof engine.config.minSummaryTokens === 'number'
  const threshold = dshPressureThreshold(
    info.contextWindow, requestMax ?? info.defaultMaxTokens,
    policy?.headroomTokens ?? engine.config.headroomTokens,
    policy?.thresholdRatio ?? engine.config.thresholdRatio,
    !isV2Engine,
  )
  if (threshold === undefined) return
  if (span.totalTokens < threshold) return
  const { nodes, first: head, last, selectedTokens: total } = span
  const surface = session.surface.nodes
  if (head !== (session.eventAt(surface[0]!).type === 'system/message' ? 1 : 0)) return
  if (isV2Engine) {
    const rawMinSummary = policy?.minSummaryTokens ?? engine.config.minSummaryTokens
    if (typeof rawMinSummary !== 'number' || !Number.isSafeInteger(rawMinSummary) || rawMinSummary <= 0) return
    let tailTokens = 0
    for (let i = last + 1; i < nodes.length; i++) {
      const tokens = nodes[i]!.tokens
      if (!Number.isSafeInteger(tokens) || tokens < 0) return
      tailTokens += tokens
    }
    // Exclude retained tail nodes while keeping fixed system-head and tool-schema overhead.
    const summaryInputTokens = Math.max((head > 0 ? nodes[0]!.tokens : 0) + total, span.totalTokens - tailTokens)
    if (fittedSummaryOutputCap(output, info.contextWindow, summaryInputTokens) < rawMinSummary) return
  }
  let generation = 0
  let previousIndex = last
  // A change of task can already be in the untouched recent tail. Never pin the old goal ahead of it.
  for (let i = head; i < nodes.length; i++) {
    const event = session.eventAt(nodes[i]!.seq)
    if (event.type !== 'user/message') continue
    if (i > head && startsNewTask(event.data)) return
    if (i < previousIndex) {
      const previous = checkpointData(event.data)
      if (previous && previous.roll > 0) {
        generation = previous.roll
        previousIndex = i
      }
    }
  }
  const share = PREFIX_SHARES[generation]
  if (share === undefined) return
  // The unmodified system, tools, quote block and recent tail still count after compaction. Reserve the summary separately.
  const quoteTokens = isV2Engine
    ? resolveEngineQuoteTokens(engine.config, { provider, model }, info.contextWindow)
    : 0
  const outside = span.totalTokens - total
  const limit = Math.min(
    MAX_PREFIX_TOKENS, Math.floor(threshold * share), cached - (head ? nodes[0]!.tokens : 0),
    Math.floor(total / 2), threshold - outside - output - quoteTokens - MIN_SAVING,
  )
  if (limit < MIN_SAVING) return

  // Keep DSH's end (and thus the entire recent tail). Never split parallel calls or cut at empty truncated replies.
  const prefix: PromptMessage[] = []
  let tokens = 0
  let keep = 0
  let retainedTokens = 0
  let next = head
  for (let i = head; i < previousIndex; i++) {
    const node = nodes[i]!
    tokens += node.tokens
    if (tokens > limit) break
    const event = session.eventAt(node.seq)
    if (!event) return
    if (event.type === 'assistant/message' && !isAssistantReply(session, event)) return
    const message = session.deriveEventMessage(event)
    if (message === null) return
    prefix.push(message)
    const nextSeq = nodes[i + 1]?.seq
    if (tokens >= MIN_SAVING
      && toolPairingBalancedAfter(session, node.seq)
      && (nextSeq === undefined || toolPairingBalancedBefore(session, nextSeq))) {
      keep = prefix.length
      retainedTokens = tokens
      next = i + 1
    }
  }
  if (keep === 0) return
  prefix.length = keep
  return { roll: generation + 1, sessionId: session.id, provider, model, start: surface[next]!, retainedTokens, prefix }
}

interface Pressure {
  sessionId: string
  generation: number
  attempted: boolean
  tokens?: number
  info?: PressureModel
  plan?: Plan
  summaryAttempts?: number
  retrySuppressed?: boolean
}

type RecordCompaction = (sessionId: string, id: string, input: number, summary: number, retained: number) => void

/** Measure every region, but only adjust the first normal pressure pass. */
export class RollingCompaction {
  private readonly scope = new AsyncLocalStorage<Pressure>()
  private readonly budget: Budget
  private readonly record: RecordCompaction | undefined

  constructor(budget: Budget, record?: RecordCompaction) {
    this.budget = budget
    this.record = record
  }

  pressure(
    agent: unknown, run: () => unknown,
    onBelow?: (info: PressureModel, generation: number) => void,
  ): unknown {
    if (!isObjectRecord(agent) || !isObjectRecord(agent.session)) return run()
    const session = agent.session as unknown as Session
    const generation = session.surface?.replaceGeneration
    if (typeof session.id !== 'string' || !session.id || !Number.isSafeInteger(generation)) return run()
    const state: Pressure = { sessionId: session.id, generation, attempted: false }
    const result = this.scope.run(state, run)
    if (!onBelow) return result
    return Promise.resolve(result).then(value => {
      if (value === null && state.info && !state.attempted && generation === session.surface.replaceGeneration) {
        onBelow(state.info, generation)
      }
      return value
    })
  }

  /** Observe the exact adapter result used by the host, without resolving again or caching across turns. */
  observeModelInfo(provider: unknown, model: unknown, result: unknown): unknown {
    const state = this.scope.getStore()
    if (!state || state.attempted || typeof provider !== 'string' || typeof model !== 'string') return result
    return Promise.resolve(result).then(info => {
      if (isObjectRecord(info) && isObjectRecord(info.context)) {
        const { contextWindow } = info.context
        const defaultMaxTokens = info.defaultMaxTokens ?? 0
        if (typeof contextWindow === 'number' && typeof defaultMaxTokens === 'number') {
          state.info = { provider, model, contextWindow, defaultMaxTokens }
        }
      }
      return info
    })
  }

  region(engine: unknown, args: unknown[], run: (args: unknown[]) => unknown): unknown {
    if (!isObjectRecord(args[2])) return run(args)
    const session = args[2].session as Session | undefined
    if (!session || typeof session.id !== 'string' || !session.id) return run(args)
    const state = this.scope.getStore()
    const firstPass = state && !state.attempted && session.id === state.sessionId
    if (firstPass) state.attempted = true
    let span: Span | undefined
    let plan: Plan | undefined
    try {
      span = measureSpan(engine, session, args[0], args[1])
      if (firstPass && span && state.info && session.surface.replaceGeneration === state.generation) {
        plan = planRegion(engine, session, span, this.budget, state.info)
      }
    } catch {
      // Missing host features must not prevent the original compaction or trigger a retry.
    }
    if (!span) return run(args)
    const retained = plan?.retainedTokens ?? 0
    const tokens = span.selectedTokens - retained
    const next = plan ? [plan.start, ...args.slice(1)] : args
    const region: Pressure = { sessionId: session.id, generation: 0, attempted: true, tokens, ...(plan ? { plan } : {}) }
    const meter = span.meter
    return this.scope.run(region, async () => {
      try {
        const result = await run(next)
        if (this.record) {
          try {
            this.recordCommitted(session, meter, result, tokens, retained)
          } catch { /* Telemetry cannot invalidate a committed replacement. */ }
        }
        return result
      } finally {
        // Provider timers may outlive this request and inherit its async context.
        delete region.plan
        delete region.tokens
      }
    })
  }

  private recordCommitted(session: Session, meter: TokenMeter, result: unknown, input: number, retained: number): void {
    if (!isObjectRecord(result) || typeof result.compactionId !== 'string' || !result.compactionId
      || typeof result.summarySeq !== 'number' || !Number.isSafeInteger(result.summarySeq) || result.summarySeq < 0) return
    // Price the landed message including framing and local evidence, not the raw model output.
    const event = session.eventAt(result.summarySeq + 1)
    if (event.type !== 'user/message' || !isObjectRecord(event.data) || !isObjectRecord(event.data.source)
      || event.data.source.kind !== 'compact-checkpoint' || event.data.source.compactionId !== result.compactionId) return
    const summary = meter.estimateMessage(event.data)
    if (Number.isSafeInteger(summary) && summary > 0 && summary < input) {
      this.record?.(session.id, result.compactionId, input, summary, retained)
    }
  }

  regionTokensFor(sessionId: unknown): number | undefined {
    const region = this.scope.getStore()
    return region && region.sessionId === sessionId ? region.tokens : undefined
  }

  dispose(): void {
    this.scope.disable()
  }

  generation(): number {
    return this.scope.getStore()?.plan?.roll ?? 0
  }

  prefixFor(request: PromptStreamOptions): readonly PromptMessage[] | undefined {
    const region = this.scope.getStore()
    const plan = region?.plan
    if (!region || !plan || request.purpose !== 'compaction' || request.sessionId !== plan.sessionId
      || request.provider !== plan.provider || request.model !== plan.model) {
      return undefined
    }
    if (region.retrySuppressed || (region.summaryAttempts ?? 0) >= 1) return undefined
    if (hasShrinkRetryMarker(request.messages)) {
      region.retrySuppressed = true
      return undefined
    }
    region.summaryAttempts = (region.summaryAttempts ?? 0) + 1
    return plan.prefix
  }
}
