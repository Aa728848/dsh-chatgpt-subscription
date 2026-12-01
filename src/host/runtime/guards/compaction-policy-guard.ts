/**
 * 「压缩策略守卫」——把 `compaction-basic` 的预算换成 Kimi Code 的口径，
 * 并在摘要器接缝上原生替换压缩指令。
 * @module @eddyskywalker/dsh-chatgpt-subscription/host/compaction-policy-guard
 */
import { replaceCompactionInstruction, type PromptMessage } from '../../infra/hub/compaction-prompt.ts'
import { codexRemoteCompactionEnabled } from '../../providers/codex-chatgpt/codex-remote-compaction.ts'
import { kimiCodeModelDef } from '../../providers/kimi-code/model-catalog.ts'
import { MINIMAX_CODE_MODELS } from '../../providers/minimax-code/model-catalog.ts'
import { relayOneRemoteCompactionOwns } from '../../providers/relayone/remote-compaction.ts'
import { sub2ApiRemoteCompactionOwns } from '../../providers/sub2api/remote-compaction.ts'

/** 压缩服务的名字（`ctx.reflect.store` 与 `ctx.get` 都用它）。 */
export const COMPACTION_SERVICE_NAME = 'compaction'

/** 受策略保护的 provider。 */
export const KIMI_COMPACTION_PROVIDER = 'kimi-code'
export const MINIMAX_COMPACTION_PROVIDER = 'minimax-code'
export const CODEX_COMPACTION_PROVIDER = 'codex-chatgpt'
export const RELAYONE_COMPACTION_PROVIDER = 'relayone'
export const SUB2API_COMPACTION_PROVIDER = 'sub2api'

/** 判定为 1M 长上下文档位的生效窗口阈值（>= 512K）。 */
export const KIMI_LONG_CONTEXT_WINDOW_THRESHOLD = 524_288

/**
 * 1M 长上下文档位的逐字保留尾巴（16K，约占 1M 窗口的 1.5%）。
 *
 * 相比内置 `retainRatio: 0.16` 在 1M 上会产生的 ~168K 重建输入仍压缩了 90%+，
 * 同时避免 8K 尾巴装不下超长程任务最近 1–2 轮完整 diff / 测试报错现场而引发压缩后重新读盘。
 */
export const KIMI_LONG_CONTEXT_RETAIN_TOKENS = 16384

/**
 * Kimi Code 的压缩预算（256K 档位基线）。
 *
 * - `retainTokens: 8192`：256K 档位压缩后逐字保留的尾巴，替代默认的 16% 比例
 *   （一条 256k 会话上就是 ~41k → ~8k）；1M 长上下文档位（生效窗口 >= 512K）
 *   自动切到 {@link KIMI_LONG_CONTEXT_RETAIN_TOKENS}（16K）。
 * - `thresholdRatio: 0.85`：更早触发压缩，别等溢出。
 * - `headroomTokens: 32768`：留给「还来得及压缩」的余量减半。
 * - `maxTokens: 32768`：摘要调用自身的输出上限。
 */
export const KIMI_COMPACTION_POLICY_DEFAULTS = Object.freeze({
  thresholdRatio: 0.85,
  headroomTokens: 32768,
  retainTokens: 8192,
  maxTokens: 32768,
  compactionRetries: 1,
  maxOverflowRetries: 1,
})

/** MiniMax's official client compacts at 95% after reserving output. */
export const MINIMAX_COMPACTION_POLICY_DEFAULTS = Object.freeze({
  thresholdRatio: 0.95,
  headroomTokens: 0,
})

/** 预置的 Kimi Code 模型 id。 */
export const KIMI_CODE_MODELS: readonly string[] = Object.freeze([
  'kimi-for-coding',
  'kimi-for-coding-highspeed',
  'k3',
  'k3-256k',
  'k3.1-pro',
  'k3.1-pro-highspeed',
])

