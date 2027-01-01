/** Shared per-session polling owner with terminal backoff, visibility pause, and panel action dispatch. */
import { useCallback, useEffect, useState } from 'react'
import type { SwarmState } from '../../../shared/swarm-types.ts'
import { asSwarmState } from './swarm-client-state.ts'

export const SWARM_BOARD_CLIENT_PATH = 'api/dsh-swarm/board'
export const SWARM_ACTION_CLIENT_PATH = 'api/dsh-swarm/action'
export const SWARM_POLL_MS = 2000
export const SWARM_IDLE_POLL_MS = 8000

export type SwarmPanelAction =
  | { action: 'stop'; reason?: string }
  | { action: 'cancel_task'; taskId: string; reason?: string }
  | { action: 'retry'; taskIds?: string[]; preserveEvidence?: boolean; dispatch?: boolean }

export interface SwarmPanelActionResult {
  ok: boolean
  error?: string
  redispatched?: boolean
  state?: SwarmState | null
}

/** Never paint a live run into a historical card that belongs to another plan instance. */
function belongsToRun(live: SwarmState, fallback: SwarmState | undefined): boolean {
  if (fallback === undefined) return true
  if (live.instanceId !== undefined && fallback.instanceId !== undefined) return live.instanceId === fallback.instanceId
  if (live.instanceId === undefined && fallback.instanceId === undefined) return live.id === fallback.id
  return false
}

function pollIntervalFor(state: SwarmState | null | undefined): number | null {
  if (state === undefined || state === null) return SWARM_IDLE_POLL_MS
  if (state.stopping === true || state.stage === 'running') return SWARM_POLL_MS
  if (state.stage === 'accepted' || state.stage === 'stopped') return null
  return SWARM_IDLE_POLL_MS
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

interface SessionPoller {
  sessionId: string
  snapshot: SwarmState | null | undefined
  listeners: Set<(next: SwarmState | null | undefined) => void>
  timer: ReturnType<typeof setTimeout> | undefined
  inFlight: boolean
  disposed: boolean
  onVisibility?: () => void
  load: () => Promise<void>
  schedule: () => void
  setSnapshot: (next: SwarmState | null | undefined) => void
}

const pollers = new Map<string, SessionPoller>()

function getOrCreatePoller(sessionId: string): SessionPoller {
  const existing = pollers.get(sessionId)
  if (existing !== undefined) return existing
  const poller: SessionPoller = {
    sessionId,
    snapshot: undefined,
    listeners: new Set(),
    timer: undefined,
    inFlight: false,
    disposed: false,
    setSnapshot(next) {
      poller.snapshot = next
      for (const listener of [...poller.listeners]) listener(next)
    },
    schedule() {
      if (poller.timer !== undefined) {
        globalThis.clearTimeout(poller.timer)
        poller.timer = undefined
      }
      if (poller.disposed || poller.listeners.size === 0 || isDocumentHidden()) return
      const delay = pollIntervalFor(poller.snapshot)
      if (delay === null) return
      poller.timer = globalThis.setTimeout(() => {
        poller.timer = undefined
        void poller.load()
      }, delay)
    },
    async load() {
      if (poller.disposed || poller.inFlight || typeof fetch !== 'function') return
      poller.inFlight = true
      try {
        const response = await fetch(`${SWARM_BOARD_CLIENT_PATH}?session=${encodeURIComponent(sessionId)}`, {
          headers: { accept: 'application/json' },
        })
        if (!response.ok) return
        const body = await response.json() as { ok?: unknown; state?: unknown }
        if (body?.ok !== true) return
        const next = body.state === null ? null : asSwarmState(body.state)
        if (!poller.disposed && next !== undefined) poller.setSnapshot(next)
      } catch {
        // Keep the last known board or durable seed across transient poll failures.
      } finally {
        poller.inFlight = false
        poller.schedule()
      }
    },
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    poller.onVisibility = () => {
      if (isDocumentHidden()) {
        if (poller.timer !== undefined) { globalThis.clearTimeout(poller.timer); poller.timer = undefined }
      } else {
        void poller.load()
      }
    }
    document.addEventListener('visibilitychange', poller.onVisibility)
  }
  pollers.set(sessionId, poller)
  return poller
}

function subscribePoller(sessionId: string, listener: (next: SwarmState | null | undefined) => void): () => void {
  const poller = getOrCreatePoller(sessionId)
  poller.listeners.add(listener)
  if (poller.snapshot !== undefined) listener(poller.snapshot)
  void poller.load()
  return () => {
    poller.listeners.delete(listener)
    if (poller.listeners.size > 0) return
    poller.disposed = true
    if (poller.timer !== undefined) {
      globalThis.clearTimeout(poller.timer)
      poller.timer = undefined
    }
    if (poller.onVisibility !== undefined && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', poller.onVisibility)
    }
    if (pollers.get(sessionId) === poller) pollers.delete(sessionId)
  }
}

export function useSwarmBoard(sessionId: string | undefined, fallback?: SwarmState): {
  state: SwarmState | undefined
  refresh: () => void
  dispatchAction: (input: SwarmPanelAction) => Promise<SwarmPanelActionResult>
  busy: boolean
  actionError: string | undefined
  actionMessage: string | undefined
} {
  const [live, setLive] = useState<SwarmState | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [actionMessage, setActionMessage] = useState<string | undefined>(undefined)

  useEffect(() => {
    setLive(undefined)
    setActionError(undefined)
    setActionMessage(undefined)
    if (sessionId === undefined || sessionId === '' || typeof fetch !== 'function') return
    return subscribePoller(sessionId, setLive)
  }, [sessionId])

  const refresh = useCallback(() => {
    if (sessionId === undefined || sessionId === '') return
    void pollers.get(sessionId)?.load()
  }, [sessionId])

  const dispatchAction = useCallback(async (input: SwarmPanelAction): Promise<SwarmPanelActionResult> => {
    if (sessionId === undefined || sessionId === '' || typeof fetch !== 'function') {
      return { ok: false, error: 'session unavailable' }
    }
    setBusy(true)
    setActionError(undefined)
    setActionMessage(undefined)
    try {
      const response = await fetch(SWARM_ACTION_CLIENT_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, ...input }),
      })
      const body = await response.json().catch(() => ({})) as {
        ok?: unknown
        error?: unknown
        state?: unknown
        meta?: { redispatched?: unknown }
      }
      const next = asSwarmState(body?.state)
      if (next !== undefined) {
        const poller = pollers.get(sessionId)
        if (poller !== undefined) { poller.setSnapshot(next); poller.schedule() }
        else setLive(next)
      }
      if (!response.ok || body?.ok !== true) {
        const msg = typeof body?.error === 'string' && body.error !== '' ? body.error : `HTTP ${String(response.status)}`
        setActionError(msg)
        return { ok: false, error: msg, state: next ?? null }
      }
      if (input.action === 'retry') {
        const redispatched = body?.meta?.redispatched === true
        setActionMessage(redispatched ? 'redispatched' : 'queued')
        return { ok: true, redispatched, state: next ?? null }
      }
      refresh()
      return { ok: true, state: next ?? null }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      setActionError(msg)
      return { ok: false, error: msg }
    } finally {
      setBusy(false)
    }
  }, [sessionId, refresh])

  const resolved = live === undefined || live === null
    ? fallback
    : (belongsToRun(live, fallback) ? live : fallback)

  return { state: resolved, refresh, dispatchAction, busy, actionError, actionMessage }
}

export function useSwarmBoardState(sessionId: string | undefined, fallback?: SwarmState): SwarmState | undefined {
  return useSwarmBoard(sessionId, fallback).state
}
