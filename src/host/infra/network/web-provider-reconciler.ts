/**
 * Loader config can be discarded, leaving `applied` while DSH providers serve; on
 * fake-ip proxies every fetch then fails. A periodic dry re-check repairs writes no
 * event owns.
 */

export const WEB_PROVIDER_RECONCILE_INTERVAL_MS = 30_000

export interface WebProviderReconcilerOptions {
  reconcile: () => void
  intervalMs?: number
}

/** Start the timer; the returned disposer stops it. */
export function startWebProviderReconciler(options: WebProviderReconcilerOptions): () => void {
  const intervalMs = options.intervalMs ?? WEB_PROVIDER_RECONCILE_INTERVAL_MS
  const timer = setInterval(() => {
    try {
      options.reconcile()
    } catch {
      // One bad pass must not stop later ones; reporting belongs to the caller.
    }
  }, intervalMs)
  // A host with nothing else to do must still be able to exit.
  ;(timer as { unref?: () => void }).unref?.()
  return () => {
    clearInterval(timer)
  }
}
