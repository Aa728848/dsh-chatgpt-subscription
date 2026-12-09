import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_REPORT_PATH,
  buildChatActivityEvent,
  reportChatActivity,
} from '../../../src/host/providers/workbuddy/activity-report.ts'
import type { WorkBuddyCredentials } from '../../../src/host/providers/workbuddy/token-store.ts'

function credentials(domain = 'copilot.tencent.com'): WorkBuddyCredentials {
  const intl = domain.endsWith('.ai')
  return {
    accessToken: 'token-abc',
    refreshToken: 'refresh-abc',
    expiresAt: Date.now() + 3_600_000,
    region: intl ? 'intl' : 'cn',
    domain,
    backend: intl ? 'https://www.workbuddy.ai' : 'https://copilot.tencent.com',
    uid: 'uid-1',
    nickname: 'tester',
    sourceFile: '',
    sourceMtimeMs: 0,
    source: 'desktop',
  }
}

describe('WorkBuddy activity report', () => {
  it('builds the captured chat_request_send shape with a stable device fingerprint', () => {
    const event = buildChatActivityEvent(credentials(), { now: 1234, conversationId: 'conv-1', requestId: 'req-1' })
    expect(event.eventCode).toBe('chat_request_send')
    expect(event.userId).toBe('uid-1')
    expect(event.conversationId).toBe('conv-1')
    expect(event.requestId).toBe('req-1')
    expect(event.requestModelId).toBe('deepseek-v4.1-flash')
    expect(event.ideVersion).toBe('5.11.3')
    expect(event.qimei36).toMatch(/^[0-9a-f]{36}$/)
    expect(event.machineId).toBe(buildChatActivityEvent(credentials(), { now: 9999 }).machineId)
    expect(event['codebuddy.session_id']).toBe('conv-1')
  })

  it('does not add the CN-only qimei36 fingerprint to an international account', () => {
    const event = buildChatActivityEvent(credentials('www.workbuddy.ai'))
    expect(event.ideVersion).toBe('5.11.7')
    expect(event.qimei36).toBeUndefined()
  })

  it('posts one event to the growth host with the report header family and no browser origin', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchFn = (async (url: any, init: any) => {
      calls.push({ url: String(url), init })
      return Response.json({ code: 0, msg: 'ok', data: null })
    }) as typeof fetch
    await reportChatActivity(fetchFn, credentials())
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://www.workbuddy.cn${ACTIVITY_REPORT_PATH}`)
    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers['x-user-id']).toBe('uid-1')
    expect(headers['x-domain']).toBe('www.workbuddy.cn')
    expect(headers.origin).toBeUndefined()
    expect(headers.referer).toBeUndefined()
    const body = JSON.parse(String(calls[0]!.init.body)) as Array<Record<string, unknown>>
    expect(body).toHaveLength(1)
    expect(body[0]!.eventCode).toBe('chat_request_send')
  })

  it('reports an upstream refusal without leaking the token', async () => {
    const fetchFn = (async () => new Response('{"code":500,"msg":"token-abc refused"}', { status: 500 })) as typeof fetch
    await expect(reportChatActivity(fetchFn, credentials())).rejects.toThrow(/HTTP 500/)
    await expect(reportChatActivity(fetchFn, credentials())).rejects.not.toThrow(/token-abc/)
  })
})
