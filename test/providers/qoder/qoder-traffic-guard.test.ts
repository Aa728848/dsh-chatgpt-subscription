import { describe, expect, it } from 'vitest'
import {
  QODER_GUARD_DEFAULT_MAX_CONCURRENCY,
  QODER_GUARD_DEFAULT_WAIT_MS,
  createQoderTrafficGuardFetch,
} from '../../../src/host/providers/qoder/traffic-guard.ts'

const URL_GENERATE = 'https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation'
const AUTH = { authorization: 'Bearer token' }

function deferredBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('ok')) },
  })
}

describe('Qoder 生成请求守卫', () => {
  it('默认不再把同一账号压成单车道，也不会本地等 30 秒', () => {
    expect(QODER_GUARD_DEFAULT_MAX_CONCURRENCY).toBe(2)
    expect(QODER_GUARD_DEFAULT_WAIT_MS).toBe(2_000)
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

