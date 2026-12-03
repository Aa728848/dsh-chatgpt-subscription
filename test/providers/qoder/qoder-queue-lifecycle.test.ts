import { describe, expect, it, vi } from 'vitest'
import {
  parseQoderQueueComment,
  QoderQueueLease,
  type QoderQueueStatus,
} from '../../../src/host/providers/qoder/queue-lifecycle.ts'
import type { QoderUpstreamCredential } from '../../../src/host/providers/qoder/client.ts'

const credentials: QoderUpstreamCredential = {
  accessToken: 'jt-test',
  region: 'global',
  uid: 'u-1',
  email: 'me@qoder.com',
  accountName: 'Me',
  organizationId: null,
  organizationTags: [],
  dataPolicyAgreed: false,
}

describe('Qoder queue lifecycle', () => {
  it('recognizes the official SSE queue comment without inventing fields', () => {
    expect(parseQoderQueueComment(
      ": Qoder queued the request for smodel (this plan's queue: p3, 284 ahead); try again in 30s",
    )).toEqual({ modelKey: 'smodel', queueType: 'p3', queueCount: 284, retryAfterSeconds: 30 })
    expect(parseQoderQueueComment(': heartbeat')).toBeUndefined()
    expect(parseQoderQueueComment('data: {}')).toBeUndefined()
  })

  it('polls with the stable request set and sends an encoded best-effort finish once', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = []
    const status: QoderQueueStatus = {
      isQueued: true,
      modelKey: 'mmodel_latest',
      queueType: 'p3',
      queueCount: 2,
      retryAfterSeconds: 10,
      serviceAvailable: true,
    }
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({
        url: String(input),
        method,
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : '',
      })
      return method === 'GET' ? Response.json(status) : new Response('')
    }) as unknown as typeof fetch
    const lease = new QoderQueueLease({
      requestSetId: 'set-1',
      requestId: 'req-1',
      sessionId: 'session-1',
      modelKey: 'mmodel_latest',
      region: 'global',
      credentials,
      fetchFn,
      now: () => 1_000,
    })
    lease.register('p3')
    await expect(lease.poll(true)).resolves.toMatchObject(status)
    await lease.finish()
    await lease.finish()

    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toContain('/algo/api/v2/service/ask/queue/status?')
    expect(calls[0]?.url).toContain('requestSetId=set-1')
    expect(calls[0]?.url).toContain('modelKey=mmodel_latest')
    expect(calls[0]?.url).toContain('queueType=p3')
    expect(calls[0]?.headers.get('x-request-id')).toBe('req-1')
    expect(calls[1]?.url).toBe('https://api3.qoder.sh/algo/api/v2/service/ask/finish?Encode=1')
    expect(calls[1]?.method).toBe('POST')
    expect(calls[1]?.headers.get('x-request-id')).toBe('set-1')
    expect(calls[1]?.body).not.toMatch(/[+/=]/)
  })
})