/** 守卫选项。 */
export interface CompactionPolicyGuardOptions {
  /** 受保护的 provider；省略时用 `kimi-code`。 */
  provider?: string
  /** 触发压缩的水位比例。 */
  thresholdRatio?: number
  /** 压力余量（token）。 */
  headroomTokens?: number
  /** 256K 档位（以及未分档时）压缩后逐字保留的尾巴（token）。 */
  retainTokens?: number
  /** 1M 长上下文档位（生效窗口 >= 512K）压缩后逐字保留的尾巴（token）。 */
  longContextRetainTokens?: number
  /** 同步查询指定 Kimi 模型当前生效的上下文窗口（用于区分 256K 与 1M 档位）。 */
  contextWindowFor?: (model: string) => number | undefined
  /** 摘要调用自身的输出上限（token）。 */
  maxTokens?: number
}

/** 守卫句柄。 */
export interface CompactionPolicyGuard {
  /** 还原所有被改写的引擎并移除事件监听；可重复调用。 */
  dispose(): void
  /**
   * 立刻尝试改写一个压缩引擎。
   *
   * @param engine - 候选引擎（结构探测，不看类身份）。
   * @returns 本次是否真的改写了（已改过、不是压缩引擎都为 `false`）。
   */
  patchEngine(engine: unknown): boolean
}

/** 一条策略的形状。 */
interface PolicyLike {
  provider: string
  model: string
  thresholdRatio?: number
  headroomTokens?: number
  retainTokens?: number
  maxTokens?: number
  compactionRetries?: number
  maxOverflowRetries?: number
}

/** 事件监听器签名（瀑布事件要把 `next()` 的结果回传）。 */
type Listener = (...args: unknown[]) => unknown

/** `ctx.on` 的第三个参数形态（布尔是 `prepend` 的简写）。 */
type ListenerOptions = boolean | { prepend?: boolean }

/** reflect store 里的一条服务实现记录。 */
interface ServiceImplLike {
  /** 服务名。 */
  name?: unknown
  /** 当前服务值。 */
  value?: unknown
  /** 个别代把值放在 `impl` 上。 */
  impl?: unknown
}

/** 会先跑一遍扫描的宿主事件。 */
const GUARDED_EVENTS: readonly string[] = ['agent/pre-step', 'agent/request', 'agent/request-error']

/**
 * 装一台「压缩策略守卫」。
 *
 * @param ctx - 宿主上下文（结构探测；传入非对象时只返回一个空守卫）。
 * @param options - 守卫选项。
 * @returns 可销毁的句柄。
 */
