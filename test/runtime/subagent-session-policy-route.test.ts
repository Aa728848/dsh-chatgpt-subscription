import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { createSubagentSessionPolicyHandler } from '../../src/host/runtime/subagent-session-policy-route.ts'
import { SUBAGENT_SESSION_POLICY_PATH, type SubagentSessionPolicyDto } from '../../src/shared/subagent-session-policy.ts'

const POLICY: SubagentSessionPolicyDto = {
  version: 1,
  enabled: true,
  allowedModels: [{ provider: 'kimi-code', model: 'kimi-for-coding' }],
  defaultModel: { provider: 'kimi-code', model: 'kimi-for-coding' },
  allowParentFork: false,
}

function request(method: string, url: string, headers: Record<string, string> = {}, body?: string): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(body)]
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

function response(): { state: { status: number; body: string }; res: ServerResponse } {
  const state = { status: 0, body: '' }
  const res = {
    setHeader() { return undefined },
    writeHead(status: number) { state.status = status },
    end(payload?: unknown) { state.body = typeof payload === 'string' ? payload : '' },
  } as unknown as ServerResponse
  return { state, res }
}

describe('#165 会话子代理策略路由', () => {
  it('GET 用当前会话快照回答，空会话参数与未知方法分别拒绝', async () => {
    const read = vi.fn(() => POLICY)
    const handler = createSubagentSessionPolicyHandler({ read, write: vi.fn() })
    const ok = response()
    await handler(request('GET', `${SUBAGENT_SESSION_POLICY_PATH}?session=s1`, { host: '127.0.0.1:3080' }), ok.res)
    expect(ok.state.status).toBe(200)
    expect(JSON.parse(ok.state.body)).toEqual({ ok: true, value: POLICY })
    expect(read).toHaveBeenCalledWith('s1')

    const missing = response()
    await handler(request('GET', SUBAGENT_SESSION_POLICY_PATH, { host: '127.0.0.1:3080' }), missing.res)
    expect(missing.state.status).toBe(400)

    const wrongMethod = response()
    await handler(request('DELETE', SUBAGENT_SESSION_POLICY_PATH, { host: '127.0.0.1:3080' }), wrongMethod.res)
    expect(wrongMethod.state.status).toBe(405)
  })

  it('POST 只接受同源请求并写回当前会话', async () => {
    const write = vi.fn(async () => POLICY)
    const handler = createSubagentSessionPolicyHandler({ read: vi.fn(), write })
    const body = JSON.stringify({ sessionId: 's1', policy: POLICY })

    const crossOrigin = response()
    await handler(request('POST', SUBAGENT_SESSION_POLICY_PATH, { host: '127.0.0.1:3080', origin: 'https://evil.example' }, body), crossOrigin.res)
    expect(crossOrigin.state.status).toBe(403)
    expect(write).not.toHaveBeenCalled()

    const sameOrigin = response()
    await handler(request('POST', SUBAGENT_SESSION_POLICY_PATH, { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, body), sameOrigin.res)
    expect(sameOrigin.state.status).toBe(200)
    expect(write).toHaveBeenCalledWith('s1', POLICY)

    const incomplete = response()
    await handler(request('POST', SUBAGENT_SESSION_POLICY_PATH, { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, JSON.stringify({ policy: POLICY })), incomplete.res)
    expect(incomplete.state.status).toBe(400)
  })
})
