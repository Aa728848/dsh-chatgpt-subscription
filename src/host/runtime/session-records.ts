import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { PluginRecordMap } from '@deepseek-ai/dsh-session/types'
import { candidatePackageRoots } from './presets/preset-sync.ts'

type SessionRecordType = Extract<keyof PluginRecordMap, string>
type AppendPluginRecordFn = (session: unknown, type: string, data: unknown) => unknown

interface SessionModuleLike {
  readonly appendPluginRecord?: unknown
  readonly Session?: unknown
}

const SESSION_STORE_PACKAGE = '@deepseek-ai/dsh-session-store'
const LEGACY_SESSION_PACKAGE = '@deepseek-ai/dsh-session'

const appenderByProto = new WeakMap<object, AppendPluginRecordFn>()

function tryRequireSessionModule(req: NodeRequire, specifier: string): SessionModuleLike | undefined {
  try {
    const mod = req(specifier) as SessionModuleLike | undefined
    return typeof mod?.appendPluginRecord === 'function' ? mod : undefined
  } catch {
    return undefined
  }
}

/**
 * 跨代且同源地解析 `appendPluginRecord`：新版在 session-store 内依赖 `Session` 私有方法，
 * 必须优先取宿主同源副本；旧版仍在 session-data。两边都失败时返回 undefined。
 */
function resolveAppendPluginRecord(session: object): AppendPluginRecordFn | undefined {
  const proto: unknown = Object.getPrototypeOf(session)
  const cacheKey = typeof proto === 'object' && proto !== null && proto !== Object.prototype ? proto : undefined
  if (cacheKey !== undefined) {
    const cached = appenderByProto.get(cacheKey)
    if (cached !== undefined) return cached
  }

  const requires: NodeRequire[] = []
  for (const rootDir of candidatePackageRoots()) {
    try {
      requires.push(createRequire(join(rootDir, 'package.json')))
    } catch {
    }
  }
  try {
    requires.push(createRequire(import.meta.url))
  } catch {
  }

  let fallback: AppendPluginRecordFn | undefined
  for (const specifier of [SESSION_STORE_PACKAGE, LEGACY_SESSION_PACKAGE]) {
    for (const req of requires) {
      const mod = tryRequireSessionModule(req, specifier)
      if (mod === undefined) continue
      const fn = mod.appendPluginRecord as AppendPluginRecordFn
      if (fallback === undefined) fallback = fn
      if (typeof mod.Session === 'function' && session instanceof (mod.Session as new (...args: never[]) => unknown)) {
        if (cacheKey !== undefined) appenderByProto.set(cacheKey, fn)
        return fn
      }
    }
  }
  if (fallback !== undefined && cacheKey !== undefined) appenderByProto.set(cacheKey, fallback)
  return fallback
}

/** 写入一条不影响模型 surface 的插件记录；失败不阻断原会话流程。 */
export function appendSessionRecord(session: unknown, type: SessionRecordType, data: unknown): boolean {
  if (typeof session !== 'object' || session === null) return false
  try {
    const append = resolveAppendPluginRecord(session)
    if (append === undefined) return false
    append(session, type, data)
    return true
  } catch {
    return false
  }
}

export interface SessionStateDefinitionCompat<K extends string, S> {
  readonly key: K
  readonly init: (header: unknown, inheritedEventCount: number) => S
  readonly apply: (state: S, event: unknown) => S
}

interface SessionStateFoldEntry {
  readonly count: number
  readonly firstEvent: unknown
  readonly lastEvent: unknown
  readonly header: unknown
  readonly inheritedEventCount: number
  readonly state: unknown
}

interface SessionFoldSourceLike {
  readonly header?: unknown
  readonly inheritedEventCount?: unknown
  readonly events?: readonly unknown[]
  snapshotEvents?(): readonly unknown[]
  evaluateState?<S>(definition: SessionStateDefinitionCompat<string, S>): S
  readonlyView?(): {
    evaluateState?<S>(definition: SessionStateDefinitionCompat<string, S>): S
    getState?<S>(key: string): { readonly value: S } | undefined
  }
}

