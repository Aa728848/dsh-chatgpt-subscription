import { describe, expect, it, vi } from 'vitest'
import {
  cacheReasoningSeedCatalog,
  listReasoningSeedRoutes,
  makeReasoningSeedRoutesRoute,
  REASONING_SEED_KNOWN_PROVIDER_NAMES,
  type ReasoningSeedCatalogReader,
} from '../../src/host/runtime/deepseek-v41-flash/routes.ts'
import { reasoningSeedProviderSupported } from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'

function reader(
  models: Record<string, readonly { id: string; name?: string }[]>,
  providerIds: readonly string[] = Object.keys(models),
): ReasoningSeedCatalogReader & { calls: string[] } {
  const calls: string[] = []
  const providers = providerIds.map((id) => ({ id, name: id === 'qoder' ? 'Qoder' : id }))
  return {
    calls,
    listProviders: () => providers,
    listModels: async (provider) => {
      calls.push(provider)
      const entries = models[provider]
      if (entries === undefined) throw new Error('catalog unavailable')
      return entries
    },
  }
}

describe('reasoning seed route catalog', () => {
  it('lists every replayable model and omits unsupported providers or blocked models', async () => {
    const catalog = reader({
      qoder: [
        { id: 'DeepSeek-Flash', name: 'DeepSeek Flash' },
        { id: 'MiniMax-M4', name: 'MiniMax M4' },
        { id: 'MiniMax-M3', name: 'MiniMax M3' },
        { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash' },
        { id: 'Qwen4-Max', name: 'Qwen4 Max' },
        { id: 'Step-5', name: 'Step 5' },
        { id: 'Kimi-K3.1-Pro', name: 'Kimi K3.1 Pro' },
        { id: 'GLM-5.4', name: 'GLM 5.4' },
        { id: 'Claude-Opus-4.5', name: 'Claude Opus 4.5' },
        { id: 'gpt-5.2', name: 'GPT-5.2' },
      ],
      'minimax-code': [
        { id: 'DeepSeek-Flash', name: 'DeepSeek Flash' },
        { id: 'MiniMax-M4', name: 'MiniMax M4' },
        { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash' },
        { id: 'MiniMax-M3', name: 'MiniMax M3' },
      ],
      'deepseek-account': [
        { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      ],
      'tencent-tokenhub': [
        { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash' },
        { id: 'MiniMax-M4', name: 'MiniMax M4' },
      ],
      opendesign: [
        { id: 'deepseek-v4.1-flash-eco', name: 'DeepSeek V4.1 Flash Eco' },
        { id: 'GLM-5.4', name: 'GLM 5.4' },
      ],
      'workbuddy-subscription': [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek V4.1 Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
        { id: 'minimax-m4', name: 'MiniMax M4' },
        { id: 'glm-5.4', name: 'GLM 5.4' },
        { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash' },
        { id: 'hy4std', name: 'Hunyuan 4' },
        { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
        { id: 'step-5', name: 'Step 5' },
        { id: 'qwen4-max', name: 'Qwen4 Max' },
        { id: 'default-model', name: 'Auto' },
        { id: 'kling-video-v3', name: 'Kling Video' },
        { id: 'gpt-6-astra', name: 'GPT 6 Astra' },
        { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { id: 'grok-4.7', name: 'Grok 4.7' },
      ],
      'command-code': [
        { id: 'minimax/minimax-m3.1-flash', name: 'MiniMax M3.1 Flash' },
      ],
    })
    const result = await listReasoningSeedRoutes(catalog)
    expect(result.failures).toEqual([])
    expect(result.routes).toEqual([
      { provider: 'qoder', providerName: 'Qoder', model: 'DeepSeek-Flash', modelName: 'DeepSeek Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
      { provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M3', modelName: 'MiniMax M3', legacyDefault: false },
      { provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M3.1-Flash', modelName: 'MiniMax M3.1 Flash', legacyDefault: false },
      { provider: 'qoder', providerName: 'Qoder', model: 'GLM-5.4', modelName: 'GLM 5.4', family: 'glm-5.4', legacyDefault: false },
      { provider: 'minimax-code', providerName: 'minimax-code', model: 'DeepSeek-Flash', modelName: 'DeepSeek Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'deepseek-account', providerName: 'deepseek-account', model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'tencent-tokenhub', providerName: 'tencent-tokenhub', model: 'minimax-m3.1-flash', modelName: 'MiniMax M3.1 Flash', legacyDefault: false },
      { provider: 'tencent-tokenhub', providerName: 'tencent-tokenhub', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
      { provider: 'opendesign', providerName: 'opendesign', model: 'deepseek-v4.1-flash-eco', modelName: 'DeepSeek V4.1 Flash Eco', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'opendesign', providerName: 'opendesign', model: 'GLM-5.4', modelName: 'GLM 5.4', family: 'glm-5.4', legacyDefault: false },
      { provider: 'workbuddy-subscription', providerName: 'workbuddy-subscription', model: 'deepseek-v4.1-flash', modelName: 'DeepSeek V4.1 Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'workbuddy-subscription', providerName: 'workbuddy-subscription', model: 'deepseek-v4.1-flash-sg', modelName: 'DeepSeek V4.1 Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'workbuddy-subscription', providerName: 'workbuddy-subscription', model: 'deepseek-v4-pro', modelName: 'DeepSeek V4 Pro', legacyDefault: false },
      { provider: 'workbuddy-subscription', providerName: 'workbuddy-subscription', model: 'minimax-m4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
      { provider: 'workbuddy-subscription', providerName: 'workbuddy-subscription', model: 'glm-5.4', modelName: 'GLM 5.4', family: 'glm-5.4', legacyDefault: false },
      { provider: 'workbuddy-subscription', providerName: 'workbuddy-subscription', model: 'minimax-m3.1-flash', modelName: 'MiniMax M3.1 Flash', legacyDefault: false },
      { provider: 'workbuddy-subscription', providerName: 'workbuddy-subscription', model: 'hy4std', modelName: 'Hunyuan 4', legacyDefault: false },
      { provider: 'command-code', providerName: 'command-code', model: 'minimax/minimax-m3.1-flash', modelName: 'MiniMax M3.1 Flash', legacyDefault: false },
    ])
    expect(result.routes.filter((route) => route.provider === 'minimax-code').map((route) => route.model)).toEqual(['DeepSeek-Flash'])
    for (const model of ['Qwen4-Max', 'Step-5', 'Kimi-K3.1-Pro', 'Claude-Opus-4.5', 'gpt-5.2']) {
      expect(result.routes.some((route) => route.model === model), model).toBe(false)
    }
    for (const model of [
      'kimi-k3.1-pro', 'step-5', 'qwen4-max', 'default-model', 'kling-video-v3',
      'gpt-6-astra', 'claude-sonnet-5', 'gemini-3.8-flash', 'grok-4.7',
    ]) {
      expect(result.routes.some((route) => route.provider === 'workbuddy-subscription' && route.model === model), model).toBe(false)
    }
    expect(catalog.calls).toContain('workbuddy-subscription')
  })

  it('offers Sub2API Chat candidates and keeps signed families out', async () => {
    const catalog = reader({
      sub2api: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'glm-5.4', name: 'GLM 5.4' },
        { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
        { id: 'gpt-6-astra', name: 'GPT 6 Astra' },
      ],
    })
    const result = await listReasoningSeedRoutes(catalog)
    expect(result.routes).toEqual([
      { provider: 'sub2api', providerName: 'sub2api', model: 'deepseek-v4.1-flash', modelName: 'DeepSeek V4.1 Flash', family: 'deepseek-v41-flash', legacyDefault: true },
      { provider: 'sub2api', providerName: 'sub2api', model: 'glm-5.4', modelName: 'GLM 5.4', family: 'glm-5.4', legacyDefault: false },
    ])
    expect(result.providers).toContainEqual({ id: 'sub2api', name: 'sub2api', state: 'ready' })
  })

  it('honors the runtime provider gate and isolates one failing catalog', async () => {
    const catalog = reader({
      'command-code': [{ id: 'deepseek/deepseek-v4.1-flash' }],
      qoder: [{ id: 'MiniMax-M4' }],
    }, ['command-code', 'relayone', 'qoder'])
    const denied = await listReasoningSeedRoutes(catalog, { allowProvider: (provider) => provider !== 'command-code' })
    expect(denied.routes.map((route) => route.provider)).toEqual(['qoder'])
    expect(denied.failures).toEqual(['relayone'])
    expect(catalog.calls).toContain('qoder')

    const allowed = await listReasoningSeedRoutes(catalog, { allowProvider: () => true })
    expect(allowed.routes.some((route) => route.provider === 'command-code')).toBe(true)
    expect(allowed.failures).toEqual(['relayone'])
    expect(allowed.pending).toEqual([])
  })

  it('bounds a slow catalog and reports it as pending without blocking fast providers', async () => {
    const never = new Promise<never>(() => undefined)
    const catalog: ReasoningSeedCatalogReader = {
      listProviders: () => [{ id: 'qoder', name: 'Qoder' }, { id: 'relayone', name: 'RelayOne' }],
      listModels: async (provider) => provider === 'qoder' ? [{ id: 'MiniMax-M4' }] : never,
    }
    const result = await listReasoningSeedRoutes(catalog, { timeoutMs: 5 })
    expect(result.routes.map((route) => route.model)).toEqual(['MiniMax-M4'])
    expect(result.failures).toEqual([])
    expect(result.pending).toEqual(['relayone'])

    const response = { writeHead: vi.fn(), end: vi.fn() }
    await makeReasoningSeedRoutesRoute(catalog, { timeoutMs: 5 }).handler({} as never, response as never)
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'cache-control': 'no-store' }))
    expect(JSON.parse(String(response.end.mock.calls[0]?.[0]))).toMatchObject({
      ok: true,
      routes: [{ provider: 'qoder', model: 'MiniMax-M4' }],
      failures: [],
      pending: ['relayone'],
    })
    expect(JSON.parse(String(response.end.mock.calls[0]?.[0])).providers).toEqual(expect.arrayContaining([
      { id: 'qoder', name: 'Qoder', state: 'ready' },
      { id: 'relayone', name: 'RelayOne', state: 'pending' },
    ]))
  })

  it('reports provider states and names turned-off own lines instead of dropping them', async () => {
    const catalog = reader({ qoder: [{ id: 'MiniMax-M4' }] }, ['qoder', 'relayone', 'command-code', 'kimi-code'])
    const result = await listReasoningSeedRoutes(catalog, { allowProvider: (provider) => provider !== 'command-code' })
    const byId = new Map(result.providers.map((provider) => [provider.id, provider]))
    expect(byId.get('qoder')).toEqual({ id: 'qoder', name: 'Qoder', state: 'ready' })
    expect(byId.get('relayone')?.state).toBe('failed')
    expect(byId.get('command-code')?.state).toBe('blocked')
    expect(byId.get('workbuddy-subscription')).toEqual({
      id: 'workbuddy-subscription', name: REASONING_SEED_KNOWN_PROVIDER_NAMES['workbuddy-subscription'], state: 'disabled',
    })
    expect(byId.get('qianwen-token-plan')?.state).toBe('disabled')
    // A registered line is listed once with its live state, never also as disabled.
    expect(result.providers.filter((provider) => provider.id === 'qoder')).toHaveLength(1)
    expect(byId.has('kimi-code')).toBe(false)
  })

  it('names only seed-capable providers in the turned-off table', () => {
    for (const id of Object.keys(REASONING_SEED_KNOWN_PROVIDER_NAMES)) {
      expect(reasoningSeedProviderSupported(id), id).toBe(true)
      expect(REASONING_SEED_KNOWN_PROVIDER_NAMES[id]?.trim(), id).not.toBe('')
    }
    expect(REASONING_SEED_KNOWN_PROVIDER_NAMES.sub2api).toBe('Sub2API')
  })

  it('deduplicates catalog reads and prevents invalidated work from backfilling', async () => {
    type Models = readonly { id: string; name?: string }[]
    let releaseOld!: (models: Models) => void
    const old = new Promise<Models>((resolve) => { releaseOld = resolve })
    let calls = 0
    const catalog: ReasoningSeedCatalogReader = {
      listProviders: () => [{ id: 'qoder' }],
      listModels: async () => {
        calls += 1
        return calls === 1 ? old : [{ id: 'new' }]
      },
    }
    const cache = cacheReasoningSeedCatalog(catalog, { ttlMs: 60_000 })
    const first = cache.reader.listModels('qoder')
    const duplicate = cache.reader.listModels('qoder')
    await Promise.resolve()
    expect(calls).toBe(1)

    cache.invalidate()
    const refreshed = cache.reader.listModels('qoder')
    await Promise.resolve()
    expect(calls).toBe(2)
    releaseOld([{ id: 'old' }])
    await expect(first).resolves.toEqual([{ id: 'old' }])
    await expect(duplicate).resolves.toEqual([{ id: 'old' }])
    await expect(refreshed).resolves.toEqual([{ id: 'new' }])
    await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'new' }])
    expect(calls).toBe(2)
  })

  it('refreshes a cached catalog after its ttl', async () => {
    vi.useFakeTimers()
    try {
      const listModels = vi.fn(async () => [{ id: 'MiniMax-M4' }])
      const cache = cacheReasoningSeedCatalog({
        listProviders: () => [{ id: 'qoder' }],
        listModels,
      }, { ttlMs: 1_000 })
      await cache.reader.listModels('qoder')
      await cache.reader.listModels('qoder')
      expect(listModels).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_001)
      await cache.reader.listModels('qoder')
      expect(listModels).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a stale in-flight read and ignores the abandoned result', async () => {
    vi.useFakeTimers()
    try {
      type Models = readonly { id: string; name?: string }[]
      let releaseOld!: (models: Models) => void
      const old = new Promise<Models>((resolve) => { releaseOld = resolve })
      let calls = 0
      const cache = cacheReasoningSeedCatalog({
        listProviders: () => [{ id: 'qoder' }],
        listModels: async () => {
          calls += 1
          return calls === 1 ? old : [{ id: 'new' }]
        },
      }, { ttlMs: 60_000, inFlightTtlMs: 1_000 })
      const first = cache.reader.listModels('qoder')
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1_001)
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'new' }])
      releaseOld([{ id: 'old' }])
      await expect(first).resolves.toEqual([{ id: 'old' }])
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'new' }])
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('serves an expired snapshot while refreshing it in the background', async () => {
    vi.useFakeTimers()
    try {
      type Models = readonly { id: string; name?: string }[]
      let releaseRefresh!: (models: Models) => void
      const refresh = new Promise<Models>((resolve) => { releaseRefresh = resolve })
      let calls = 0
      const cache = cacheReasoningSeedCatalog({
        listProviders: () => [{ id: 'qoder', name: 'Qoder' }],
        listModels: async () => {
          calls += 1
          return calls === 1 ? [{ id: 'old' }] : refresh
        },
      }, { ttlMs: 1_000, inFlightTtlMs: 1_000 })
      await cache.reader.listModels('qoder')
      await vi.advanceTimersByTimeAsync(1_001)

      const stale = await listReasoningSeedRoutes(cache.reader, { timeoutMs: 5 })
      expect(stale.routes.map((route) => route.model)).toEqual(['old'])
      expect(stale.pending).toEqual(['qoder'])
      releaseRefresh([{ id: 'new' }])
      await refresh
      await Promise.resolve()
      await Promise.resolve()

      const refreshed = await listReasoningSeedRoutes(cache.reader, { timeoutMs: 5 })
      expect(refreshed.routes.map((route) => route.model)).toEqual(['new'])
      expect(refreshed.pending).toEqual([])
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('caps retries while every catalog read remains hung', async () => {
    vi.useFakeTimers()
    try {
      type Models = readonly { id: string; name?: string }[]
      let releaseFirst!: (models: Models) => void
      let releaseSecond!: (models: Models) => void
      const firstRead = new Promise<Models>((resolve) => { releaseFirst = resolve })
      const secondRead = new Promise<Models>((resolve) => { releaseSecond = resolve })
      let calls = 0
      const cache = cacheReasoningSeedCatalog({
        listProviders: () => [{ id: 'qoder' }],
        listModels: async () => {
          calls += 1
          return calls === 1 ? firstRead : secondRead
        },
      }, { ttlMs: 60_000, inFlightTtlMs: 1_000 })
      const first = cache.reader.listModels('qoder')
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(1_001)
      const second = cache.reader.listModels('qoder')
      await Promise.resolve()
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(1_001)
      expect(cache.reader.listModels('qoder')).toBe(second)
      await Promise.resolve()
      expect(calls).toBe(2)
      expect(cache.reader.pending?.('qoder')).toBe(true)

      releaseSecond([{ id: 'new' }])
      await expect(second).resolves.toEqual([{ id: 'new' }])
      releaseFirst([{ id: 'old' }])
      await expect(first).resolves.toEqual([{ id: 'old' }])
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'new' }])
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('backs off a failed background refresh instead of restarting on every poll', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const cache = cacheReasoningSeedCatalog({
        listProviders: () => [{ id: 'qoder' }],
        listModels: async () => {
          calls += 1
          if (calls === 1) return [{ id: 'old' }]
          if (calls === 2) throw new Error('catalog unavailable')
          return [{ id: 'new' }]
        },
      }, { ttlMs: 1_000, inFlightTtlMs: 1_000 })
      await cache.reader.listModels('qoder')
      await vi.advanceTimersByTimeAsync(1_001)
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'old' }])
      await vi.runAllTimersAsync()
      expect(calls).toBe(2)
      expect(cache.reader.pending?.('qoder')).toBe(false)
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'old' }])
      await vi.advanceTimersByTimeAsync(500)
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'old' }])
      expect(calls).toBe(2)
      await vi.advanceTimersByTimeAsync(500)
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'old' }])
      await vi.runAllTimersAsync()
      await expect(cache.reader.listModels('qoder')).resolves.toEqual([{ id: 'new' }])
      expect(calls).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
