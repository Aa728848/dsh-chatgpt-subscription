import { describe, expect, it } from 'vitest'
import {
  WEB_ACTIVITY_MODEL,
  WEB_ACTIVITY_PATH,
  WEB_ACTIVITY_PROMPT,
  isWebConversationLimit,
  runWebActivity,
  WebActivityError,
} from '../../../src/host/providers/workbuddy/web-activity.ts'
import type { WorkBuddyCredentials } from '../../../src/host/providers/workbuddy/token-store.ts'

function credentials(domain = 'www.workbuddy.ai'): WorkBuddyCredentials {
  return {
    accessToken: 'account-token',
    refreshToken: 'refresh-abc',
    expiresAt: Date.now() + 3_600_000,
    region: 'intl',
    domain,
    backend: 'https://www.workbuddy.ai',
    uid: 'uid-1',
    nickname: 'tester',
    sourceFile: '',
    sourceMtimeMs: 0,
    source: 'desktop',
  }
}

interface Call { method: string; url: string; headers: Record<string, string>; body: any }

function envelope(data: unknown, code = 0): Response {
  return Response.json({ code, msg: code === 0 ? 'ok' : 'refused', data })
}

function makeFetch(status = 'completed'): { calls: Call[]; fetchFn: typeof fetch } {
  const calls: Call[] = []
  const fetchFn = (async (url: any, init: any) => {
    const target = String(url)
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({
      method: init?.method ?? 'GET',
      url: target,
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    if (target.endsWith(WEB_ACTIVITY_PATH)) return envelope({ id: 'conv-1' })
    if (target.endsWith('/conv-1/session')) {
      return envelope({ link: 'https://sandbox.test/acp', token: 'sandbox-token', sessionId: 'sess-1', cwd: '/workspace' })
    }
    if (target === 'https://sandbox.test/acp') {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response('data: {"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk"}}}\n\n', {
          status: 200,
          headers: { 'acp-connection-id': 'conn-1' },
        })
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: {} })
    }
    if (target.endsWith('/conv-1')) return envelope({ status })
    if (target.endsWith('/conv-1/stop') || target.endsWith('/conv-1/delete')) return envelope(null)
    throw new Error('unexpected request ' + target)
  }) as typeof fetch
  return { calls, fetchFn }
}

describe('WorkBuddy international web activity', () => {
  it('creates, runs and closes one web conversation', async () => {
    const { calls, fetchFn } = makeFetch()
    const result = await runWebActivity(credentials(), { fetchFn })
    expect(result).toMatchObject({ conversationId: 'conv-1', status: 'completed', chunks: 1 })
    const create = calls.find((call) => call.url.endsWith(WEB_ACTIVITY_PATH))
    expect(create?.body).toEqual({
      prompt: WEB_ACTIVITY_PROMPT,
      model: WEB_ACTIVITY_MODEL,
      conversationOrigin: 'workbuddy-app',
      plugins: [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }],
    })
    const sse = calls.find((call) => call.url === 'https://sandbox.test/acp' && call.method === 'GET')
    expect(sse?.headers.authorization).toBe('Bearer sandbox-token')
    const sseIndex = calls.findIndex((call) => call.url === 'https://sandbox.test/acp' && call.method === 'GET')
    const firstAcpIndex = calls.findIndex((call) => call.url === 'https://sandbox.test/acp' && call.method === 'POST')
    // The SSE GET allocates the connection id every ACP POST needs, so it must come first.
    expect(sseIndex).toBeGreaterThanOrEqual(0)
    expect(sseIndex).toBeLessThan(firstAcpIndex)
    const acp = calls.filter((call) => call.url === 'https://sandbox.test/acp' && call.method === 'POST')
    expect(acp.map((call) => call.body.method)).toEqual(['initialize', 'session/load', 'session/set_model', 'session/prompt'])
    expect(acp.every((call) => call.headers.authorization === 'Bearer sandbox-token')).toBe(true)
    expect(acp.every((call) => call.headers['acp-connection-id'] === 'conn-1')).toBe(true)
    expect(calls.some((call) => call.url.endsWith('/conv-1/stop'))).toBe(true)
    expect(calls.some((call) => call.url.endsWith('/conv-1/delete'))).toBe(false)
  })

  it('deletes a failed conversation so it cannot occupy an active slot', async () => {
    const { calls, fetchFn } = makeFetch('failed')
    await expect(runWebActivity(credentials(), { fetchFn })).rejects.toThrow(/status=failed/)
    expect(calls.some((call) => call.url.endsWith('/conv-1/stop'))).toBe(true)
    expect(calls.some((call) => call.url.endsWith('/conv-1/delete'))).toBe(true)
  })

  it('refuses a domestic account without making a request', async () => {
    let called = false
    const fetchFn = (async () => { called = true; return envelope({}) }) as typeof fetch
    await expect(runWebActivity(credentials('copilot.tencent.com'), { fetchFn })).rejects.toThrow(/international only/)
    expect(called).toBe(false)
  })

  it('recognises the active-session ceiling by business code', () => {
    expect(isWebConversationLimit(new WebActivityError('full', 10105))).toBe(true)
    expect(isWebConversationLimit(new WebActivityError('other', 10106))).toBe(false)
    expect(isWebConversationLimit(new Error('10105'))).toBe(false)
  })
})
