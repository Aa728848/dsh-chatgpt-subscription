/** One polling owner for every swarm surface; a live snapshot wins, otherwise the durable tool-result seed remains visible. */
import { useEffect, useState } from 'react'
import type { SwarmState } from '../../../shared/swarm-types.ts'
import { asSwarmState } from './swarm-client-state.ts'

export const SWARM_BOARD_CLIENT_PATH = 'api/dsh-swarm/board'
export const SWARM_POLL_MS = 2000

/** Never paint a live run into a historical card that belongs to another plan instance. */
function belongsToRun(live: SwarmState, fallback: SwarmState | undefined): boolean {
  if (fallback === undefined) return true
  if (live.instanceId !== undefined && fallback.instanceId !== undefined) return live.instanceId === fallback.instanceId
  if (live.instanceId === undefined && fallback.instanceId === undefined) return live.id === fallback.id
  return false
}

export function useSwarmBoardState(sessionId: string | undefined, fallback?: SwarmState): SwarmState | undefined {
  const [live, setLive] = useState<SwarmState | null | undefined>(undefined)
  useEffect(() => {
    setLive(undefined)
    if (sessionId === undefined || sessionId === '' || typeof fetch !== 'function') return
    let stopped = false
    let inFlight = false
    const load = async (): Promise<void> => {
      if (inFlight) return
      inFlight = true
      try {
        const response = await fetch(`${SWARM_BOARD_CLIENT_PATH}?session=${encodeURIComponent(sessionId)}`, { headers: { accept: 'application/json' } })
        if (!response.ok) return
        const body = await response.json() as { ok?: unknown; state?: unknown }
        if (body?.ok !== true) return
        const next = body.state === null ? null : asSwarmState(body.state)
        if (!stopped && next !== undefined) setLive(next)
      } catch { /* keep the last known board or the durable seed across transient poll failures */ } finally { inFlight = false }
    }
    void load()
    const timer = globalThis.setInterval(() => { void load() }, SWARM_POLL_MS)
    return () => { stopped = true; globalThis.clearInterval(timer) }
  }, [sessionId])
  if (live === undefined || live === null) return fallback
  return belongsToRun(live, fallback) ? live : fallback
}