interface SessionDataServiceLike {
  register?(definition: SessionStateDefinitionCompat<string, unknown>): unknown
}

const fallbackFoldsBySession = new WeakMap<object, Map<object, SessionStateFoldEntry>>()
const registeredDefinitionsByService = new WeakMap<object, WeakSet<object>>()

function fallbackEventsOf(session: SessionFoldSourceLike): readonly unknown[] {
  if (Array.isArray(session.events)) return session.events
  try {
    const events = session.snapshotEvents?.()
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

function evaluateRegisteredState<K extends string, S>(
  view: { getState?<T>(key: string): { readonly value: T } | undefined },
  service: unknown,
  definition: SessionStateDefinitionCompat<K, S>,
): { readonly value: S } | undefined {
  if (typeof service !== 'object' || service === null || typeof view.getState !== 'function') return undefined
  const registrar = service as SessionDataServiceLike
  if (typeof registrar.register !== 'function') return undefined
  let definitions = registeredDefinitionsByService.get(service)
  if (definitions === undefined) {
    definitions = new WeakSet()
    registeredDefinitionsByService.set(service, definitions)
  }
  if (!definitions.has(definition)) {
    registrar.register(definition as SessionStateDefinitionCompat<string, unknown>)
    definitions.add(definition)
  }
  const entry = view.getState<S>(definition.key)
  return entry === undefined ? undefined : { value: entry.value }
}

/**
 * Fold through the State Map on current hosts, `evaluateState` on the previous
 * generation, and an incremental per-session cache on older hosts and test doubles.
 */
export function evaluateSessionState<K extends string, S>(
  session: unknown,
  definition: SessionStateDefinitionCompat<K, S>,
  sessionData?: unknown,
): S {
  if (typeof session !== 'object' || session === null) {
    return definition.init(undefined, 0)
  }
  const source = session as SessionFoldSourceLike
  if (typeof source.readonlyView === 'function') {
    let view: {
      evaluateState?<T>(def: SessionStateDefinitionCompat<string, T>): T
      getState?<T>(key: string): { readonly value: T } | undefined
    } | undefined
    try {
      view = source.readonlyView()
    } catch {
      view = undefined
    }
    if (view !== undefined) {
      const current = evaluateRegisteredState(view, sessionData, definition)
      if (current !== undefined) return current.value
    }
    if (typeof view?.evaluateState === 'function') {
      return view.evaluateState(definition)
    }
  }
  if (typeof source.evaluateState === 'function') {
    return source.evaluateState(definition)
  }

  const events = fallbackEventsOf(source)
  const header = source.header
  const inheritedEventCount = typeof source.inheritedEventCount === 'number' ? source.inheritedEventCount : 0
  let cache = fallbackFoldsBySession.get(session)
  if (cache === undefined) {
    cache = new Map()
    fallbackFoldsBySession.set(session, cache)
  }
  const prev = cache.get(definition)
  const canResume = prev !== undefined
    && prev.header === header
    && prev.inheritedEventCount === inheritedEventCount
    && events.length >= prev.count
    && (prev.count === 0 || (events[0] === prev.firstEvent && events[prev.count - 1] === prev.lastEvent))

  if (canResume && events.length === prev.count) {
    return prev.state as S
  }

  let state = canResume ? (prev.state as S) : definition.init(header, inheritedEventCount)
  const start = canResume ? prev.count : 0
  for (let index = start; index < events.length; index += 1) {
    state = definition.apply(state, events[index])
  }
  cache.set(definition, {
    count: events.length,
    firstEvent: events.length > 0 ? events[0] : undefined,
    lastEvent: events.length > 0 ? events[events.length - 1] : undefined,
    header,
    inheritedEventCount,
    state,
  })
  return state
}

/** 从事件历史读取某类型最新一条记录的数据。 */
export function latestRecordData(events: readonly unknown[], type: SessionRecordType): unknown {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (typeof event !== 'object' || event === null) continue
    const record = event as { readonly type?: unknown; readonly data?: unknown; readonly ignorable?: unknown }
    if (record.type === type && record.ignorable === true) return record.data
  }
  return undefined
}