export function installCompactionPolicyGuard(
  ctx: unknown,
  options: CompactionPolicyGuardOptions = {},
): CompactionPolicyGuard {
  const host = isRecord(ctx) ? (ctx as Record<string, unknown>) : undefined
  const provider = options.provider ?? KIMI_COMPACTION_PROVIDER
  const baseRetainTokens = options.retainTokens ?? KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens
  // 调用方显式指定固定 `retainTokens` 且未给 `longContextRetainTokens` 时，尊重固定值不自动翻倍。
  const longContextRetainTokens = options.longContextRetainTokens
    ?? (options.retainTokens !== undefined ? options.retainTokens : KIMI_LONG_CONTEXT_RETAIN_TOKENS)
  const readContextWindow = (model: string): number | undefined => {
    if (options.contextWindowFor !== undefined) {
      try {
        const resolved = options.contextWindowFor(model)
        if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0) return resolved
        return undefined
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
  /** 动态观测到的 Kimi 模型（按 provider 分桶）。 */
  const observed = new Map<string, Set<string>>()
  /** 已改写的引擎（幂等标记）与还原动作。 */
  const patched = new WeakMap<object, () => void>()
  /** 已包装过的「方法宿主 + 方法名」：同一个原型不叠第二层包装。 */
  const patchedMethods = new WeakMap<object, Set<string>>()
  const restores: Array<() => void> = []
  /** 事件监听的 disposer。 */
  const disposers: Array<() => void> = []
  let disposed = false

  /**
   * 合成一条 Kimi 策略。
   *
   * @param model - 模型 id。
   * @param targetProvider - provider。
   * @returns 冻结的策略。
   */
  const policyFor = (model: string, targetProvider: string): PolicyLike => {
    if (targetProvider === MINIMAX_COMPACTION_PROVIDER && provider !== MINIMAX_COMPACTION_PROVIDER) {
      return Object.freeze({
        provider: targetProvider,
        model,
        ...MINIMAX_COMPACTION_POLICY_DEFAULTS,
      })
    }
    return Object.freeze({
      ...defaults,
      retainTokens: retainTokensFor(model),
      provider: targetProvider,
      model,
    })
  }

  /**
   * 登记一个观测到的 provider/model。
   *
   * @param targetProvider - provider。
   * @param model - 模型 id。
   */
  const observe = (targetProvider: string, model: string): void => {
    if (targetProvider.length === 0 || model.length === 0) return
    let models = observed.get(targetProvider)
    if (models === undefined) {
      models = new Set<string>()
      observed.set(targetProvider, models)
    }
    models.add(model)
  }

  /**
   * 当前可用的候选策略：预置的 Kimi 模型 + 动态观测到的模型。
   *
   * @returns 候选策略列表。
   */
  const candidates = (): PolicyLike[] => {
    const list: PolicyLike[] = []
    for (const targetProvider of [provider, MINIMAX_COMPACTION_PROVIDER]) {
      const models = observed.get(targetProvider)
      const seen = new Set<string>()
      const seeded = targetProvider === provider
        ? KIMI_CODE_MODELS
        : targetProvider === MINIMAX_COMPACTION_PROVIDER
          ? MINIMAX_CODE_MODELS.map(entry => entry.id)
          : []
      for (const model of seeded) {
        seen.add(model)
        list.push(policyFor(model, targetProvider))
      }
      if (models !== undefined) {
        for (const model of models) {
          if (seen.has(model)) continue
          seen.add(model)
          list.push(policyFor(model, targetProvider))
        }
      }
    }
    return list
  }

  /**
   * 从一个 agent（或一个 header）读出确切的 provider/model 并登记。
   *
   * @param source - agent、header 或配置对象。
   */
  const observeFrom = (source: unknown): void => {
    if (!isRecord(source)) return
    const session = source['session']
    if (isRecord(session)) {
      const requestHeader = session['requestHeader']
      if (typeof requestHeader === 'function') {
        let header: unknown
        try {
          header = requestHeader.call(session)
        } catch {
          header = undefined
        }
        if (isRecord(header)) {
          const config = header['config']
          if (isRecord(config)) {
            observe(readString(config['provider']), readString(config['model']))
          }
        }
      }
    }
    const optionsField = source['options']
    if (isRecord(optionsField)) {
      observe(readString(optionsField['provider']), readString(optionsField['model']))
    }
    // header 本身就是一次请求的配置。
    const config = source['config']
    if (isRecord(config)) {
      observe(readString(config['provider']), readString(config['model']))
    }
    // DSH 0.2.3-alpha.3+：`agent/pre-step` 载荷直接携带当步 `modelSelection`（切模型压缩先于请求发生）。
    const modelSelection = source['modelSelection']
    if (isRecord(modelSelection)) {
      observe(readString(modelSelection['provider']), readString(modelSelection['model']))
    }
    // `agent.model?.current?.()` 在首轮或切模型尚未写入 requestHeader 时提供最新选择。
    const modelField = source['model']
    if (isRecord(modelField) && typeof modelField['current'] === 'function') {
      let current: unknown
      try {
        current = (modelField['current'] as () => unknown).call(modelField)
      } catch {
        current = undefined
      }
      if (isRecord(current)) {
        observe(readString(current['provider']), readString(current['model']))
      }
    }
    // `compaction-basic@master` 的 summarize(input, agent) 优先读取折叠区尾部已回答
    // `assistant` 消息自带的 `source: { provider, model }` 路由；这里从后向前补充观测，
    // 跳过末尾可能追加的 user 压缩指令消息。
    const messages = source['messages']
    if (Array.isArray(messages)) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i]
        if (!isRecord(msg)) continue
        const role = msg['role']
        if (role !== undefined && role !== 'assistant') continue
        const msgSource = msg['source']
        if (!isRecord(msgSource)) continue
        const provider = readString(msgSource['provider'])
        const model = readString(msgSource['model'])
        if (provider !== undefined && model !== undefined) {
          observe(provider, model)
          break
        }
      }
    }
  }

  /**
   * 读一个字符串字段。
   *
   * @param value - 任意值。
   * @returns 非空字符串；否则为空串。
   */
  const readString = (value: unknown): string =>
    typeof value === 'string' ? value : ''

  /**
   * 造一个探针：predicate 读 `provider` / `model` 时都被记录下来。
   *
   * @param model - 探针提供的模型 id。
   * @param targetProvider - 探针提供的 provider。
   * @returns 代理对象。
   */
  const probeFor = (model: string, targetProvider: string): PolicyLike => {
    const base = policyFor(model, targetProvider)
    return new Proxy(base, {
      get(target, property, receiver): unknown {
        if (property === 'provider' || property === 'model') {
          return Reflect.get(target, property, receiver)
        }
        return Reflect.get(target, property, receiver)
      },
    })
  }

  /**
   * 改写一个压缩引擎。
   *
   * @param engine - 候选引擎。
   * @returns 是否真的改写了。
   */
  const patchEngine = (engine: unknown): boolean => {
    if (disposed || !isRecord(engine)) return false
    if (patched.has(engine)) return false
    const config = engine['config']
    if (!isRecord(config)) return false
    const originalPolicies = config['modelPolicies']
    if (!Array.isArray(originalPolicies)) return false

    const originalConfig = config
    const policies = [...originalPolicies] as PolicyLike[]

    /**
     * 自定义 `find`：显式策略优先，其次候选策略，最后探针。
     *
     * @param predicate - `resolveTargetPolicy` 传进来的匹配函数。
     * @param thisArg - 调用方给的 this。
     * @returns 命中的策略；没有时为 `undefined`。
     */
    const find = function (this: unknown, predicate: unknown, thisArg: unknown): PolicyLike | undefined {
      const match = predicate as ((value: unknown, index: number, array: unknown[]) => unknown) | undefined
      if (typeof match !== 'function') {
        return Array.prototype.find.call(originalPolicies, predicate as never, thisArg) as PolicyLike | undefined
      }
      // 1. 用户自己写的显式策略永远优先。
      const explicit = Array.prototype.find.call(
        originalPolicies,
        predicate as never,
        thisArg,
      ) as PolicyLike | undefined
      if (explicit !== undefined) return explicit
      // 2. 预置 + 动态观测到的 Kimi 策略。
      for (const candidate of candidates()) {
        if (match.call(thisArg, candidate, 0, policies)) return candidate
      }
      // 3. 探针：问 predicate 要哪个模型。命中就合成一条冻结策略。
      for (const targetProvider of [provider, MINIMAX_COMPACTION_PROVIDER]) {
        const observedModels = observed.get(targetProvider)
        const lastModel = observedModels === undefined ? undefined : [...observedModels].at(-1)
        if (lastModel !== undefined) {
          const probe = probeFor(lastModel, targetProvider)
          if (match.call(thisArg, probe, 0, policies)) return policyFor(lastModel, targetProvider)
        }
      }
      return undefined
    }

    Object.defineProperty(policies, 'find', {
      value: find,
      configurable: true,
      writable: true,
      enumerable: false,
    })
    Object.freeze(policies)

    const patchedConfig = Object.freeze({ ...originalConfig, modelPolicies: policies })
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

    const restoresForEngine: Array<() => void> = []
    restoresForEngine.push(() => {
      try {
        if (configDescriptor === undefined) {
          delete (engine as Record<string, unknown>)['config']
        } else {
          Object.defineProperty(engine, 'config', configDescriptor)
        }
      } catch {
        // 引擎已经卸载：忽略。
      }
    })

    // ── 方法包装：观测模型 + 原生替换压缩指令 ─────────────────────────────
    for (const name of ['compactIfNeeded', 'compactPressure', 'compact', 'summarize'] as const) {
      // 取原型上那份**未绑定**的实现：跟踪代理读出来的那份绑在读取它的那一层作用域上，
      // 再 original.apply(this, …) 会把调用方的作用域弄丢。
      const target = resolveMethodTarget(engine, name)
      if (target === undefined) continue
      if (alreadyPatched(patchedMethods, target.holder, target.name)) continue
      const original = target.original
      const replacement: UnboundMethod = function (this: unknown, ...args: unknown[]): unknown {
        // 观测：这些方法的入参里一定带着 agent 或 header。
        observeFrom(args[0])
        observeFrom(args[1])
        // Native Codex/RelayOne compaction owns ordinary pressure and model-switch
        // compaction while the session supports it. Context-overflow remains the
        // safety fallback after a native refusal or an unexpectedly large request.
        if (name === 'compactPressure' || (name === 'compactIfNeeded' && args[1] !== 'context-overflow')) {
          const targetProvider = providerFrom(args[0])
          if (codexRemoteCompactionEnabled() && targetProvider === CODEX_COMPACTION_PROVIDER) return null
          const nativeTarget = targetProvider === RELAYONE_COMPACTION_PROVIDER || targetProvider === SUB2API_COMPACTION_PROVIDER
            ? relayOneTargetFrom(args[0]) : undefined
          if (targetProvider === RELAYONE_COMPACTION_PROVIDER && nativeTarget !== undefined
            && relayOneRemoteCompactionOwns(nativeTarget.sessionId, nativeTarget.model)) return null
          if (targetProvider === SUB2API_COMPACTION_PROVIDER && nativeTarget !== undefined
            && sub2ApiRemoteCompactionOwns(nativeTarget.sessionId, nativeTarget.model)) return null
        }
        let nextArgs = args
        if (name === 'summarize') {
          const input = args[0]
          if (isRecord(input)) {
            const messages = input['messages']
            if (Array.isArray(messages)) {
              const replaced = replaceCompactionInstruction(messages as readonly PromptMessage[])
              if (replaced !== messages) {
                nextArgs = [{ ...input, messages: replaced }, ...args.slice(1)]
              }
            }
          }
        }
        // receiver 用**调用方**的 this：服务里的 this.ctx 留在调用方那一层作用域。
        return original.apply(this ?? engine, nextArgs)
      }
      if (!installMethod(target, replacement)) continue
      markPatched(patchedMethods, target.holder, target.name)
      restoresForEngine.push(() => {
        restoreMethod(target)
      })
    }

    const restore = (): void => {
      for (const undo of restoresForEngine.splice(0).reverse()) {
        try {
          undo()
        } catch {
          // 卸载期的单点失败不影响其余卸载。
        }
      }
    }
    patched.set(engine, restore)
    restores.push(restore)
    return true
  }

  /**
   * 按 reflect store 里的一条记录找引擎。
   *
   * @param entry - store 里的一条记录。
   * @returns 是否改写了新引擎。
   */
  const patchStoreEntry = (entry: unknown): boolean => {
    if (!isRecord(entry)) return false
    const record = entry as ServiceImplLike
    const name = readServiceName(record)
    if (name !== undefined && name !== COMPACTION_SERVICE_NAME) return false
    const value = record.value ?? record.impl
    if (isRecord(value)) {
      if (patchEngine(value)) return true
      const nested = value['engine']
      if (nested !== undefined) return patchEngine(nested)
      return false
    }
    return patchEngine(entry)
  }

  /**
   * 扫描一个上下文自己的 reflect store。
   *
   * @param target - 任意宿主上下文（宿主平面或某个 agent 的 realm）。
   * @returns 本次新改写的引擎数。
   */
  const scanStore = (target: unknown): number => {
    if (!isRecord(target)) return 0
    const reflect = target['reflect']
    if (!isRecord(reflect)) return 0
    const store = reflect['store']
    if (!isRecord(store)) return 0
    const services = store as Record<symbol, unknown>
    let count = 0
    for (const key of Object.getOwnPropertySymbols(services)) {
      if (patchStoreEntry(services[key])) count += 1
    }
    return count
  }

  /**
   * 用 `ctx.get(name)` 取一个服务并尝试改写。
   *
   * @param target - 任意宿主上下文。
   * @param name - 服务名。
   * @returns 是否改写了新引擎。
   */
  const patchServiceFrom = (target: unknown, name: string): boolean => {
    if (!isRecord(target)) return false
    const get = target['get']
    if (typeof get !== 'function') return false
    try {
      const service = get.call(target, name)
      if (!isRecord(service)) return false
      if (patchEngine(service)) return true
      const nested = service['engine']
      return nested === undefined ? false : patchEngine(nested)
    } catch {
      // 这一代没有该服务，或读取抛错（fiber 未激活）：下一轮事件再看。
      return false
    }
  }

  /**
   * 扫描宿主平面的所有已知位置。
   *
   * @returns 本次新改写的引擎数。
   */
  const scanAndPatch = (): number => {
    if (disposed) return 0
    let count = scanStore(host)
    if (patchServiceFrom(host, COMPACTION_SERVICE_NAME)) count += 1
    return count
  }

  /**
   * 事件回调：先观测模型，再扫宿主平面与 agent 自己的 realm。
   *
   * ## 瀑布必须转交
   *
   * `agent/pre-step` / `agent/request` / `agent/request-error` 在 DSH 里是
   * Cordis **瀑布**事件（`ctx.waterfall`），最后一个参数就是 `next`。瀑布的返回值
   * 是**最外层监听器的返回值**：不调用 `next()` 等于替整条链做了决定——后续监听器
   * （连同内置的默认行为）一个都不会跑，瀑布的返回值也变成监听器自己的返回值
   * （这里是 `undefined`）。`agent-loop` 随后读 `decision.kind` 与
   * `proposedConfig.provider`，于是每一轮都炸成
   * `TypeError: Cannot read properties of undefined (reading 'kind')`。
   *
   * 所以观测与扫描照旧做（失败也只吞掉扫描本身），但 `next()` **必须**在所有分支上
   * 被调用，并把它的结果原样交回去。
   *
   * @param args - 事件参数（最后一个参数可能是 `next`）。
   * @returns `next()` 的结果；没有 `next` 时为 `undefined`。
   */
  const handleAgentEvent: Listener = (...args) => {
    // 瀑布的 `next` 永远是最后一个参数；`typeof fn === 'object'` 为假，所以
    // `observeFrom` / `findAgentContext` / `isRecord` 之类的结构探测本来就认不出
    // 它，不会把函数当成载荷。
    const next = args.length > 0 && typeof args[args.length - 1] === 'function'
      ? (args[args.length - 1] as () => unknown)
      : undefined
    try {
      for (const arg of args) {
        observeFrom(arg)
        if (isRecord(arg)) {
          observeFrom(arg['agent'])
        }
      }
      scanAndPatch()
      const agentCtx = findAgentContext(args)
      if (agentCtx !== undefined) {
        scanStore(agentCtx)
        patchServiceFrom(agentCtx, COMPACTION_SERVICE_NAME)
      }
    } catch {
      // 守卫是旁路：任何一步失败都不该影响这一步本身。
    }
    // 瀑布的返回值必须来自 `next()`：短路会让这一步拿到 `undefined`。
    return next === undefined ? undefined : next()
  }

  for (const event of GUARDED_EVENTS) {
    const disposer = subscribe(host, event, handleAgentEvent)
    if (disposer !== undefined) disposers.push(disposer)
  }
  scanAndPatch()

  return {
    patchEngine,
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const disposer of disposers.splice(0)) {
        try {
          disposer()
        } catch {
          // 已经拆掉的监听器：忽略。
        }
      }
      for (const restore of restores.splice(0).reverse()) {
        try {
          restore()
        } catch {
          // 卸载期的单点失败不影响其余卸载。
        }
      }
    },
  }
}

