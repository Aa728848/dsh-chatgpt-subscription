import { describe, expect, it, vi } from 'vitest'
import { QoderBusinessLifecycle } from '../../../src/host/providers/qoder/business-lifecycle.ts'
import type { QoderUpstreamCredential } from '../../../src/host/providers/qoder/client.ts'
import { QODER_BODY_ALPHABET, QODER_BODY_PADDING_CHAR, QODER_STD_ALPHABET } from '../../../src/host/providers/qoder/types.ts'

const credentials: QoderUpstreamCredential = {
  accessToken: 'jt-test', region: 'global', uid: 'u-1', email: null, accountName: null,
  organizationId: null, organizationTags: [], dataPolicyAgreed: false,
}

function decode(encoded: string): any {
  const reverse = new Map<string, string>()
  for (let i = 0; i < QODER_STD_ALPHABET.length; i++) reverse.set(QODER_BODY_ALPHABET[i]!, QODER_STD_ALPHABET[i]!)
  reverse.set(QODER_BODY_PADDING_CHAR, '=')
  let std = ''
  for (const char of encoded) std += reverse.get(char) ?? char
  const third = Math.floor(std.length / 3)
  const original = std.slice(std.length - third) + std.slice(third, std.length - third) + std.slice(0, third)
  return JSON.parse(Buffer.from(original, 'base64').toString('utf8'))
}

function begin(auxiliary = false): any {
  return {
    id: 'set-1', sessionId: 'wire-session-1', modelKey: 'mmodel_latest', name: '修复问题',
    product: 'cli' as const, version: '1.1.94', auxiliary, credentials,
  }
}

describe('QoderBusinessLifecycle', () => {
  it('工具补全共享 begin_at，最终只闭合一次且使用双层信封', async () => {
    const lifecycle = new QoderBusinessLifecycle()
    const first = lifecycle.begin({ ...begin(), now: () => 1_000 })
    const second = lifecycle.begin({ ...begin(), now: () => 2_000 })
    expect(second.beginAt).toBe(first.beginAt)
    const fetchFn = vi.fn(async () => new Response('success')) as unknown as typeof fetch
    await lifecycle.finish('set-1', credentials, fetchFn, 'complete', () => 3_000)
    await lifecycle.finish('set-1', credentials, fetchFn, 'complete', () => 4_000)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = (fetchFn as any).mock.calls[0]
    expect(String(url)).toBe('https://api3.qoder.sh/algo/api/v2/service/business/finish?Encode=1')
    const outer = decode(init.body)
    expect(outer.encodeVersion).toBe('1')
    const payload = JSON.parse(outer.payload)
    expect(payload.event_type).toBe('BUSINESS_FINISH')
    expect(payload.event_data.business).toEqual({
      product: 'cli', version: '1.1.94', type: 'agent', id: 'set-1', model_key: 'mmodel_latest',
      begin_at: 1_000, end_at: 3_000, stage: 'complete', name: '修复问题',
    })
  })

  it('辅助 purpose 不进入主轮次账本，abort 使用独立终态', async () => {
    const lifecycle = new QoderBusinessLifecycle()
    lifecycle.begin(begin(true))
    const fetchFn = vi.fn(async () => new Response('success')) as unknown as typeof fetch
    await lifecycle.finish('set-1', credentials, fetchFn, 'complete')
    expect(fetchFn).not.toHaveBeenCalled()
    lifecycle.begin(begin())
    await lifecycle.finish('set-1', credentials, fetchFn, 'abort')
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const outer = decode((fetchFn as any).mock.calls[0][1].body)
    expect(JSON.parse(outer.payload).event_data.business.stage).toBe('abort')
  })

  it('同一 request set 换号时按账号分别闭合 business', async () => {
    const lifecycle = new QoderBusinessLifecycle()
    const other = { ...credentials, accessToken: 'jt-other', uid: 'u-2' }
    lifecycle.begin({ ...begin(), now: () => 1_000 })
    lifecycle.begin({ ...begin(), sessionId: 'wire-session-2', credentials: other, now: () => 2_000 })
    const fetchFn = vi.fn(async () => new Response('success')) as unknown as typeof fetch

    await lifecycle.finish('set-1', credentials, fetchFn, 'abort', () => 3_000)
    await lifecycle.finish('set-1', other, fetchFn, 'complete', () => 4_000)

    expect(fetchFn).toHaveBeenCalledTimes(2)
    const sessions = (fetchFn as any).mock.calls.map((call: any[]) => {
      const outer = decode(call[1].body)
      return JSON.parse(outer.payload).event_data.session_id
    })
    expect(sessions).toEqual(['wire-session-1', 'wire-session-2'])
  })
})
