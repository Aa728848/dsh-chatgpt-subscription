/** Browser polling source for the host progress-updates route. */

import type { ProgressActivity, ProgressTask, ProgressUpdate } from './contracts.ts'
import type { ProgressSnapshotSource } from './updates-panel.tsx'

/** Route prefix without a leading slash: the GUI uses `<base href="./">`, so a leading slash escapes sub-path deployments. */
export const PROGRESS_UPDATES_PATH = 'api/dsh-progress-updates/updates'

/** Probes whether the host half is installed; only the route's own JSON 404 means absent. A gateway text/HTML 404 and any network error count as installed, so a transient failure cannot withdraw the UI. */
export async function isProgressUpdatesHostPresent(): Promise<boolean> {
  if (typeof fetch !== 'function') return true
  let response: Response
  try {
    response = await fetch(PROGRESS_UPDATES_PATH, {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
  } catch {
    // A network error is not proof of absence: keep the shell rather than hide an installed feature.
    return true
  }
  if (response.status !== 404 && response.status !== 405) return true
  // The route answers JSON when it says absent; a gateway's plain-text 404 is not evidence.
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('json')) return true
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return true
  }
  if (body === null || typeof body !== 'object') return true
  const ok = (body as { ok?: unknown }).ok
  return typeof ok === 'boolean' ? ok : true
}

/** 2 s matches human reading pace without loading the host. */
export const PROGRESS_POLL_MS = 2_000

/** Hard per-request cap so a stuck host cannot pile up requests. */
export const PROGRESS_FETCH_TIMEOUT_MS = 8_000

export interface ProgressUpdatesResponse {
  updates: ProgressUpdate[]
  tasks?: ProgressTask[]
  activity?: ProgressActivity
}

