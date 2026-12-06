// Cross-preset pruning guard; wrap the unbound prototype method and preserve the caller's this so scopes cannot cross.
import {
  DEFAULT_SKIP_PROVIDERS,
  PRUNER_SERVICE_NAME,
  resolveSkipProviders,
  shouldSkipPruningForSession,
} from '../../../entries/tool-result-pruner.ts'

export interface ToolResultPrunerGuardOptions {
  skipProviders?: readonly string[]
  skipDeepSeekV41Flash?: () => boolean
  skipOpenModels?: () => boolean
}

export interface ToolResultPrunerGuard {
  dispose(): void
  wrapPruner(pruner: unknown): boolean
}

type PruneSessionMethod = (this: unknown, session: unknown) => unknown

type Listener = (...args: unknown[]) => unknown

type ListenerOptions = boolean | { prepend?: boolean }

interface ServiceImplLike {
  name?: unknown
  value?: unknown
  impl?: unknown
}

interface HostContextLike {
  reflect?: { store?: Record<symbol, unknown> }
  on?: (name: string, listener: Listener, options?: ListenerOptions) => unknown
  off?: (name: string, listener: Listener) => unknown
  get?: (name: string, strict?: boolean) => unknown
  logger?: { warn?: (message: string, ...rest: unknown[]) => void }
}

const INERT_WARN_AFTER_EVENTS = 3

const GUARDED_EVENTS: readonly string[] = ['agent/pre-step', 'agent/request', 'agent/request-error']

