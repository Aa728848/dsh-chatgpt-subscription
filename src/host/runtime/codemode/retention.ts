// 常驻 REPL 在最后一个调用结束且连续 retainedIdleTimeoutMs 无新活动后释放；owner/调用续期，agent.ctx、插件 teardown 与会话排空仍是兜底终点。

import { DEFAULT_RETAINED_IDLE_TIMEOUT_MS } from './rules.ts'
import { CodeRunFailedError, WorkspaceRootChangedError, type ActiveRunHandle, type PtcRuntimeLike } from './transport.ts'

export interface CodemodeRetentionOptions {
  /** 0 disables idle release. */
  readonly retainedIdleTimeoutMs?: number
  /** Invoked after an idle release closes an environment that stayed released; never called for explicit reset/dispose. */
  readonly onIdleRelease?: (owner: object) => void
}

const CORDIS_ORIGINAL_DESCRIPTION = 'cordis.original'

export interface CodemodeRetention {
  owner(agent: unknown): object
  release(owner: object, options?: { readonly strict?: boolean }): Promise<void>
  awaitPredecessors(agent: unknown, signal: AbortSignal): Promise<void>
  trackRun(run: ActiveRunHandle): () => void
  cancelOnModeChange(session: unknown, event: unknown): void
  isActive(sessionOrAgent: unknown): boolean
  awaitIdleRelease(sessionOrAgent: unknown): Promise<void>
  reset(agent: unknown, notify?: () => void): Promise<void>
  dispose(): Promise<void>
}

interface TrackedCall {
  readonly controller: AbortController
  readonly workspaceController?: AbortController
  readonly signal: AbortSignal
  mode?: string
  workspaceRoot?: string
  readonly done: Promise<void>
  readonly resolveDone: () => void
}

interface TrackedReset {
  readonly done: Promise<void>
  settled: boolean
}

