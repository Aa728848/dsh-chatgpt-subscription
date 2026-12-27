/**
 * 已登记模型画像的运行时优化总成：按精确画像挂载静态纪律、观测头、状态锚、推理守卫、
 * 无进展软提醒与缓存保护。架构事实只作元数据，不直接推导任何行为策略。
 */
import {
  installReasoningCollapseGuard,
  type GuardOptions,
  type GuardStreamOptions,
  type ReasoningCollapseContext,
} from '../reasoning-collapse-guard/index.ts'
import type { ScaffoldingMode } from '../../../shared/runtime-meter.ts'
import { readScopeRoute } from '../deepseek-v41-flash/match.ts'
import { installDeepSeekV41FlashProgressGovernor } from '../deepseek-v41-flash/progress-governor.ts'
import { installCheckRecovery } from './check-recovery.ts'
import {
  OPEN_MODEL_DISCIPLINE_ORDER,
  installOpenModelDiscipline,
  type OpenModelDisciplineOptions,
} from './discipline.ts'
import {
  OPEN_MODEL_GUARD_NOTICE_SOURCE_KIND,
  READ_ONLY_SPIN_HIGH_CONTEXT_TOKENS,
  installOpenModelObservationGuard,
  stripEscAnsiSequences,
  type OpenModelObservationGuardOptions,
} from './observation-guard.ts'
import {
  OPEN_MODEL_PROFILES,
  anchorTierOfCamp,
  bareOpenModelId,
  isDeepSeekV4NonV41Model,
  isGlm54OpenModel,
  isGlm5OpenModel,
  isKimiK31OpenModel,
  isKimiOpenModel,
  isLongSparseOpenModel,
  isMimoOpenModel,
  isMinimaxM4OpenModel,
  isMinimaxOpenModel,
  isOpenModelCacheWarmupProtected,
  isOpenModelPrefixCacheProtected,
  isOpenModelSessionPrefixCacheProtected,
  isQwenOpenModel,
  isStepOpenModel,
  matchOpenModelProfile,
  matchOpenModelFamily,
  matchOpenModelScope,
  matchOpenModelSession,
  resolveEffectiveOpenModelAnchorMode,
  type AttentionArchitectureCamp,
  type OpenModelAnchorTier,
  type OpenModelFamily,
  type OpenModelProfile,
  type OpenModelsStateAnchorSetting,
  type StateAnchorMode,
} from './profiles.ts'
import {
  OPEN_MODEL_ANCHOR_PREFIX,
  OPEN_MODEL_ANCHOR_SOURCE_KIND,
  OPEN_MODEL_CONSECUTIVE_ERROR_THRESHOLD,
  installOpenModelStateAnchor,
  renderOpenModelStateAnchorText,
  type OpenModelStateAnchorOptions,
} from './state-anchor.ts'

export {
  OPEN_MODEL_ANCHOR_PREFIX,
  OPEN_MODEL_ANCHOR_SOURCE_KIND,
  OPEN_MODEL_CONSECUTIVE_ERROR_THRESHOLD,
  OPEN_MODEL_DISCIPLINE_ORDER,
  OPEN_MODEL_GUARD_NOTICE_SOURCE_KIND,
  OPEN_MODEL_PROFILES,
  READ_ONLY_SPIN_HIGH_CONTEXT_TOKENS,
  anchorTierOfCamp,
  bareOpenModelId,
  installOpenModelDiscipline,
  installOpenModelObservationGuard,
  installOpenModelStateAnchor,
  isDeepSeekV4NonV41Model,
  isGlm54OpenModel,
  isGlm5OpenModel,
  isKimiK31OpenModel,
  isKimiOpenModel,
  isLongSparseOpenModel,
  isMimoOpenModel,
  isMinimaxM4OpenModel,
  isMinimaxOpenModel,
  isOpenModelCacheWarmupProtected,
  isOpenModelPrefixCacheProtected,
  isOpenModelSessionPrefixCacheProtected,
  isQwenOpenModel,
  isStepOpenModel,
  matchOpenModelProfile,
  matchOpenModelFamily,
  matchOpenModelScope,
  matchOpenModelSession,
  renderOpenModelStateAnchorText,
  resolveEffectiveOpenModelAnchorMode,
  stripEscAnsiSequences,
}
export type {
  AttentionArchitectureCamp,
  OpenModelAnchorTier,
  OpenModelDisciplineOptions,
  OpenModelFamily,
  OpenModelObservationGuardOptions,
  OpenModelProfile,
  OpenModelStateAnchorOptions,
  OpenModelsStateAnchorSetting,
  StateAnchorMode,
}

export interface OpenModelsOptimizationConfigFields {
  readonly openModelsOptimization?: boolean | { get(): boolean | undefined } | undefined
  readonly openModelsStateAnchor?: OpenModelsStateAnchorSetting | { get(): OpenModelsStateAnchorSetting | undefined } | undefined
}

export function resolveOpenModelsOptimizationEnabled(
  config?: OpenModelsOptimizationConfigFields,
): boolean {
  const field = config?.openModelsOptimization
  if (field !== null && typeof field === 'object') {
    try {
      return field.get() !== false
    } catch {
      return true
    }
  }
  return field !== false
}

export function resolveOpenModelsStateAnchorMode(
  config?: OpenModelsOptimizationConfigFields,
): OpenModelsStateAnchorSetting {
  const field = config?.openModelsStateAnchor
  let raw: unknown = field
  if (field !== null && typeof field === 'object') {
    try {
      raw = field.get()
    } catch {
      return 'auto'
    }
  }
  return raw === 'off' || raw === 'recovery' || raw === 'full' || raw === 'auto' ? raw : 'auto'
}