/** Timer host, injectable for tests. */
export interface ProgressTimers {
  setInterval: (handler: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
  setTimeout: (handler: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const DEFAULT_TIMERS: ProgressTimers = {
  setInterval: (handler, ms) => globalThis.setInterval(handler, ms),
  clearInterval: (handle) => { globalThis.clearInterval(handle as Parameters<typeof globalThis.clearInterval>[0]) },
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => { globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]) },
}

export interface ProgressFetchDeps {
  /** Resolve `globalThis.fetch` per request so tests and host auth wrappers can replace it after apply. */
  fetch?: typeof globalThis.fetch
  pollMs?: number
  timeoutMs?: number
  isVisible?: () => boolean
  timers?: ProgressTimers
  decode?: (body: unknown) => readonly ProgressUpdate[]
  decodeTasks?: (body: unknown) => readonly ProgressTask[]
  decodeActivity?: (body: unknown) => ProgressActivity | undefined
  onError?: (error: unknown) => void
}

export interface HostProgressSource extends ProgressSnapshotSource {
  /** Shared with updates: one poll and one subscription. */
  getTasksSnapshot(): readonly ProgressTask[]
  getActivitySnapshot(): ProgressActivity | undefined
  /** Idempotent and terminal: a late resubscribe while unmounting must not restart the timer. */
  stop(): void
}

/** Only an explicit `hidden` stops polling; a `prerender` WebView or missing document keeps polling rather than going silent. */
export function isDocumentVisible(): boolean {
  try {
    if (typeof document === 'undefined') return true
    return document.visibilityState !== 'hidden'
  } catch {
    return true
  }
}

/** A malformed body means an empty list, not a failure; an empty snapshot must render as empty. */
function decodeUpdates(body: unknown): readonly ProgressUpdate[] {
  if (typeof body !== 'object' || body === null) return []
  const updates = (body as { updates?: unknown }).updates
  if (!Array.isArray(updates)) return []
  return updates.filter((item): item is ProgressUpdate => {
    if (typeof item !== 'object' || item === null) return false
    const record = item as Partial<ProgressUpdate>
    return typeof record.id === 'string' && typeof record.message === 'string' && typeof record.at === 'number'
  })
}

function decodeTaskList(body: unknown): readonly ProgressTask[] {
  if (typeof body !== 'object' || body === null) return []
  const tasks = (body as { tasks?: unknown }).tasks
  if (!Array.isArray(tasks)) return []
  return tasks.filter((item): item is ProgressTask => {
    if (typeof item !== 'object' || item === null) return false
    const record = item as Partial<ProgressTask>
    return typeof record.id === 'string' && typeof record.content === 'string'
      && (record.status === 'pending' || record.status === 'in_progress' || record.status === 'completed')
  })
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function decodeActivity(body: unknown): ProgressActivity | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const raw = (body as { activity?: unknown }).activity
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Partial<ProgressActivity>
  const lastReportAt = finiteNumber(record.lastReportAt)
  const latestTurnStartedAt = finiteNumber(record.latestTurnStartedAt)
  const lastCompletedTurnAt = finiteNumber(record.lastCompletedTurnAt)
  const latestTurnHasReport = typeof record.latestTurnHasReport === 'boolean' ? record.latestTurnHasReport : undefined
  const activity: ProgressActivity = {
    ...(lastReportAt === undefined ? {} : { lastReportAt }),
    ...(latestTurnStartedAt === undefined ? {} : { latestTurnStartedAt }),
    ...(lastCompletedTurnAt === undefined ? {} : { lastCompletedTurnAt }),
    ...(latestTurnHasReport === undefined ? {} : { latestTurnHasReport }),
  }
  return Object.keys(activity).length === 0 ? undefined : activity
}

/** With no session id, omit `?session=`; the host then uses its current/merged bucket, which is right for a single-session deployment. */
export function progressUpdatesUrl(sessionId?: string): string {
  if (sessionId === undefined || sessionId === '') return PROGRESS_UPDATES_PATH
  return `${PROGRESS_UPDATES_PATH}?session=${encodeURIComponent(sessionId)}`
}

/** Reuse the previous reference when content is unchanged, so the panel does not re-render and `useSyncExternalStore` does not loop. */
function sameList(left: readonly ProgressUpdate[], right: readonly ProgressUpdate[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a.id !== b.id || a.message !== b.message || a.at !== b.at || a.title !== b.title || a.source !== b.source) return false
  }
  return true
}

