import type { ReasoningSeedTarget } from '../../../shared/reasoning-seed-models.ts'
import type { RuntimeMeterMode, ScaffoldingMode } from '../../../shared/runtime-meter.ts'

/** Connects this plugin's Config fields to the shared settings form; names must match `src/index.ts` exactly. The profile entry id varies by install shape, so the mirror's `describe()` finds the entry whose value carries `progressUpdates`. */

export interface ConfigFormSnapshot<T> {
  status: 'loading' | 'ready' | 'unavailable'
  value: T | undefined
  base: unknown
  user: unknown
  revision: number | undefined
  writable: boolean
}

interface ConfigForm<T> {
  getSnapshot(): ConfigFormSnapshot<T>
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
}

/** Names must match `src/index.ts` exactly. */
export interface ProgressUpdatesSettingsValues {
  progressUpdates?: boolean
  progressUpdatesNudgeThreshold?: number
  /** The three literals are repeated here because the browser bundle must not import host types. */
  progressUpdatesLanguage?: 'auto' | 'zh' | 'en' | 'ru'
  cacheWarmup?: boolean
  /** Missing key reads as on, matching the host default. */
  cacheWarmupAllProviders?: boolean
  cacheWarmupRetrieval?: boolean
  cacheWaitWarmup?: boolean
  idleCacheWarmup?: boolean
  idleCacheWarmupMaxCount?: number
  idleCacheWarmupMaxMinutes?: number
  idleCacheWarmupMinTokens?: number
  /** 0 means no limit (missing key = 0). */
  compactAfterTasksThreshold?: number
  /** Soft watermark ratio of context window (default 0.6; 0 disables ratio watermark). */
  compactSoftRatio?: number
  /** Missing or unknown key reads as cooperative, matching the host default; the three literals are repeated because the browser bundle must not import host types. */
  compactDecisionMode?: 'conservative' | 'cooperative' | 'aggressive'
  /** Missing key reads as on, matching the host default. */
  compactBeforeCacheExpiry?: boolean
  /** Missing key reads as off, matching the host default. */
  deferredBatchPruning?: boolean
  /** Missing key reads as on, matching the host default. */
  compactionRouteSkipWarmCache?: boolean
  /** Missing key reads as on, matching the host default; off still compacts normally. */
  rollingCompaction?: boolean
  /** Missing key reads as on, matching the host; rotation then prefers warm-cache accounts above 20% quota. */
  cacheAffinity?: boolean
  /** Opt out explicitly; older profiles omit this field. */
  kimiSpeedAffinity?: boolean
  /** Missing key reads as on, matching the host default. */
  deepseekV41FlashOptimization?: boolean
  /** Missing key reads as on, matching the host default. */
  openModelsOptimization?: boolean
  /** The four literals are repeated here because the browser bundle must not import host types. */
  openModelsStateAnchor?: 'auto' | 'recovery' | 'full' | 'off'
  planModePipeline?: boolean
  dispatchExecutionGuard?: boolean
  /** Non-Kimi lines only warn; Kimi's existing hard-stop configuration stays unchanged. */
  toolRunawayGuard?: boolean
  completionObservation?: boolean
  completionCheck?: boolean
  completionQuestionCheck?: boolean
  completionBlockerMarkers?: boolean
  /** 提示词注入总开关，默认关闭。 */
  promptInjectionEnabled?: boolean
  /** 用户自定义提示词；留空时不注入，主插件不提供默认正文。 */
  promptInjectionText?: string
  /** 按预设 ID 排除（逗号分隔；设置页以实时预设列表勾选保存）。 */
  promptInjectionExcludePresets?: string
  /** 按会话 ID 排除（逗号分隔）。 */
  promptInjectionExcludeSessions?: string
  /** Missing key falls back to the two legacy booleans below. */
  reasoningSeedTargets?: readonly ReasoningSeedTarget[]
  /** @deprecated Use `reasoningSeedTargets`; only echoed when the new field is absent. */
  deepseekV41FlashReasoningSeed?: boolean
  /** @deprecated Use `reasoningSeedTargets`; only echoed when the new field is absent. */
  minimaxM4ReasoningSeed?: boolean
  /** Registration-time switch for the five media tools; reload or restart applies a change. */
  mediaTools?: boolean
  /** Missing key reads as on; disabling the built-in advisor applies after reload. */
  advisorFeatureEnabled?: boolean
  /** Missing key reads as on; hides composer controls and advisor island activity without unregistering the tool. */
  advisorUiEnabled?: boolean
  advisorEnabled?: boolean
  advisorSessionTokenBudget?: number
  advisorMaxTokens?: number
  advisorContextTokenBudget?: number
  advisorTimeoutMs?: number
  advisorMaxRetries?: number
  /** Missing key reads as on, matching the host default. */
  teamPolicyCacheGuard?: boolean
  /** Missing key reads as adaptive, matching the host default. */
  scaffoldingMode?: ScaffoldingMode
  /** Missing key reads as auto, matching the host default. */
  runtimeMeter?: RuntimeMeterMode
  /** Missing key reads as on, matching the host default. */
  pollingLoopGuard?: boolean
}

