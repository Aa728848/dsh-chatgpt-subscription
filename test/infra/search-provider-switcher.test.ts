import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { WebRuntime } from '@deepseek-ai/dsh-web'
import { describe, expect, it, vi } from 'vitest'
import { CODEX_FETCH_PROVIDER_ID, CODEX_SEARCH_PROVIDER_ID } from '../../src/compat.ts'
import { SearchProviderSwitcher } from '../../src/host/infra/network/search-provider-switcher.ts'

/** A loader with the two registered backends per capability, as a real profile mounts them. */
async function mountSwitcher() {
  const ctx = new Context()
  await ctx.plugin(Loader).await()
  ctx.loader.builtins.web = WebRuntime
  await ctx.loader.root.update([{
    id: 'web', name: 'cordis:web',
    config: { searchProvider: 'deepseek-official', fetchProvider: 'http' },
  }])
  const providers = ctx.inject(['web'], ctx => {
    for (const id of ['http', CODEX_FETCH_PROVIDER_ID]) {
      ctx.web.registerFetchProvider({
        id, available: () => true,
        fetch: async ({ url }) => ({ url, statusCode: 200, body: { kind: 'text', content: id }, truncated: false }),
      })
    }
    for (const id of ['deepseek-official', CODEX_SEARCH_PROVIDER_ID]) {
      ctx.web.registerSearchProvider({
        id, available: () => true,
        search: async () => ({ sources: [{ title: id, url: 'https://example.com' }], truncated: false }),
      })
    }
  })
  await providers.await()
  /**
   * Wait for the entry restart a selection triggers. `Entry.update()` does not
   * await its restart, so assertions must read a live runtime.
   */
  const settled = async (): Promise<void> => {
    const fiber = ctx.loader.resolve('web').fiber as { settle?: () => Promise<unknown>; await?: () => Promise<unknown> } | undefined
    if (typeof fiber?.settle === 'function') await fiber.settle()
    else await fiber?.await?.()
  }
  return { ctx, switcher: new SearchProviderSwitcher(ctx.loader), settled }
}

