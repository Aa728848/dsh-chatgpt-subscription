import { describe, expect, it, vi } from 'vitest'
import { fetchReasoningSeedRoutes, parseReasoningSeedRoutesResponse } from '../../src/client/features/progress-updates/reasoning-seed-catalog.ts'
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
})
