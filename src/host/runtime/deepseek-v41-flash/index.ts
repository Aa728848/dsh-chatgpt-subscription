/**
 * DeepSeek V4.1 Flash 专属优化的挂载总成：静态纪律、观测头、状态锚、进展治理与
 * 推理自适应。所有子能力都按模型精确识别门控，其它模型零字节改动。
 */
import type { ModelScaffoldingOptions } from '../scaffolding-policy.ts'
import {
  installReasoningCollapseGuard,
  type GuardOptions,
  type GuardStreamOptions,
  type ReasoningCollapseContext,
} from '../reasoning-collapse-guard/index.ts'
import {
  DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER,
  DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION,
  DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT,
  DEEPSEEK_FLASH_1214_DISCIPLINE,
  installDeepSeekV41FlashDiscipline,
} from './discipline.ts'
import {
  DEEPSEEK_OFFICIAL_PROVIDERS,
  isDeepSeekV41Flash,
  isDeepSeekV41FlashScope,
  isDeepSeekV41FlashSession,
  readScopeRoute,
  readSessionRoute,
  resolveDeepSeekFlashGeneration,
  type FlashGenerationResolver,
  type DetectedRoute,
} from './match.ts'
import {
  DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND,
  OBSERVATION_HEADER_PREFIX,
  OBSERVATION_TAG_MIN_CHARS,
  OBSERVATION_TAG_TOOLS,
  buildObservationHeader,
  installDeepSeekV41FlashObservationTagger,
  summarizeToolTarget,
} from './observation-tagger.ts'
import {
  DEEPSEEK_V41_FLASH_PROGRESS_PREFIX,
  PROGRESS_REASONING_CHAR_THRESHOLDS,
  PROGRESS_STEP_THRESHOLDS,
  PROGRESS_STREAM_CUT_CHARS,
  installDeepSeekV41FlashProgressGovernor,
  renderProgressNotice,
  type ProgressGovernorOptions,
} from './progress-governor.ts'
import {
  ANCHOR_CONSECUTIVE_ERROR_THRESHOLD,
  ANCHOR_CONTEXT_WATERMARKS,
  ANCHOR_MIN_PERIODIC_TOKENS,
  ANCHOR_REFERENCE_WINDOW,
  ANCHOR_STEP_INTERVAL,
  ANCHOR_TASK_STALE_STEP_THRESHOLD,
  ANCHOR_TIER_SPECS,
  DEEPSEEK_V41_FLASH_ANCHOR_PREFIX,
  DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
  EFFORT_DRIFT_WARN_MIN_TOKENS,
  compactGoalSummary,
  createStateAnchorSessionStore,
  defaultEstimateContextTokens,
  deriveAnchorSchedule,
  effectivePeriodicInterval,
  installDeepSeekV41FlashStateAnchor,
  renderStateAnchorText,
  summarizeTodos,
  type AnchorScheduleSpec,
  type AnchorTier,
  type DerivedAnchorSchedule,
  type StateAnchorMode,
  type StateAnchorOptions,
  type StateAnchorSessionStore,
} from './state-anchor.ts'

export {
  ANCHOR_CONSECUTIVE_ERROR_THRESHOLD,
  ANCHOR_CONTEXT_WATERMARKS,
  ANCHOR_MIN_PERIODIC_TOKENS,
  ANCHOR_REFERENCE_WINDOW,
  ANCHOR_STEP_INTERVAL,
  ANCHOR_TASK_STALE_STEP_THRESHOLD,
  ANCHOR_TIER_SPECS,
  DEEPSEEK_OFFICIAL_PROVIDERS,
  DEEPSEEK_V41_FLASH_ANCHOR_PREFIX,
  DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
  DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER,
  DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION,
  DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT,
  DEEPSEEK_FLASH_1214_DISCIPLINE,
  DEEPSEEK_V41_FLASH_PROGRESS_PREFIX,
  DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND,
  EFFORT_DRIFT_WARN_MIN_TOKENS,
  OBSERVATION_HEADER_PREFIX,
  OBSERVATION_TAG_MIN_CHARS,
  OBSERVATION_TAG_TOOLS,
  buildObservationHeader,
  compactGoalSummary,
  createStateAnchorSessionStore,
  defaultEstimateContextTokens,
  deriveAnchorSchedule,
  effectivePeriodicInterval,
  installDeepSeekV41FlashDiscipline,
  installDeepSeekV41FlashObservationTagger,
  installDeepSeekV41FlashProgressGovernor,
  installDeepSeekV41FlashStateAnchor,
  isDeepSeekV41Flash,
  isDeepSeekV41FlashScope,
  isDeepSeekV41FlashSession,
  readScopeRoute,
  readSessionRoute,
  resolveDeepSeekFlashGeneration,
  PROGRESS_REASONING_CHAR_THRESHOLDS,
  PROGRESS_STEP_THRESHOLDS,
  PROGRESS_STREAM_CUT_CHARS,
  renderProgressNotice,
  renderStateAnchorText,
  summarizeTodos,
  summarizeToolTarget,
}
export type {
  AnchorScheduleSpec,
  AnchorTier,
  DerivedAnchorSchedule,
  DetectedRoute,
  FlashGenerationResolver,
  ProgressGovernorOptions,
  StateAnchorMode,
  StateAnchorOptions,
  StateAnchorSessionStore,
}