/** The three output-language values, repeated locally for typing. */
export type ProgressUpdatesLanguage = NonNullable<ProgressUpdatesSettingsValues['progressUpdatesLanguage']>

/** The three compaction decision modes, repeated locally for typing. */
export type CompactDecisionModeOption = NonNullable<ProgressUpdatesSettingsValues['compactDecisionMode']>

/** The four open-model state-anchor values, repeated locally for typing. */
export type OpenModelsStateAnchorOption = NonNullable<ProgressUpdatesSettingsValues['openModelsStateAnchor']>

export type ProgressUpdatesField =
  | 'progressUpdates'
  | 'progressUpdatesNudgeThreshold'
  | 'progressUpdatesLanguage'
  | 'cacheWarmup'
  | 'cacheWarmupAllProviders'
  | 'cacheWarmupRetrieval'
  | 'cacheWaitWarmup'
  | 'idleCacheWarmup'
  | 'idleCacheWarmupMaxCount'
  | 'idleCacheWarmupMaxMinutes'
  | 'idleCacheWarmupMinTokens'
  | 'compactAfterTasksThreshold'
  | 'compactSoftRatio'
  | 'compactDecisionMode'
  | 'compactBeforeCacheExpiry'
  | 'deferredBatchPruning'
  | 'compactionRouteSkipWarmCache'
  | 'rollingCompaction'
  | 'cacheAffinity'
  | 'kimiSpeedAffinity'
  | 'deepseekV41FlashOptimization'
  | 'openModelsOptimization'
  | 'openModelsStateAnchor'
  | 'planModePipeline'
  | 'dispatchExecutionGuard'
  | 'toolRunawayGuard'
  | 'completionObservation'
  | 'completionCheck'
  | 'completionQuestionCheck'
  | 'completionBlockerMarkers'
  | 'promptInjectionEnabled'
  | 'promptInjectionText'
  | 'promptInjectionExcludePresets'
  | 'promptInjectionExcludeSessions'
  | 'reasoningSeedTargets'
  | 'mediaTools'
  | 'advisorFeatureEnabled'
  | 'advisorUiEnabled'
  | 'teamPolicyCacheGuard'
  | 'scaffoldingMode'
  | 'runtimeMeter'
  | 'pollingLoopGuard'
  | 'advisorEnabled'
  | 'advisorSessionTokenBudget'
  | 'advisorMaxTokens'
  | 'advisorContextTokenBudget'
  | 'advisorTimeoutMs'
  | 'advisorMaxRetries'

/** Candidate entry ids, most likely first; the mirror's key match replaces this order once it answers. The fields live on the core plugin row, where existing profiles already write them. */
export const PROGRESS_SETTINGS_ENTRY_IDS: readonly string[] = [
  'dsh-chatgpt-subscription',
  'web-ui-chatgpt-subscription',
  'chatgpt-subscription',
]

