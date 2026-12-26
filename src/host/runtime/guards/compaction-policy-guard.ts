// 调整 compaction-basic 的预算、自动压缩区间与摘要指令；始终保留调用方的 this。
import { AsyncLocalStorage } from 'node:async_hooks'
import type { RollingCompaction } from './rolling-compaction.ts'
import type { StepCompaction } from '../compaction/step-compaction.ts'
import type { CompactionHandoff } from '../compaction/handoff.ts'
import { replaceCompactionInstruction, type PromptMessage } from '../../infra/hub/compaction-prompt.ts'
import { kimiCodeModelDef } from '../../providers/kimi-code/model-catalog.ts'
import { MINIMAX_CODE_MODELS } from '../../providers/minimax-code/model-catalog.ts'
import {
  GUARDED_AGENT_EVENTS,
  extractWaterfallNext,
  findAgentContext,
  isObjectRecord,
  patchUnboundMethod,
  resolveMethodTarget,
  runCleanups,
  scanServiceStore,
  serviceOf,
  subscribePrependedEvent,
  visitServiceFrom,
  type GuardListener,
} from './cache-guard-shared.ts'

export const COMPACTION_SERVICE_NAME = 'compaction'

export const KIMI_COMPACTION_PROVIDER = 'kimi-code'
export const MINIMAX_COMPACTION_PROVIDER = 'minimax-code'
export const CLAUDE_API_COMPACTION_PROVIDER = 'claude-api'
export const KIMI_LONG_CONTEXT_WINDOW_THRESHOLD = 524_288

export const KIMI_LONG_CONTEXT_RETAIN_TOKENS = 16384

const REMOTE_COMPACTION_PROVIDERS: ReadonlySet<string> = new Set([
  'codex-chatgpt',
  'relayone',
  'sub2api',
])

const MAX_CACHED_MODEL_WINDOWS = 256
const V2_MAX_PRESSURE_FAILURES = 3
const V2_MAX_SUMMARY_OMISSIONS = 3
const V2_MAX_OVERFLOW_RETRIES = 1
const SMALL_WINDOW_THRESHOLD_RATIO = 0.85
const SMALL_WINDOW_MAX_HEADROOM = 32_768
const SMALL_WINDOW_MIN_HEADROOM = 2048
const SMALL_WINDOW_MIN_SUMMARY = 1024
const REMOTE_COMPACTION_THRESHOLD_RATIO = 0.95

export const KIMI_COMPACTION_POLICY_DEFAULTS = Object.freeze({
  thresholdRatio: 0.85,
  headroomTokens: 32768,
  retainTokens: 8192,
  maxTokens: 32768,
  compactionRetries: 1,
  maxOverflowRetries: 1,
})

export const MINIMAX_COMPACTION_POLICY_DEFAULTS = Object.freeze({
  thresholdRatio: 0.95,
  headroomTokens: 0,
})

/** Default headroom floor for MiniMax on DSH 0.4.0-alpha.2+ engines that enforce `minSummaryTokens`. */
export const MINIMAX_COMPACTION_V2_HEADROOM_TOKENS = 32_768

/** Mirror DSH `compaction-basic` `output-cap.ts` `fittedOutputCap`. */
function fittedOutputCap(maxTokens: number, contextWindow: number, inputTokens: number): number {
  const room = contextWindow - inputTokens
  return Math.min(maxTokens, Math.floor(room - Math.min(32_768, room / 4)))
}

/** Mirror DSH `compaction-basic` `output-cap.ts` `inputBudget` margin rule for minimum summary room. */
function minSummaryRoomTokens(minSummaryTokens: number): number {
  return minSummaryTokens <= 98_304
    ? Math.ceil((minSummaryTokens * 4) / 3)
    : minSummaryTokens + 32_768
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
}

function safeCallBool(fn: (() => boolean) | undefined): boolean {
  if (fn === undefined) return false
  try {
    return fn() === true
  } catch {
    return false
  }
}

interface EngineV2Defaults {
  readonly thresholdRatio: number
  readonly headroomTokens: number
  readonly maxTokens: number
  readonly minSummaryTokens: number
  readonly retainTail: boolean
  readonly retainTokens: number | undefined
  readonly retainRatio: number
}

function readEngineV2Defaults(
  config: Record<string, unknown>,
  minSummaryTokens: number,
): EngineV2Defaults {
  return {
    thresholdRatio: isRatio(config['thresholdRatio']) ? config['thresholdRatio'] : 0.9,
    headroomTokens: isNonNegativeSafeInt(config['headroomTokens']) ? config['headroomTokens'] : 32_768,
    maxTokens: isPositiveSafeInt(config['maxTokens']) ? config['maxTokens'] : 65_536,
    minSummaryTokens,
    retainTail: config['retainTail'] === true,
    retainTokens: isNonNegativeSafeInt(config['retainTokens']) ? config['retainTokens'] : undefined,
    retainRatio: isRatio(config['retainRatio']) ? config['retainRatio'] : 0.16,
  }
}

