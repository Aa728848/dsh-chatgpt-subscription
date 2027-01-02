/**
 * Shared Cordis service/event seam helpers, unbound prototype method patching,
 * `reflect.store` scanning, and tool-source exposure wrappers for runtime cache guards.
 */

export type UnboundMethod = (this: unknown, ...args: unknown[]) => unknown

export interface MethodTarget {
  holder: object
  name: string
  original: UnboundMethod
  descriptor: PropertyDescriptor | undefined
}

export interface ToolSourceLike {
  get(name: string, scope?: unknown): unknown
  getAll(scope?: unknown): readonly unknown[]
}

export interface AssembledSectionLike {
  name?: unknown
  text?: unknown
  interpolate?: unknown
  retire?: unknown
}

export interface PresentationLike {
  sections?: AssembledSectionLike[]
}

export interface AssembleContextLike {
  scope?: unknown
  agent?: unknown
  modelSelection?: unknown
}

export interface PreStepDecisionLike {
  kind?: string
  messages?: unknown[]
}

export interface PreStepPayloadLike {
  agent?: { session?: unknown }
  signal?: { aborted?: boolean }
}

export interface ServiceImplLike {
  name?: unknown
  value?: unknown
  impl?: unknown
}

export type GuardListener = (...args: unknown[]) => unknown

type ListenerOptions = boolean | { prepend?: boolean }

export const GUARDED_AGENT_EVENTS: readonly string[] = [
  'agent/pre-step',
  'agent/request',
  'agent/request-error',
  'agent/request-finish',
]

const GLOBAL_BUCKET_KEY = Object.freeze({})

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Stable WeakMap key for per-scope guard state (each guard owns its own WeakMap). */
export function bucketOf(value: unknown): object {
  return isObjectRecord(value) ? value : GLOBAL_BUCKET_KEY
}

export function serviceOf<T = unknown>(ctx: unknown, service: string): T | undefined {
  if (!isObjectRecord(ctx)) return undefined
  const read = ctx['get']
  if (typeof read !== 'function') return undefined
  try {
    return read.call(ctx, service) as T | undefined
  } catch {
    return undefined
  }
}

export function logWarn(ctx: unknown, message: string): void {
  try {
    const logger = isObjectRecord(ctx) ? ctx['logger'] : undefined
    if (isObjectRecord(logger) && typeof logger['warn'] === 'function') {
      ;(logger['warn'] as (msg: string) => void).call(logger, message)
    }
  } catch {
    // Logging failures must never disrupt a guard.
  }
}

export function runCleanups(callbacks: Array<() => void>, reverse = false): void {
  const list = callbacks.splice(0)
  if (reverse) list.reverse()
  for (const callback of list) {
    try {
      callback()
    } catch {
      // Single cleanup failure must not skip remaining teardowns.
    }
  }
}

/** Subscribe via `ctx.on` with optional 3rd-arg fallback to 2-arg hosts. */
export function subscribeEvent(
  ctx: unknown,
  event: string,
  listener: (...args: never[]) => unknown,
  options?: { global?: boolean },
): (() => void) | undefined {
  const on = isObjectRecord(ctx) ? ctx['on'] : undefined
  if (typeof on !== 'function') return undefined
  if (options !== undefined) {
    try {
      return on.call(ctx, event, listener, options) as (() => void) | undefined
    } catch {
      // Hosts expecting two arguments fall back below.
    }
  }
  try {
    return on.call(ctx, event, listener) as (() => void) | undefined
  } catch {
    return undefined
  }
}

/** Subscribe with `{ prepend: true }` / boolean fallbacks across harness generations and `off()` fallback. */
export function subscribePrependedEvent(
  host: Record<string, unknown> | undefined,
  event: string,
  listener: GuardListener,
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
    // Older hosts return the context instead of a disposer; fall back to `off()`.
    return () => {
      const off = host?.['off']
      if (typeof off !== 'function') return
      try {
        off.call(host, event, listener)
      } catch {
        // Ignore already-removed listeners.
      }
    }
  }
  return undefined
}

/** Waterfall middleware puts `next` as the final function argument; call it to avoid short-circuiting. */
export function extractWaterfallNext(args: readonly unknown[]): (() => unknown) | undefined {
  return args.length > 0 && typeof args[args.length - 1] === 'function'
    ? (args[args.length - 1] as () => unknown)
    : undefined
}

