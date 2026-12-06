/** Mirrors the browser-resolved locale to the Host; failures stay silent so an older host cannot break settings. */
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { ROUTE_PREFIX } from '../../compat.ts'
import { normalizeLocale } from '../../shared/i18n-contracts.ts'

/** One locale change can emit more than once; this coalesces the switch. */
const DEBOUNCE_MS = 200

export function installHostLocaleMirror(locale: LocaleRuntime | undefined): () => void {
  if (locale === undefined || typeof locale.getSnapshot !== 'function') return () => {}

  const activeOf = (): string => {
    try {
      return String(locale.getSnapshot().active ?? '')
    } catch {
      return ''
    }
  }

  let sent: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const push = (): void => {
    if (disposed) return
    const next = normalizeLocale(activeOf())
    // One request per distinct language: switching to the value the Host already holds costs only a round trip.
    if (next === sent) return
    sent = next
    void fetch(`${ROUTE_PREFIX}/i18n/locale`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ locale: next }),
    }).catch(() => {
      // Cleared so the next switch (or page load) tries again rather than believing the Host already knows.
      sent = undefined
    })
  }

  const schedule = (): void => {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => { timer = undefined; push() }, DEBOUNCE_MS)
  }

  push()
  const unsubscribe = typeof locale.subscribe === 'function' ? locale.subscribe(schedule) : () => {}
  return () => {
    disposed = true
    if (timer !== undefined) clearTimeout(timer)
    unsubscribe()
  }
}
