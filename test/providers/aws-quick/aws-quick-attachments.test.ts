import { describe, expect, it, vi } from 'vitest'
import { readQuickUploadPath, uploadQuickTextAttachment } from '../../../src/host/providers/aws-quick/attachments.ts'
import type { QuickSession } from '../../../src/host/providers/aws-quick/outpost.ts'

const session: QuickSession = { jwt: 'test-jwt', wsHost: 'chat.desktop.quick.aws.dev', tenantUrl: 'https://chat.desktop.quick.aws.dev', surface: 'QUICK_WORK_DESKTOP_WINDOWS', provider: 'social' }

function fixture(responses: Array<() => Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, ...(init ? { init } : {}) })
    const next = responses.shift()
    if (!next) throw new Error('unexpected fetch call')
    return next()
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}

describe('AWS Quick out-of-band prompt attachment', () => {
  it('uploads, waits for DLP approval, delivers, and returns the file reference', async () => {
    const { calls, fetchFn } = fixture([
      () => new Response(JSON.stringify({ attachmentId: 'att-123' }), { status: 200 }),
      () => new Response(JSON.stringify({ dlpJobStatus: 'IN_PROGRESS' }), { status: 200 }),
      () => new Response(JSON.stringify({ dlpJobStatus: 'COMPLETED', policyAction: 'ALLOW' }), { status: 200 }),
      () => new Response(JSON.stringify({ eventResponse: { invokeAgentResponse: JSON.stringify({ api_response: { body: JSON.stringify({ path: '/data/s3files/users/u/sessions/t/workspace/attached_files/context.txt' }) } }) } }), { status: 200 }),
    ])
    const sleep = vi.fn(async () => undefined)
    const attachment = await uploadQuickTextAttachment(session, { threadId: 'thread-1', workingSessionId: 'work-1', outpostId: 'outpost-1', text: 'large conversation', name: 'context.txt' }, { fetchFn, sleep, pollIntervalMs: 1 })
    expect(attachment).toMatchObject({ type: 'file', name: 'context.txt', size: Buffer.byteLength('large conversation'), mimeType: 'text/plain', attachmentId: 'att-123', path: '/data/s3files/users/u/sessions/t/workspace/attached_files/context.txt' }); expect(attachment.contentSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(calls).toHaveLength(4)
    expect(calls[0]!.url).toContain('/integration/quick-work/upload-attachment?name=context.txt&contentType=text%2Fplain&contentLength=18')
    expect(calls[0]!.init?.method).toBe('POST')
    expect(calls[0]!.init?.body).toEqual(Buffer.from('large conversation'))
    expect(calls[1]!.url).toContain('/attachment-dlp-status?attachmentId=att-123')
    expect(sleep).toHaveBeenCalledWith(1)
    const deliverBody = JSON.parse(String(calls[3]!.init?.body)) as { eventType: string; eventBody: { invokeAgent: Record<string, unknown> } }
    expect(deliverBody.eventType).toBe('invokeAgent')
    expect(deliverBody.eventBody.invokeAgent).toMatchObject({ path: 'files/upload/thread-1', body: { attachmentId: 'att-123' }, workingSessionId: 'work-1', outpostId: 'outpost-1' })
    const headers = calls[0]!.init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer test-jwt')
    expect(headers['x-amzn-qs-internal-trace-id']).toBeTruthy()
  })

  it('rejects a blocked upload without delivering it', async () => {
    const { calls, fetchFn } = fixture([
      () => new Response(JSON.stringify({ attachmentId: 'att-bad' }), { status: 200 }),
      () => new Response(JSON.stringify({ dlpJobStatus: 'COMPLETED', policyAction: 'BLOCK' }), { status: 200 }),
    ])
    await expect(uploadQuickTextAttachment(session, { threadId: 'thread-1', text: 'secret' }, { fetchFn })).rejects.toThrow('rejected the attachment')
    expect(calls).toHaveLength(2)
  })

  it('fails instead of spinning when DLP never settles', async () => {
    const { fetchFn } = fixture([
      () => new Response(JSON.stringify({ attachmentId: 'att-wait' }), { status: 200 }),
      () => new Response(JSON.stringify({ dlpJobStatus: 'IN_PROGRESS' }), { status: 200 }),
      () => new Response(JSON.stringify({ dlpJobStatus: 'IN_PROGRESS' }), { status: 200 }),
    ])
    let now = 0
    await expect(uploadQuickTextAttachment(session, { threadId: 'thread-1', text: 'waiting' }, { fetchFn, timeoutMs: 10, pollIntervalMs: 5, now: () => now, sleep: async (ms) => { now += ms } })).rejects.toThrow('did not finish in time')
  })

  it('ignores non-path strings while unwrapping the invokeAgent response', () => {
    expect(readQuickUploadPath({ eventResponse: { invokeAgentResponse: { api_response: { body: { path: 'files/upload/context.txt' } } } } })).toBe('files/upload/context.txt')
    expect(readQuickUploadPath({ error: 'no path' })).toBeUndefined()
  })
})