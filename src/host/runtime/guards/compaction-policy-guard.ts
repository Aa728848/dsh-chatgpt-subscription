// 只改 compaction-basic 的预算口径与摘要指令；方法包装保留调用方 this，守卫失败不影响主流程。
import { replaceCompactionInstruction, type PromptMessage } from '../../infra/hub/compaction-prompt.ts'
import { codexRemoteCompactionEnabled } from '../../providers/codex-chatgpt/codex-remote-compaction.ts'
import { kimiCodeModelDef } from '../../providers/kimi-code/model-catalog.ts'
import { MINIMAX_CODE_MODELS } from '../../providers/minimax-code/model-catalog.ts'
import { relayOneRemoteCompactionOwns } from '../../providers/relayone/remote-compaction.ts'
import { sub2ApiRemoteCompactionOwns } from '../../providers/sub2api/remote-compaction.ts'

export const COMPACTION_SERVICE_NAME = 'compaction'

export const KIMI_COMPACTION_PROVIDER = 'kimi-code'
export const MINIMAX_COMPACTION_PROVIDER = 'minimax-code'
export const CODEX_COMPACTION_PROVIDER = 'codex-chatgpt'
export const RELAYONE_COMPACTION_PROVIDER = 'relayone'
export const SUB2API_COMPACTION_PROVIDER = 'sub2api'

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

export const KIMI_CODE_MODELS: readonly string[] = Object.freeze([
  'kimi-for-coding',
  'kimi-for-coding-highspeed',
  'k3',
  'k3-256k',
  'k3.1-pro',
  'k3.1-pro-highspeed',
])

export interface CompactionPolicyGuardOptions {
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
  retainTokens?: number
  maxTokens?: number
  compactionRetries?: number
  maxOverflowRetries?: number
}

type Listener = (...args: unknown[]) => unknown

type ListenerOptions = boolean | { prepend?: boolean }

interface ServiceImplLike {
  name?: unknown
  value?: unknown
  impl?: unknown
}

const GUARDED_EVENTS: readonly string[] = ['agent/pre-step', 'agent/request', 'agent/request-error']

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
  const observed = new Map<string, Set<string>>()
  const patched = new WeakMap<object, () => void>()
  const patchedMethods = new WeakMap<object, Set<string>>()
  const restores: Array<() => void> = []
  const disposers: Array<() => void> = []
  let disposed = false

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

  const observe = (targetProvider: string, model: string): void => {
    if (targetProvider.length === 0 || model.length === 0) return
    let models = observed.get(targetProvider)
    if (models === undefined) {
      models = new Set<string>()
      observed.set(targetProvider, models)
    }
    models.add(model)
  }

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

  const readString = (value: unknown): string =>
    typeof value === 'string' ? value : ''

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

  const patchEngine = (engine: unknown): boolean => {
    if (disposed || !isRecord(engine)) return false
    if (patched.has(engine)) return false
    const config = engine['config']
    if (!isRecord(config)) return false
    const originalPolicies = config['modelPolicies']
    if (!Array.isArray(originalPolicies)) return false

    const originalConfig = config
    const policies = [...originalPolicies] as PolicyLike[]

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

  const scanAndPatch = (): number => {
    if (disposed) return 0
    let count = scanStore(host)
    if (patchServiceFrom(host, COMPACTION_SERVICE_NAME)) count += 1
    return count
  }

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

function readServiceName(record: ServiceImplLike): string | undefined {
  if (typeof record.name === 'string') return record.name
  const impl = record.impl
  if (isRecord(impl) && typeof impl['name'] === 'string') return impl['name']
  const value = record.value
  if (isRecord(value) && typeof value['name'] === 'string') return value['name']
  return undefined
}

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

function readContext(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const ctx = value['ctx']
  if (!isRecord(ctx)) return undefined
  if (typeof ctx['get'] === 'function' || isRecord(ctx['reflect'])) return ctx
  return undefined
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

type UnboundMethod = (this: unknown, ...args: unknown[]) => unknown

interface MethodTarget {
  holder: object
  name: string
  original: UnboundMethod
  descriptor: PropertyDescriptor | undefined
}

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

function alreadyPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): boolean {
  return patched.get(holder)?.has(name) === true
}

function markPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): void {
  const names = patched.get(holder)
  if (names === undefined) patched.set(holder, new Set([name]))
  else names.add(name)
}

export default installCompactionPolicyGuard
