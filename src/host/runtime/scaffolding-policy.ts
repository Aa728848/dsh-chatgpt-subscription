/**
 * Unified scaffolding tier policy: separates permanent physical/cache/safety guards
 * (Layer A, never disabled here) from cognitive crutches (Layer B, adaptive or removable
 * for frontier models and minimal sessions).
 */
import {
  DEFAULT_RUNTIME_METER_MODE,
  DEFAULT_SCAFFOLDING_MODE,
  normalizeModelStateAnchorSetting,
  type ModelStateAnchorSetting,
  type ModelCapabilityTier,
  type RuntimeMeterMode,
  type ScaffoldingMode,
} from '../../shared/runtime-meter.ts'
import { isDeepSeekV41Flash, readScopeRoute, type DetectedRoute } from './deepseek-v41-flash/match.ts'
import { matchOpenModelFamily } from './open-models/identity.ts'
import { activePreset } from './active-preset.ts'
import { resolveModelCapabilityTier } from '../common/model-capability-tier.ts'

export interface VolatileLike<T> {
  get(): T | undefined
}

export type RuntimeConfigField<T> = VolatileLike<T> | T | undefined

export type StateAnchorOption = ModelStateAnchorSetting | (() => ModelStateAnchorSetting)

/** Both anchor implementations and their prompt sections must see the same live setting. */
export function readStateAnchorSetting(option: StateAnchorOption | VolatileLike<ModelStateAnchorSetting> | undefined): ModelStateAnchorSetting {
  try {
    return normalizeModelStateAnchorSetting(typeof option === 'function' ? option() : readRuntimeConfigField(option))
  } catch {
    return 'auto'
  }
}

export interface ScaffoldingConfigFields {
  readonly scaffoldingMode?: RuntimeConfigField<ScaffoldingMode>
  readonly runtimeMeter?: RuntimeConfigField<RuntimeMeterMode>
  readonly pollingLoopGuard?: RuntimeConfigField<boolean>
  readonly cacheWarmupAllProviders?: RuntimeConfigField<boolean>
}

export function readRuntimeConfigField<T>(field: RuntimeConfigField<T>): T | undefined {
  if (field === undefined || field === null) return undefined
  if (typeof field === 'object' && typeof (field as VolatileLike<T>).get === 'function') {
    try {
      return (field as VolatileLike<T>).get()
    } catch {
      return undefined
    }
  }
  return field as T
}

export function resolveScaffoldingMode(config?: ScaffoldingConfigFields): ScaffoldingMode {
  const raw = readRuntimeConfigField(config?.scaffoldingMode)
  if (raw === 'adaptive' || raw === 'full' || raw === 'minimal') return raw
  return DEFAULT_SCAFFOLDING_MODE
}

export function resolveRuntimeMeterMode(config?: ScaffoldingConfigFields): RuntimeMeterMode {
  const raw = readRuntimeConfigField(config?.runtimeMeter)
  if (raw === 'auto' || raw === 'always' || raw === 'off') return raw
  return DEFAULT_RUNTIME_METER_MODE
}

export function resolvePollingLoopGuardEnabled(config?: ScaffoldingConfigFields): boolean {
  return readRuntimeConfigField(config?.pollingLoopGuard) !== false
}

export function resolveCacheWarmupAllProviders(config?: ScaffoldingConfigFields): boolean {
  return readRuntimeConfigField(config?.cacheWarmupAllProviders) !== false
}

export const DIRECT_PRESET_ID = 'direct'

/** Extract the active preset id from a session or agent scope when exposed by the harness. */
export function readScopePresetId(scope: unknown): string | undefined {
  return activePreset(scope)?.toLowerCase()
}

export interface ModelScaffoldingOptions {
  readonly scaffoldingMode?: (() => ScaffoldingMode) | undefined
}

/** Only gate model advice. Tool authorization, cache protection and protocol repair are independent. */
export function allowsModelGuidance(options: ModelScaffoldingOptions, scope: unknown, route: DetectedRoute): boolean {
  return resolveScaffoldingDecision({
    scope, mode: options.scaffoldingMode?.() ?? 'adaptive', meterMode: 'off',
    ...(route.provider ? { provider: route.provider } : {}),
    ...(route.model ? { model: route.model } : {}),
  }).allowModelCognitiveCrutches
}

