// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  REASONING_SEED_NAME_MEMORY_KEY,
  REASONING_SEED_NAME_MEMORY_LIMIT,
  fetchReasoningSeedRoutes,
  parseReasoningSeedProvidersResponse,
  parseReasoningSeedRoutesResponse,
  readReasoningSeedNames,
  rememberReasoningSeedNames,
} from '../../src/client/features/progress-updates/reasoning-seed-catalog.ts'
import { REASONING_SEED_ROUTES_RELATIVE_PATH } from '../../src/shared/reasoning-seed-models.ts'

describe('reasoning seed catalog client', () => {
  it('keeps valid routes, drops malformed entries and deduplicates routes', () => {
    const route = {
      provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true,
    }
    expect(parseReasoningSeedRoutesResponse({
      routes: [
        route,
        { provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M4', modelName: 'duplicate', family: 'minimax-m4', legacyDefault: true },
        { provider: '', providerName: 'Bad', model: 'x', modelName: 'x', legacyDefault: false },
        { provider: 'qoder', providerName: 'Qoder', model: 'x', modelName: 'x', family: 'not-a-family', legacyDefault: false },
      ],
    })).toEqual([route])
    expect(parseReasoningSeedRoutesResponse(null)).toEqual([])
  })

  it('keeps valid provider entries and tolerates hosts that omit the list', () => {
    expect(parseReasoningSeedProvidersResponse({
      providers: [
        { id: 'qoder', name: 'Qoder', state: 'ready' },
        { id: 'qoder', name: 'Duplicate', state: 'disabled' },
        { id: 'relayone', name: ' ', state: 'failed' },
        { id: '', name: 'Bad', state: 'ready' },
        { id: 'x', name: 'X', state: 'gone' },
      ],
    })).toEqual([
      { id: 'qoder', name: 'Qoder', state: 'ready' },
      { id: 'relayone', name: 'relayone', state: 'failed' },
    ])
    expect(parseReasoningSeedProvidersResponse({ routes: [] })).toEqual([])
  })

  it('reports provider states on every catalog response', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      routes: [], providers: [{ id: 'qoder', name: 'Qoder', state: 'disabled' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    const onProviders = vi.fn()
    await fetchReasoningSeedRoutes(fetchMock, { onProviders })
    expect(onProviders).toHaveBeenCalledWith([{ id: 'qoder', name: 'Qoder', state: 'disabled' }])
  })

  it('remembers display names, survives malformed storage and stays bounded', () => {
    localStorage.setItem(REASONING_SEED_NAME_MEMORY_KEY, '{not json')
    expect(readReasoningSeedNames()).toEqual({ providers: {}, models: {} })
    const route = {
      provider: 'Qoder', providerName: 'Qoder（订阅）', model: 'MiniMax-M4', modelName: 'MiniMax M4', legacyDefault: true,
    }
    const memory = rememberReasoningSeedNames([route])
    expect(memory.providers.qoder).toBe('Qoder（订阅）')
    expect(readReasoningSeedNames().models['qoder\u0000MiniMax-M4']).toBe('MiniMax M4')

    const many = Array.from({ length: REASONING_SEED_NAME_MEMORY_LIMIT + 5 }, (_, index) => ({
      ...route, model: `m-${index}`, modelName: `M ${index}`,
    }))
    const bounded = rememberReasoningSeedNames(many)
    expect(Object.keys(bounded.models)).toHaveLength(REASONING_SEED_NAME_MEMORY_LIMIT)
    expect(bounded.models[`qoder\u0000m-${REASONING_SEED_NAME_MEMORY_LIMIT + 4}`]).toBe(`M ${REASONING_SEED_NAME_MEMORY_LIMIT + 4}`)
    localStorage.removeItem(REASONING_SEED_NAME_MEMORY_KEY)
  })

  it('requests the same-origin catalog route and surfaces HTTP failures', async () => {
    const response = new Response(JSON.stringify({ routes: [{ provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
    const fetchMock = vi.fn(async () => response) as unknown as typeof fetch
    await expect(fetchReasoningSeedRoutes(fetchMock)).resolves.toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledWith(REASONING_SEED_ROUTES_RELATIVE_PATH, expect.objectContaining({ method: 'GET' }))

    const failed = vi.fn(async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
    await expect(fetchReasoningSeedRoutes(failed)).rejects.toThrow(/503/)
  })

  it('polls while provider catalogs are still warming', async () => {
    const route = {
      provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true,
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ routes: [], pending: ['relayone'] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ routes: [route], pending: [] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))
    const onRoutes = vi.fn()
    await expect(fetchReasoningSeedRoutes(fetchMock as unknown as typeof fetch, { pollIntervalMs: 0, onRoutes }))
      .resolves.toEqual([route])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(onRoutes).toHaveBeenNthCalledWith(1, [])
    expect(onRoutes).toHaveBeenNthCalledWith(2, [route])
  })

  it('ends at the deadline when the final fetch hangs and ignores its late response', async () => {
    vi.useFakeTimers()
    try {
      let releaseLate!: (response: Response) => void
      const late = new Promise<Response>((resolve) => { releaseLate = resolve })
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ routes: [], pending: ['relayone'] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        }))
        .mockImplementationOnce(() => late)
      const onRoutes = vi.fn()
      const result = fetchReasoningSeedRoutes(fetchMock as unknown as typeof fetch, { pollIntervalMs: 1_000, onRoutes })
      const rejection = expect(result).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(20_000)
      await rejection
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(onRoutes).toHaveBeenCalledTimes(1)
      releaseLate(new Response(JSON.stringify({ routes: [], pending: [] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))
      await Promise.resolve()
      await Promise.resolve()
      expect(onRoutes).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