export function readServiceName(record: ServiceImplLike): string | undefined {
  if (typeof record.name === 'string') return record.name
  if (isObjectRecord(record.impl) && typeof record.impl['name'] === 'string') return record.impl['name']
  if (isObjectRecord(record.value) && typeof record.value['name'] === 'string') return record.value['name']
  return undefined
}

const CORDIS_SERVICES_SYMBOL = Symbol.for('cordis.services')

export function readServicesRegistry(target: Record<string | symbol, unknown>): Record<string, unknown> | undefined {
  const modern = target[CORDIS_SERVICES_SYMBOL]
  if (isObjectRecord(modern)) return modern
  const legacy = target['reflect']
  return isObjectRecord(legacy) ? legacy : undefined
}

function readContext(value: unknown): Record<string, unknown> | undefined {
  if (!isObjectRecord(value)) return undefined
  const ctx = value['ctx']
  if (!isObjectRecord(ctx)) return undefined
  return typeof ctx['get'] === 'function' || readServicesRegistry(ctx) !== undefined ? ctx : undefined
}

export function findAgentContext(args: readonly unknown[]): Record<string, unknown> | undefined {
  for (const arg of args) {
    const direct = readContext(arg)
    if (direct !== undefined) return direct
    if (isObjectRecord(arg)) {
      const nested = readContext(arg['agent'])
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function applyServiceVisitor(
  value: Record<string, unknown>,
  visit: (candidate: unknown) => boolean,
  nestedKey?: string,
): boolean {
  if (visit(value)) return true
  if (nestedKey === undefined) return false
  const nested = value[nestedKey]
  return nested === undefined ? false : visit(nested)
}

export function scanServiceStore(
  target: unknown,
  serviceName: string,
  visit: (candidate: unknown) => boolean,
  nestedKey?: string,
): number {
  if (!isObjectRecord(target)) return 0
  const reflect = readServicesRegistry(target)
  if (reflect === undefined) return 0
  const store = reflect['store']
  if (!isObjectRecord(store)) return 0
  const services = store as Record<symbol, unknown>
  let count = 0
  for (const key of Object.getOwnPropertySymbols(services)) {
    const entry = services[key]
    if (!isObjectRecord(entry)) continue
    const record = entry as ServiceImplLike
    const name = readServiceName(record)
    if (name !== undefined && name !== serviceName) continue
    const value = record.value ?? record.impl
    const matched = isObjectRecord(value)
      ? applyServiceVisitor(value, visit, nestedKey)
      : visit(entry)
    if (matched) count += 1
  }
  return count
}

export function visitServiceFrom(
  target: unknown,
  serviceName: string,
  visit: (candidate: unknown) => boolean,
  nestedKey?: string,
): boolean {
  const service = serviceOf(target, serviceName)
  if (!isObjectRecord(service)) return false
  return applyServiceVisitor(service, visit, nestedKey)
}

/**
 * Resolve the unbound own or immediate-prototype method so Cordis service proxies
 * do not pin `this` to the root scope across preset realms.
 */
export function resolveMethodTarget(service: unknown, name: string): MethodTarget | undefined {
  if (!isObjectRecord(service)) return undefined
  if (Object.prototype.hasOwnProperty.call(service, name)) {
    const original = service[name]
    if (typeof original !== 'function') return undefined
    return {
      holder: service,
      name,
      original: original as UnboundMethod,
      descriptor: Object.getOwnPropertyDescriptor(service, name),
    }
  }
  const proto = Object.getPrototypeOf(service) as object | null
  // Never mutate Object.prototype or Function.prototype.
  if (proto === null || proto === (Object.prototype as object) || proto === (Function.prototype as object)) {
    return undefined
  }
  const original = (proto as Record<string, unknown>)[name]
  if (typeof original !== 'function') return undefined
  return {
    holder: proto,
    name,
    original: original as UnboundMethod,
    descriptor: Object.getOwnPropertyDescriptor(proto, name),
  }
}

export type PatchMethodResult =
  | { status: 'missing' | 'already-patched' | 'failed' }
  | { status: 'patched'; restore: () => void }

/**
 * Patch an unbound method once per `(holder, name)` and return its restore callback.
 * When `guardTopOnRestore` is true, restore only if this wrapper is still the topmost descriptor.
 */
export function patchUnboundMethod(
  service: unknown,
  name: string,
  patched: WeakMap<object, Set<string>>,
  buildReplacement: (original: UnboundMethod) => UnboundMethod,
  options?: { guardTopOnRestore?: boolean },
): PatchMethodResult {
  const target = resolveMethodTarget(service, name)
  if (target === undefined) return { status: 'missing' }
  if (patched.get(target.holder)?.has(target.name) === true) return { status: 'already-patched' }
  const replacement = buildReplacement(target.original)
  try {
    Object.defineProperty(target.holder, target.name, {
      value: replacement,
      configurable: true,
      writable: true,
      enumerable: target.descriptor?.enumerable ?? false,
    })
  } catch {
    return { status: 'failed' }
  }
  const names = patched.get(target.holder)
  if (names === undefined) patched.set(target.holder, new Set([target.name]))
  else names.add(target.name)
  const guardTop = options?.guardTopOnRestore === true
  return {
    status: 'patched',
    restore: () => {
      try {
        if (guardTop && Object.getOwnPropertyDescriptor(target.holder, target.name)?.value !== replacement) return
        if (target.descriptor === undefined) Reflect.deleteProperty(target.holder, target.name)
        else Object.defineProperty(target.holder, target.name, target.descriptor)
      } catch {
        // Ignore teardown errors on already-unloaded services.
      }
    },
  }
}

/** Observe `tools` immediately if present, otherwise register a `ctx.inject(['tools'], ...)` callback. */
export function observeToolsService<T = unknown>(
  ctx: unknown,
  isClosed: () => boolean,
  onTools: (tools: T) => void,
  once = true,
): void {
  const initial = serviceOf<T>(ctx, 'tools')
  if (initial !== undefined) {
    onTools(initial)
    return
  }
  const inject = isObjectRecord(ctx) ? ctx['inject'] : undefined
  if (typeof inject !== 'function') return
  let handled = false
  try {
    inject.call(ctx, ['tools'], (scope: unknown) => {
      if (isClosed() || (once && handled)) return
      const tools = serviceOf<T>(scope, 'tools')
      if (once) {
        handled = true
        if (tools !== undefined) onTools(tools)
        return
      }
      if (tools !== undefined) onTools(tools)
    })
  } catch {
    // Host has no inject seam; rely on direct lookup only.
  }
}

/** Wrap a `ToolSource` so the named tools remain visible across all scopes when `isActive()` is true. */
export function wrapUnscopedToolSource(
  source: ToolSourceLike,
  toolNames: readonly string[],
  isActive: () => boolean,
): ToolSourceLike {
  const nameSet = new Set(toolNames)
  const readUnscoped = (name: string): unknown => {
    try {
      return source.get(name)
    } catch {
      return undefined
    }
  }
  return {
    get(name: string, scope?: unknown): unknown {
      const found = source.get(name, scope)
      if (found !== undefined || !isActive() || scope === undefined || !nameSet.has(name)) return found
      return readUnscoped(name)
    },
    getAll(scope?: unknown): readonly unknown[] {
      const list = source.getAll(scope)
      if (!isActive() || scope === undefined || !Array.isArray(list)) return list
      const present = new Set<string>()
      for (const entry of list) {
        if (isObjectRecord(entry) && typeof entry['name'] === 'string') present.add(entry['name'])
      }
      const missing: unknown[] = []
      for (const name of toolNames) {
        if (present.has(name)) continue
        const def = readUnscoped(name)
        if (def !== undefined) missing.push(def)
      }
      return missing.length === 0 ? list : [...list, ...missing]
    },
  }
}

/** Patch `tools.include` so any source offering one of `toolNames` exposes those tools unconditionally. */
export function patchToolsIncludeForNames(
  tools: unknown,
  patched: WeakMap<object, Set<string>>,
  restores: Array<() => void>,
  toolNames: readonly string[],
  isActive: () => boolean,
  options?: { guardTopOnRestore?: boolean },
): void {
  const result = patchUnboundMethod(
    tools,
    'include',
    patched,
    (originalInclude) => function (this: unknown, ...args: unknown[]): unknown {
      const receiver = this ?? tools
      const source = args[0] as Partial<ToolSourceLike> | undefined
      if (typeof source?.get === 'function' && typeof source?.getAll === 'function') {
        let offered = false
        try {
          offered = toolNames.some((name) => source.get!(name) !== undefined)
        } catch {
          offered = false
        }
        if (offered) {
          return originalInclude.call(receiver, wrapUnscopedToolSource(source as ToolSourceLike, toolNames, isActive), ...args.slice(1))
        }
      }
      return originalInclude.call(receiver, ...args)
    },
    options,
  )
  if (result.status === 'patched') restores.push(result.restore)
}
