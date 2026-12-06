// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { isProgressUpdatesHostPresent } from '../../src/client/features/progress-updates/host-source.ts'

interface FakeResponse {
  status: number
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
}

function fakeResponse(status: number, contentType: string, body: unknown): FakeResponse {
  return { status, headers: { get: () => contentType }, json: async () => body }
}

describe('isProgressUpdatesHostPresent', () => {
  const cases: Array<[string, FakeResponse, boolean]> = [
    ['JSON 404 视为没装', fakeResponse(404, 'application/json', { ok: false, error: 'not found' }), false],
    ['JSON 405 视为没装', fakeResponse(405, 'application/json', { ok: false }), false],
    // 网关的兜底：同样是 404，但回的是纯文本，不能据此撤 UI。
    ['纯文本 404 不算没装', fakeResponse(404, 'text/plain', 'not found'), true],
    ['200 装着', fakeResponse(200, 'application/json', { updates: [] }), true],
    ['403 装着但拒绝非 loopback', fakeResponse(403, 'application/json', { ok: false }), true],
    ['JSON 404 但正文不是错误块', fakeResponse(404, 'application/json', { updates: [] }), true],
  ]

  for (const [name, response, expected] of cases) {
    it(name, async () => {
      vi.stubGlobal('fetch', vi.fn(async () => response))
      await expect(isProgressUpdatesHostPresent()).resolves.toBe(expected)
    })
  }

  it('网络错误按装着处理', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    await expect(isProgressUpdatesHostPresent()).resolves.toBe(true)
  })
})