export function createRetention(runtimeOf: () => PtcRuntimeLike | undefined, options: CodemodeRetentionOptions = {}): CodemodeRetention {
  const idleTimeoutMs = options.retainedIdleTimeoutMs ?? DEFAULT_RETAINED_IDLE_TIMEOUT_MS
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
    throw new RangeError('codemode: retainedIdleTimeoutMs must be a non-negative finite number')
  }
  const live = new Set<object>()
  const released = new WeakSet<object>()
  const stateOwners = new WeakMap<object, WeakSet<object>>()
  const calls = new Map<unknown, Set<TrackedCall>>()
  const resets = new Map<unknown, TrackedReset>()
  const idleReleases = new Map<unknown, Promise<void>>()
  const ownersBySession = new Map<unknown, object>()
  const idleTimers = new Map<object, ReturnType<typeof setTimeout>>()
  let disposed = false

  const runIdleRelease = (owner: object, releaseKey: unknown): void => {
    const releasing = release(owner).then(() => {
      // owner() may have re-registered a new environment while this release was in flight; only report real loss.
      if (!live.has(owner) && !disposed && options.onIdleRelease !== undefined) {
        try { options.onIdleRelease(owner) } catch { /* observer failures must not break release bookkeeping */ }
      }
    }).catch(() => undefined).finally(() => {
      if (idleReleases.get(releaseKey) === releasing) idleReleases.delete(releaseKey)
    })
    idleReleases.set(releaseKey, releasing)
  }

  const clearIdleTimer = (owner: object): void => {
    const timer = idleTimers.get(owner)
    if (timer === undefined) return
    clearTimeout(timer)
    idleTimers.delete(owner)
  }

  const scheduleIdleTimer = (owner: object): void => {
    clearIdleTimer(owner)
    if (disposed || idleTimeoutMs === 0 || !live.has(owner) || runtimeOf()?.retainsState !== true) return
    const timer = setTimeout(() => {
      idleTimers.delete(owner)
      if (disposed || !live.has(owner)) return
      const key = sessionKeyOf(owner)
      if (key !== undefined && (calls.get(key)?.size ?? 0) > 0) {
        scheduleIdleTimer(owner)
        return
      }
      const releaseKey = key ?? owner
      runIdleRelease(owner, releaseKey)
    }, idleTimeoutMs)
    timer.unref?.()
    idleTimers.set(owner, timer)
  }

  const release = async (owner: object, options?: { readonly strict?: boolean }): Promise<void> => {
    const strict = options?.strict === true
    if (!strict && released.has(owner)) return
    clearIdleTimer(owner)
    released.add(owner)
    live.delete(owner)
    const runtime = runtimeOf()
    if (runtime?.release === undefined) return
    try {
      await runtime.release(owner)
    } catch (error: unknown) {
      if (strict) {
        // 严格重置失败时保留可重试状态，后续 reset 重试仍能再次调用 runtime.release。
        released.delete(owner)
        live.add(owner)
        scheduleIdleTimer(owner)
        throw error
      }
      // 普通释放失败不该让调用方看到异常：环境已经标记为 released，重试没有意义。
    }
  }

  const bindAgentLifecycle = (owner: object): void => {
    const runtime = runtimeOf()
    if (runtime === undefined || typeof runtime !== 'object' || runtime === null) return
    const ctx = (owner as { readonly ctx?: { readonly effect?: (cb: () => () => unknown, label?: string) => unknown } }).ctx
    if (typeof ctx?.effect !== 'function') return
    let runtimes = stateOwners.get(owner)
    if (runtimes === undefined) {
      runtimes = new WeakSet<object>()
      stateOwners.set(owner, runtimes)
    }
    const provider = unwrapOriginalProvider(runtime)
    if (runtimes.has(provider)) return
    try {
      ctx.effect(() => () => release(owner), 'PTC retained environment')
      runtimes.add(provider)
    } catch {
      // 假对象或已销毁上下文不支持 effect 时静默退回插件级 dispose。
    }
  }

  return {
    owner(agent: unknown): object {
      const owner = typeof agent === 'object' && agent !== null ? agent : fallbackOwner
      // 释放过又回来的 owner（例如策略变更后重建常驻环境）必须重新可释放，
      // 否则它的新环境会活到进程结束。
      released.delete(owner)
      live.add(owner)
      const key = sessionKeyOf(owner)
      if (key !== undefined && owner !== fallbackOwner) ownersBySession.set(key, owner)
      if (owner !== fallbackOwner) bindAgentLifecycle(owner)
      scheduleIdleTimer(owner)
      return owner
    },
    release,
    async awaitPredecessors(agent: unknown, signal: AbortSignal): Promise<void> {
      const key = sessionKeyOf(agent)
      if (key !== undefined) {
        const pendingIdle = idleReleases.get(key)
        if (pendingIdle !== undefined) await pendingIdle
        for (;;) {
          const reset = resets.get(key)
          if (reset !== undefined) {
            try {
              await reset.done
            } catch (error: unknown) {
              throw new CodeRunFailedError(
                'Program environment unavailable: ' + messageOf(error) + '. Ask the host to reset it before running more code.',
              )
            }
            continue
          }
          const pending = [...(calls.get(key) ?? [])].filter((call) => call.signal.aborted)
          if (pending.length === 0) break
          await Promise.all(pending.map((call) => call.done))
        }
      }
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'tool call aborted'))
      }
      if (disposed) throw new CodeRunFailedError('PTC tool executor disposed', 'CODE_RUN_UNAVAILABLE')
    },
    trackRun(run: ActiveRunHandle): () => void {
      const key = sessionKeyOf(run.agent)
      if (key === undefined) return () => undefined
      const owner = typeof run.agent === 'object' && run.agent !== null ? run.agent : undefined
      if (owner !== undefined) clearIdleTimer(owner)
      let bucket = calls.get(key)
      if (bucket === undefined) {
        bucket = new Set()
        calls.set(key, bucket)
      }
      // 若同一次外层运行（同一个 controller）因常驻环境换策略重跑，原位更新生效 mode 即可，
      // 保持同一个 done Promise 直至外层 finally 彻底排空后再结算。
      for (const existing of bucket) {
        if (existing.controller === run.controller) {
          if (run.mode !== undefined) existing.mode = run.mode
          if (run.workspaceRoot !== undefined) existing.workspaceRoot = run.workspaceRoot
          return () => {
            const current = calls.get(key)
            if (current !== undefined) {
              current.delete(existing)
              if (current.size === 0) calls.delete(key)
            }
            existing.resolveDone()
            if (owner !== undefined && (calls.get(key)?.size ?? 0) === 0) scheduleIdleTimer(owner)
          }
        }
      }
      let resolveDone: () => void = () => undefined
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve
      })
      const record: TrackedCall = {
        controller: run.controller,
        ...(run.workspaceController === undefined ? {} : { workspaceController: run.workspaceController }),
        signal: run.signal ?? run.controller.signal,
        ...(run.mode === undefined ? {} : { mode: run.mode }),
        ...(run.workspaceRoot === undefined ? {} : { workspaceRoot: run.workspaceRoot }),
        done,
        resolveDone,
      }
      bucket.add(record)
      return () => {
        const current = calls.get(key)
        if (current !== undefined) {
          current.delete(record)
          if (current.size === 0) calls.delete(key)
        }
        record.resolveDone()
        if (owner !== undefined && (calls.get(key)?.size ?? 0) === 0) scheduleIdleTimer(owner)
      }
    },
    isActive(sessionOrAgent: unknown): boolean {
      const key = sessionKeyOf(sessionOrAgent)
      return key !== undefined && (calls.get(key)?.size ?? 0) > 0
    },
    async awaitIdleRelease(sessionOrAgent: unknown): Promise<void> {
      const key = sessionKeyOf(sessionOrAgent)
      if (key === undefined) return
      const pending = idleReleases.get(key)
      if (pending !== undefined) await pending
    },
    cancelOnModeChange(session: unknown, event: unknown): void {
      if (typeof event !== 'object' || event === null) return
      const record = event as { readonly type?: unknown; readonly data?: unknown }
      if (record.type !== 'sandbox/mode' && record.type !== 'workspace-root/change') return
      const data = typeof record.data === 'object' && record.data !== null
        ? (record.data as { readonly mode?: unknown; readonly cwd?: unknown })
        : undefined
      const key = sessionKeyOf(session)
      if (key === undefined) return
      if (record.type === 'sandbox/mode') {
        const mode = data?.mode
        if (typeof mode !== 'string') return
        for (const call of calls.get(key) ?? []) {
          if (call.mode !== undefined && call.mode !== mode) {
            call.controller.abort(new Error('sandbox mode changed'))
          }
        }
        return
      }
      const nextCwd = data?.cwd
      if (typeof nextCwd !== 'string' || nextCwd.length === 0) return
      const activeCalls = calls.get(key)
      if (activeCalls !== undefined && activeCalls.size > 0) {
        for (const call of activeCalls) {
          if (call.workspaceRoot !== undefined && call.workspaceRoot !== nextCwd) {
            const target = call.workspaceController ?? call.controller
            target.abort(new WorkspaceRootChangedError(
              `The workspace root changed to ${JSON.stringify(nextCwd)}. The current program was stopped.`,
            ))
          }
        }
        return
      }
      // 空闲会话切换工作区根目录/SSH 环境时，主动释放已保留的常驻 PTC worker。
      const owner = ownersBySession.get(key)
      if (owner === undefined || !live.has(owner)) return
      runIdleRelease(owner, key)
    },
    reset(agent: unknown, notify?: () => void): Promise<void> {
      if (disposed) return Promise.reject(new Error('PTC tool executor disposed'))
      const key = sessionKeyOf(agent) ?? fallbackOwner
      const previous = resets.get(key)
      if (previous !== undefined && !previous.settled) return previous.done
      let resolveDone: () => void = () => undefined
      let rejectDone: (reason: unknown) => void = () => undefined
      const done = new Promise<void>((resolve, reject) => {
        resolveDone = resolve
        rejectDone = reject
      })
      // 防止调用方尚未 attach catch 时触发 unhandledRejection。
      done.catch(() => undefined)
      const resetRecord: TrackedReset = { done, settled: false }
      resets.set(key, resetRecord)
      const active = [...(calls.get(key) ?? [])]
      for (const call of active) {
        call.controller.abort(new Error('PTC environment reset'))
      }
      const owner = typeof agent === 'object' && agent !== null ? agent : fallbackOwner
      clearIdleTimer(owner)
      void Promise.allSettled([
        Promise.resolve().then(() => release(owner, { strict: true })),
        ...active.map((call) => call.done),
      ]).then((results) => {
        const failure = results.find((result) => result.status === 'rejected')
        if (failure !== undefined && failure.status === 'rejected') throw failure.reason
        notify?.()
      }).then(() => {
        resetRecord.settled = true
        resets.delete(key)
        resolveDone()
      }, (error: unknown) => {
        resetRecord.settled = true
        rejectDone(error)
      })
      return done
    },
    async dispose(): Promise<void> {
      disposed = true
      for (const timer of idleTimers.values()) clearTimeout(timer)
      idleTimers.clear()
      const activeCalls = [...calls.values()].flatMap((bucket) => [...bucket])
      for (const call of activeCalls) {
        call.controller.abort(new Error('PTC tool executor disposed'))
      }
      await Promise.allSettled([
        ...activeCalls.map((call) => call.done),
        ...[...resets.values()].map((reset) => reset.done),
        ...idleReleases.values(),
      ])
      const owners = [...live]
      await Promise.all(owners.map((owner) => release(owner)))
    },
  }
}

function unwrapOriginalProvider(runtime: object): object {
  let current: object = runtime
  for (let depth = 0; depth < 8; depth += 1) {
    let next: unknown
    for (const sym of Object.getOwnPropertySymbols(current)) {
      if (sym.description === CORDIS_ORIGINAL_DESCRIPTION) {
        next = (current as Record<symbol, unknown>)[sym]
        break
      }
    }
    if (typeof next !== 'object' || next === null || next === current) break
    current = next
  }
  return current
}

export function sessionKeyOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return undefined
  const nested = (value as { readonly session?: unknown }).session
  const session = typeof nested === 'object' && nested !== null ? nested : value
  const id = (session as { readonly id?: unknown }).id
  if (typeof id === 'string' && id.length > 0) return id
  return session
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const fallbackOwner: object = Object.freeze({ kind: 'codemode-sessionless' })