function policySpecValid(
  contextWindow: number,
  thresholdRatio: number,
  headroomTokens: number,
  maxTokens: number,
  minSummaryTokens: number,
  retainTail: boolean,
  retainTokens: number | undefined,
  retainRatio: number,
): boolean {
  const pressureBudget = contextWindow - headroomTokens
  if (pressureBudget <= 0) return false
  const threshold = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
  if (threshold <= 0) return false
  if (fittedOutputCap(maxTokens, contextWindow, threshold) < minSummaryTokens) return false
  if (retainTail) {
    const retain = retainTokens !== undefined ? retainTokens : Math.floor(contextWindow * retainRatio)
    if (retain >= threshold) return false
  }
  return true
}

function buildSmallWindowPatch(
  contextWindow: number,
  defaults: EngineV2Defaults,
  options: { readonly forceRetainTail?: boolean; readonly baseRetainTokens?: number } = {},
): Partial<PolicyLike> | undefined {
  if (!isPositiveSafeInt(contextWindow) || contextWindow < 2) return undefined
  const rawHeadroom = contextWindow > SMALL_WINDOW_MIN_HEADROOM
    ? Math.min(SMALL_WINDOW_MAX_HEADROOM, Math.max(SMALL_WINDOW_MIN_HEADROOM, Math.floor(contextWindow * 0.15)))
    : Math.floor(contextWindow * 0.5)
  const headroomTokens = Math.min(contextWindow - 1, Math.max(1, rawHeadroom))
  const thresholdRatio = SMALL_WINDOW_THRESHOLD_RATIO
  const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, contextWindow - headroomTokens))
  if (thresholdTokens <= 0) return undefined
  const maxTokens = Math.min(defaults.maxTokens, Math.max(SMALL_WINDOW_MIN_HEADROOM, headroomTokens))
  if (!isPositiveSafeInt(maxTokens)) return undefined
  const fittedCap = fittedOutputCap(maxTokens, contextWindow, thresholdTokens)
  if (fittedCap < 1) return undefined
  const targetMin = Math.min(defaults.minSummaryTokens, maxTokens, fittedCap)
  const minSummaryTokens = Math.min(maxTokens, fittedCap, Math.max(SMALL_WINDOW_MIN_SUMMARY, targetMin))
  if (!isPositiveSafeInt(minSummaryTokens)) return undefined

  const effectiveRetainTail = options.forceRetainTail ?? defaults.retainTail
  let retainTokensPatch: number | undefined
  if (effectiveRetainTail) {
    const fixedRetain = options.baseRetainTokens ?? defaults.retainTokens
    const estimatedRetain = fixedRetain !== undefined
      ? fixedRetain
      : Math.floor(contextWindow * defaults.retainRatio)
    if (estimatedRetain >= thresholdTokens) {
      retainTokensPatch = Math.max(0, thresholdTokens - 1)
    }
  }
  return {
    thresholdRatio,
    headroomTokens,
    maxTokens,
    minSummaryTokens,
    ...(options.forceRetainTail === undefined ? {} : { retainTail: options.forceRetainTail }),
    ...(retainTokensPatch === undefined ? {} : { retainTokens: retainTokensPatch }),
  }
}

export const KIMI_CODE_MODELS: readonly string[] = Object.freeze([
  'kimi-for-coding',
  'kimi-for-coding-highspeed',
  'k3',
  'k3-256k',
  'k3.1-pro',
  'k3.1-pro-highspeed',
  'k3.2-flash',
])

export interface CompactionPolicyGuardOptions {
  rolling?: RollingCompaction
  steps?: StepCompaction
  handoff?: CompactionHandoff
  provider?: string
  thresholdRatio?: number
  headroomTokens?: number
  retainTokens?: number
  longContextRetainTokens?: number
  contextWindowFor?: (model: string) => number | undefined
  maxTokens?: number
  /** 为 true 且目标为 claude-api 时，在新版引擎下合成 retainTail: true 策略。 */
  isClaudeApiServerCompactionEnabled?: () => boolean
  /** 为 true 时，为 Responses 远程压缩托管路由合成高阈值策略避免抢跑。 */
  isRemoteCompactionRoute?: (provider: string, model: string) => boolean
  /** 冷缓存下解析异构摘要目标；仅当目标模型窗口已观测时才注入。 */
  resolveColdSummarizationTarget?: (
    sessionId: string | undefined,
    provider: string,
    model: string,
  ) => { provider: string; model: string } | null
  /** 溢出恢复前执行的无损工具结果瘦身钩子，异常不会阻断原生恢复。 */
  overflowLosslessPrune?: (session: unknown) => Promise<void>
}

export interface CompactionPolicyGuard {
  dispose(): void
  patchEngine(engine: unknown): boolean
}

interface PolicyLike {
  provider: string
  model: string
  thresholdRatio?: number
  headroomTokens?: number
  retainTail?: boolean
  retainTokens?: number
  maxTokens?: number
  minSummaryTokens?: number
  maxSummaryOmissions?: number
  maxPressureFailures?: number
  compactionRetries?: number
  maxOverflowRetries?: number
  summarizationProvider?: string
  summarizationModel?: string
}

interface SummarizeScope {
  readonly sessionId: string | undefined
  readonly provider: string
  readonly model: string
  disableColdTarget: boolean
  coldTargetResolved: boolean
  resolvedTarget: { provider: string; model: string } | null
  injectedTarget: { provider: string; model: string } | null
}

