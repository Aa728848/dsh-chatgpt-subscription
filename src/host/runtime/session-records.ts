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
 * 跨代且同源地解析 `appendPluginRecord`：
 * - DSH >= 0.2.3-alpha.4 迁入 `@deepseek-ai/dsh-session-store`，内部依赖 `Session` 私有方法 `#appendRecord`，
 *   必须优先匹配 `session instanceof mod.Session` 的宿主同源副本；
 * - DSH <= 0.2.3-alpha.3 仍在 `@deepseek-ai/dsh-session`。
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
      // 忽略无法构造 require 的候选目录。
    }
  }
  try {
    requires.push(createRequire(import.meta.url))
  } catch {
    // ignore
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

/** 与 `@deepseek-ai/dsh-session-data` `SessionStateDefinition` 结构兼容的跨代定义。 */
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
  }
}

const fallbackFoldsBySession = new WeakMap<object, Map<object, SessionStateFoldEntry>>()

function fallbackEventsOf(session: SessionFoldSourceLike): readonly unknown[] {
  if (Array.isArray(session.events)) return session.events
  try {
    const events = session.snapshotEvents?.()
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

/**
 * 跨代增量折叠会话状态：
 * - DSH >= 0.2.3-alpha.4 委托给 `session.readonlyView().evaluateState(definition)`（或直接的 `evaluateState`）；
 * - 旧代 Session 与测试桩按 `(session, definition)` 缓存增量折叠进度，避免重复扫描全量事件。
 */
export function evaluateSessionState<K extends string, S>(
  session: unknown,
  definition: SessionStateDefinitionCompat<K, S>,
): S {
  if (typeof session !== 'object' || session === null) {
    return definition.init(undefined, 0)
  }
  const source = session as SessionFoldSourceLike
  if (typeof source.readonlyView === 'function') {
    let view: { evaluateState?<T>(def: SessionStateDefinitionCompat<string, T>): T } | undefined
    try {
      view = source.readonlyView()
    } catch {
      view = undefined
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
