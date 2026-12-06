/**
 * Browser resolves language and mirrors it back; Host has no locale service.
 * Composers read it at speak time. Nothing is persisted, and last write wins across
 * clients.
 */
import { DEFAULT_LOCALE, normalizeLocale, type LocaleId } from '../../../shared/i18n-contracts.ts'

export class HostLocaleRuntime {
  private current: LocaleId = DEFAULT_LOCALE

  private readonly listeners = new Set<() => void>()

  get(): LocaleId {
    return this.current
  }

  /** Unsupported tags collapse to the default; returns the language now in force. */
  set(tag: unknown): LocaleId {
    const next = normalizeLocale(tag)
    if (next === this.current) return next
    this.current = next
    for (const listener of [...this.listeners]) listener()
    return next
  }

  /** Observe later language changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

let installed: HostLocaleRuntime | undefined

/**
 * Adapters and routes read through `currentLocale` instead of threading a runtime
 * through every constructor; a test without one keeps the shipped Chinese wording.
 */
export function installHostLocale(runtime: HostLocaleRuntime | undefined): void {
  installed = runtime
}

export function currentLocale(): LocaleId {
  return installed?.get() ?? DEFAULT_LOCALE
}

export function hostLocaleRuntime(): HostLocaleRuntime | undefined {
  return installed
}
