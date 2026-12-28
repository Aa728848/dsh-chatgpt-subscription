import { adoptSessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  CACHE_WAIT_DECISION_MS,
  CACHE_WAIT_WARMUP_ENV,
  KimiCacheWaitController,
  cacheWaitWarmupEnabled,
  createCacheWaitWorkReader,
  evaluateCacheWait,
  installKimiCacheWait,
  resolveCacheWaitWarmupEnabled,
  type CacheWaitSession,
  type CacheWaitTimer,
  type CacheWaitWorkReader,
} from '../../../src/host/providers/kimi-code/cache-wait.ts'
import { CACHE_TTL_MS, MIN_TOKENS_TO_HINT } from '../../../src/host/providers/kimi-code/cache-hint.ts'

class ManualClock {
  now = 0
  private sequence = 0
  private jobs: Array<{ id: number; at: number; callback: () => void }> = []
  readonly timer: CacheWaitTimer = {
    set: (callback, delayMs) => {
      const id = ++this.sequence
      this.jobs.push({ id, at: this.now + delayMs, callback })
      return id
    },
    clear: (handle) => {
      this.jobs = this.jobs.filter(job => job.id !== handle)
    },
  }

  get pending(): number {
    return this.jobs.length
  }

  get nextAt(): number | undefined {
    return this.jobs.length === 0 ? undefined : Math.min(...this.jobs.map(job => job.at))
  }

  advance(ms: number): void {
    const target = this.now + ms
    for (;;) {
      this.jobs.sort((a, b) => a.at - b.at || a.id - b.id)
      const next = this.jobs[0]
      if (next === undefined || next.at > target) break
      this.jobs.shift()
      this.now = next.at
      next.callback()
    }
    this.now = target
  }
}

function session(id: string, provider?: string): CacheWaitSession {
  return {
    id,
    requestHeader: () => provider === undefined ? undefined : { config: { provider } },
  }
}

const PARENT = 'parent-cache-wait'
const CHILD = 'child-cache-wait'

function catalog() {
  return { type: 'subagent/catalog', data: { version: 0, childId: CHILD, childCreatedAt: 0, mode: 'continuable', label: 'child' } }
}

function turn(type: 'turn/start' | 'turn/end', turnNumber = 1) {
  return { type, data: { turn: turnNumber, ...(type === 'turn/end' ? { reason: { kind: 'completed' } } : {}) } }
}