export function isDirectPresetScope(scope: unknown): boolean {
  return readScopePresetId(scope) === DIRECT_PRESET_ID
}

export interface ScaffoldingPolicyInput {
  readonly mode: ScaffoldingMode
  readonly meterMode: RuntimeMeterMode
  readonly scope?: unknown
  readonly provider?: string
  readonly model?: string
  readonly presetId?: string
}

export interface ScaffoldingDecision {
  /** Layer A is always preserved regardless of scaffolding mode. */
  readonly keepHardGuards: true
  /** Model-specific static discipline sections and periodic state anchors. */
  readonly allowModelCognitiveCrutches: boolean
  /** Periodic progress_update nudge reminders. */
  readonly allowProgressNudge: boolean
  /** Turn-settlement proactive completion/question steering. */
  readonly allowTurnSettlementSteering: boolean
  /** Objective append-only trailing resource meter. */
  readonly allowRuntimeMeter: boolean
  /** Whether the resolved route matched an explicit model optimization profile. */
  readonly matchedModelProfile: boolean
  /** Whether the scope runs the minimalist direct preset. */
  readonly directPreset: boolean
  /** Explicitly classified capability tier, or undefined for unregistered models. */
  readonly capabilityTier?: ModelCapabilityTier
  /** Effective capability tier with conservative `standard` fallback. */
  readonly effectiveCapabilityTier: ModelCapabilityTier
}

/**
 * Pure policy decision for Layer B cognitive crutches vs. objective telemetry.
 * Route capability is never inferred from broad prefixes: only exact registered
 * model tiers, V4.1 Flash, and open-model profiles drive adaptive behaviour.
 */
export function resolveScaffoldingDecision(input: ScaffoldingPolicyInput): ScaffoldingDecision {
  const detected = input.scope !== undefined && (input.provider === undefined || input.model === undefined) ? readScopeRoute(input.scope) : {}
  const provider = input.provider ?? detected.provider
  const model = input.model ?? detected.model
  const presetId = (input.presetId ?? readScopePresetId(input.scope))?.toLowerCase()
  const directPreset = presetId === DIRECT_PRESET_ID
  const matchedModelProfile = isDeepSeekV41Flash(model, provider)
    || matchOpenModelFamily(model, provider) !== undefined
  const capabilityTier = resolveModelCapabilityTier(model, provider)
  const effectiveCapabilityTier: ModelCapabilityTier = capabilityTier ?? 'standard'
  const tierFields = {
    ...(capabilityTier === undefined ? {} : { capabilityTier }),
    effectiveCapabilityTier,
  }

  if (input.mode === 'minimal') {
    return {
      keepHardGuards: true,
      allowModelCognitiveCrutches: false,
      allowProgressNudge: false,
      allowTurnSettlementSteering: false,
      allowRuntimeMeter: input.meterMode !== 'off',
      matchedModelProfile,
      directPreset,
      ...tierFields,
    }
  }

  if (input.mode === 'full') {
    return {
      keepHardGuards: true,
      allowModelCognitiveCrutches: true,
      allowProgressNudge: true,
      allowTurnSettlementSteering: true,
      allowRuntimeMeter: input.meterMode !== 'off',
      matchedModelProfile,
      directPreset,
      ...tierFields,
    }
  }

  // Adaptive default: strip Layer B cognitive nudges on the minimalist direct
  // preset and on explicitly classified frontier models; standard/lightweight
  // and unregistered models keep steady guidance unless opted into minimal.
  const stripCognitiveLayer = directPreset || capabilityTier === 'frontier'
  return {
    keepHardGuards: true,
    allowModelCognitiveCrutches: !stripCognitiveLayer,
    allowProgressNudge: !stripCognitiveLayer,
    allowTurnSettlementSteering: !stripCognitiveLayer,
    allowRuntimeMeter: input.meterMode !== 'off',
    matchedModelProfile,
    directPreset,
    ...tierFields,
  }
}
