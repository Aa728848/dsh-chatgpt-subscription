import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KimiIdleWarmup } from '../../../src/host/providers/kimi-code/idle-warmup.ts'
import { KimiCacheWaitController, defaultTimer } from '../../../src/host/providers/kimi-code/cache-wait.ts'

const minute = 60_000
const prefix = { accountId: 'a', model: 'k3', body: '{}', cached: 30_000, endpoint: 'mock' }
const empty = { jobs: [], children: { active: [], inactive: [], unknown: [], complete: true } }

function fixture() {
  const policy = { enabled: true, ttlMs: 25 * minute, minTokens: 16_384, maxCount: 1, maxMinutes: 60 }
  const config = { provider: 'kimi-code', model: 'k3' }
  const session = { id: 'idle', requestHeader: () => ({ config }) }
  const agent = { id: session.id, status: 'idle' }
  const send = vi.fn(async (_prefix: typeof prefix): Promise<'warmed' | 'account' | 'failed'> => 'warmed')
  const work = vi.fn(async () => empty)
  const report = vi.fn()
  const onWarmed = vi.fn()
  const idle = new KimiIdleWarmup({ policy: () => policy, timer: defaultTimer(), agents: { get: () => agent }, work, send, report, onWarmed })
  const wait = new KimiCacheWaitController({ idle })
  const emit = (type: string) => wait.observe(session, { type })
  const start = () => {
    emit('turn/start')
    idle.begin(session.id)?.(prefix)
    emit('turn/end')
  }
  return { policy, config, agent, work, send, report, onWarmed, wait, idle, start, emit }
}

describe('idle keepalive', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('sends once at the decision point, even on duplicate turn end', async () => {
    const { start, send, report, emit } = fixture()
    start()
    emit('turn/end')
    await vi.advanceTimersByTimeAsync(20 * minute - 1)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100 * minute)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[0]).toEqual(prefix)
    expect(report).toHaveBeenLastCalledWith('idle', 'warmed')
  })

  it.each(['turn/start', 'request/header', 'compaction/start', 'compaction/end', 'compaction/summary',
    'system/message', 'user/message', 'job/registered', 'subagent/catalog', 'session/disposed'])(
    'never revives the previous prefix after %s', async type => {
      const { start, send, emit } = fixture()
      start()
      emit(type)
      emit('turn/end')
      await vi.advanceTimersByTimeAsync(30 * minute)
      expect(send).not.toHaveBeenCalled()
    },
  )

  it.each(['disabled', 'small', 'short', 'unknown', 'busy', 'model', 'provider', 'disposed', 'failed', 'agent', 'time', 'invalid'])(
    'does not touch a prefix when %s', async why => {
      const { start, idle, wait, config, agent, policy, send, work } = fixture()
      if (why === 'disabled') policy.enabled = false
      if (why === 'time') policy.maxMinutes = 15
      if (why === 'invalid') policy.maxCount = NaN
      if (why === 'small') policy.minTokens = prefix.cached + 1
      if (why === 'short') policy.ttlMs = 5 * minute
      start()
      if (why === 'model') config.model = 'other'
      if (why === 'provider') config.provider = 'other'
      if (why === 'disposed') wait.dispose()
      if (why === 'agent') wait.disposeAgent(agent)
      if (why === 'unknown') work.mockRejectedValueOnce(new Error('unavailable'))
      if (why === 'busy') agent.status = 'running'
      if (why === 'failed') idle.begin('idle')?.()
      await vi.advanceTimersByTimeAsync(60 * minute)
      expect(send).not.toHaveBeenCalled()
    },
  )

  it('reports each confirmed touch once, including the last one before the time limit', async () => {
    const { policy, start, report, onWarmed } = fixture()
    policy.maxCount = 3
    policy.maxMinutes = 55
    const now = Date.now()
    start()
    expect(report).toHaveBeenLastCalledWith('idle', 'scheduled', now + 20 * minute)
    expect(onWarmed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20 * minute)
    expect(report).toHaveBeenLastCalledWith('idle', 'warmed', now + 40 * minute)
    await vi.advanceTimersByTimeAsync(40 * minute)
    expect(onWarmed.mock.calls).toEqual([
      ['idle', 'a', { at: now + 20 * minute, count: 1 }],
      ['idle', 'a', { at: now + 40 * minute, count: 2 }],
    ])
    expect(report).toHaveBeenLastCalledWith('idle', 'limit')
  })

  it.each(['failed', 'account', 'superseded', 'model'] as const)('does not renew on %s during replay', async why => {
    const { start, config, send, onWarmed } = fixture()
    const pending = Promise.withResolvers<'warmed' | 'failed' | 'account'>()
    send.mockReturnValueOnce(pending.promise)
    start()
    await vi.advanceTimersByTimeAsync(20 * minute)
    expect(send).toHaveBeenCalledOnce()
    if (why === 'superseded') start()
    if (why === 'model') config.model = 'other'
    pending.resolve(why === 'failed' || why === 'account' ? why : 'warmed')
    await vi.advanceTimersByTimeAsync(1)
    expect(onWarmed).not.toHaveBeenCalled()
  })

  it('invalidates an in-flight work check and only rearms on a fresh request', async () => {
    const { start, emit, work, send } = fixture()
    const pending = Promise.withResolvers<typeof empty>()
    work.mockReturnValueOnce(pending.promise)
    start()
    await vi.advanceTimersByTimeAsync(20 * minute)
    emit('compaction/start')
    emit('compaction/end')
    pending.resolve(empty)
    await vi.advanceTimersByTimeAsync(20 * minute)
    expect(send).not.toHaveBeenCalled()
    start()
    await vi.advanceTimersByTimeAsync(20 * minute)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('caps repeated touches by elapsed idle time and checks the live switch', async () => {
    const { policy, start, send } = fixture()
    policy.maxCount = 4
    policy.maxMinutes = 55
    start()
    await vi.advanceTimersByTimeAsync(90 * minute)
    expect(send).toHaveBeenCalledTimes(2)
    start()
    policy.enabled = false
    await vi.advanceTimersByTimeAsync(30 * minute)
    expect(send).toHaveBeenCalledTimes(2)
  })
})