export function installCompactionPolicyGuard(
  ctx: unknown,
  options: CompactionPolicyGuardOptions = {},
): CompactionPolicyGuard {
  const host = isObjectRecord(ctx) ? ctx : undefined
  const provider = options.provider ?? KIMI_COMPACTION_PROVIDER
  const baseRetainTokens = options.retainTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens
  // 调用方显式指定固定 `retainTokens` 且未给 `longContextRetainTokens` 时，尊重固定值不自动翻倍。
  const longContextRetainTokens = options.longContextRetainTokens
    ?? (options.retainTokens !== undefined ? options.retainTokens : KIMI_LONG_CONTEXT_RETAIN_TOKENS)
  const readContextWindow = (model: string): number | undefined => {
    if (options.contextWindowFor !== undefined) {
      try {
        const resolved = options.contextWindowFor(model)
        return typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0 ? resolved : undefined
      } catch {
        return undefined
      }
    }
    return kimiCodeModelDef(model)?.contextWindow
  }
  const retainTokensFor = (model: string): number => {
    const window = readContextWindow(model)
    return window !== undefined && window >= KIMI_LONG_CONTEXT_WINDOW_THRESHOLD
      ? longContextRetainTokens
      : baseRetainTokens
  }
  const defaults: PolicyLike = {
    provider,
    model: '',
    thresholdRatio: options.thresholdRatio ?? KIMI_COMPACTION_POLICY_DEFAULTS.thresholdRatio,
    headroomTokens: options.headroomTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.headroomTokens,
    retainTokens: baseRetainTokens,
    maxTokens: options.maxTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.maxTokens,
    compactionRetries: KIMI_COMPACTION_POLICY_DEFAULTS.compactionRetries,
    maxOverflowRetries: KIMI_COMPACTION_POLICY_DEFAULTS.maxOverflowRetries,
  }
  const observed = new Map<string, Set<string>>()
  const modelWindows = new Map<string, number>()
  const summarizeScope = new AsyncLocalStorage<SummarizeScope>()
  const patched = new WeakMap<object, () => void>()
  const patchedMethods = new WeakMap<object, Set<string>>()
  const restores: Array<() => void> = []
  const disposers: Array<() => void> = []
  let disposed = false

  const windowKey = (targetProvider: string, model: string): string => `${targetProvider}\u0000${model}`

  const rememberModelWindow = (targetProvider: string, model: string, window: number): void => {
    if (targetProvider.length === 0 || model.length === 0 || !isPositiveSafeInt(window)) return
    const key = windowKey(targetProvider, model)
    if (modelWindows.has(key)) modelWindows.delete(key)
    else if (modelWindows.size >= MAX_CACHED_MODEL_WINDOWS) {
      const oldest = modelWindows.keys().next().value
      if (oldest !== undefined) modelWindows.delete(oldest)
    }
    modelWindows.set(key, window)
  }

  const cachedModelWindow = (targetProvider: string, model: string): number | undefined =>
    modelWindows.get(windowKey(targetProvider, model))

  const policyFor = (
    model: string,
    targetProvider: string,
    retainTail = false,
    engineV2?: EngineV2Defaults,
  ): PolicyLike | undefined => {
    const engineMinSummaryTokens = engineV2?.minSummaryTokens
    const knownWindow = cachedModelWindow(targetProvider, model)
    const isRemoteRoute = REMOTE_COMPACTION_PROVIDERS.has(targetProvider) && (() => {
      try {
        return options.isRemoteCompactionRoute?.(targetProvider, model) === true
      } catch {
        return false
      }
    })()

    if (targetProvider === MINIMAX_COMPACTION_PROVIDER && provider !== MINIMAX_COMPACTION_PROVIDER) {
      if (engineV2 !== undefined && engineMinSummaryTokens !== undefined) {
        const headroomTokens = Math.max(MINIMAX_COMPACTION_V2_HEADROOM_TOKENS, minSummaryRoomTokens(engineMinSummaryTokens))
        if (knownWindow !== undefined && !policySpecValid(
          knownWindow,
          MINIMAX_COMPACTION_POLICY_DEFAULTS.thresholdRatio,
          headroomTokens,
          engineV2.maxTokens,
          engineMinSummaryTokens,
          engineV2.retainTail,
          engineV2.retainTokens,
          engineV2.retainRatio,
        )) {
          const patch = buildSmallWindowPatch(knownWindow, engineV2)
          if (patch !== undefined) return Object.freeze({ provider: targetProvider, model, ...patch })
        }
        return Object.freeze({
          provider: targetProvider,
          model,
          thresholdRatio: MINIMAX_COMPACTION_POLICY_DEFAULTS.thresholdRatio,
          headroomTokens,
        })
      }
      return Object.freeze({ provider: targetProvider, model, ...MINIMAX_COMPACTION_POLICY_DEFAULTS })
    }

    if (targetProvider === provider) {
      const effectiveMaxTokens = defaults.maxTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.maxTokens
      const effectiveHeadroom = defaults.headroomTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.headroomTokens
      const effectiveThresholdRatio = defaults.thresholdRatio ?? KIMI_COMPACTION_POLICY_DEFAULTS.thresholdRatio
      const effectiveRetainTokens = retainTokensFor(model)
      const fittedAtHeadroom = Math.min(effectiveMaxTokens, Math.floor(effectiveHeadroom - Math.min(32_768, effectiveHeadroom / 4)))
      const clampMinSummary = engineMinSummaryTokens !== undefined
        && engineMinSummaryTokens > fittedAtHeadroom
        && fittedAtHeadroom > 0
        ? Math.max(1, Math.min(16_384, effectiveMaxTokens, fittedAtHeadroom))
        : undefined
      const effectiveMinSummary = clampMinSummary ?? engineMinSummaryTokens
      const kimiBase: PolicyLike = engineV2 !== undefined
        ? {
          provider: targetProvider,
          model,
          thresholdRatio: effectiveThresholdRatio,
          headroomTokens: effectiveHeadroom,
          retainTokens: effectiveRetainTokens,
          maxTokens: effectiveMaxTokens,
          maxPressureFailures: V2_MAX_PRESSURE_FAILURES,
          maxSummaryOmissions: V2_MAX_SUMMARY_OMISSIONS,
          maxOverflowRetries: V2_MAX_OVERFLOW_RETRIES,
          ...(retainTail ? { retainTail: true } : {}),
          ...(clampMinSummary !== undefined ? { minSummaryTokens: clampMinSummary } : {}),
        }
        : {
          ...defaults,
          retainTokens: effectiveRetainTokens,
          ...(retainTail ? { retainTail: true } : {}),
          provider: targetProvider,
          model,
        }
      if (engineV2 !== undefined && effectiveMinSummary !== undefined && knownWindow !== undefined) {
        const valid = policySpecValid(
          knownWindow,
          effectiveThresholdRatio,
          effectiveHeadroom,
          effectiveMaxTokens,
          effectiveMinSummary,
          retainTail || engineV2.retainTail,
          effectiveRetainTokens,
          engineV2.retainRatio,
        )
        if (!valid) {
          const patch = buildSmallWindowPatch(knownWindow, engineV2, {
            ...(retainTail ? { forceRetainTail: true } : {}),
            baseRetainTokens: effectiveRetainTokens,
          })
          if (patch !== undefined) return Object.freeze({ ...kimiBase, ...patch })
        }
      }
      return Object.freeze(kimiBase)
    }

    if (targetProvider === CLAUDE_API_COMPACTION_PROVIDER && retainTail && safeCallBool(options.isClaudeApiServerCompactionEnabled)) {
      if (engineV2 !== undefined && knownWindow !== undefined && !policySpecValid(
        knownWindow,
        engineV2.thresholdRatio,
        engineV2.headroomTokens,
        engineV2.maxTokens,
        engineV2.minSummaryTokens,
        true,
        engineV2.retainTokens,
        engineV2.retainRatio,
      )) {
        const patch = buildSmallWindowPatch(knownWindow, engineV2, { forceRetainTail: true })
        if (patch !== undefined) return Object.freeze({ provider: targetProvider, model, ...patch, retainTail: true })
      }
      return Object.freeze({ provider: targetProvider, model, retainTail: true })
    }

    if (isRemoteRoute) {
      if (engineV2 !== undefined && engineMinSummaryTokens !== undefined) {
        if (knownWindow !== undefined) {
          const minRoom = minSummaryRoomTokens(engineMinSummaryTokens)
          const headroomTokens = Math.max(minRoom, Math.min(SMALL_WINDOW_MAX_HEADROOM, Math.floor(knownWindow * 0.05)))
          if (policySpecValid(
            knownWindow,
            REMOTE_COMPACTION_THRESHOLD_RATIO,
            headroomTokens,
            engineV2.maxTokens,
            engineMinSummaryTokens,
            engineV2.retainTail,
            engineV2.retainTokens,
            engineV2.retainRatio,
          )) {
            return Object.freeze({
              provider: targetProvider,
              model,
              thresholdRatio: REMOTE_COMPACTION_THRESHOLD_RATIO,
              headroomTokens,
            })
          }
          const patch = buildSmallWindowPatch(knownWindow, engineV2)
          if (patch !== undefined) return Object.freeze({ provider: targetProvider, model, ...patch })
        }
        return Object.freeze({
          provider: targetProvider,
          model,
          thresholdRatio: REMOTE_COMPACTION_THRESHOLD_RATIO,
          headroomTokens: Math.max(SMALL_WINDOW_MAX_HEADROOM, minSummaryRoomTokens(engineMinSummaryTokens)),
        })
      }
      return Object.freeze({
        provider: targetProvider,
        model,
        thresholdRatio: REMOTE_COMPACTION_THRESHOLD_RATIO,
      })
    }

    if (engineV2 !== undefined && knownWindow !== undefined && !policySpecValid(
      knownWindow,
      engineV2.thresholdRatio,
      engineV2.headroomTokens,
      engineV2.maxTokens,
      engineV2.minSummaryTokens,
      engineV2.retainTail,
      engineV2.retainTokens,
      engineV2.retainRatio,
    )) {
      const patch = buildSmallWindowPatch(knownWindow, engineV2)
      if (patch !== undefined) return Object.freeze({ provider: targetProvider, model, ...patch })
    }

    return undefined
  }

  const observe = (targetProvider: string, model: string): void => {
    if (targetProvider.length === 0 || model.length === 0) return
    let models = observed.get(targetProvider)
    if (models === undefined) {
      models = new Set<string>()
      observed.set(targetProvider, models)
    }
    models.add(model)
  }

  const readString = (value: unknown): string => (typeof value === 'string' ? value : '')

  const observePair = (record: unknown): void => {
    if (isObjectRecord(record)) observe(readString(record['provider']), readString(record['model']))
  }

  const candidates = (retainTail = false, engineV2?: EngineV2Defaults): PolicyLike[] => {
    const list: PolicyLike[] = []
    for (const targetProvider of [provider, MINIMAX_COMPACTION_PROVIDER]) {
      const models = observed.get(targetProvider)
      const seen = new Set<string>()
      const seeded = targetProvider === provider
        ? KIMI_CODE_MODELS
        : targetProvider === MINIMAX_COMPACTION_PROVIDER
          ? MINIMAX_CODE_MODELS.map((entry) => entry.id)
          : []
      for (const model of seeded) {
        seen.add(model)
        const policy = policyFor(model, targetProvider, retainTail, engineV2)
        if (policy !== undefined) list.push(policy)
      }
      if (models !== undefined) {
        for (const model of models) {
          if (seen.has(model)) continue
          seen.add(model)
          const policy = policyFor(model, targetProvider, retainTail, engineV2)
          if (policy !== undefined) list.push(policy)
        }
      }
    }
    return list
  }

  const observeFrom = (source: unknown): void => {
    if (!isObjectRecord(source)) return
    const session = source['session']
    if (isObjectRecord(session) && typeof session['requestHeader'] === 'function') {
      try {
        const header = (session['requestHeader'] as () => unknown).call(session)
        if (isObjectRecord(header)) observePair(header['config'])
      } catch {
        // Ignore unavailable requestHeader during transient session state.
      }
    }
    observePair(source['options'])
    observePair(source['config'])
    // DSH 0.2.3-alpha.3+：`agent/pre-step` 直接携带当步 `modelSelection`（切模型压缩先于请求发生）。
    observePair(source['modelSelection'])
    const modelField = source['model']
    if (isObjectRecord(modelField) && typeof modelField['current'] === 'function') {
      try {
        observePair((modelField['current'] as () => unknown).call(modelField))
      } catch {
        // Ignore model selection read failures.
      }
    }
    // `summarize(input, agent)` 优先使用折叠区尾部 assistant 消息的 `source: { provider, model }`。
    const messages = source['messages']
    if (Array.isArray(messages)) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i]
        if (!isObjectRecord(msg)) continue
        const role = msg['role']
        if (role !== undefined && role !== 'assistant') continue
        const msgSource = msg['source']
        if (!isObjectRecord(msgSource)) continue
        observe(readString(msgSource['provider']), readString(msgSource['model']))
        break
      }
    }
  }

  const probeFor = (
    model: string,
    targetProvider: string,
    retainTail = false,
    engineV2?: EngineV2Defaults,
  ): PolicyLike | undefined => {
    const base = policyFor(model, targetProvider, retainTail, engineV2)
    if (base === undefined) return undefined
    return new Proxy(base, {
      get(target, property, receiver): unknown {
        return Reflect.get(target, property, receiver)
      },
    })
  }

  const resolveColdTargetFor = (
    scope: SummarizeScope | undefined,
    targetProvider: string,
    model: string,
  ): { provider: string; model: string } | null => {
    if (
      scope === undefined
      || scope.disableColdTarget
      || options.resolveColdSummarizationTarget === undefined
      || targetProvider !== scope.provider
      || model !== scope.model
    ) {
      return null
    }
    if (!scope.coldTargetResolved) {
      scope.coldTargetResolved = true
      let resolved: { provider: string; model: string } | null = null
      try {
        const candidate = options.resolveColdSummarizationTarget(scope.sessionId, scope.provider, scope.model)
        if (
          isObjectRecord(candidate)
          && typeof candidate['provider'] === 'string' && candidate['provider'].trim().length > 0
          && typeof candidate['model'] === 'string' && candidate['model'].trim().length > 0
          && (candidate['provider'] !== scope.provider || candidate['model'] !== scope.model)
          && cachedModelWindow(candidate['provider'], candidate['model']) !== undefined
        ) {
          resolved = { provider: candidate['provider'], model: candidate['model'] }
        }
      } catch {
        resolved = null
      }
      scope.resolvedTarget = resolved
    }
    return scope.resolvedTarget
  }

  const withColdTarget = (base: PolicyLike, scope: SummarizeScope | undefined): PolicyLike => {
    const target = resolveColdTargetFor(scope, base.provider, base.model)
    if (target === null || scope === undefined) return base
    scope.injectedTarget = target
    return Object.freeze({
      ...base,
      summarizationProvider: target.provider,
      summarizationModel: target.model,
    })
  }

  const patchEngine = (engine: unknown): boolean => {
    if (disposed || !isObjectRecord(engine)) return false
    if (patched.has(engine)) return false
    const config = engine['config']
    if (!isObjectRecord(config)) return false
    const originalPolicies = config['modelPolicies']
    if (!Array.isArray(originalPolicies)) return false
    // Engines with a boolean retainTail default to quote retention unless a policy opts into tail retention.
    const retainTail = typeof config['retainTail'] === 'boolean'
    const rawMinSummary = config['minSummaryTokens']
    const engineMinSummaryTokens = isPositiveSafeInt(rawMinSummary) ? rawMinSummary : undefined
    const engineV2 = engineMinSummaryTokens === undefined
      ? undefined
      : readEngineV2Defaults(config, engineMinSummaryTokens)

    const policies = [...originalPolicies] as PolicyLike[]
    const find = function (this: unknown, predicate: unknown, thisArg: unknown): PolicyLike | undefined {
      const match = predicate as ((value: unknown, index: number, array: unknown[]) => unknown) | undefined
      if (typeof match !== 'function') {
        return Array.prototype.find.call(originalPolicies, predicate as never, thisArg) as PolicyLike | undefined
      }
      // 1. 用户显式策略永远优先。
      const explicit = Array.prototype.find.call(originalPolicies, predicate as never, thisArg) as PolicyLike | undefined
      if (explicit !== undefined) return explicit
      const scope = summarizeScope.getStore()
      // 2. 预置 + 动态观测到的 Kimi/MiniMax 策略。
      for (const candidate of candidates(retainTail, engineV2)) {
        if (match.call(thisArg, candidate, 0, policies)) return withColdTarget(candidate, scope)
      }
      // 3. 当前 summarize 作用域路由（支持冷缓存异构目标与多线路策略）。
      if (scope !== undefined && scope.provider.length > 0 && scope.model.length > 0) {
        const scopeBase = policyFor(scope.model, scope.provider, retainTail, engineV2)
        const coldTarget = resolveColdTargetFor(scope, scope.provider, scope.model)
        if (scopeBase !== undefined) {
          if (match.call(thisArg, scopeBase, 0, policies)) return withColdTarget(scopeBase, scope)
        } else if (coldTarget !== null) {
          const coldOnly = Object.freeze({
            provider: scope.provider,
            model: scope.model,
            summarizationProvider: coldTarget.provider,
            summarizationModel: coldTarget.model,
          })
          if (match.call(thisArg, coldOnly, 0, policies)) {
            scope.injectedTarget = coldTarget
            return coldOnly
          }
        }
      }
      // 4. 动态探测已观测路由与已缓存模型窗口（覆盖 claude-api、Responses 远程高阈值、小窗口合规）。
      const probedKeys = new Set<string>()
      const tryProbe = (targetProvider: string, model: string): PolicyLike | undefined => {
        const key = windowKey(targetProvider, model)
        if (probedKeys.has(key)) return undefined
        probedKeys.add(key)
        const probe = probeFor(model, targetProvider, retainTail, engineV2)
        if (probe === undefined) return undefined
        if (match.call(thisArg, probe, 0, policies)) {
          const resolved = policyFor(model, targetProvider, retainTail, engineV2)
          return resolved === undefined ? undefined : withColdTarget(resolved, scope)
        }
        return undefined
      }
      for (const [targetProvider, models] of observed) {
        for (const model of models) {
          const hit = tryProbe(targetProvider, model)
          if (hit !== undefined) return hit
        }
      }
      for (const key of modelWindows.keys()) {
        const sep = key.indexOf('\u0000')
        if (sep <= 0) continue
        const targetProvider = key.slice(0, sep)
        const model = key.slice(sep + 1)
        const hit = tryProbe(targetProvider, model)
        if (hit !== undefined) return hit
      }
      return undefined
    }

    Object.defineProperty(policies, 'find', { value: find, configurable: true, writable: true, enumerable: false })
    Object.freeze(policies)

    const patchedConfig = Object.freeze({ ...config, modelPolicies: policies })
    const configDescriptor = Object.getOwnPropertyDescriptor(engine, 'config')
    try {
      Object.defineProperty(engine, 'config', {
        value: patchedConfig,
        configurable: true,
        writable: true,
        enumerable: configDescriptor?.enumerable ?? true,
      })
    } catch {
      return false
    }

    const restoresForEngine: Array<() => void> = [
      () => {
        if (configDescriptor === undefined) delete engine['config']
        else Object.defineProperty(engine, 'config', configDescriptor)
      },
    ]

    const llmService = serviceOf(engine['ctx'], 'llm')
    if (llmService !== undefined) {
      const rolling = options.rolling
      const probe = patchUnboundMethod(
        llmService, 'resolveModelInfo', patchedMethods,
        original => function (this: unknown, ...args: unknown[]): unknown {
          const rawResult = original.apply(this, args)
          const p = typeof args[0] === 'string' ? args[0] : ''
          const m = typeof args[1] === 'string' ? args[1] : ''
          const recordInfo = (info: unknown): void => {
            if (!isObjectRecord(info)) return
            const rawWindow = isObjectRecord(info['context'])
              ? info['context']['contextWindow']
              : info['contextWindow']
            if (isPositiveSafeInt(rawWindow)) rememberModelWindow(p, m, rawWindow)
          }
          let result = rawResult
          if (p.length > 0 && m.length > 0) {
            if (isObjectRecord(rawResult) && typeof rawResult['then'] === 'function') {
              result = Promise.resolve(rawResult).then((info) => {
                recordInfo(info)
                return info
              })
            } else {
              recordInfo(rawResult)
            }
          }
          return rolling ? rolling.observeModelInfo(args[0], args[1], result) : result
        },
        { guardTopOnRestore: true },
      )
      if (probe.status === 'patched') restoresForEngine.push(probe.restore)
    }
    const steps = options.steps
    if (steps) {
      // Reuse the pressure measurement, including image prices and request-header accounting.
      const measure = patchUnboundMethod(
        serviceOf(engine['ctx'], 'tokenMeter'), 'measure', patchedMethods,
        original => function (this: unknown, ...args: unknown[]): unknown {
          const result = original.apply(this, args)
          steps.observePrice(args[0], args[1], result)
          return result
        },
        { guardTopOnRestore: true },
      )
      if (measure.status === 'patched') restoresForEngine.push(measure.restore)
    }

    // Engines exposing compactRange delegate compactRegion to it, so wrapping both would
    // run rolling.region and recordCommitted twice for one compaction.
    const regionMethod = resolveMethodTarget(engine, 'compactRange') !== undefined
      ? 'compactRange'
      : 'compactRegion'
    for (const name of ['compactIfNeeded', 'compactPressure', 'compactNow', regionMethod, 'compact', 'summarize'] as const) {
      if (name === regionMethod && !options.rolling) continue
      const result = patchUnboundMethod(
        engine,
        name,
        patchedMethods,
        (original) => function (this: unknown, ...args: unknown[]): unknown {
          if ((name === 'compactRange' || name === 'compactRegion') && options.rolling) {
            return options.rolling.region(this, args, next => original.apply(this ?? engine, next))
          }
          observeFrom(args[0])
          observeFrom(args[1])
          const proceedLocally = (): unknown => {
            if (name === 'compactIfNeeded' && args[1] === 'pressure' && options.rolling) {
              const steps = options.steps
              return options.rolling.pressure(args[0], () => original.apply(this ?? engine, args),
                steps ? (info, generation) => steps.observe(args[0], args[2], this ?? engine, info, generation) : undefined)
            }
            if (name === 'compactIfNeeded' && args[1] === 'context-overflow' && options.overflowLosslessPrune) {
              const agent = args[0]
              const signal = args[2]
              const session = isObjectRecord(agent) ? agent['session'] : undefined
              const isAborted = (): boolean => isObjectRecord(signal) && signal['aborted'] === true
              if (isAborted()) return Promise.resolve(null)
              if (session !== undefined) {
                return (async (): Promise<unknown> => {
                  try {
                    await options.overflowLosslessPrune!(session)
                  } catch {
                    // 旁路瘦身失败绝不阻断宿主原生溢出恢复。
                  }
                  if (isAborted()) return null
                  return original.apply(this ?? engine, args)
                })()
              }
            }
            let nextArgs = args
            if (name === 'summarize' && isObjectRecord(args[0]) && Array.isArray(args[0]['messages'])) {
              const messages = args[0]['messages']
              const agent = args[1]
              const signal = args[2]
              const session = isObjectRecord(agent) ? agent.session : undefined
              const regionTokens = isObjectRecord(session) ? rollingRegionTokens(options.rolling, session.id) : undefined
              const replaced = replaceCompactionInstruction(messages as readonly PromptMessage[], undefined, undefined, undefined, regionTokens)
              if (replaced !== messages) {
                nextArgs = [{ ...args[0], messages: replaced }, ...args.slice(1)]
              }
              const runOriginal = (): unknown => original.apply(this ?? engine, nextArgs)
              const runWithColdFallback = (): unknown => {
                if (options.resolveColdSummarizationTarget === undefined) return runOriginal()
                const origin = resolveOriginRoute(args[0], agent)
                const scope: SummarizeScope = {
                  sessionId: readSessionIdFrom(agent),
                  provider: origin.provider,
                  model: origin.model,
                  disableColdTarget: false,
                  coldTargetResolved: false,
                  resolvedTarget: null,
                  injectedTarget: null,
                }
                const isAborted = (): boolean => isObjectRecord(signal) && signal['aborted'] === true
                const retryWithoutColdTarget = (error: unknown): unknown => {
                  if (isAborted() || scope.injectedTarget === null) throw error
                  scope.disableColdTarget = true
                  scope.injectedTarget = null
                  return runOriginal()
                }
                return summarizeScope.run(scope, () => {
                  try {
                    const raw = runOriginal()
                    if (isObjectRecord(raw) && typeof raw['then'] === 'function') {
                      return Promise.resolve(raw).catch(retryWithoutColdTarget)
                    }
                    return raw
                  } catch (error: unknown) {
                    return retryWithoutColdTarget(error)
                  }
                })
              }
              if (options.handoff) {
                return options.handoff.summarize(this, agent, messages, options.rolling?.generation() ?? 0,
                  runWithColdFallback, regionTokens)
              }
              return runWithColdFallback()
            }
            return original.apply(this ?? engine, nextArgs)
          }
          return proceedLocally()
        },
      )
      if (result.status === 'patched') restoresForEngine.push(result.restore)
    }

    const restore = (): void => runCleanups(restoresForEngine, true)
    patched.set(engine, restore)
    restores.push(restore)
    return true
  }

  const scanTarget = (target: unknown): number => {
    let count = scanServiceStore(target, COMPACTION_SERVICE_NAME, patchEngine, 'engine')
    if (visitServiceFrom(target, COMPACTION_SERVICE_NAME, patchEngine, 'engine')) count += 1
    return count
  }

  const scanAndPatch = (): number => (disposed ? 0 : scanTarget(host))

  const handleAgentEvent: GuardListener = (...args) => {
    const next = extractWaterfallNext(args)
    try {
      for (const arg of args) {
        observeFrom(arg)
        if (isObjectRecord(arg)) observeFrom(arg['agent'])
      }
      scanAndPatch()
      const agentCtx = findAgentContext(args)
      if (agentCtx !== undefined) scanTarget(agentCtx)
    } catch {
      // 守卫是旁路：失败不影响当前步骤。
    }
    return next === undefined ? undefined : next()
  }

  for (const event of GUARDED_AGENT_EVENTS) {
    const listener: GuardListener = event === 'agent/pre-step' && options.steps
      ? (...args) => options.steps!.preStep(args[0], () => handleAgentEvent(...args))
      : handleAgentEvent
    const disposer = subscribePrependedEvent(host, event, listener)
    if (disposer !== undefined) disposers.push(disposer)
  }
  scanAndPatch()

  return {
    patchEngine,
    dispose(): void {
      if (disposed) return
      disposed = true
      summarizeScope.disable()
      options.rolling?.dispose()
      options.steps?.dispose()
      runCleanups(disposers)
      runCleanups(restores, true)
    },
  }
}

