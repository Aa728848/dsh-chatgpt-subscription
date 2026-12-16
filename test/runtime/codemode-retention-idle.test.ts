// @vitest-environment node

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRetention } from '../../src/host/runtime/codemode/retention.ts'
import { DEFAULT_RETAINED_IDLE_TIMEOUT_MS, normalizeConfig } from '../../src/host/runtime/codemode/rules.ts'

const IDLE_MS = 1_000

afterEach(() => {
  vi.useRealTimers()
})

describe('codemode retention 空闲回收', () => {
  it('从最后一个活动调用结束开始计时，期间再次活动会续期', async () => {
    vi.useFakeTimers()
    const released: object[] = []
    const runtime = { retainsState: true, async run() { return { logs: [] } }, async release(owner: object) { released.push(owner) } }
    const retention = createRetention(() => runtime, { retainedIdleTimeoutMs: IDLE_MS })
    const agent = { session: { id: 'sess-idle-lease' } }

    retention.owner(agent)
    const controller = new AbortController()
    const stop = retention.trackRun({ agent, controller })
    await vi.advanceTimersByTimeAsync(IDLE_MS * 5)
    expect(released).toEqual([])
    stop()
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(released).toEqual([])
    retention.owner(agent)
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(released).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(released).toEqual([agent])
    await retention.dispose()
  })

  it('同会话多个活动调用只在最后一个结束之后才开始计时', async () => {
    vi.useFakeTimers()
    const released: object[] = []
    const runtime = { retainsState: true, async run() { return { logs: [] } }, async release(owner: object) { released.push(owner) } }
    const retention = createRetention(() => runtime, { retainedIdleTimeoutMs: IDLE_MS })
    const agent = { session: { id: 'sess-idle-parallel' } }
    retention.owner(agent)
    const first = new AbortController()
    const second = new AbortController()
    const stopFirst = retention.trackRun({ agent, controller: first })
    const stopSecond = retention.trackRun({ agent, controller: second })

    await vi.advanceTimersByTimeAsync(IDLE_MS * 2)
    expect(released).toEqual([])
    stopFirst()
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2)
    expect(released).toEqual([])
    stopSecond()
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1)
    expect(released).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(released).toEqual([agent])
    await retention.dispose()
  })

  it('到期 release 在途时 awaitIdleRelease 会等待，完成后重新 owner 可建立新环境', async () => {
    vi.useFakeTimers()
    const resolvers: Array<() => void> = []
    const released: object[] = []
    const runtime = {
      retainsState: true,
      run: async () => ({ logs: [] }),
      release: vi.fn((owner: object) => {
        released.push(owner)
        return new Promise<void>((resolve) => { resolvers.push(resolve) })
      }),
    }
    const retention = createRetention(() => runtime, { retainedIdleTimeoutMs: IDLE_MS })
    const agent = { session: { id: 'sess-idle-await' } }
    retention.owner(agent)
    const stop = retention.trackRun({ agent, controller: new AbortController() })
    stop()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(runtime.release).toHaveBeenCalledTimes(1)

    let waited = false
    const waiting = retention.awaitIdleRelease(agent).then(() => { waited = true })
    await Promise.resolve()
    expect(waited).toBe(false)
    resolvers.shift()!()
    await waiting
    expect(waited).toBe(true)

    retention.owner(agent)
    const stopAgain = retention.trackRun({ agent, controller: new AbortController() })
    stopAgain()
    await vi.advanceTimersByTimeAsync(IDLE_MS)
    expect(runtime.release).toHaveBeenCalledTimes(2)
    resolvers.shift()!()
    await retention.dispose()
  })

  it('reset 与 dispose 会取消未到期的空闲计时，dispose 后也不会误触发', async () => {
    vi.useFakeTimers()
    const released: object[] = []
    const runtime = { retainsState: true, async run() { return { logs: [] } }, async release(owner: object) { released.push(owner) } }
    const retention = createRetention(() => runtime, { retainedIdleTimeoutMs: IDLE_MS })
    const agent = { session: { id: 'sess-idle-cleanup' } }
    retention.owner(agent)
    const stop = retention.trackRun({ agent, controller: new AbortController() })
    stop()
    expect(vi.getTimerCount()).toBe(1)
    await retention.reset(agent)
    expect(released).toEqual([agent])
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2)
    expect(released).toEqual([agent])
    expect(vi.getTimerCount()).toBe(0)

    retention.owner(agent)
    const stopAgain = retention.trackRun({ agent, controller: new AbortController() })
    stopAgain()
    await retention.dispose()
    expect(released).toEqual([agent, agent])
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2)
    expect(released).toEqual([agent, agent])
  })

  it('retainedIdleTimeoutMs=0 禁用计时，其余配置由 normalizeConfig 给出默认或覆盖值', async () => {
    vi.useFakeTimers()
    const released: object[] = []
    const runtime = { retainsState: true, async run() { return { logs: [] } }, async release(owner: object) { released.push(owner) } }
    const retention = createRetention(() => runtime, { retainedIdleTimeoutMs: 0 })
    const agent = { session: { id: 'sess-idle-disabled' } }
    retention.owner(agent)
    const stop = retention.trackRun({ agent, controller: new AbortController() })
    stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(DEFAULT_RETAINED_IDLE_TIMEOUT_MS * 10)
    expect(released).toEqual([])
    await retention.dispose()
    expect(normalizeConfig({}).retainedIdleTimeoutMs).toBe(DEFAULT_RETAINED_IDLE_TIMEOUT_MS)
    expect(normalizeConfig({ retainedIdleTimeoutMs: 0 }).retainedIdleTimeoutMs).toBe(0)
    expect(normalizeConfig({ retainedIdleTimeoutMs: -1 }).retainedIdleTimeoutMs).toBe(DEFAULT_RETAINED_IDLE_TIMEOUT_MS)
    expect(() => createRetention(() => runtime, { retainedIdleTimeoutMs: -1 })).toThrow(RangeError)
  })
})
