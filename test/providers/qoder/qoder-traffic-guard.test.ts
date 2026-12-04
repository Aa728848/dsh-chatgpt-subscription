import { describe, expect, it } from 'vitest'
import { createQoderTrafficGuardFetch } from '../../../src/host/providers/qoder/traffic-guard.ts'
import { buildQoderCosyHeaders } from '../../../src/host/providers/qoder/cosy.ts'

const URL_GENERATE = 'https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation'
const AUTH = { authorization: 'Bearer token' }

function deferredBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('ok')) },
  })
}

describe('Qoder 生成请求守卫', () => {
  it('COSY Authorization 每次变化时仍按 Cosy-User 串行', async () => {
    let started = 0
    const baseFetch = (async () => {
      started += 1
      return new Response(deferredBody(), { status: 200 })
    }) as typeof fetch
    const guarded = createQoderTrafficGuardFetch(baseFetch, { maxConcurrency: 1, minGapMs: 0, waitMs: 1000 })
    const identity = { uid: 'same-account', rawUserInfo: '{}', machineId: '00000000-0000-4000-8000-000000000000', cosyVersion: '1.1.94', dataPolicyAgreed: true }
    const headers = () => buildQoderCosyHeaders(identity, { encodedBody: 'x', url: URL_GENERATE, accept: 'text/event-stream', withContentType: true })
    const firstHeaders = headers()
    const secondHeaders = headers()
    expect(firstHeaders.Authorization).not.toBe(secondHeaders.Authorization)
    const first = await guarded(URL_GENERATE, { method: 'POST', headers: firstHeaders })
    let secondStarted = false
    const secondPromise = guarded(URL_GENERATE, { method: 'POST', headers: secondHeaders }).then((response) => {
      secondStarted = true
      return response
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toBe(1)
    expect(secondStarted).toBe(false)
    await first.body?.cancel()
    const second = await secondPromise
    expect(secondStarted).toBe(true)
    await second.body?.cancel()
  })

  it('本地排队收到取消后立即拒绝且不占用首个响应', async () => {
    let started = 0
    const baseFetch = (async () => {
      started += 1
      return new Response(deferredBody(), { status: 200 })
    }) as typeof fetch
    const guarded = createQoderTrafficGuardFetch(baseFetch, { maxConcurrency: 1, minGapMs: 0, waitMs: 1000 })
    const first = await guarded(URL_GENERATE, { method: 'POST', headers: AUTH })
    const controller = new AbortController()
    const waiting = guarded(URL_GENERATE, { method: 'POST', headers: AUTH, signal: controller.signal })
    controller.abort(new Error('stop'))
    await expect(waiting).rejects.toThrow('stop')
    expect(started).toBe(1)
    await first.body?.cancel()
  })

  it('同一账号的第二个请求等第一个响应体关闭后才开始', async () => {
    let started = 0
    const baseFetch = (async () => {
      started += 1
      return new Response(deferredBody(), { status: 200 })
    }) as typeof fetch
    const guarded = createQoderTrafficGuardFetch(baseFetch, { maxConcurrency: 1, minGapMs: 0, waitMs: 1000 })
    const first = await guarded(URL_GENERATE, { method: 'POST', headers: AUTH })
    let secondStarted = false
    const secondPromise = guarded(URL_GENERATE, { method: 'POST', headers: AUTH }).then((response) => {
      secondStarted = true
      return response
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toBe(1)
    expect(secondStarted).toBe(false)
    await first.body?.cancel()
    const second = await secondPromise
    expect(secondStarted).toBe(true)
    await second.body?.cancel()
  })

  it('目录等非生成请求不排队', async () => {
    let started = 0
    const baseFetch = (async () => {
      started += 1
      return new Response(deferredBody(), { status: 200 })
    }) as typeof fetch
    const guarded = createQoderTrafficGuardFetch(baseFetch, { maxConcurrency: 1, minGapMs: 0, waitMs: 1000 })
    const first = await guarded('https://api3.qoder.sh/algo/api/v2/model/list', { method: 'POST', headers: AUTH })
    const second = await guarded('https://api3.qoder.sh/algo/api/v2/model/list', { method: 'POST', headers: AUTH })
    expect(started).toBe(2)
    await first.body?.cancel()
    await second.body?.cancel()
  })
})