function rollingRegionTokens(rolling: RollingCompaction | undefined, sessionId: unknown): number | undefined {
  return rolling?.regionTokensFor(sessionId)
}

function readPair(record: unknown): { provider: string; model: string } | undefined {
  if (!isObjectRecord(record)) return undefined
  const provider = record['provider']
  const model = record['model']
  if (typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0) {
    return { provider, model }
  }
  return undefined
}

function resolveOriginRoute(input: unknown, agent: unknown): { provider: string; model: string } {
  if (isObjectRecord(input) && Array.isArray(input['messages'])) {
    const messages = input['messages']
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]
      if (!isObjectRecord(msg)) continue
      const role = msg['role']
      if (role !== undefined && role !== 'assistant') continue
      const pair = readPair(msg['source'])
      if (pair !== undefined) return pair
      break
    }
  }
  if (isObjectRecord(agent)) {
    const session = agent['session']
    if (isObjectRecord(session) && typeof session['requestHeader'] === 'function') {
      try {
        const header = (session['requestHeader'] as () => unknown).call(session)
        if (isObjectRecord(header)) {
          const pair = readPair(header['config'])
          if (pair !== undefined) return pair
        }
      } catch {
        // Ignore unavailable requestHeader during transient session state.
      }
    }
    const fromOptions = readPair(agent['options']) ?? readPair(agent['config'])
    if (fromOptions !== undefined) return fromOptions
    const modelField = agent['model']
    if (isObjectRecord(modelField) && typeof modelField['current'] === 'function') {
      try {
        const pair = readPair((modelField['current'] as () => unknown).call(modelField))
        if (pair !== undefined) return pair
      } catch {
        // Ignore model selection read failures.
      }
    }
  }
  return { provider: '', model: '' }
}

