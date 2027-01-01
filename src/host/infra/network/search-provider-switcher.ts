import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import { CODEX_FETCH_PROVIDER_ID, CODEX_SEARCH_PROVIDER_ID } from '../../../compat.ts'
import { SEARCH_PROVIDER_CODEX } from '../../../shared/preferences.ts'
import type { SearchProviderPreference } from '../../../shared/contracts.ts'

interface LoaderLike {
  entries(): Iterable<Entry>
}

/**
 * Cordis `FiberState` values mirrored locally: the const enum would inline them
 * anyway, and this keeps the module free of a type-only import. A test asserts
 * they match the installed cordis.
 */
const FIBER_LOADING = 1
const FIBER_ACTIVE = 2
const FIBER_FAILED = 3
const FIBER_UNLOADING = 5

interface SettleableFiber {
  readonly state?: number
  readonly isReady?: boolean
  readonly isLive?: boolean
  settle?(): Promise<{ readonly state: number; readonly reason?: unknown }>
  await?(): Promise<unknown>
}

async function settleFiber(fiber: SettleableFiber | undefined): Promise<void> {
  if (fiber === undefined) return
  if (typeof fiber.settle === 'function') {
    const settled = await fiber.settle()
    if (settled.state === FIBER_FAILED) throw settled.reason
    return
  }
  await fiber.await?.()
}

/** Restart wait budget. */
const RESTART_TIMEOUT_MS = 10_000

/** Restart-state sampling gap. */
const RESTART_POLL_MS = 10

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

export interface WebProviderSelectionOptions {
  readonly pluginFetch?: boolean
  readonly fetchProvider?: 'auto' | 'plugin' | 'dsh'
}

/** Configuration diagnostics, not proof that an in-flight tool uses the service. */
export interface SearchProviderSwitcherStatus {
  readonly state: 'idle' | 'applying' | 'applied' | 'missing' | 'failed'
  readonly configuredSearchProvider: string | null
  readonly configuredFetchProvider: string | null
}

export class SearchProviderSwitcher {
  private originalSearchProvider: string | undefined
  private originalFetchProvider: string | undefined
  private initialized = false
  private pending: Promise<void> = Promise.resolve()
  private disposed = false

  dispose(): void { this.disposed = true }
  private state: SearchProviderSwitcherStatus['state'] = 'idle'

  constructor(private readonly loader: LoaderLike) {}

  status(): SearchProviderSwitcherStatus {
    const entry = this.findWebEntry()
    const config = entry ? currentConfig(entry) : {}
    return {
      state: this.state,
      configuredSearchProvider: providerId(config.searchProvider),
      configuredFetchProvider: providerId(config.fetchProvider),
    }
  }

  select(preference: SearchProviderPreference, options: WebProviderSelectionOptions = {}): Promise<void> {
    const selection = { ...options }
    const task = this.pending.then(() => this.applySelection(preference, selection))
    this.pending = task.catch(() => undefined)
    return task
  }

  private async applySelection(preference: SearchProviderPreference, options: WebProviderSelectionOptions): Promise<void> {
    if (this.disposed) return
    const entry = this.findWebEntry()
    if (entry === null) {
      this.state = 'missing'
      return
    }
    // Do not update a service while its initial mount is still settling.
    await settleFiber(entry.fiber as SettleableFiber | undefined)
    if (this.disposed) return
    const config = currentConfig(entry)
    const running = entry.fiber?.config as Record<string, unknown> | undefined
    if (!this.initialized) {
      this.originalSearchProvider = typeof config.searchProvider === 'string' && config.searchProvider !== CODEX_SEARCH_PROVIDER_ID
        ? config.searchProvider : undefined
      this.originalFetchProvider = typeof config.fetchProvider === 'string' && config.fetchProvider !== CODEX_FETCH_PROVIDER_ID
        ? config.fetchProvider : undefined
      this.initialized = true
    }
    const codexSelected = preference === SEARCH_PROVIDER_CODEX
    const nextSearch = codexSelected ? CODEX_SEARCH_PROVIDER_ID : this.originalSearchProvider
    const usePluginFetch = options.fetchProvider === 'plugin'
      || (options.fetchProvider !== 'dsh' && (codexSelected || options.pluginFetch === true))
    const nextFetch = usePluginFetch ? CODEX_FETCH_PROVIDER_ID : this.originalFetchProvider
    const configured = config.searchProvider === nextSearch && config.fetchProvider === nextFetch
    const applied = running === undefined || (
      runningProviderValue(running.searchProvider) === nextSearch
      && runningProviderValue(running.fetchProvider) === nextFetch
    )
    if (configured && applied) {
      this.state = 'applied'
      return
    }
    const nextConfig = { ...config }
    if (nextSearch === undefined) delete nextConfig.searchProvider
    else nextConfig.searchProvider = nextSearch
    if (nextFetch === undefined) delete nextConfig.fetchProvider
    else nextConfig.fetchProvider = nextFetch
    this.state = 'applying'
    try {
      if (configured && entry.fiber) {
        // Entry.update skips equal options; explicitly reconcile the stale runtime.
        entry.fiber.update(nextConfig, true)
      } else {
        await entry.update({ config: nextConfig })
      }
      // Cordis restarts an entry behind its update waterfall without resolving when
      // the replacement is live; reading `ctx.web` right after selection races it.
      // `Fiber.await` alone can sample pre-restart ACTIVE, so poll until the state is
      // stable, or `applied` can mean the entry is still UNLOADING.
      await this.awaitSettled(entry)
      this.state = 'applied'
    } catch (error) {
      this.state = 'failed'
      throw error
    }
  }

  /**
   * Wait until the restart has actually been observed, then drain with
   * `Fiber.await`; a single sample reports success while the entry is still
   * unloading. A multi-pass restart must not be reported as applied either.
   */
  private async awaitSettled(entry: Entry): Promise<void> {
    const fiber = entry.fiber
    if (fiber === undefined) return
    // Bounded so a peer that never stabilizes cannot hang the caller.
    const deadline = Date.now() + RESTART_TIMEOUT_MS
    let sawRestart = false
    while (Date.now() < deadline) {
      const candidate = fiber as SettleableFiber
      const state = candidate.state
      const ready = typeof candidate.isReady === 'boolean' ? candidate.isReady : state === FIBER_ACTIVE
      if (state === FIBER_LOADING || state === FIBER_UNLOADING) sawRestart = true
      if (sawRestart && ready) return
      await settleFiber(candidate)
      const afterReady = typeof candidate.isReady === 'boolean' ? candidate.isReady : fiber.state === FIBER_ACTIVE
      if (afterReady) return
      await delay(RESTART_POLL_MS)
    }
  }

  private findWebEntry(): Entry | null {
    for (const entry of this.loader.entries()) {
      if (entry.options.id === 'web' || entry.options.name === '@deepseek-ai/dsh-web') return entry
    }
    return null
  }
}

function currentConfig(entry: Entry): Record<string, unknown> {
  const config = entry.options.config
  return typeof config === 'object' && config !== null && !Array.isArray(config) ? config as Record<string, unknown> : {}
}

/** Unwrap a Cordis volatile config ref (>=0.2.1-rc.2) or a plain value (<=0.2.1-rc.1). */
function runningProviderValue(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && 'get' in value && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): unknown }).get()
  }
  return value
}

/** Never expose paths, credentials, or arbitrary configuration in diagnostics. */
function providerId(value: unknown): string | null {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) ? value : null
}