function harness(options: {
  warmup?: boolean | (() => boolean)
  totalTokens?: number
  provider?: string
  enablePolicy?: boolean
  steerError?: Error
  keepalive?: (sessionId: string, provider: string) => Promise<boolean>
  onWorkSettled?: (sessionId: string) => void
  authoritativeWork?: CacheWaitWorkReader
  externalWork?: (sessionId: string) => boolean
  logger?: { info?: (message: string) => void; warn: (message: string) => void }
} = {}) {
  const clock = new ManualClock()
  const activity = {
    lastActiveAt: 0,
    totalTokens: options.totalTokens ?? MIN_TOKENS_TO_HINT,
  }
  const agent = {
    id: PARENT,
    steer: options.steerError === undefined
      ? vi.fn()
      : vi.fn(() => { throw options.steerError }),
  }
  const controller = new KimiCacheWaitController({
    now: () => clock.now,
    timer: clock.timer,
    warmup: options.warmup,
    ...(options.keepalive === undefined ? {} : { keepalive: options.keepalive }),
    ...(options.onWorkSettled === undefined ? {} : { onWorkSettled: options.onWorkSettled }),
    ...(options.authoritativeWork === undefined ? {} : { authoritativeWork: options.authoritativeWork }),
    ...(options.externalWork === undefined ? {} : { externalWork: options.externalWork }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    agents: { get: id => id === PARENT ? agent : undefined },
    activity: () => activity,
    ...(options.enablePolicy === true && options.provider !== undefined
      ? { overrides: { [options.provider]: { waitWarmup: true, ttlMs: 600_000 } } }
      : {}),
  })
  const parent = session(PARENT, options.provider ?? 'kimi-code')
  return { clock, activity, agent, controller, parent }
}

function activeChild(): Awaited<ReturnType<CacheWaitWorkReader>> {
  return { children: { active: [CHILD], inactive: [], unknown: [], complete: true }, jobs: [] }
}

function noChildren(): Awaited<ReturnType<CacheWaitWorkReader>> {
  return { children: { active: [], inactive: [CHILD], unknown: [], complete: true }, jobs: [] }
}

describe('evaluateCacheWait', () => {
  it('schedules from the parent model activity, never from the child start', () => {
    expect(evaluateCacheWait({
      waiting: true,
      hasChildren: true,
      now: 10 * 60 * 1000,
      lastActiveAt: 0,
      warmupEnabled: false,
    })).toEqual({ kind: 'schedule', delayMs: 10 * 60 * 1000 })
  })

  it('does nothing while the parent works or no child is pending', () => {
    expect(evaluateCacheWait({ waiting: false, hasChildren: true, now: 0, lastActiveAt: 0, warmupEnabled: true }).kind).toBe('none')
    expect(evaluateCacheWait({ waiting: true, hasChildren: false, now: 0, lastActiveAt: 0, warmupEnabled: true }).kind).toBe('none')
  })

  it('allows cold recovery when disabled or after TTL, without treating it as failure', () => {
    expect(evaluateCacheWait({
      waiting: true, hasChildren: true, now: CACHE_WAIT_DECISION_MS, lastActiveAt: 0,
      totalTokens: MIN_TOKENS_TO_HINT, warmupEnabled: false,
    }).kind).toBe('cold')
    expect(evaluateCacheWait({
      waiting: true, hasChildren: true, now: CACHE_TTL_MS, lastActiveAt: 0,
      totalTokens: MIN_TOKENS_TO_HINT, warmupEnabled: true,
    }).kind).toBe('cold')
  })

  it('warms contexts of any size by default when enabled and not failed', () => {
    const base = {
      waiting: true, hasChildren: true, now: CACHE_WAIT_DECISION_MS, lastActiveAt: 0,
      totalTokens: 1_000, warmupEnabled: true,
    }
    expect(evaluateCacheWait(base).kind).toBe('warmup')
    expect(evaluateCacheWait({ ...base, totalTokens: undefined }).kind).toBe('warmup')
    expect(evaluateCacheWait({ ...base, warmupFailed: true }).kind).toBe('cold')
    expect(evaluateCacheWait({ ...base, minWarmupTokens: MIN_TOKENS_TO_HINT, totalTokens: MIN_TOKENS_TO_HINT - 1 }).kind).toBe('cold')
  })
})

describe('KimiCacheWaitController', () => {
  it('arms only when the parent becomes idle with pending children, and cancels on new work', () => {
    const h = harness()
    h.controller.observe(h.parent, catalog())
    expect(h.clock.pending).toBe(0)
    h.controller.observe(h.parent, turn('turn/end'))
    expect(h.controller.snapshot(PARENT)).toMatchObject({ waiting: true, childCount: 1, scheduled: true })
    expect(h.clock.nextAt).toBe(CACHE_WAIT_DECISION_MS)

    h.controller.observe(h.parent, turn('turn/start'))
    expect(h.clock.pending).toBe(0)
    expect(h.controller.snapshot(PARENT).waiting).toBe(false)
  })

  it('re-arms from later real model activity instead of the original dispatch time', () => {
    const h = harness()
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.clock.advance(5 * 60 * 1000)
    h.controller.observe(h.parent, turn('turn/start'))
    h.activity.lastActiveAt = 12 * 60 * 1000
    h.clock.now = h.activity.lastActiveAt
    h.controller.observe(h.parent, turn('turn/end', 2))
    expect(h.clock.nextAt).toBe(h.activity.lastActiveAt + CACHE_WAIT_DECISION_MS)
  })

  it('uses the cold path when warmup is disabled without injecting any request or creating another timer', () => {
    const h = harness({ warmup: false })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.clock.advance(CACHE_WAIT_DECISION_MS)
    expect(h.agent.steer).not.toHaveBeenCalled()
    expect(h.controller.snapshot(PARENT)).toMatchObject({ handled: true, lastDecision: 'cold', scheduled: false })
    expect(h.clock.pending).toBe(0)
  })

  it('continuously warms every 20 minutes while children remain running and admits its message through the Session boundary', () => {
    const h = harness({ warmup: true, totalTokens: 12_000 })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.clock.advance(CACHE_WAIT_DECISION_MS)
    expect(h.agent.steer).toHaveBeenCalledTimes(1)
    expect(h.controller.snapshot(PARENT)).toMatchObject({ warmupUsed: true, warmupCount: 1, lastDecision: 'warmup' })
    expect(() => adoptSessionEvent({
      type: 'user/message', seq: 0 as never, time: 0, surfaceOp: 'append', data: h.agent.steer.mock.calls[0]![0] as never,
    } as never)).not.toThrow()

    // The warmup turn itself completes while the child is still running: it must
    // re-arm the 20-minute timer and fire a second keepalive warmup at 40m.
    h.controller.observe(h.parent, turn('turn/start', 2))
    h.activity.lastActiveAt = h.clock.now
    h.controller.observe(h.parent, turn('turn/end', 2))
    expect(h.controller.snapshot(PARENT)).toMatchObject({ waiting: true, scheduled: true, warmupCount: 1 })
    expect(h.clock.nextAt).toBe(2 * CACHE_WAIT_DECISION_MS)

    h.clock.advance(CACHE_WAIT_DECISION_MS)
    expect(h.agent.steer).toHaveBeenCalledTimes(2)
    expect(h.controller.snapshot(PARENT)).toMatchObject({ warmupUsed: true, warmupCount: 2, lastDecision: 'warmup' })

    // Third cycle at 60m while the child still runs.
    h.controller.observe(h.parent, turn('turn/start', 3))
    h.activity.lastActiveAt = h.clock.now
    h.controller.observe(h.parent, turn('turn/end', 3))
    h.clock.advance(CACHE_WAIT_DECISION_MS)
    expect(h.agent.steer).toHaveBeenCalledTimes(3)
    expect(h.controller.snapshot(PARENT).warmupCount).toBe(3)
  })

  it('keeps one warmup batch alive across dependency-wave gaps and releases it when the swarm drains', () => {
    let queueActive = true
    const settled = vi.fn()
    const h = harness({
      warmup: true, totalTokens: 12_000, externalWork: () => queueActive, onWorkSettled: settled,
    })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    expect(h.controller.snapshot(PARENT)).toMatchObject({ childCount: 1, scheduled: true })

    // The last member of wave one settled, but the queue is about to start wave two.
    h.controller.settleChild({ id: CHILD })
    expect(h.controller.pendingWork(PARENT)).toBe(true)
    expect(h.controller.snapshot(PARENT)).toMatchObject({ childCount: 0, scheduled: true })
    expect(settled).not.toHaveBeenCalled()
    expect(h.clock.nextAt).toBe(CACHE_WAIT_DECISION_MS)

    h.clock.advance(CACHE_WAIT_DECISION_MS)
    expect(h.agent.steer).toHaveBeenCalledTimes(1)

    queueActive = false
    h.controller.refreshExternalWork(PARENT)
    expect(h.controller.pendingWork(PARENT)).toBe(false)
    expect(h.controller.snapshot(PARENT).scheduled).toBe(false)
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('does not warm a session that is not on Kimi, and respects a live warmup getter', () => {
    let liveEnabled = true
    const dynamic = harness({ warmup: () => liveEnabled, totalTokens: 8_000 })
    dynamic.controller.observe(dynamic.parent, catalog())
    dynamic.controller.observe(dynamic.parent, turn('turn/end'))
    liveEnabled = false
    dynamic.clock.advance(CACHE_WAIT_DECISION_MS)
    expect(dynamic.agent.steer).not.toHaveBeenCalled()
    expect(dynamic.controller.snapshot(PARENT).lastDecision).toBe('cold')

    const other = harness({ warmup: true, provider: 'codex-chatgpt' })
    other.controller.observe(other.parent, catalog())
    other.controller.observe(other.parent, turn('turn/end'))
    expect(other.clock.pending).toBe(0)
  })

  it('warms another provider only after an explicit TTL and waitWarmup policy', () => {
    const h = harness({ provider: 'step-code', enablePolicy: true })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    expect(h.clock.nextAt).toBe(300_000)
    h.clock.advance(300_000)
    expect(h.agent.steer).toHaveBeenCalledTimes(1)
    expect(h.controller.snapshot(PARENT).lastDecision).toBe('warmup')
  })

  it('announces one drained batch when the last child settles', () => {
    const onWorkSettled = vi.fn()
    const h = harness({ onWorkSettled })
    h.controller.observe(h.parent, catalog())
    h.controller.settleChild({ id: CHILD })
    expect(onWorkSettled).toHaveBeenCalledWith(PARENT)
    h.controller.settleChild({ id: CHILD })
    expect(onWorkSettled).toHaveBeenCalledTimes(1)
  })

  it('cancels waiting when the child settles, including a durable settlement notice', () => {
    const h = harness()
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    expect(h.clock.pending).toBe(1)
    h.controller.observe(h.parent, {
      type: 'user/message',
      data: { message: { source: { kind: 'subagent-settled', senderSessionId: CHILD } } },
    })
    expect(h.controller.snapshot(PARENT).childCount).toBe(0)
    expect(h.clock.pending).toBe(0)
  })

  it('uses a successful Claude cache touch instead of steering a synthetic turn', async () => {
    const keepalive = vi.fn(async () => true)
    const h = harness({ provider: 'claude-subscription', keepalive })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.clock.advance(55 * 60_000)
    await vi.waitFor(() => expect(keepalive).toHaveBeenCalledWith(PARENT, 'claude-subscription'))
    expect(h.agent.steer).not.toHaveBeenCalled()
    expect(h.controller.snapshot(PARENT)).toMatchObject({ warmupUsed: true, warmupCount: 1, lastDecision: 'warmup' })
    await vi.waitFor(() => expect(h.clock.nextAt).toBe(110 * 60_000))
    h.clock.advance(55 * 60_000)
    await vi.waitFor(() => expect(keepalive).toHaveBeenCalledTimes(2))
    expect(h.agent.steer).not.toHaveBeenCalled()
    h.controller.settleChild({ id: CHILD })
    expect(h.clock.pending).toBe(0)
  })

  it.each([false, true])('falls back to steer when cache touch is unavailable (reject=%s)', async (reject) => {
    const keepalive = vi.fn(async () => { if (reject) throw new Error('touch unavailable'); return false })
    const h = harness({ provider: 'claude-subscription', keepalive })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.clock.advance(55 * 60_000)
    await vi.waitFor(() => expect(h.agent.steer).toHaveBeenCalledTimes(1))
    expect(keepalive).toHaveBeenCalledTimes(1)
    expect(h.controller.snapshot(PARENT).warmupCount).toBe(1)
  })

  it('ignores a late cache-touch completion after the child has settled', async () => {
    let finish: ((value: boolean) => void) | undefined
    const keepalive = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
    const h = harness({ provider: 'claude-subscription', keepalive })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.clock.advance(55 * 60_000)
    await vi.waitFor(() => expect(keepalive).toHaveBeenCalledTimes(1))
    h.controller.settleChild({ id: CHILD })
    finish?.(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(h.agent.steer).not.toHaveBeenCalled()
    expect(h.controller.snapshot(PARENT).childCount).toBe(0)
  })

  it('passes the current model when looking up the parent activity', () => {
    const clock = new ManualClock()
    const agent = { id: PARENT, steer: vi.fn() }
    const activity = vi.fn(() => undefined)
    const controller = new KimiCacheWaitController({
      now: () => clock.now, timer: clock.timer, warmup: true,
      agents: { get: () => agent }, activity,
    })
    const parent = { ...session(PARENT, 'kimi-code'), requestHeader: () => ({ config: { provider: 'kimi-code', model: 'k3.1-pro' } }) }
    controller.observe(parent, catalog())
    controller.observe(parent, turn('turn/end'))
    expect(activity).toHaveBeenCalledWith(PARENT, 'kimi-code', 'k3.1-pro')
    expect(clock.pending).toBe(0)
    controller.dispose()
  })

  it('contains warmup failures and refuses a second attempt in the same batch', () => {
    const warn = vi.fn()
    const clock = new ManualClock()
    const agent = { id: PARENT, steer: vi.fn(() => { throw new Error('closed') }) }
    const controller = new KimiCacheWaitController({
      now: () => clock.now, timer: clock.timer, warmup: true,
      agents: { get: () => agent },
      activity: () => ({ lastActiveAt: 0, totalTokens: MIN_TOKENS_TO_HINT }),
      logger: { warn },
    })
    const parent = session(PARENT, 'kimi-code')
    controller.observe(parent, catalog())
    controller.observe(parent, turn('turn/end'))
    clock.advance(CACHE_WAIT_DECISION_MS)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(controller.snapshot(PARENT)).toMatchObject({ warmupUsed: true, warmupCount: 0, lastDecision: 'warmup', scheduled: false })
    expect(clock.pending).toBe(0)
  })

  it('disposes timers and session links', () => {
    const h = harness()
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.controller.dispose()
    expect(h.clock.pending).toBe(0)
    expect(h.controller.snapshot(PARENT).childCount).toBe(0)
  })
})

describe('authoritative pending-work reconciliation (#172)', () => {
  it('drops a stale child at turn/end and never schedules a warmup', async () => {
    const onWorkSettled = vi.fn()
    const h = harness({ authoritativeWork: async () => noChildren(), onWorkSettled })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))

    await vi.waitFor(() => expect(h.controller.snapshot(PARENT).childCount).toBe(0))
    expect(h.clock.pending).toBe(0)
    expect(onWorkSettled).toHaveBeenCalledTimes(1)
    expect(h.controller.snapshot(PARENT)).toMatchObject({
      scheduled: false,
      lastSettledReason: 'reconciled',
      children: [],
      jobs: [],
    })
    h.clock.advance(2 * CACHE_WAIT_DECISION_MS)
    expect(h.agent.steer).not.toHaveBeenCalled()
  })

  it('drops a stale background job at turn/end and never schedules a warmup', async () => {
    const h = harness({
      authoritativeWork: async () => ({
        children: { active: [], inactive: [], unknown: [], complete: true },
        jobs: [],
      }),
    })
    h.controller.observe(h.parent, {
      type: 'job/registered',
      data: { jobId: 'job-stale', owner: PARENT, kind: 'bash', label: 'build', startedAt: 0 },
    })
    h.controller.observe(h.parent, turn('turn/end'))

    await vi.waitFor(() => expect(h.controller.snapshot(PARENT).jobCount).toBe(0))
    expect(h.clock.pending).toBe(0)
    h.clock.advance(2 * CACHE_WAIT_DECISION_MS)
    expect(h.agent.steer).not.toHaveBeenCalled()
  })

  it('re-checks at the timer deadline and warms once while the child is still running', async () => {
    const authoritativeWork = vi.fn(async () => activeChild())
    const h = harness({ authoritativeWork })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))

    await vi.waitFor(() => expect(h.clock.pending).toBe(1))
    expect(h.clock.nextAt).toBe(CACHE_WAIT_DECISION_MS)
    h.clock.advance(CACHE_WAIT_DECISION_MS)
    await vi.waitFor(() => expect(h.agent.steer).toHaveBeenCalledTimes(1))
    expect(authoritativeWork).toHaveBeenCalledTimes(2)
  })

  it('cancels an armed timer when the deadline read proves the child already settled', async () => {
    let running = true
    const h = harness({ authoritativeWork: async () => running ? activeChild() : noChildren() })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    await vi.waitFor(() => expect(h.clock.pending).toBe(1))

    running = false
    h.clock.advance(CACHE_WAIT_DECISION_MS)
    await vi.waitFor(() => expect(h.controller.snapshot(PARENT).childCount).toBe(0))
    expect(h.clock.pending).toBe(0)
    expect(h.agent.steer).not.toHaveBeenCalled()
  })

  it('settles a child even after its reverse parent index was lost', () => {
    const onWorkSettled = vi.fn()
    const h = harness({ onWorkSettled })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    expect(h.clock.pending).toBe(1)
    ;(h.controller as unknown as { parentByChild: Map<string, string> }).parentByChild.clear()

    h.controller.settleChild({ id: CHILD })
    h.controller.settleChild({ id: CHILD })
    expect(h.controller.snapshot(PARENT)).toMatchObject({ childCount: 0, scheduled: false })
    expect(h.clock.pending).toBe(0)
    expect(onWorkSettled).toHaveBeenCalledTimes(1)
  })

  it('ignores an authoritative result invalidated by a newer turn', async () => {
    let finish: ((work: Awaited<ReturnType<CacheWaitWorkReader>>) => void) | undefined
    const h = harness({ authoritativeWork: () => new Promise(resolve => { finish = resolve }) })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    h.controller.observe(h.parent, turn('turn/start', 2))
    finish?.(activeChild())
    await Promise.resolve()
    await Promise.resolve()

    expect(h.clock.pending).toBe(0)
    expect(h.controller.snapshot(PARENT)).toMatchObject({ waiting: false, authorityPending: false })
    expect(h.agent.steer).not.toHaveBeenCalled()
  })

  it('starts one replacement read when one of two jobs settles during a read', async () => {
    const reads: Array<(work: Awaited<ReturnType<CacheWaitWorkReader>>) => void> = []
    const authoritativeWork = vi.fn(() => new Promise<Awaited<ReturnType<CacheWaitWorkReader>>>(resolve => { reads.push(resolve) }))
    const h = harness({ authoritativeWork })
    h.controller.observe(h.parent, {
      type: 'job/registered',
      data: { jobId: 'job-1', owner: PARENT, kind: 'bash', label: 'one', startedAt: 0 },
    })
    h.controller.observe(h.parent, {
      type: 'job/registered',
      data: { jobId: 'job-2', owner: PARENT, kind: 'bash', label: 'two', startedAt: 0 },
    })
    h.controller.observe(h.parent, turn('turn/end'))
    expect(reads).toHaveLength(1)

    h.controller.observe(h.parent, {
      type: 'job/settled',
      data: { jobId: 'job-1', owner: PARENT, kind: 'bash', label: 'one', startedAt: 0 },
    })
    expect(reads).toHaveLength(2)
    reads[0]!({ children: { active: [], inactive: [], unknown: [], complete: true }, jobs: ['job-1', 'job-2'] })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.clock.pending).toBe(0)

    reads[1]!({ children: { active: [], inactive: [], unknown: [], complete: true }, jobs: ['job-2'] })
    await vi.waitFor(() => expect(h.clock.pending).toBe(1))
    expect(h.controller.snapshot(PARENT)).toMatchObject({ jobCount: 1, jobs: ['job-2'], scheduled: true })
    expect(authoritativeWork).toHaveBeenCalledTimes(2)
  })

  it('does not schedule from an unverified or failed authoritative read', async () => {
    const unknown = harness({
      authoritativeWork: async () => ({
        children: { active: [], inactive: [], unknown: [CHILD], complete: true },
        jobs: [],
      }),
    })
    unknown.controller.observe(unknown.parent, catalog())
    unknown.controller.observe(unknown.parent, turn('turn/end'))
    await vi.waitFor(() => expect(unknown.controller.snapshot(PARENT).unverifiedChildCount).toBe(1))
    expect(unknown.clock.pending).toBe(0)

    const warn = vi.fn()
    const failed = harness({ authoritativeWork: async () => { throw new Error('host detail') }, logger: { warn } })
    failed.controller.observe(failed.parent, catalog())
    failed.controller.observe(failed.parent, turn('turn/end'))
    await vi.waitFor(() => expect(failed.controller.snapshot(PARENT).unverifiedChildCount).toBe(1))
    expect(failed.clock.pending).toBe(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Error'))
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('host detail'))
  })

  it('does not let a verified job authorize an unverified child on a line without waitJobs', async () => {
    const h = harness({
      provider: 'step-code',
      enablePolicy: true,
      authoritativeWork: async () => ({
        children: { active: [], inactive: [], unknown: [CHILD], complete: true },
        jobs: ['job-running'],
      }),
    })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, {
      type: 'job/registered',
      data: { jobId: 'job-running', owner: PARENT, kind: 'bash', label: 'build', startedAt: 0 },
    })
    h.controller.observe(h.parent, turn('turn/end'))

    await vi.waitFor(() => expect(h.controller.snapshot(PARENT).unverifiedChildCount).toBe(1))
    expect(h.clock.pending).toBe(0)
    h.clock.advance(10 * 60_000)
    expect(h.agent.steer).not.toHaveBeenCalled()
  })

  it('exposes ids and timer evidence without leaking the timer handle', async () => {
    const info = vi.fn()
    const h = harness({ authoritativeWork: async () => activeChild(), logger: { info, warn: vi.fn() } })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    await vi.waitFor(() => expect(h.clock.pending).toBe(1))

    expect(h.controller.snapshot(PARENT)).toMatchObject({
      sessionId: PARENT,
      provider: 'kimi-code',
      children: [CHILD],
      jobs: [],
      scheduled: true,
      lastActiveAt: 0,
      nextDecisionAt: CACHE_WAIT_DECISION_MS,
      timerId: 1,
    })
    const scheduled = JSON.parse(info.mock.calls.at(-1)![0].replace('kimi-cache-wait: ', ''))
    expect(scheduled).toMatchObject({ action: 'schedule', sessionId: PARENT, children: [CHILD], timerId: 1 })

    h.clock.advance(CACHE_WAIT_DECISION_MS)
    await vi.waitFor(() => expect(h.agent.steer).toHaveBeenCalledTimes(1))
    const warmup = info.mock.calls
      .map(call => call[0])
      .filter(message => message.startsWith('kimi-cache-wait: {'))
      .map(message => JSON.parse(message.replace('kimi-cache-wait: ', '')))
      .find(record => record.action === 'warmup')
    expect(warmup).toMatchObject({ action: 'warmup', sessionId: PARENT, children: [CHILD], timerId: null })
  })

  it('bounds persisted diagnostic ids while keeping their full counts', async () => {
    const info = vi.fn()
    const ids = Array.from({ length: 40 }, (_, index) => `${'x'.repeat(200)}${index}`)
    const h = harness({
      authoritativeWork: async () => ({
        children: { active: ids, inactive: [], unknown: [], complete: true },
        jobs: [],
      }),
      logger: { info, warn: vi.fn() },
    })
    h.controller.observe(h.parent, catalog())
    h.controller.observe(h.parent, turn('turn/end'))
    await vi.waitFor(() => expect(h.clock.pending).toBe(1))

    const scheduled = JSON.parse(info.mock.calls.at(-1)![0].replace('kimi-cache-wait: ', ''))
    expect(scheduled.childCount).toBe(40)
    expect(scheduled.children).toHaveLength(32)
    expect(scheduled.children.every((id: string) => id.length <= 128)).toBe(true)
  })

  it('builds authoritative rows from host services and keeps unknown sources unknown', async () => {
    const services: Record<string, unknown> = {
      agents: {
        get: (id: unknown) => id === 'child-running' ? { id, status: 'running' }
          : id === 'child-idle' ? { id, status: 'idle' }
            : undefined,
      },
      subagents: {
        listDescendants: async () => [
          { kind: 'child', id: 'child-running', mode: 'continuable' },
          { kind: 'child', id: 'child-idle', mode: 'one-shot' },
          { kind: 'child', id: 'child-external', mode: 'external' },
          { kind: 'diagnostic', id: 'child-corrupt', reason: 'corrupt' },
        ],
      },
      jobs: {
        list: () => [
          { id: 'job-running', owner: PARENT, status: 'running' },
          { id: 'job-stopping', owner: PARENT, status: 'stopping' },
          { id: 'job-done', owner: PARENT, status: 'completed' },
          { id: 'job-other', owner: 'other', status: 'running' },
        ],
      },
    }
    const reader = createCacheWaitWorkReader({ get: name => services[name] })
    expect(reader).toBeDefined()
    await expect(reader!(PARENT)).resolves.toEqual({
      children: {
        active: ['child-running'],
        inactive: ['child-idle'],
        unknown: ['child-external', 'child-corrupt'],
        complete: false,
      },
      jobs: ['job-running', 'job-stopping'],
    })
    expect(createCacheWaitWorkReader({})).toBeUndefined()
  })

  it('includes an external queue as active so idle warming cannot run between swarm waves', async () => {
    const services: Record<string, unknown> = {
      subagents: { listDescendants: async () => [] },
      jobs: { list: () => [] },
    }
    const reader = createCacheWaitWorkReader({ get: name => services[name] }, id => id === PARENT)
    const work = await reader!(PARENT)
    expect(work.children?.active).toContain(`external-queue:${PARENT}`)
    expect(createCacheWaitWorkReader({}, id => id === PARENT)).toBeDefined()
  })

  it('never falls back to event-only proof when the installed host exposes no work services', async () => {
    const clock = new ManualClock()
    const listeners = new Map<string, (first: any, second?: any) => void>()
    let controller: KimiCacheWaitController | undefined
    const dispose = installKimiCacheWait({
      on: (event, listener) => {
        listeners.set(event, listener)
        return () => undefined
      },
      get: () => undefined,
    }, {
      now: () => clock.now,
      timer: clock.timer,
      warmup: true,
      agents: { get: id => id === PARENT ? { id, steer: vi.fn() } : undefined },
      activity: () => ({ lastActiveAt: 0, totalTokens: MIN_TOKENS_TO_HINT }),
      onController: value => { controller = value },
    })
    const parent = session(PARENT, 'kimi-code')
    listeners.get('session/event')!(parent, catalog())
    listeners.get('session/event')!(parent, turn('turn/end'))

    await vi.waitFor(() => expect(controller?.snapshot(PARENT).unverifiedChildCount).toBe(1))
    expect(clock.pending).toBe(0)
    clock.advance(2 * CACHE_WAIT_DECISION_MS)
    expect(controller?.snapshot(PARENT).scheduled).toBe(false)
    dispose?.()
  })
})

describe('cacheWaitWarmupEnabled & resolveCacheWaitWarmupEnabled', () => {
  it('defaults to enabled and honors config and environment overrides', () => {
    expect(cacheWaitWarmupEnabled({})).toBe(true)
    expect(cacheWaitWarmupEnabled({ [CACHE_WAIT_WARMUP_ENV]: '1' })).toBe(true)
    expect(cacheWaitWarmupEnabled({ [CACHE_WAIT_WARMUP_ENV]: 'off' })).toBe(false)
    expect(cacheWaitWarmupEnabled({ [CACHE_WAIT_WARMUP_ENV]: '0' })).toBe(false)
    expect(resolveCacheWaitWarmupEnabled({ cacheWaitWarmup: false }, {})).toBe(false)
    expect(resolveCacheWaitWarmupEnabled({ cacheWaitWarmup: { get: () => false } }, {})).toBe(false)
    expect(resolveCacheWaitWarmupEnabled({ cacheWaitWarmup: { get: () => true } }, {})).toBe(true)
    expect(resolveCacheWaitWarmupEnabled({ cacheWaitWarmup: false }, { [CACHE_WAIT_WARMUP_ENV]: '1' })).toBe(true)
  })
})