/** Read the exact provider of the current compaction target. */
function providerFrom(source: unknown): string | undefined {
  if (!isRecord(source)) return undefined
  const direct = isRecord(source['config']) ? source['config'] as Record<string, unknown> : undefined
  if (typeof direct?.['provider'] === 'string') return direct['provider']
  const options = isRecord(source['options']) ? source['options'] as Record<string, unknown> : undefined
  if (typeof options?.['provider'] === 'string') return options['provider']
  const session = isRecord(source['session']) ? source['session'] as Record<string, unknown> : undefined
  const requestHeader = session?.['requestHeader']
  if (typeof requestHeader === 'function') {
    try {
      const header = requestHeader.call(session)
      if (isRecord(header) && isRecord(header['config']) && typeof header['config']['provider'] === 'string') {
        return header['config']['provider']
      }
    } catch {
      return undefined
    }
  }
  const model = isRecord(source['model']) ? source['model'] as Record<string, unknown> : undefined
  if (typeof model?.['current'] === 'function') {
    try {
      const current = (model['current'] as () => unknown).call(model)
      if (isRecord(current) && typeof current['provider'] === 'string') return current['provider']
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Read the session/model pair needed to release a failed RelayOne native route back to DSH. */
function relayOneTargetFrom(source: unknown): { sessionId: string | undefined; model: string } | undefined {
  if (!isRecord(source)) return undefined
  const session = isRecord(source['session']) ? source['session'] as Record<string, unknown> : undefined
  const sessionId = typeof session?.['id'] === 'string' ? session['id'] : undefined
  const direct = isRecord(source['config']) ? source['config'] as Record<string, unknown> : undefined
  if (typeof direct?.['model'] === 'string') return { sessionId, model: direct['model'] }
  const options = isRecord(source['options']) ? source['options'] as Record<string, unknown> : undefined
  if (typeof options?.['model'] === 'string') return { sessionId, model: options['model'] }
  const requestHeader = session?.['requestHeader']
  if (typeof requestHeader === 'function') {
    try {
      const header = requestHeader.call(session)
      if (isRecord(header) && isRecord(header['config']) && typeof header['config']['model'] === 'string') {
        return { sessionId, model: header['config']['model'] }
      }
    } catch {
      return undefined
    }
  }
  const model = isRecord(source['model']) ? source['model'] as Record<string, unknown> : undefined
  if (typeof model?.['current'] === 'function') {
    try {
      const current = (model['current'] as () => unknown).call(model)
      if (isRecord(current) && typeof current['model'] === 'string') return { sessionId, model: current['model'] }
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Read a service name from one reflect-store record. */
function readServiceName(record: ServiceImplLike): string | undefined {
  if (typeof record.name === 'string') return record.name
  const impl = record.impl
  if (isRecord(impl) && typeof impl['name'] === 'string') return impl['name']
  const value = record.value
  if (isRecord(value) && typeof value['name'] === 'string') return value['name']
  return undefined
}

/**
 * 从一次事件派发的参数里找出 agent 的上下文。
 *
 * @param args - 事件参数。
 * @returns agent 的上下文；认不出时为 `undefined`。
 */
function findAgentContext(args: readonly unknown[]): Record<string, unknown> | undefined {
  for (const arg of args) {
    const direct = readContext(arg)
    if (direct !== undefined) return direct
    if (isRecord(arg)) {
      const nested = readContext(arg['agent'])
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/**
 * 读一个对象上的 `ctx`，并要求它看起来确实是个上下文。
 *
 * @param value - 候选 agent。
 * @returns 上下文；不像时返回 `undefined`。
 */
function readContext(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const ctx = value['ctx']
  if (!isRecord(ctx)) return undefined
  if (typeof ctx['get'] === 'function' || isRecord(ctx['reflect'])) return ctx
  return undefined
}

/**
 * 订阅一个事件，优先用 `prepend: true`。
 *
 * @param host - 宿主上下文。
 * @param event - 事件名。
 * @param listener - 回调。
 * @returns 移除监听器的 disposer；宿主不支持事件时为 `undefined`。
 */
function subscribe(
  host: Record<string, unknown> | undefined,
  event: string,
  listener: Listener,
): (() => void) | undefined {
  const on = host?.['on']
  if (typeof on !== 'function') return undefined
  const attempts: readonly ListenerOptions[] = [{ prepend: true }, true, false]
  for (const options of attempts) {
    let result: unknown
    try {
      result = on.call(host, event, listener, options)
    } catch {
      continue
    }
    if (typeof result === 'function') return result as () => void
    // 这一代 `on` 返回上下文本身而不是 disposer：退回 `off`。
    return () => {
      const off = host?.['off']
      if (typeof off !== 'function') return
      try {
        off.call(host, event, listener)
      } catch {
        // 已经拆掉的监听器：忽略。
      }
    }
  }
  return undefined
}

/**
 * 判断一个值是否是普通对象。
 *
 * @param value - 任意值。
 * @returns 是非 null 的对象时为 `true`。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 一个未绑定的方法（`this` 由调用点决定）。
 */
type UnboundMethod = (this: unknown, ...args: unknown[]) => unknown

/**
 * 一个待包装的方法：装它的位置、未绑定的原实现与原描述符。
 */
interface MethodTarget {
  /** 包装写在哪：原型（真实 Cordis `Service`）或实例（单测里的普通假对象）。 */
  holder: object
  /** 方法名。 */
  name: string
  /** 未绑定的原实现。 */
  original: UnboundMethod
  /** 原实现的属性描述符（还原用）。 */
  descriptor: PropertyDescriptor | undefined
}

/**
 * 定位一个待包装的方法。
 *
 * Cordis 的 `Service` 代理在读属性时会把方法**绑定到读取它的那一层作用域**
 * （`Reflect.get(target, prop, receiver).bind(receiver)`）。于是
 * `const original = tools.register` 拿到的是一份**已经绑到根作用域**的函数；再
 * `original.call(tools, …)` 就把根作用域硬塞回每一个 preset 的注册里，全局层
 * 于是撞上 "already registered"。
 *
 * 真正要的是**原型上那份未绑定的方法**：包装器用 `original.call(this, …)` 把
 * 调用方自己的 receiver 传下去，服务里的 `this.ctx` 才留在调用方那一层作用域
 * （child ctx）里。方法挂在原型上时（真实 Cordis `Service`），包装也写在原型上；
 * 只有普通假对象（单测）才把方法作为自有属性挂在实例上。
 *
 * @param service - 服务实例（可以是 Cordis 的跟踪代理）。
 * @param name - 方法名。
 * @returns 目标；方法不存在时为 `undefined`。
 */
function resolveMethodTarget(service: unknown, name: string): MethodTarget | undefined {
  if (typeof service !== 'object' || service === null) return undefined
  const own = service as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(own, name)) {
    const original = own[name]
    if (typeof original !== 'function') return undefined
    return {
      holder: own,
      name,
      original: original as UnboundMethod,
      descriptor: Object.getOwnPropertyDescriptor(own, name),
    }
  }
  const proto = Object.getPrototypeOf(service) as object | null
  if (proto === null) return undefined
  // 不许动 Object.prototype / Function.prototype：那会把包装写到所有对象身上。
  if (proto === (Object.prototype as object) || proto === (Function.prototype as object)) return undefined
  const original = (proto as Record<string, unknown>)[name]
  if (typeof original !== 'function') return undefined
  return {
    holder: proto,
    name,
    original: original as UnboundMethod,
    descriptor: Object.getOwnPropertyDescriptor(proto, name),
  }
}

/**
 * 把一个包装写到方法所在的位置上。
 *
 * @param target - 目标。
 * @param replacement - 包装实现。
 * @returns 是否装上了。
 */
function installMethod(target: MethodTarget, replacement: UnboundMethod): boolean {
  try {
    Object.defineProperty(target.holder, target.name, {
      value: replacement,
      configurable: true,
      writable: true,
      enumerable: target.descriptor?.enumerable ?? false,
    })
    return true
  } catch {
    return false
  }
}

/**
 * 还原方法所在位置上原来的实现。
 *
 * @param target - 目标。
 */
function restoreMethod(target: MethodTarget): void {
  try {
    if (target.descriptor === undefined) {
      Reflect.deleteProperty(target.holder, target.name)
    } else {
      Object.defineProperty(target.holder, target.name, target.descriptor)
    }
  } catch {
    // 服务已经卸载：忽略。
  }
}

/**
 * 判断某个「方法宿主 + 方法名」是不是已经被本守卫包过。
 *
 * @param patched - 已包装记录。
 * @param holder - 方法宿主。
 * @param name - 方法名。
 * @returns 是否已经包过。
 */
function alreadyPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): boolean {
  return patched.get(holder)?.has(name) === true
}

/**
 * 记下某个「方法宿主 + 方法名」已经被本守卫包过。
 *
 * @param patched - 已包装记录。
 * @param holder - 方法宿主。
 * @param name - 方法名。
 */
function markPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): void {
  const names = patched.get(holder)
  if (names === undefined) patched.set(holder, new Set([name]))
  else names.add(name)
}

export default installCompactionPolicyGuard
