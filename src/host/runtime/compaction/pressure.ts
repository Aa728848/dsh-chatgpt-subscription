import { isRecord } from '../../common/json-utils.ts'
import { readServiceName, readServicesRegistry, serviceOf, type ServiceImplLike } from '../guards/cache-guard-shared.ts'
import type { DshPressurePolicy } from '../compaction-gate.ts'

type Route = { readonly provider?: string | undefined; readonly model?: string | undefined }

function configOfCompactionService(service: unknown): Record<string, unknown> | undefined {
  const engine = isRecord(service) && isRecord(service.engine) ? service.engine : service
  return isRecord(engine) && isRecord(engine.config) ? engine.config : undefined
}

function parentFiberOf(fiber: unknown): Record<string, unknown> | undefined {
  if (!isRecord(fiber)) return undefined
  const parent = fiber['parent']
  if (!isRecord(parent)) return undefined
  // Cordis stores the parent Context on `fiber.parent`; walk `parent.fiber` to avoid Context proxy traps.
  const next = 'fiber' in parent && isRecord(parent['fiber']) ? parent['fiber'] : parent
  return next === fiber ? undefined : next
}

/**
 * Read the agent realm's compaction policy, penetrating `isolate: { compaction: true }`
 * preset groups while respecting Fiber-tree scope locality so sibling presets never leak policies.
 */
export function readPressurePolicy(agent: unknown, route: Route): DshPressurePolicy | undefined {
  try {
    const ctx = isRecord(agent) ? agent.ctx : undefined
    const directConfig = configOfCompactionService(serviceOf(ctx, 'compaction'))
    if (directConfig !== undefined) return pressurePolicyOf(directConfig, route)
    if (!isRecord(ctx)) return undefined
    const registry = readServicesRegistry(ctx)
    const store = registry !== undefined && isRecord(registry['store'])
      ? (registry['store'] as Record<symbol, unknown>)
      : undefined
    if (store === undefined) return undefined

    const agentFiber = isRecord(ctx['fiber']) ? ctx['fiber'] : undefined
    const agentChain: Record<string, unknown>[] = []
    if (agentFiber !== undefined) {
      let cur: Record<string, unknown> | undefined = agentFiber
      for (let i = 0; cur !== undefined && i < 32; i += 1) {
        agentChain.push(cur)
        cur = parentFiberOf(cur)
      }
    }
    const agentDepthMap = new Map<Record<string, unknown>, number>()
    for (let i = 0; i < agentChain.length; i += 1) {
      agentDepthMap.set(agentChain[i]!, agentChain.length - 1 - i)
    }

    const scopeScore = (candFiber: unknown): { tier: number; depth: number } => {
      if (agentFiber === undefined) return { tier: 1, depth: 0 }
      if (!isRecord(candFiber)) return { tier: -1, depth: 0 }
      let cur: Record<string, unknown> | undefined = candFiber
      for (let i = 0; cur !== undefined && i < 32; i += 1) {
        if (cur === agentFiber) return { tier: 3, depth: agentChain.length - 1 }
        const sharedDepth = agentDepthMap.get(cur)
        if (sharedDepth !== undefined) {
          if (sharedDepth > 0) return { tier: 2, depth: sharedDepth }
          // Sharing only the root fiber means a sibling preset; reject cross-preset leakage.
          return { tier: agentChain.length > 1 ? -1 : 2, depth: 0 }
        }
        cur = parentFiberOf(cur)
      }
      return { tier: -1, depth: 0 }
    }

    const matchesRoute = (cfg: Record<string, unknown>): boolean => Boolean(
      route.provider
      && route.model
      && Array.isArray(cfg.modelPolicies)
      && cfg.modelPolicies.some(row => isRecord(row) && row.provider === route.provider && row.model === route.model),
    )

    let bestConfig: Record<string, unknown> | undefined
    let bestRank = -1
    for (const sym of Object.getOwnPropertySymbols(store)) {
      const entry = store[sym]
      if (!isRecord(entry)) continue
      const name = readServiceName(entry as ServiceImplLike)
      if (name !== undefined && name !== 'compaction') continue
      const entryCtx = isRecord(entry['ctx']) ? entry['ctx'] : undefined
      const entryFiber = entryCtx !== undefined && isRecord(entryCtx['fiber']) ? entryCtx['fiber'] : undefined
      if (entryFiber !== undefined && (entryFiber['isReady'] === false || entryFiber['_disposed'] === true)) continue
      const cfg = configOfCompactionService(entry['value'] ?? entry['impl'])
      if (cfg === undefined) continue
      if (name === undefined && !Array.isArray(cfg.modelPolicies) && typeof cfg.thresholdRatio !== 'number') continue
      const { tier, depth } = scopeScore(entryFiber)
      if (tier < 0) continue
      const rank = tier * 1024 + depth * 4 + (matchesRoute(cfg) ? 1 : 0)
      if (rank > bestRank) {
        bestRank = rank
        bestConfig = cfg
      }
    }
    return bestConfig !== undefined ? pressurePolicyOf(bestConfig, route) : undefined
  } catch {
    // Older or disposing agents may no longer expose a readable engine.
    return undefined
  }
}

/** Legacy engines are identified by their missing resolved `minSummaryTokens` budget. */
export function compactionEngineDeductsOutputReservation(config: Record<string, unknown>): boolean {
  return typeof config['minSummaryTokens'] !== 'number'
}

