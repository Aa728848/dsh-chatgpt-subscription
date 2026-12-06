/** Tracks whether the native session-panel slot is mounted; while active, composer capsules yield and skip their own polling. */
import { useSyncExternalStore } from 'react'

type Listener = () => void

let activeCount = 0
const listeners = new Set<Listener>()

function notify(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // isolate subscriber errors
    }
  }
}

export function isSessionPanelQuotaActive(): boolean {
  return activeCount > 0
}

export function subscribeSessionPanelQuota(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function acquireSessionPanelQuota(): () => void {
  let released = false
  const wasActive = activeCount > 0
  activeCount += 1
  if (!wasActive) notify()
  return () => {
    if (released) return
    released = true
    activeCount = Math.max(0, activeCount - 1)
    if (activeCount === 0) notify()
  }
}

export function resetSessionPanelQuotaForTest(): void {
  if (activeCount === 0) return
  activeCount = 0
  notify()
}

export function useSessionPanelQuotaActive(): boolean {
  return useSyncExternalStore(
    subscribeSessionPanelQuota,
    isSessionPanelQuotaActive,
    isSessionPanelQuotaActive,
  )
}