function readFieldFromSource(source: unknown, field: 'provider' | 'model'): string | undefined {
  if (!isObjectRecord(source)) return undefined
  const direct = isObjectRecord(source['config']) ? source['config'] : undefined
  if (typeof direct?.[field] === 'string') return direct[field]
  const options = isObjectRecord(source['options']) ? source['options'] : undefined
  if (typeof options?.[field] === 'string') return options[field]
  const session = isObjectRecord(source['session']) ? source['session'] : undefined
  const requestHeader = session?.['requestHeader']
  if (typeof requestHeader === 'function') {
    try {
      const header = requestHeader.call(session)
      if (isObjectRecord(header) && isObjectRecord(header['config']) && typeof header['config'][field] === 'string') {
        return header['config'][field]
      }
    } catch {
      return undefined
    }
  }
  const model = isObjectRecord(source['model']) ? source['model'] : undefined
  if (typeof model?.['current'] === 'function') {
    try {
      const current = (model['current'] as () => unknown).call(model)
      if (isObjectRecord(current) && typeof current[field] === 'string') return current[field]
    } catch {
      return undefined
    }
  }
  return undefined
}

function readSessionIdFrom(source: unknown): string | undefined {
  if (!isObjectRecord(source)) return undefined
  const session = isObjectRecord(source['session']) ? source['session'] : undefined
  return typeof session?.['id'] === 'string' ? session['id'] : undefined
}

export default installCompactionPolicyGuard