function sameTasks(left: readonly ProgressTask[], right: readonly ProgressTask[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((item, index) => {
    const other = right[index]
    return item.id === other.id && item.content === other.content && item.status === other.status && item.activeForm === other.activeForm
  })
}

function sameActivity(left: ProgressActivity | undefined, right: ProgressActivity | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.lastReportAt === right.lastReportAt
    && left.latestTurnStartedAt === right.latestTurnStartedAt
    && left.latestTurnHasReport === right.latestTurnHasReport
    && left.lastCompletedTurnAt === right.lastCompletedTurnAt
}

/** Lazy: no subscribers means no requests. Content-identical answers keep the previous array reference, and every failure is just "no update this time". */
export function createHostProgressSource(
  sessionId?: string,
  deps: ProgressFetchDeps = {},
): HostProgressSource {
  const pollMs = deps.pollMs ?? PROGRESS_POLL_MS
  const timeoutMs = deps.timeoutMs ?? PROGRESS_FETCH_TIMEOUT_MS
  const timers = deps.timers ?? DEFAULT_TIMERS
  const visible = deps.isVisible ?? isDocumentVisible
  const decode = deps.decode ?? decodeUpdates
  const decodeTasks = deps.decodeTasks ?? decodeTaskList
  const decodeActivityValue = deps.decodeActivity ?? decodeActivity

  let snapshot: readonly ProgressUpdate[] = []
  let tasksSnapshot: readonly ProgressTask[] = []
  let activitySnapshot: ProgressActivity | undefined
  const listeners = new Set<() => void>()
  let timer: unknown = undefined
  let inFlight = false
  const pendingTimeouts = new Set<unknown>()
  let stopped = false

  const notify = (): void => {
    // Snapshot the subscribers: one may unsubscribe or add another during the call.
    for (const listener of Array.from(listeners)) {
      try {
        listener()
      } catch {
        // One subscriber's exception must not break the others or escape into the poll callback.
      }
    }
  }

  /** One read; never rejects, because a failure is only "no update this time". */
  const refresh = async (): Promise<void> => {
    if (inFlight) return
    inFlight = true
    const controller = new AbortController()
    const timeoutTimer = timers.setTimeout(() => { controller.abort() }, timeoutMs)
    pendingTimeouts.add(timeoutTimer)
    try {
      const fetchImpl = deps.fetch ?? globalThis.fetch
      if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable')
      const response = await fetchImpl(progressUpdatesUrl(sessionId), {
        method: 'GET',
        headers: { accept: 'application/json' },
        // Updates change while the agent works; caching would show stale rows (the route is no-store).
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`progress updates: HTTP ${response.status}`)
      const body: unknown = await response.json()
      const next = decode(body)
      const nextTasks = decodeTasks(body)
      const nextActivity = decodeActivityValue(body)
      const updatesChanged = !sameList(snapshot, next)
      const tasksChanged = !sameTasks(tasksSnapshot, nextTasks)
      const activityChanged = !sameActivity(activitySnapshot, nextActivity)
      if (!updatesChanged && !tasksChanged && !activityChanged) return
      if (updatesChanged) snapshot = Object.freeze([...next])
      if (tasksChanged) tasksSnapshot = Object.freeze([...nextTasks])
      if (activityChanged) activitySnapshot = nextActivity
      notify()
    } catch (error) {
      // 403 / 500 / network error / timeout / bad JSON all mean "no update this time".
      deps.onError?.(error)
    } finally {
      timers.clearTimeout(timeoutTimer)
      pendingTimeouts.delete(timeoutTimer)
      inFlight = false
    }
  }

  const stopTimer = (): void => {
    if (timer === undefined) return
    timers.clearInterval(timer)
    timer = undefined
  }

  const startTimer = (): void => {
    if (timer !== undefined) return
    timer = timers.setInterval(() => {
      if (!visible()) {
        stopTimer()
        return
      }
      void refresh()
    }, pollMs)
  }

  /** Visibility change: fetch once on return and resume the timer; stop it on leave. */
  const onVisibilityChange = (): void => {
    if (listeners.size === 0) return
    if (visible()) {
      void refresh()
      startTimer()
    } else {
      stopTimer()
    }
  }

  const attachVisibility = (): void => {
    try {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange)
      }
    } catch {
      // No document event surface: fixed-interval polling still runs.
    }
  }

  const detachVisibility = (): void => {
    try {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    } catch {
    }
  }

  const subscribe = (listener: () => void): (() => void) => {
    // Disposed: register listeners only (snapshot stays readable); never fetch or restart the timer.
    if (stopped) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
    const isFirst = listeners.size === 0
    listeners.add(listener)
    if (isFirst) {
      // Tab opened: fetch once, then start the timer.
      void refresh()
      if (visible()) startTimer()
      attachVisibility()
    }
    return () => {
      listeners.delete(listener)
      if (listeners.size > 0) return
      // Tab closed: stop the timer and drop visibility listeners, leaving zero resident traffic.
      stopTimer()
      detachVisibility()
    }
  }

  return {
    getSnapshot: () => snapshot,
    getTasksSnapshot: () => tasksSnapshot,
    getActivitySnapshot: () => activitySnapshot,
    subscribe,
    stop: () => {
      stopped = true
      stopTimer()
      detachVisibility()
      listeners.clear()
      inFlight = false
      for (const pending of pendingTimeouts) timers.clearTimeout(pending)
      pendingTimeouts.clear()
    },
  }
}
