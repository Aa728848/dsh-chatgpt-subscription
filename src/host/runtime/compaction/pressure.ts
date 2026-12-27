import { isRecord } from '../../common/json-utils.ts'
import { serviceOf } from '../guards/cache-guard-shared.ts'
import type { DshPressurePolicy } from '../compaction-gate.ts'

type Route = { readonly provider?: string | undefined; readonly model?: string | undefined }

/** Read the agent realm. Its modelPolicies.find also exposes the Kimi/MiniMax defaults. */
export function readPressurePolicy(agent: unknown, route: Route): DshPressurePolicy | undefined {
  try {
    const service = serviceOf(isRecord(agent) ? agent.ctx : undefined, 'compaction')
    const engine = isRecord(service) && isRecord(service.engine) ? service.engine : service
    const config = isRecord(engine) && isRecord(engine.config) ? engine.config : undefined
    return config ? pressurePolicyOf(config, route) : undefined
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
