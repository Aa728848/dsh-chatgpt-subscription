// 调整 compaction-basic 的预算、自动压缩区间与摘要指令；始终保留调用方的 this。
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
export const KIMI_LONG_CONTEXT_WINDOW_THRESHOLD = 524_288

export const KIMI_LONG_CONTEXT_RETAIN_TOKENS = 16384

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

/** Mirror DSH `compaction-basic` `output-cap.ts` `inputBudget` margin rule for minimum summary room. */
function minSummaryRoomTokens(minSummaryTokens: number): number {
  return minSummaryTokens <= 98_304
    ? Math.ceil((minSummaryTokens * 4) / 3)
    : minSummaryTokens + 32_768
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
  compactionRetries?: number
  maxOverflowRetries?: number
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
  const patched = new WeakMap<object, () => void>()
  const patchedMethods = new WeakMap<object, Set<string>>()
  const restores: Array<() => void> = []
  const disposers: Array<() => void> = []
  let disposed = false

  const policyFor = (
    model: string,
    targetProvider: string,
    retainTail = false,
    engineMinSummaryTokens?: number,
  ): PolicyLike => {
    if (targetProvider === MINIMAX_COMPACTION_PROVIDER && provider !== MINIMAX_COMPACTION_PROVIDER) {
      if (engineMinSummaryTokens !== undefined) {
        return Object.freeze({
          provider: targetProvider,
          model,
          thresholdRatio: MINIMAX_COMPACTION_POLICY_DEFAULTS.thresholdRatio,
          headroomTokens: Math.max(MINIMAX_COMPACTION_V2_HEADROOM_TOKENS, minSummaryRoomTokens(engineMinSummaryTokens)),
        })
      }
      return Object.freeze({ provider: targetProvider, model, ...MINIMAX_COMPACTION_POLICY_DEFAULTS })
    }
    const effectiveMaxTokens = defaults.maxTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.maxTokens
    const effectiveHeadroom = defaults.headroomTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.headroomTokens
    const fittedAtHeadroom = Math.min(effectiveMaxTokens, Math.floor(effectiveHeadroom - Math.min(32_768, effectiveHeadroom / 4)))
    const clampMinSummary = engineMinSummaryTokens !== undefined
      && engineMinSummaryTokens > fittedAtHeadroom
      && fittedAtHeadroom > 0
      ? Math.max(1, Math.min(16_384, effectiveMaxTokens, fittedAtHeadroom))
      : undefined
    return Object.freeze({
      ...defaults,
      retainTokens: retainTokensFor(model),
      ...(retainTail ? { retainTail: true } : {}),
      ...(clampMinSummary !== undefined ? { minSummaryTokens: clampMinSummary } : {}),
      provider: targetProvider,
      model,
    })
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

  const candidates = (retainTail = false, engineMinSummaryTokens?: number): PolicyLike[] => {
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
        list.push(policyFor(model, targetProvider, retainTail, engineMinSummaryTokens))
      }
      if (models !== undefined) {
        for (const model of models) {
          if (seen.has(model)) continue
          seen.add(model)
          list.push(policyFor(model, targetProvider, retainTail, engineMinSummaryTokens))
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
    engineMinSummaryTokens?: number,
  ): PolicyLike => {
    const base = policyFor(model, targetProvider, retainTail, engineMinSummaryTokens)
    return new Proxy(base, {
      get(target, property, receiver): unknown {
        return Reflect.get(target, property, receiver)
      },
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
    const engineMinSummaryTokens = typeof rawMinSummary === 'number'
      && Number.isSafeInteger(rawMinSummary)
      && rawMinSummary > 0
      ? rawMinSummary
      : undefined

    const policies = [...originalPolicies] as PolicyLike[]
    const find = function (this: unknown, predicate: unknown, thisArg: unknown): PolicyLike | undefined {
      const match = predicate as ((value: unknown, index: number, array: unknown[]) => unknown) | undefined
      if (typeof match !== 'function') {
        return Array.prototype.find.call(originalPolicies, predicate as never, thisArg) as PolicyLike | undefined
      }
      // 1. 用户显式策略永远优先。
      const explicit = Array.prototype.find.call(originalPolicies, predicate as never, thisArg) as PolicyLike | undefined
      if (explicit !== undefined) return explicit
      // 2. 预置 + 动态观测到的策略。
      for (const candidate of candidates(retainTail, engineMinSummaryTokens)) {
        if (match.call(thisArg, candidate, 0, policies)) return candidate
      }
      // 3. 探针：按最后观测模型合成冻结策略。
      for (const targetProvider of [provider, MINIMAX_COMPACTION_PROVIDER]) {
        const observedModels = observed.get(targetProvider)
        const lastModel = observedModels === undefined ? undefined : [...observedModels].at(-1)
        if (lastModel !== undefined) {
          const probe = probeFor(lastModel, targetProvider, retainTail, engineMinSummaryTokens)
          if (match.call(thisArg, probe, 0, policies)) {
            return policyFor(lastModel, targetProvider, retainTail, engineMinSummaryTokens)
          }
        }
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

    const rolling = options.rolling
    if (rolling) {
      const probe = patchUnboundMethod(
        serviceOf(engine['ctx'], 'llm'), 'resolveModelInfo', patchedMethods,
        original => function (this: unknown, ...args: unknown[]): unknown {
          return rolling.observeModelInfo(args[0], args[1], original.apply(this, args))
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
            let nextArgs = args
            if (name === 'summarize' && isObjectRecord(args[0]) && Array.isArray(args[0]['messages'])) {
              const messages = args[0]['messages']
              const agent = args[1]
              const session = isObjectRecord(agent) ? agent.session : undefined
              const regionTokens = isObjectRecord(session) ? rolling?.regionTokensFor(session.id) : undefined
              const replaced = replaceCompactionInstruction(messages as readonly PromptMessage[], undefined, undefined, undefined, regionTokens)
              if (replaced !== messages) {
                nextArgs = [{ ...args[0], messages: replaced }, ...args.slice(1)]
              }
              if (options.handoff) {
                return options.handoff.summarize(this, agent, messages, rolling?.generation() ?? 0,
                  () => original.apply(this ?? engine, nextArgs), regionTokens)
              }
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
      options.rolling?.dispose()
      options.steps?.dispose()
      runCleanups(disposers)
      runCleanups(restores, true)
    },
  }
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