export interface ProgressSettingsForm {
  getSnapshot(): ConfigFormSnapshot<ProgressUpdatesSettingsValues>
  subscribe(listener: () => void): () => void
  set(field: ProgressUpdatesField, value: boolean | number | string | readonly string[] | readonly ReasoningSeedTarget[]): Promise<boolean>
  dispose(): void
}

const PENDING: ConfigFormSnapshot<ProgressUpdatesSettingsValues> = Object.freeze({
  status: 'loading',
  value: undefined,
  base: undefined,
  user: undefined,
  revision: undefined,
  writable: false,
}) as ConfigFormSnapshot<ProgressUpdatesSettingsValues>

interface DescribeFace {
  getSnapshot(): {
    view?: {
      namespaces: readonly { ns: string; value?: unknown }[]
    } | undefined
  }
  subscribe(listener: () => void): () => void
}

interface ConfigFormsFace {
  get<T>(entryId: string): ConfigForm<T>
  describe(): DescribeFace
}

function serviceOf(ctx: { get(name: string): unknown }, name: string): unknown {
  try {
    return ctx.get(name)
  } catch {
    // The context refused the lookup (service absent or unloaded): treat it as missing.
    return undefined
  }
}

function isConfigForms(value: unknown): value is ConfigFormsFace {
  if (typeof value !== 'object' || value === null) return false
  const face = value as { get?: unknown; describe?: unknown }
  return typeof face.get === 'function' && typeof face.describe === 'function'
}

/** Claim by key, not row id: aggregate installs add a family prefix, while `progressUpdates` is stable. */
function isProgressSection(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return 'progressUpdates' in (value as Record<string, unknown>)
}

/** No form service means undefined, so the caller renders read-only instead of a switch that cannot save. */
export function createProgressSettingsForm(ctx: { get(name: string): unknown }): ProgressSettingsForm | undefined {
  const forms = serviceOf(ctx, 'configForms')
  if (!isConfigForms(forms)) return undefined

  const listeners = new Set<() => void>()
  let boundId: string | undefined
  let bound: ConfigForm<ProgressUpdatesSettingsValues> | undefined
  let offBound: (() => void) | undefined
  let snapshot: ConfigFormSnapshot<ProgressUpdatesSettingsValues> = PENDING

  const publish = (): void => {
    if (bound !== undefined) snapshot = bound.getSnapshot()
    for (const listener of Array.from(listeners)) listener()
  }

  /** Undefined means the mirror has not answered, not that the deployment does not serve this plugin. */
  const servedEntries = (): readonly { ns: string; value?: unknown }[] | undefined => {
    try {
      return forms.describe().getSnapshot().view?.namespaces
    } catch {
      return undefined
    }
  }

  const resolve = (): string => {
    const served = servedEntries()
    if (served === undefined || served.length === 0) return PROGRESS_SETTINGS_ENTRY_IDS[0]!
    const claimed = served.find((entry) => isProgressSection(entry.value))
    if (claimed !== undefined) return claimed.ns
    const byName = PROGRESS_SETTINGS_ENTRY_IDS.find((id) => served.some((entry) => entry.ns === id))
    return byName ?? served[0]!.ns
  }

  const bind = (): void => {
    const target = resolve()
    if (target === boundId) return
    offBound?.()
    offBound = undefined
    bound = undefined
    let form: ConfigForm<ProgressUpdatesSettingsValues>
    try {
      form = forms.get<ProgressUpdatesSettingsValues>(target)
    } catch {
      // The service rejected this address: stay unbound and retry when the mirror answers, rather than pinning a wrong id.
      boundId = undefined
      return
    }
    boundId = target
    bound = form
    offBound = form.subscribe(() => { publish() })
    publish()
  }

  let offDescribe: (() => void) | undefined
  try {
    offDescribe = forms.describe().subscribe(() => { bind() })
  } catch {
  }
  bind()

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    // Without a binding answer "not accepted"; never pretend a write succeeded.
    set: (field, value) => bound?.set(field, value) ?? Promise.resolve(false),
    dispose: () => {
      offDescribe?.()
      offDescribe = undefined
      offBound?.()
      offBound = undefined
      bound = undefined
      boundId = undefined
      listeners.clear()
    },
  }
}