export interface DeepSeekV41FlashConfigFields {
  readonly deepseekV41FlashOptimization?: boolean | { get(): boolean | undefined } | undefined
}

export function resolveDeepSeekV41FlashOptimizationEnabled(
  config?: DeepSeekV41FlashConfigFields,
): boolean {
  const field = config?.deepseekV41FlashOptimization
  if (field !== null && typeof field === 'object') {
    try {
      return field.get() !== false
    } catch {
      return true
    }
  }
  return field !== false
}

export interface DeepSeekV41FlashOptimizationOptions extends ModelScaffoldingOptions {
  readonly generationOf?: FlashGenerationResolver
  readonly enabled?: () => boolean
  readonly runawayEnabled?: () => boolean
  readonly skipCollapseGuard?: boolean
  readonly collapseGuardOptions?: Omit<GuardOptions, 'matchRequest'>
  readonly stateAnchorOptions?: Omit<StateAnchorOptions, 'enabled'>
  readonly observationMinChars?: number
  readonly progressGovernorOptions?: Omit<ProgressGovernorOptions, 'enabled'>
}

export interface DeepSeekV41FlashOptimizationHandle {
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

/** 安装 V4.1 Flash 专属优化；返回可幂等释放的句柄。 */
export function installDeepSeekV41FlashOptimizations(
  ctx: unknown,
  options: DeepSeekV41FlashOptimizationOptions = {},
): DeepSeekV41FlashOptimizationHandle {
  const enabled = (): boolean => {
    if (options.enabled === undefined) return true
    try {
      return options.enabled() !== false
    } catch {
      return false
    }
  }

  const disposers: Array<() => void> = []

  disposers.push(installDeepSeekV41FlashDiscipline(ctx, {
    enabled, scaffoldingMode: options.scaffoldingMode, generationOf: options.generationOf,
    stateAnchorMode: options.stateAnchorOptions?.mode,
  }))
  disposers.push(installDeepSeekV41FlashStateAnchor(ctx, {
    ...options.stateAnchorOptions,
    generationOf: options.generationOf,
    enabled, scaffoldingMode: options.scaffoldingMode,
  }))
  disposers.push(installDeepSeekV41FlashObservationTagger(ctx, {
    enabled,
    ...(options.runawayEnabled === undefined ? {} : { runawayEnabled: options.runawayEnabled }),
    ...(options.observationMinChars === undefined ? {} : { minChars: options.observationMinChars }),
  }))

  if (options.skipCollapseGuard !== true) {
    const disposeCollapse = installReasoningCollapseGuard(ctx as ReasoningCollapseContext, {
      ...options.collapseGuardOptions,
      matchRequest: (request: GuardStreamOptions): boolean => {
        if (!enabled()) return false
        const provider = request.provider ?? readAgentProviderFromContext(ctx, request.sessionId)
        return isDeepSeekV41Flash(request.model, provider)
      },
    })
    if (disposeCollapse !== undefined) disposers.push(disposeCollapse)
  }

  disposers.push(installDeepSeekV41FlashProgressGovernor(ctx, {
    ...options.progressGovernorOptions,
    enabled, scaffoldingMode: options.scaffoldingMode,
  }))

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
