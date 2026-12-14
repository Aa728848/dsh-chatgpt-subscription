import { AsyncLocalStorage } from 'node:async_hooks'
import { OBSERVED_WARM_HIT_RATIO, type SessionCacheLiveness } from '../../common/cache-liveness.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import type { PromptMessage, PromptStreamOptions } from '../../infra/hub/compaction-prompt.ts'
import type { CacheWarmupUsage } from '../cache-warmup/contracts.ts'
import { cacheWarmupHitRatio } from '../cache-warmup/usage.ts'
import { dshPressureThreshold } from '../compaction-gate.ts'
import { checkpointData } from '../compaction/task-evidence.ts'
import { isObjectRecord, serviceOf } from './cache-guard-shared.ts'

// Keep early history a minority of the effective pressure budget, not of the advertised window.
const PREFIX_SHARES = [0.25, 0.20, 0.15, 0.10] as const
const MIN_SAVING = 8192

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
  measure(session: Session): { totalTokens: number; nodes: readonly { seq: number; tokens: number }[] }
}

interface PressureModel {
  provider: string
  model: string
  contextWindow: number
  defaultMaxTokens: number
}

function planRegion(
  engine: unknown, session: Session, start: unknown, end: unknown, budget: Budget, info: PressureModel,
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
  const threshold = dshPressureThreshold(
    info.contextWindow, requestMax ?? info.defaultMaxTokens,
    policy?.headroomTokens ?? engine.config.headroomTokens,
    policy?.thresholdRatio ?? engine.config.thresholdRatio,
  )
  if (threshold === undefined) return
  const measurement = serviceOf<TokenMeter>(engine.ctx, 'tokenMeter')?.measure(session)
  if (!measurement || !Number.isSafeInteger(measurement.totalTokens) || measurement.totalTokens < threshold) return
  const { nodes } = measurement
  const surface = session.surface.nodes
  if (!nodes || !nodes.length || nodes.length !== surface.length) return
  const head = session.eventAt(surface[0]!).type === 'system/message' ? 1 : 0
  if (surface[head] !== start) return
  const last = nodes.findIndex(node => node.seq === end)
  let total = 0
  let generation = 0
  let previousIndex = last
  for (let i = 0; i <= last; i++) {
    const node = nodes[i]!
    if (node.seq !== surface[i] || !Number.isSafeInteger(node.tokens) || node.tokens < 0) return
    if (i >= head) total += node.tokens
    if (i >= head && previousIndex === last) {
      const event = session.eventAt(node.seq)
      if (event.type === 'user/message') {
        const previous = checkpointData(event.data)
        if (previous && previous.roll > 0) {
          generation = previous.roll
          previousIndex = i
        }
      }
    }
  }
  const share = PREFIX_SHARES[generation]
  if (!Number.isSafeInteger(total) || share === undefined) return
  // The unmodified system, tools and recent tail still count after compaction. Reserve the summary separately.
  const outside = Math.max(0, measurement.totalTokens - total)
  const limit = Math.min(
    Math.floor(threshold * share), cached - (head ? nodes[0]!.tokens : 0),
    Math.floor(total / 2), threshold - outside - output - MIN_SAVING,
  )
  if (limit < MIN_SAVING) return

  // Keep DSH's end (and thus the entire recent tail). Never split parallel calls and their results.
  const prefix: PromptMessage[] = []
  let tokens = 0
  let pending = 0
  let keep = 0
  let next = head
  for (let i = head; i < previousIndex; i++) {
    const node = nodes[i]!
    tokens += node.tokens
    if (tokens > limit) break
    const event = session.eventAt(node.seq)
    const message = session.deriveEventMessage(event)
    if (message === null) return
    if (event.type === 'assistant/message') {
      for (const block of message.content ?? []) if (block.type === 'tool-call') pending++
    } else if (event.type === 'tool/result') {
      pending--
      if (pending < 0) return
    }
    prefix.push(message)
    if (pending === 0 && tokens >= MIN_SAVING) {
      keep = prefix.length
      next = i + 1
    }
  }
  if (keep === 0) return
  prefix.length = keep
  return { roll: generation + 1, sessionId: session.id, provider, model, start: surface[next]!, prefix }
}

interface Pressure {
  sessionId: string
  generation: number
  attempted: boolean
  info?: PressureModel
  plan?: Plan
}

/** Scope to one normal pressure pass, never overflow, model switches or idle/manual maintenance. */
export class RollingCompaction {
  private readonly scope = new AsyncLocalStorage<Pressure>()
  private readonly budget: Budget

  constructor(budget: Budget) {
    this.budget = budget
  }

  pressure(agent: unknown, run: () => unknown): unknown {
    if (!isObjectRecord(agent) || !isObjectRecord(agent.session)) return run()
    const session = agent.session as unknown as Session
    const generation = session.surface?.replaceGeneration
    if (typeof session.id !== 'string' || !session.id || !Number.isSafeInteger(generation)) return run()
    return this.scope.run({ sessionId: session.id, generation, attempted: false }, run)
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
    const state = this.scope.getStore()
    if (!state || state.attempted || !isObjectRecord(args[2])) return run(args)
    const session = args[2].session as Session | undefined
    if (session?.id !== state.sessionId) return run(args)
    state.attempted = true
    let plan: Plan | undefined
    try {
      if (state.info && session.surface.replaceGeneration === state.generation) {
        plan = planRegion(engine, session, args[0], args[1], this.budget, state.info)
      }
    } catch {
      // Unknown meter/session shapes keep the original range. Never retry an already started transaction here.
    }
    if (!plan) return run(args)
    const next = [plan.start, ...args.slice(1)]
    const region: Pressure = { ...state, plan }
    return this.scope.run(region, async () => {
      try {
        return await run(next)
      } finally {
        // Provider timers may outlive this request and inherit its async context.
        delete region.plan
      }
    })
  }

  dispose(): void {
    this.scope.disable()
  }

  generation(): number {
    return this.scope.getStore()?.plan?.roll ?? 0
  }

  prefixFor(request: PromptStreamOptions): readonly PromptMessage[] | undefined {
    const plan = this.scope.getStore()?.plan
    if (plan && request.purpose === 'compaction' && request.sessionId === plan.sessionId
      && request.provider === plan.provider && request.model === plan.model) {
      return plan.prefix
    }
    return undefined
  }
}