export function installToolResultPrunerGuard(
  ctx: unknown,
  options: ToolResultPrunerGuardOptions = {},
): ToolResultPrunerGuard {
  const host = isRecord(ctx) ? (ctx as HostContextLike) : undefined
  const skipSet = resolveSkipProviders(options.skipProviders ?? DEFAULT_SKIP_PROVIDERS)
  const shouldSkipDeepSeekV41Flash = (): boolean => {
    if (options.skipProviders !== undefined) return false
    if (options.skipDeepSeekV41Flash === undefined) return true
    try {
      return options.skipDeepSeekV41Flash() !== false
    } catch {
      return false
    }
  }
  const shouldSkipOpenModels = (): boolean => {
    if (options.skipProviders !== undefined) return false
    if (options.skipOpenModels === undefined) return true
    try {
      return options.skipOpenModels() !== false
    } catch {
      return false
    }
  }
  const alreadyWrapped = new WeakSet<object>()
  const patchedMethods = new WeakMap<object, Set<string>>()
  const restores: Array<() => void> = []
  const disposers: Array<() => void> = []
  let disposed = false
  let wrappedCount = 0
  let eventRounds = 0
  let inertWarned = false

  const warnIfInert = (): void => {
    if (inertWarned || wrappedCount > 0) return
    if (eventRounds < INERT_WARN_AFTER_EVENTS) return
    inertWarned = true
    try {
      host?.logger?.warn?.(
        '[dsh-chatgpt-subscription] tool result pruner guard has wrapped no pruner after '
        + eventRounds + ' agent events; prefix-cache pruning skip is inert on this deployment',
      )
    } catch {
      // 日志失败不影响守卫。
    }
  }

  const wrapPruner = (pruner: unknown): boolean => {
    if (disposed || !isRecord(pruner)) return false
    if (alreadyWrapped.has(pruner)) return false
    // 取原型上那份**未绑定**的实现：跟踪代理读出来的那份绑在读取它的那一层作用域上，
    // 再 original.call(this, …) 会把调用方的作用域弄丢。
    const target = resolveMethodTarget(pruner, 'pruneSession')
    if (target === undefined) return false
    if (alreadyPatched(patchedMethods, target.holder, target.name)) {
      // 同一类的另一个实例共享原型上那份包装，不再叠一层。
      alreadyWrapped.add(pruner)
      return false
    }
    const original = target.original as PruneSessionMethod
    const replacement = function (this: unknown, session: unknown): unknown {
      if (shouldSkipPruningForSession(session, skipSet, shouldSkipDeepSeekV41Flash(), shouldSkipOpenModels())) {
        return { pruned: [], charsRemoved: 0 }
      }
      // receiver 用**调用方**的 this：服务里的 this.ctx 留在调用方那一层作用域。
      return original.call(this ?? pruner, session)
    }
    if (!installMethod(target, replacement)) return false
    markPatched(patchedMethods, target.holder, target.name)
    alreadyWrapped.add(pruner)
    wrappedCount += 1
    restores.push(() => {
      restoreMethod(target)
    })
    return true
  }

  const wrapStoreEntry = (entry: unknown): boolean => {
    if (!isRecord(entry)) return false
    const record = entry as ServiceImplLike
    const name = readServiceName(record)
    if (name !== undefined && name !== PRUNER_SERVICE_NAME) return false
    const value = record.value ?? record.impl
    if (isRecord(value)) return wrapPruner(value)
    return wrapPruner(entry)
  }

  const scanStore = (target: unknown): number => {
    if (!isRecord(target)) return 0
    const store = (target as HostContextLike).reflect?.store
    if (!isRecord(store)) return 0
    let count = 0
    for (const key of Object.getOwnPropertySymbols(store)) {
      if (wrapStoreEntry(store[key])) count += 1
    }
    return count
  }

  const wrapServiceFrom = (target: unknown, name: string): boolean => {
    if (!isRecord(target)) return false
    const get = (target as HostContextLike).get
    if (typeof get !== 'function') return false
    try {
      return wrapPruner(get.call(target, name))
    } catch {
      // 这一代没有该服务，或读取抛错（fiber 未激活）：下一轮事件再看。
      return false
    }
  }

  const scanAndWrap = (): number => {
    if (disposed) return 0
    let count = scanStore(host)
    if (wrapServiceFrom(host, PRUNER_SERVICE_NAME)) count += 1
    return count
  }

  const handleAgentEvent: Listener = (...args) => {
    // 瀑布的 `next` 永远是最后一个参数；`typeof fn === 'object'` 为假，所以
    // `findAgentContext` /`isRecord` 之类的结构探测本来就认不出它，不会误认。
    const next = args.length > 0 && typeof args[args.length - 1] === 'function'
      ? (args[args.length - 1] as () => unknown)
      : undefined
    eventRounds += 1
    try {
      scanAndWrap()
      const agentCtx = findAgentContext(args)
      if (agentCtx !== undefined) {
        scanStore(agentCtx)
        wrapServiceFrom(agentCtx, PRUNER_SERVICE_NAME)
      }
    } catch {
      // 守卫是旁路：任何一步失败都不该影响这一步本身。
    }
    warnIfInert()
    // 瀑布的返回值必须来自 `next()`：短路会让这一步拿到 `undefined`。
    return next === undefined ? undefined : next()
  }

  for (const event of GUARDED_EVENTS) {
    const disposer = subscribe(host, event, handleAgentEvent)
    if (disposer !== undefined) disposers.push(disposer)
  }
  scanAndWrap()

  return {
    wrapPruner,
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
      for (const restore of restores.splice(0)) {
        try {
          restore()
        } catch {
          // 卸载期的单点失败不影响其余卸载。
        }
      }
    },
  }
}

function subscribe(
  host: HostContextLike | undefined,
  event: string,
  listener: Listener,
): (() => void) | undefined {
  const on = host?.on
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
      const off = host?.off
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

function readServiceName(record: ServiceImplLike): string | undefined {
  if (typeof record.name === 'string') return record.name
  const impl = record.impl
  if (isRecord(impl) && typeof impl['name'] === 'string') return impl['name']
  const value = record.value
  if (isRecord(value) && typeof value['name'] === 'string') return value['name']
  return undefined
}

function findAgentContext(args: readonly unknown[]): HostContextLike | undefined {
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

function readContext(value: unknown): HostContextLike | undefined {
  if (!isRecord(value)) return undefined
  const ctx = value['ctx']
  if (!isRecord(ctx)) return undefined
  if (typeof ctx['get'] === 'function' || isRecord(ctx['reflect'])) return ctx as HostContextLike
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

export default installToolResultPrunerGuard
