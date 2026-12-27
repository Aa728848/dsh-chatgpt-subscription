/** Compatibility seam for DSH's durable, replay-aware context occupancy. */
import { isRecord } from '../common/json-utils.ts'

export interface DshContextPressureSample {
  readonly contextTokens?: number
  readonly contextWindow?: number
}

function readNonNegativeTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined
}

/**
 * Prefer DSH's replay-aware `contextPressure` view over local heuristics. The
 * view's `projectedTokens` keeps a provider-reported prompt anchored while
 * applying the signed surface movement since that request, so compaction and
 * every other committed message change are reflected without double counting.
 */
export function readDshContextPressure(agent: unknown): DshContextPressureSample | undefined {
  if (!isRecord(agent) || !isRecord(agent['session']) || !isRecord(agent['ctx'])) return undefined
  const ctx = agent['ctx']
  const get = ctx['get']
  if (typeof get !== 'function') return undefined
  let projections: unknown
  try {
    projections = get.call(ctx, 'sessionProjections')
  } catch {
    return undefined
  }
  if (!isRecord(projections)) return undefined
  const readProjections = projections['getProjections']
  if (typeof readProjections !== 'function') return undefined
  let snapshot: unknown
  try {
    snapshot = readProjections.call(projections, agent['session'], ['contextPressure'])
  } catch {
    return undefined
  }
  if (!isRecord(snapshot) || !isRecord(snapshot['values'])) return undefined
  const pressure = snapshot['values']['contextPressure']
  if (!isRecord(pressure)) return undefined

  const projected = readNonNegativeTokens(pressure['projectedTokens'])
  const reported = readNonNegativeTokens(pressure['pressureTokens'])
  const contextTokens = projected ?? reported
  const rawWindow = pressure['contextWindow']
  const contextWindow = typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
    ? Math.floor(rawWindow)
    : undefined
  if (contextTokens === undefined && contextWindow === undefined) return undefined
  return {
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  }
}