export function pressurePolicyOf(config: Record<string, unknown>, route: Route): DshPressurePolicy {
  const policy: unknown = route.provider && route.model && Array.isArray(config.modelPolicies)
    ? config.modelPolicies.find(row => isRecord(row) && row.provider === route.provider && row.model === route.model)
    : undefined
  const local = isRecord(policy) ? policy : undefined
  const thresholdRatio = local?.thresholdRatio ?? config.thresholdRatio
  const headroomTokens = local?.headroomTokens ?? config.headroomTokens
  const retention = local?.retainRatio !== undefined || local?.retainTokens !== undefined ? local : config
  const deductsOutputReservation = compactionEngineDeductsOutputReservation(config)
  // Keep the generation explicit: callers must not fall back to guessing from
  // an absent optional field when the host's resolved policy is unavailable.
  const retainTail = typeof local?.retainTail === 'boolean'
    ? local.retainTail
    : typeof config.retainTail === 'boolean'
      ? config.retainTail
      : undefined
  const quoteRatio = readPositiveRatio(local?.quoteRatio ?? config.quoteRatio)
  const quoteTokens = readNonNegativeSafeInteger(local?.quoteTokens ?? config.quoteTokens)
  const minSummaryTokens = readPositiveNumber(local?.minSummaryTokens ?? config.minSummaryTokens)
  const maxSummaryOmissions = readNonNegativeSafeInteger(local?.maxSummaryOmissions ?? config.maxSummaryOmissions)
  return {
    ...(typeof thresholdRatio === 'number' ? { thresholdRatio } : {}),
    ...(typeof headroomTokens === 'number' ? { headroomTokens } : {}),
    ...(typeof retention.retainTokens === 'number' ? { retainTokens: retention.retainTokens } : {}),
    ...(typeof retention.retainRatio === 'number' ? { retainRatio: retention.retainRatio } : {}),
    ...(quoteRatio !== undefined ? { quoteRatio } : {}),
    ...(quoteTokens !== undefined ? { quoteTokens } : {}),
    ...(minSummaryTokens !== undefined ? { minSummaryTokens } : {}),
    ...(maxSummaryOmissions !== undefined ? { maxSummaryOmissions } : {}),
    deductsOutputReservation,
    ...(retainTail !== undefined ? { retainTail } : {}),
  }
}

/** A settled sample may predate a switch, even within the same gateway. */
export function matchingRouteSample<T extends Route>(sample: T | undefined, route: Route): T | undefined {
  if (route.provider && sample?.provider !== route.provider) return undefined
  if (route.model && sample?.model !== route.model) return undefined
  return sample
}

function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function readNonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readPositiveRatio(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1 ? value : undefined
}

export function defaultResolveContextWindow(agent: unknown): number | undefined {
  if (!isRecord(agent)) return undefined
  if (isRecord(agent['model']) && typeof agent['model']['current'] === 'function') {
    try {
      const current = (agent['model']['current'] as () => unknown)()
      if (isRecord(current)) {
        const direct = (isRecord(current.context) ? readPositiveNumber(current.context.contextWindow) : undefined)
          ?? readPositiveNumber(current['contextWindow'])
          ?? readPositiveNumber(current['maxContextTokens'])
          ?? readPositiveNumber(current['contextLength'])
        if (direct !== undefined) return direct
      }
    } catch {
      // Ignore unavailable runtime accessor on older hosts.
    }
  }
  if (isRecord(agent['session']) && typeof agent['session']['requestHeader'] === 'function') {
    try {
      const header = (agent['session']['requestHeader'] as () => unknown)()
      if (isRecord(header) && isRecord(header['config'])) {
        const cfg = header['config']
        const fromHeader = readPositiveNumber(cfg['contextWindow'])
          ?? readPositiveNumber(cfg['maxContextTokens'])
        if (fromHeader !== undefined) return fromHeader
      }
    } catch {
      // Ignore unreadable header before turn settlement.
    }
  }
  return undefined
}

export function defaultResolveReservedOutputTokens(agent: unknown): number | undefined {
  if (!isRecord(agent)) return undefined
  // Mirrors DSH `reservedCompletionTokens(header, info.defaultMaxTokens)`: explicit request maxTokens wins.
  if (isRecord(agent['session']) && typeof agent['session']['requestHeader'] === 'function') {
    try {
      const header = (agent['session']['requestHeader'] as () => unknown)()
      if (isRecord(header) && isRecord(header['config'])) {
        const fromHeader = readPositiveNumber(header['config']['maxTokens'])
        if (fromHeader !== undefined) return fromHeader
      }
    } catch {
      // Ignore unreadable header before turn settlement.
    }
  }
  if (isRecord(agent['model']) && typeof agent['model']['current'] === 'function') {
    try {
      const current = (agent['model']['current'] as () => unknown)()
      if (isRecord(current)) {
        const direct = readPositiveNumber(current['defaultMaxTokens'])
          ?? readPositiveNumber(current['maxTokens'])
        if (direct !== undefined) return direct
      }
    } catch {
      // Ignore unavailable runtime accessor on older hosts.
    }
  }
  return undefined
}

export function modelLimitsOf(info: unknown): { contextWindow?: number; reservedOutputTokens?: number } {
  if (!isRecord(info)) return {}
  const contextWindow = (isRecord(info.context) ? readPositiveNumber(info.context.contextWindow) : undefined)
    ?? readPositiveNumber(info.contextWindow)
  const reservedOutputTokens = readPositiveNumber(info.defaultMaxTokens)
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(reservedOutputTokens === undefined ? {} : { reservedOutputTokens }),
  }
}