/** Advisory-only header used by profile-gated progress reminders (distinct from V4.1 Flash notices). */
export const OPEN_MODEL_PROGRESS_PREFIX = '[Model Progress Check'

export interface OpenModelsOptimizationOptions {
  readonly enabled?: () => boolean
  readonly runawayEnabled?: () => boolean
  readonly scaffoldingMode?: () => ScaffoldingMode
  readonly skipCollapseGuard?: boolean
  readonly skipProgressGovernor?: boolean
  readonly collapseGuardOptions?: Omit<GuardOptions, 'matchRequest'>
  readonly stateAnchorOptions?: Omit<OpenModelStateAnchorOptions, 'enabled'>
  readonly observationMinChars?: number
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
}

export interface OpenModelsOptimizationHandle {
  dispose(): void
}

function readAgentProviderFromContext(ctx: unknown, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || typeof ctx !== 'object' || ctx === null) return undefined
  const host = ctx as { get?(name: string): unknown; agents?: { get?(id: unknown): unknown } }
  try {
    const registry = typeof host.get === 'function' ? host.get('agents') : undefined
    if (registry !== null && typeof registry === 'object' && typeof (registry as { get?: unknown }).get === 'function') {
      const agent = (registry as { get(id: unknown): unknown }).get(sessionId)
      const provider = readScopeRoute(agent).provider
      if (provider !== undefined) return provider
    }
  } catch {
    // 忽略未注入或旧代宿主缺少的服务。
  }
  try {
    const agent = host.agents?.get?.(sessionId)
    return readScopeRoute(agent).provider
  } catch {
    return undefined
  }
}

/** 安装面向主力开源模型的运行时优化总成。 */
export function installOpenModelsOptimizations(
  ctx: unknown,
  options: OpenModelsOptimizationOptions = {},
): OpenModelsOptimizationHandle {
  const enabled = (): boolean => {
    if (options.enabled === undefined) return true
    try {
      return options.enabled() !== false
    } catch {
      return false
    }
  }

  const disposers: Array<() => void> = []

  disposers.push(installOpenModelDiscipline(ctx, {
    enabled, scaffoldingMode: options.scaffoldingMode,
    ...(options.stateAnchorOptions?.stateAnchorMode === undefined
      ? {}
      : { stateAnchorMode: options.stateAnchorOptions.stateAnchorMode }),
    ...(options.stateAnchorOptions?.stateAnchorEnabledOverride === undefined
      ? {}
      : { stateAnchorEnabledOverride: options.stateAnchorOptions.stateAnchorEnabledOverride }),
  }))
  const mountStateAnchor = options.stateAnchorOptions?.stateAnchorEnabledOverride !== false
    && (options.stateAnchorOptions?.stateAnchorMode !== 'off')
    && (
      options.stateAnchorOptions?.stateAnchorEnabledOverride === true
      || typeof options.stateAnchorOptions?.stateAnchorMode === 'function'
      || options.stateAnchorOptions?.stateAnchorMode === 'recovery'
      || options.stateAnchorOptions?.stateAnchorMode === 'full'
      || Object.values(OPEN_MODEL_PROFILES).some(profile => profile.stateAnchor)
    )
  if (mountStateAnchor) {
    disposers.push(installOpenModelStateAnchor(ctx, {
      ...options.stateAnchorOptions,
      ...(options.estimateContextTokens === undefined ? {} : { estimateContextTokens: options.estimateContextTokens }),
      enabled, scaffoldingMode: options.scaffoldingMode,
    }))
  }
  disposers.push(installOpenModelObservationGuard(ctx, {
    enabled, scaffoldingMode: options.scaffoldingMode,
    ...(options.runawayEnabled === undefined ? {} : { runawayEnabled: options.runawayEnabled }),
    ...(options.observationMinChars === undefined ? {} : { minChars: options.observationMinChars }),
    ...(options.estimateContextTokens === undefined ? {} : { estimateContextTokens: options.estimateContextTokens }),
  }))

  if (options.skipCollapseGuard !== true) {
    const disposeCollapse = installReasoningCollapseGuard(ctx as ReasoningCollapseContext, {
      ...options.collapseGuardOptions,
      matchRequest: (request: GuardStreamOptions): boolean => {
        if (!enabled()) return false
        const provider = request.provider ?? readAgentProviderFromContext(ctx, request.sessionId)
        return matchOpenModelProfile(request.model, provider)?.collapseGuard === true
      },
    })
    if (disposeCollapse !== undefined) disposers.push(disposeCollapse)
  }

  // Advisory-only: profiles opting into progressGovernor get ds1214's no-progress thresholds as
  // soft pre-step notices, but never the 32k stream cut that could truncate a productive Max chain.
  if (options.skipProgressGovernor !== true) {
    disposers.push(installCheckRecovery(ctx, {
      enabled, runawayEnabled: options.runawayEnabled, scaffoldingMode: options.scaffoldingMode,
    }))
    disposers.push(installDeepSeekV41FlashProgressGovernor(ctx, {
      enabled, scaffoldingMode: options.scaffoldingMode,
      matchModel: (model, provider) => matchOpenModelProfile(model, provider)?.progressGovernor === true,
      programOutputEvidence: (model, provider) => matchOpenModelProfile(model, provider)?.executionPolicy?.evidenceReads === true,
      enableStreamCut: false,
      noticePrefix: OPEN_MODEL_PROGRESS_PREFIX,
      noticeSummary: 'Model profile progress check',
      logLabel: 'Model profile',
    }))
  }

  let disposed = false
  return {
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
        }
      }
    },
  }
}