describe('SearchProviderSwitcher', () => {
  // The switcher mirrors cordis's FiberState numbers; read the real ones here so a
  // renumbering cannot make the restart wait poll the wrong states.
  // enum inlines to the same literals). If cordis ever renumbers, the mirrored
  // values silently become wrong and the restart wait starts polling for the
  // wrong states - so read the real ones here.
  it('mirrors the real cordis fiber state numbers', () => {
    const { FiberState } = require('@deepseek-ai/cordis') as { FiberState?: Record<string, number> }
    if (FiberState === undefined) return
    expect(FiberState.PENDING).toBe(0)
    expect(FiberState.LOADING).toBe(1)
    expect(FiberState.ACTIVE).toBe(2)
    expect(FiberState.FAILED).toBe(3)
    expect(FiberState.DISPOSED).toBe(4)
    expect(FiberState.UNLOADING).toBe(5)
  })

  it('repairs a configured entry whose running fiber still uses the previous provider', async () => {
    const { ctx, switcher, settled } = await mountSwitcher()
    try {
      const entry = ctx.loader.resolve('web')
      entry.options.config = { searchProvider: CODEX_SEARCH_PROVIDER_ID, fetchProvider: CODEX_FETCH_PROVIDER_ID }
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe('http')
      await switcher.select('codex')
      await settled()
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe(CODEX_FETCH_PROVIDER_ID)
      const update = vi.spyOn(entry.fiber!, 'update')
      await switcher.select('codex')
      expect(update).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  // `select()` may resolve while the restarted entry is UNLOADING (state 5), not
  // FAILED. It must wait until that entry is ACTIVE again.
  it('resolves only after the restarted entry is active again, never mid-restart', async () => {
    const { ctx, switcher } = await mountSwitcher()
    try {
// Configured for Codex while the running fiber still serves stale providers is
// the shape that takes the `Fiber.update()` branch.
      const entry = ctx.loader.resolve('web')
      entry.options.config = { searchProvider: CODEX_SEARCH_PROVIDER_ID, fetchProvider: CODEX_FETCH_PROVIDER_ID }
      // Setting only `options.config` already reads as applied, so it never reaches the
      // restart bug; the running fiber must be changed too.
      const running = entry.fiber as unknown as { config?: Record<string, unknown> }
      running.config = { searchProvider: 'deepseek-official', fetchProvider: 'http' }

      // Cordis 4.0.6 routes restart through the fiber retained by its context; observe
      // the public status event rather than an own-property accessor.
      const seen: number[] = []
      const fiber = ctx.loader.resolve('web').fiber
      if (fiber === undefined) throw new Error('web entry has no fiber to observe')
      const off = ctx.on('internal/status', (changed) => {
        if (changed.entry === entry) seen.push(changed.state)
      })
      try {
        await switcher.select('codex')
      } finally {
        off()
      }

      // When `select()` resolves, the entry must already be live and its service usable.
      expect(
        fiber.state,
        'select() resolved while the web entry was not active; a caller reading ctx.web'
          + ' here sees no service. State 5 is UNLOADING: the entry is mid-restart, which is'
          + ' what the desktop app reported in issue 22.',
      ).toBe(2)
      expect((await ctx.web.search({ query: 'example' })).sources[0].title).toBe(CODEX_SEARCH_PROVIDER_ID)
      // The entry genuinely restarted; otherwise the wait above asserted nothing.
      expect(seen).toContain(5)
    } finally { await ctx.fiber.dispose() }
  })

  it('serializes rapid selections and ignores queued work after disposal', async () => {
    const { ctx, switcher, settled } = await mountSwitcher()
    try {
      await Promise.all([switcher.select('codex'), switcher.select('dsh'), switcher.select('codex')])
      await settled()
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe(CODEX_FETCH_PROVIDER_ID)
      const pending = switcher.select('dsh')
      switcher.dispose()
      await pending
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe(CODEX_FETCH_PROVIDER_ID)
    } finally { await ctx.fiber.dispose() }
  })

  it('switches both search and fetch providers when selecting Codex', async () => {
    const { ctx, switcher, settled } = await mountSwitcher()
    try {
      for (const preference of ['codex', 'dsh', 'codex'] as const) {
        await switcher.select(preference)
        await settled()
        expect(ctx.loader.resolve('web').options).toMatchObject({ id: 'web', name: 'cordis:web' })
        expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content)
          .toBe(preference === 'codex' ? CODEX_FETCH_PROVIDER_ID : 'http')
        expect((await ctx.web.search({ query: 'example' })).sources[0].title)
          .toBe(preference === 'codex' ? CODEX_SEARCH_PROVIDER_ID : 'deepseek-official')
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('hands the fetch tool to this plugin while a proxy makes the built-in provider unusable', async () => {
    const { ctx, switcher, settled } = await mountSwitcher()
    try {
      await switcher.select('dsh', { pluginFetch: true })
      await settled()
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe(CODEX_FETCH_PROVIDER_ID)
      expect((await ctx.web.search({ query: 'example' })).sources[0].title).toBe('deepseek-official')

      await switcher.select('dsh', { pluginFetch: false })
      await settled()
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe('http')
      expect((await ctx.web.search({ query: 'example' })).sources[0].title).toBe('deepseek-official')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  // A later composition can discard the entry config without firing an event.
  // Re-running the selection must restore the provider overrides.
  it('re-applies a selection whose entry config a later composition rewrote', async () => {
    const { ctx, switcher, settled } = await mountSwitcher()
    try {
      await switcher.select('codex')
      await settled()
      const entry = ctx.loader.resolve('web')
      entry.options.config = { searchProvider: 'deepseek-official', fetchProvider: 'http' }
      await switcher.select('codex')
      await settled()
      expect(entry.options.config).toMatchObject({
        searchProvider: CODEX_SEARCH_PROVIDER_ID,
        fetchProvider: CODEX_FETCH_PROVIDER_ID,
      })
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe(CODEX_FETCH_PROVIDER_ID)
    } finally { await ctx.fiber.dispose() }
  })

  it('reports an already matching configuration as applied', async () => {
    const { ctx, switcher } = await mountSwitcher()
    try {
      await switcher.select('dsh', { fetchProvider: 'dsh' })
      expect(switcher.status()).toMatchObject({ state: 'applied', configuredFetchProvider: 'http' })
    } finally { await ctx.fiber.dispose() }
  })

  it('lets explicit fetch mode override both search and proxy selection', async () => {
    const { ctx, switcher } = await mountSwitcher()
    try {
      await switcher.select('codex', { pluginFetch: true, fetchProvider: 'dsh' })
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe('http')
      expect((await ctx.web.search({ query: 'example' })).sources[0].title).toBe(CODEX_SEARCH_PROVIDER_ID)
      await switcher.select('dsh', { pluginFetch: false, fetchProvider: 'plugin' })
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe(CODEX_FETCH_PROVIDER_ID)
      await switcher.select('dsh', { pluginFetch: false, fetchProvider: 'auto' })
      expect((await ctx.web.fetch({ url: 'https://example.com' })).body.content).toBe('http')
    } finally { await ctx.fiber.dispose() }
  })

  it('reports configuration without inventing defaults or exposing raw errors', async () => {
    const ctx = new Context()
    await ctx.plugin(Loader).await()
    ctx.loader.builtins.web = WebRuntime
    await ctx.loader.root.update([{ id: 'web', name: 'cordis:web', config: {} }])
    const switcher = new SearchProviderSwitcher(ctx.loader)
    try {
      await switcher.select('codex')
      expect(switcher.status()).toEqual({ state: 'applied', configuredSearchProvider: CODEX_SEARCH_PROVIDER_ID, configuredFetchProvider: CODEX_FETCH_PROVIDER_ID })
      await switcher.select('dsh')
      expect(switcher.status()).toEqual({ state: 'applied', configuredSearchProvider: null, configuredFetchProvider: null })
      expect(ctx.loader.resolve('web').options.config).toEqual({})
    } finally { await ctx.fiber.dispose() }
  })

  it('redacts configuration and exceptions when an update fails', async () => {
    const { ctx, switcher } = await mountSwitcher()
    try {
      const entry = ctx.loader.resolve('web')
      entry.options.config = { fetchProvider: 'https://user:secret@example.com/private', secret: 'hidden' }
      vi.spyOn(entry, 'update').mockRejectedValue(new Error('credential-secret'))
      await expect(switcher.select('codex')).rejects.toThrow('credential-secret')
      expect(switcher.status()).toEqual({ state: 'failed', configuredSearchProvider: null, configuredFetchProvider: null })
    } finally { await ctx.fiber.dispose() }
  })

  it('reports a missing Web entry without exposing unrelated configuration', async () => {
    const switcher = new SearchProviderSwitcher({ entries: () => [] })
    await switcher.select('codex')
    expect(switcher.status()).toEqual({ state: 'missing', configuredSearchProvider: null, configuredFetchProvider: null })
  })

  it('unwraps Volatile config references on @deepseek-ai/dsh-web >=0.2.1-rc.2 without forcing redundant restarts', async () => {
    const { ctx, switcher } = await mountSwitcher()
    try {
      const entry = ctx.loader.resolve('web')
      await switcher.select('codex')
      const running = entry.fiber as unknown as { config?: Record<string, unknown> }
      running.config = {
        searchProvider: { get: () => CODEX_SEARCH_PROVIDER_ID },
        fetchProvider: { get: () => CODEX_FETCH_PROVIDER_ID },
      }
      const fiberUpdate = vi.spyOn(entry.fiber!, 'update')
      const entryUpdate = vi.spyOn(entry, 'update')
      await switcher.select('codex')
      expect(fiberUpdate).not.toHaveBeenCalled()
      expect(entryUpdate).not.toHaveBeenCalled()
      expect(switcher.status()).toEqual({
        state: 'applied',
        configuredSearchProvider: CODEX_SEARCH_PROVIDER_ID,
        configuredFetchProvider: CODEX_FETCH_PROVIDER_ID,
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('supports Cordis 4.3.1 settle() + snapshot without await() and fails immediately on FAILED', async () => {
    let currentState = 2
    let currentConfig: Record<string, unknown> = { searchProvider: 'deepseek-official', fetchProvider: 'http' }
    const reason = new Error('mount rejected')
    let nextSettle: { state: number; reason?: unknown } = { state: 2 }
    let failOnRestart = false

    const fakeFiber = {
      get snapshot() { return { state: currentState } },
      get config() { return currentConfig },
      settle: async () => {
        currentState = nextSettle.state
        return nextSettle
      },
      update: () => undefined,
    }
    const fakeEntry = {
      options: { id: 'web', name: '@deepseek-ai/dsh-web', config: { ...currentConfig } },
      fiber: fakeFiber,
      update: async (patch: { config: Record<string, unknown> }) => {
        fakeEntry.options.config = patch.config
        currentConfig = patch.config
        currentState = 5
        if (failOnRestart) nextSettle = { state: 3, reason }
      },
    }
    const switcher = new SearchProviderSwitcher({ entries: () => [fakeEntry as never] })
    await switcher.select('codex')
    expect(switcher.status()).toEqual({
      state: 'applied',
      configuredSearchProvider: CODEX_SEARCH_PROVIDER_ID,
      configuredFetchProvider: CODEX_FETCH_PROVIDER_ID,
    })

    failOnRestart = true
    await expect(switcher.select('dsh')).rejects.toBe(reason)
    expect(switcher.status()).toEqual({
      state: 'failed',
      configuredSearchProvider: 'deepseek-official',
      configuredFetchProvider: 'http',
    })
  })
})
