import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import {
  CompactAfterTurnController,
  createPostCompactionWarmupMessage,
  createCompactAfterTurnHandler,
  installCompactAfterTurn,
  resolveCompactAgentModel,
  resolveCompactAgentProvider,
  type CompactNow,
  type CompactAfterTurnAgent,
} from '../../src/host/runtime/compact-after-turn/index.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../src/host/common/llm-compat.ts'
import { COMPACT_AFTER_TURN_PATH } from '../../src/shared/compact-after-turn.ts'
import type { ArmedTaskFacts } from '../../src/host/runtime/compaction-gate.ts'

const SESSION = { id: 's1' }
const AGENT = { session: SESSION }

function turnEnd(kind: string) {
  return { type: 'turn/end', data: { turn: 1, reason: { kind } } }
}

async function flushTasks(tasks: Array<() => void>): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    for (const task of tasks.splice(0)) task()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** `null` stands for a Host without a compaction engine. */
function setup(compactNow: CompactNow | null = vi.fn(async () => ({ id: 'c1' }))) {
  const tasks: Array<() => void> = []
  const controller = new CompactAfterTurnController({
    compactor: () => compactNow ?? undefined,
    now: () => 1000,
    defer: (task) => { tasks.push(task) },
  })
  const flush = async () => {
    for (let round = 0; round < 4; round += 1) {
      for (const task of tasks.splice(0)) task()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  return { controller, compactNow, flush }
}

/** An armed main session whose line policy controls whether tasks defer it. */
function setupWithPolicy(
  policy: () => ArmedTaskFacts | Promise<ArmedTaskFacts | undefined> | undefined,
  compactNow: CompactNow = vi.fn(async () => ({ id: 'c1' })),
) {
  const tasks: Array<() => void> = []
  const controller = new CompactAfterTurnController({
    compactor: () => compactNow,
    taskPolicy: policy,
    now: () => 1000,
    defer: (task) => { tasks.push(task) },
  })
  const flush = async () => {
    for (let round = 0; round < 4; round += 1) {
      for (const task of tasks.splice(0)) task()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  return { controller, compactNow, flush }
}

describe('CompactAfterTurnController', () => {
  it('runs the cache follow-up only after a durable compaction and preserves success when it fails', async () => {
    const tasks: Array<() => void> = []
    const warnings: string[] = []
    const afterCompact = vi.fn(async () => { throw new Error('warmup unavailable') })
    const controller = new CompactAfterTurnController({
      compactor: () => async () => ({ id: 'c1' }),
      afterCompact,
      now: () => 1000,
      defer: (task) => { tasks.push(task) },
      logger: { warn: (message) => warnings.push(message) },
    })
    controller.setArmed('s1', true)
    controller.onStatus(AGENT, 'running')
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(afterCompact).toHaveBeenCalledWith(AGENT, { automatic: false, taskComplete: false })
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted', at: 1000 } })
    expect(warnings.join('\n')).toContain('cache follow-up failed')
  })

  it('does not run the cache follow-up when compaction found nothing useful', async () => {
    const tasks: Array<() => void> = []
    const afterCompact = vi.fn()
    const controller = new CompactAfterTurnController({
      compactor: () => async () => null,
      afterCompact,
      defer: (task) => { tasks.push(task) },
    })
    controller.setArmed('s1', true)
    controller.onStatus(AGENT, 'running')
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(afterCompact).not.toHaveBeenCalled()
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'nothing' } })
  })

  it('marks only a task-policy compact decision as task-complete', async () => {
    const tasks: Array<() => void> = []
    const afterCompact = vi.fn()
    const controller = new CompactAfterTurnController({
      compactor: () => async () => ({ id: 'c1' }),
      taskPolicy: () => ({ enabled: true, pendingWork: false, eligible: true }),
      afterCompact,
      defer: (task) => { tasks.push(task) },
    })
    controller.setArmed('s1', true)
    controller.onStatus(AGENT, 'running')
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flushTasks(tasks)

    expect(afterCompact).toHaveBeenCalledWith(AGENT, { automatic: false, taskComplete: true })
  })

  it('queues the follow-up after releasing compaction state so its own inbox event cannot defer the checkpoint', async () => {
    const tasks: Array<() => void> = []
    let controller!: CompactAfterTurnController
    const agent: CompactAfterTurnAgent = {
      session: SESSION,
      steer: (message) => {
        controller.observe(SESSION, { type: 'agent/inbox/spliced', data: { inserted: [{ message }] } })
      },
    }
    controller = new CompactAfterTurnController({
      compactor: () => async () => ({ id: 'c1' }),
      afterCompact: async (target) => { target.steer?.(createPostCompactionWarmupMessage()) },
      defer: (task) => { tasks.push(task) },
    })
    controller.setArmed('s1', true)
    controller.onStatus(agent, 'running')
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(agent, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  it('seeds one compacted prefix once and leaves the next user request as a prefix extension', async () => {
    const tasks: Array<() => void> = []
    const requests: unknown[][] = []
    let history: unknown[] = ['old history']
    let compactions = 0
    const agent: CompactAfterTurnAgent = {
      session: SESSION,
      steer: (message) => {
        history = [...history, message, 'brief acknowledgment']
        requests.push([...history])
      },
    }
    const controller = new CompactAfterTurnController({
      compactor: () => async () => {
        compactions += 1
        history = ['compacted summary']
        return { id: 'c1' }
      },
      taskPolicy: () => ({ enabled: true, pendingWork: false, eligible: true }),
      afterCompact: async (target) => { target.steer?.(createPostCompactionWarmupMessage()) },
      defer: (task) => { tasks.push(task) },
    })
    controller.setArmed('s1', true)
    controller.onStatus(agent, 'running')
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(agent, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flushTasks(tasks)

    expect(compactions).toBe(1)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.[0]).toBe('compacted summary')

    // The maintenance turn cannot re-arm the one-shot; the next real request only
    // extends the prefix that maintenance request already sent.
    history = [...history, 'next user request']
    requests.push([...history])
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(agent, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(compactions).toBe(1)
    expect(requests[1]?.slice(0, requests[0]?.length)).toEqual(requests[0])
  })

  it('compacts once when an armed turn ends, then turns itself off', async () => {
    const { controller, compactNow, flush } = setup()
    controller.setArmed('s1', true)
    controller.onStatus(AGENT, 'running')
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    expect(controller.state('s1').phase).toBe('compacting')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(vi.mocked(compactNow!).mock.calls[0]![0]).toBe(AGENT)
    expect(controller.state('s1')).toEqual({ sessionId: 's1', phase: 'off', available: true, last: { kind: 'compacted', at: 1000 } })
    // One-shot: the next turn end does nothing.
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
  })

  it('keeps the one-shot behavior when the line switch is off', async () => {
    const facts: ArmedTaskFacts = { enabled: false, pendingWork: true, eligible: true }
    const { controller, compactNow, flush } = setupWithPolicy(() => facts)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(controller.state('s1').phase).toBe('off')
  })

  it('holds an armed switch while tasks run, then compacts when the batch drains', async () => {
    let facts: ArmedTaskFacts = { enabled: true, pendingWork: true, eligible: true }
    const { controller, compactNow, flush } = setupWithPolicy(() => facts)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').phase).toBe('armed')

    facts = { enabled: true, pendingWork: false, eligible: true }
    controller.requestTaskComplete('s1')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  it('does not arm or compact from the line switch alone', async () => {
    const { controller, compactNow, flush } = setupWithPolicy(() => ({ enabled: true, pendingWork: false, eligible: true }))
    controller.onStatus(AGENT, 'idle')
    controller.requestTaskComplete('s1')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').phase).toBe('off')
  })

  it('does not let a drained batch replace the missing turn end', async () => {
    const { controller, compactNow, flush } = setupWithPolicy(() => ({ enabled: true, pendingWork: false, eligible: true }))
    controller.setArmed('s1', true)
    controller.onStatus(AGENT, 'idle')
    controller.requestTaskComplete('s1')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').phase).toBe('armed')

    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(controller.state('s1').phase).toBe('off')
  })

  it('cancels an in-flight policy read when the user disarms', async () => {
    let resolvePolicy!: (facts: ArmedTaskFacts) => void
    const policy = vi.fn(() => new Promise<ArmedTaskFacts>((resolve) => { resolvePolicy = resolve }))
    const { controller, compactNow, flush } = setupWithPolicy(policy)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    controller.setArmed('s1', false)
    resolvePolicy({ enabled: true, pendingWork: false, eligible: true })
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').phase).toBe('off')
  })

  it('falls back to the ordinary turn-end compaction when the line policy fails', async () => {
    const policy = vi.fn(() => Promise.reject(new Error('preferences unavailable')))
    const { controller, compactNow, flush } = setupWithPolicy(policy)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(policy).toHaveBeenCalledTimes(1)
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  it('closes the armed switch without compacting when the context is below the threshold', async () => {
    const { controller, compactNow, flush } = setupWithPolicy(() => ({ enabled: true, pendingWork: false, eligible: false }))
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').phase).toBe('off')
  })

  it('queues a drained batch until a busy held session goes idle', async () => {
    let facts: ArmedTaskFacts = { enabled: true, pendingWork: true, eligible: true }
    const { controller, compactNow, flush } = setupWithPolicy(() => facts)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1').phase).toBe('armed')

    controller.onStatus(AGENT, 'running')
    facts = { enabled: true, pendingWork: false, eligible: true }
    controller.requestTaskComplete('s1')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(controller.state('s1').phase).toBe('off')
  })

  it('picks up a batch that drains while the policy check is in flight', async () => {
    let resolvePolicy!: (facts: ArmedTaskFacts) => void
    const policy = vi.fn(() => new Promise<ArmedTaskFacts>((resolve) => { resolvePolicy = resolve }))
    const { controller, compactNow, flush } = setupWithPolicy(policy)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1').phase).toBe('armed')

    controller.requestTaskComplete('s1')
    resolvePolicy({ enabled: true, pendingWork: false, eligible: true })
    await flush()
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(controller.state('s1').phase).toBe('off')
  })

  it('waits for a turn to end when armed while already idle', async () => {
    const { controller, compactNow, flush } = setup()
    controller.setArmed('s1', true)
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').phase).toBe('armed')
  })

  it('stays armed across a turn the user stopped', async () => {
    const { controller, compactNow, flush } = setup()
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('aborted'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').phase).toBe('armed')
    controller.observe(SESSION, turnEnd('error'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
  })

  it('reports "nothing" when the engine finds no range, and failures with their detail', async () => {
    const nothing = setup(vi.fn(async () => null))
    nothing.controller.setArmed('s1', true)
    nothing.controller.observe(SESSION, turnEnd('completed'))
    nothing.controller.onStatus(AGENT, 'idle')
    await nothing.flush()
    expect(nothing.controller.state('s1').last).toEqual({ kind: 'nothing', at: 1000 })

    const failing = setup(vi.fn(async () => { throw Object.assign(new Error('summary failed'), { code: 'summary' }) }))
    failing.controller.setArmed('s1', true)
    failing.controller.observe(SESSION, turnEnd('completed'))
    failing.controller.onStatus(AGENT, 'idle')
    await failing.flush()
    expect(failing.controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'failed', detail: 'summary failed' } })
  })

  it('keeps the switch armed when the session reopened before the engine ran', async () => {
    const compactNow = vi.fn<CompactNow>()
      .mockRejectedValueOnce(Object.assign(new Error('open turn'), { code: 'busy' }))
      .mockResolvedValueOnce({ id: 'c2' })
    const { controller, flush } = setup(compactNow)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'armed', last: null })
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  // The refusal carries no busy code, so the controller must classify it from observed state, not diagnostic text.
  const reworded = () => new Error('Compaction refused (reworded by a newer Host).')

  it.each([
    ['the agent leaves idle', (controller: CompactAfterTurnController) => controller.onStatus(AGENT, 'running')],
    ['a turn opens', (controller: CompactAfterTurnController) => controller.observe(SESSION, { type: 'turn/start', data: { turn: 2 } })],
  ])('re-arms a reworded refusal when %s during the attempt', async (_label, contend) => {
    const compactNow = vi.fn<CompactNow>()
      .mockRejectedValueOnce(reworded())
      .mockResolvedValueOnce({ id: 'c2' })
    const { controller, flush } = setup(compactNow)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    // A message lands before the deferred attempt claims the agent.
    contend(controller)
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'armed', last: null })
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(2)
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  it('re-arms a reworded refusal while another compaction holds the session lock', async () => {
    const compactNow = vi.fn<CompactNow>()
      .mockRejectedValueOnce(reworded())
      .mockResolvedValueOnce({ id: 'c2' })
    const { controller, flush } = setup(compactNow)
    controller.setArmed('s1', true)
    controller.observe(SESSION, { type: 'compaction/start', data: {} })
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'armed', last: null })
    controller.observe(SESSION, { type: 'compaction/end', data: {} })
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  it('records a reworded refusal as a failure when nothing contended for the session', async () => {
    const compactNow = vi.fn<CompactNow>().mockRejectedValueOnce(reworded())
    const { controller, flush } = setup(compactNow)
    controller.setArmed('s1', true)
    // An already-finished compaction does not hold the lock.
    controller.observe(SESSION, { type: 'compaction/start', data: {} })
    controller.observe(SESSION, { type: 'compaction/end', data: {} })
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'failed', detail: 'Compaction refused (reworded by a newer Host).' } })
  })

  it('locks the switch only while compacting, and refuses to arm without an engine', async () => {
    let release: (value: unknown) => void = () => undefined
    const { controller, flush } = setup(vi.fn(() => new Promise((resolve) => { release = resolve })))
    controller.setArmed('s1', true)
    expect(controller.setArmed('s1', false).phase).toBe('off')
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(() => controller.setArmed('s1', false)).toThrow(expect.objectContaining({ code: 'busy' }))
    release({ id: 'c1' })
    await flush()
    expect(controller.setArmed('s1', true).phase).toBe('armed')

    const none = setup(null)
    // Before any agent was seen there is no scope to ask.
    expect(none.controller.state('s1').available).toBe(true)
    none.controller.onStatus(AGENT, 'running')
    expect(none.controller.state('s1').available).toBe(false)
    expect(() => none.controller.setArmed('s1', true)).toThrow(expect.objectContaining({ code: 'unavailable' }))
  })

  it('#166：启动前有待处理输入时保留 armed，清空后才压缩', async () => {
    const agent = { session: SESSION, inbox: { nextStep: [{ id: 'steer' }], nextTurn: [] } }
    const { controller, compactNow, flush } = setup()
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(agent, 'idle')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1')).toMatchObject({ phase: 'armed', last: { kind: 'deferred' } })
    agent.inbox.nextStep = []
    controller.onStatus(agent, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  it('#166：压缩中用户 steer 会中止并保留到下一次安全空闲', async () => {
    let attempts = 0
    const compactNow = vi.fn<CompactNow>((_agent, signal) => {
      attempts += 1
      if (attempts > 1) return Promise.resolve({ id: 'after-steer' })
      return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) })
    })
    const { controller, flush } = setup(compactNow)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    controller.observe(SESSION, { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user' } }] } })
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'armed', last: { kind: 'deferred' } })
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(2)
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'compacted' } })
  })

  it('aborts a running compaction when its agent is disposed', async () => {
    let seen: AbortSignal | undefined
    const { controller, flush } = setup(vi.fn((_agent, signal: AbortSignal) => {
      seen = signal
      return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) })
    }))
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    controller.onDisposed(AGENT)
    await flush()
    expect(seen?.aborted).toBe(true)
    expect(controller.state('s1')).toMatchObject({ phase: 'off', last: { kind: 'failed' } })
  })
})

describe('CompactAfterTurnController automatic subagent policy', () => {
  function automatic(enabled: (agent: CompactAfterTurnAgent) => boolean | Promise<boolean>, compactNow: CompactNow = vi.fn(async () => ({ id: 'auto' }))) {
    const tasks: Array<() => void> = []
    const controller = new CompactAfterTurnController({
      compactor: () => compactNow,
      autoCompact: enabled,
      now: () => 2000,
      defer: task => { tasks.push(task) },
    })
    const flush = async () => {
      for (const task of tasks.splice(0)) task()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    return { controller, compactNow, flush }
  }

  it('compacts the child after every completed run and deduplicates repeated idle', async () => {
    const { controller, compactNow, flush } = automatic(() => true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(2)
  })

  it('does nothing when the line is disabled or the child was aborted', async () => {
    const disabled = automatic(() => false)
    disabled.controller.observe(SESSION, turnEnd('completed'))
    disabled.controller.onStatus(AGENT, 'idle')
    await disabled.flush()
    expect(disabled.compactNow).not.toHaveBeenCalled()

    const aborted = automatic(() => true)
    aborted.controller.observe(SESSION, turnEnd('aborted'))
    aborted.controller.onStatus(AGENT, 'idle')
    await aborted.flush()
    expect(aborted.compactNow).not.toHaveBeenCalled()
  })

it('rechecks the switch after a busy automatic attempt instead of becoming a one-shot arm', async () => {
    let enabled = true
    const compactNow = vi.fn<CompactNow>()
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'busy' }))
      .mockResolvedValueOnce({ id: 'auto-2' })
    const { controller, flush } = automatic(() => enabled, compactNow)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1').phase).toBe('off')
    enabled = false
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    enabled = true
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(2)
  })

  it('keeps the parent and other providers untouched and preserves the task result on failure', async () => {
    const failing = automatic(agent => agent.session?.id === 'child', vi.fn(async () => { throw new Error('summary failed') }))
    failing.controller.observe({ id: 'parent' }, turnEnd('completed'))
    failing.controller.onStatus({ session: { id: 'parent' } }, 'idle')
    // The parent must never flash `compacting` or block manual arming before policy runs.
    expect(failing.controller.state('parent').phase).toBe('off')
    expect(() => failing.controller.setArmed('parent', true)).not.toThrow()
    expect(failing.controller.setArmed('parent', false).phase).toBe('off')
    await failing.flush()
    expect(failing.compactNow).not.toHaveBeenCalled()
    expect(failing.controller.state('parent').last).toBeNull()
    const child = { session: { id: 'child' } }
    failing.controller.observe(child.session, turnEnd('completed'))
    failing.controller.onStatus(child, 'idle')
    await expect(failing.flush()).resolves.toBeUndefined()
    expect(failing.compactNow).toHaveBeenCalledTimes(1)
    expect(failing.controller.state('child').last).toMatchObject({ kind: 'failed', detail: 'summary failed' })
  })

  it('does not pollute unrelated sessions lacking a compaction engine and skips non-completed turn ends', async () => {
    const tasks: Array<() => void> = []
    const controller = new CompactAfterTurnController({
      compactor: () => undefined,
      autoCompact: agent => agent.session?.id === 'child',
      now: () => 2000,
      defer: task => { tasks.push(task) },
    })
    controller.observe({ id: 'parent' }, turnEnd('completed'))
    controller.onStatus({ session: { id: 'parent' } }, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(controller.state('parent')).toMatchObject({ phase: 'off', last: null })

    const errRun = automatic(() => true)
    errRun.controller.observe(SESSION, turnEnd('error'))
    errRun.controller.onStatus(AGENT, 'idle')
    await errRun.flush()
    expect(errRun.compactNow).not.toHaveBeenCalled()
  })

  it('cancels a pending automatic check if the child resumes running or is disposed', async () => {
    let resolvePolicy!: (value: boolean) => void
    const pending = automatic(() => new Promise<boolean>(resolve => { resolvePolicy = resolve }))
    pending.controller.observe(SESSION, turnEnd('completed'))
    pending.controller.onStatus(AGENT, 'idle')
    const flushing = pending.flush()
    // A child starts a turn while the policy check is still pending.
    pending.controller.onStatus(AGENT, 'running')
    resolvePolicy(true)
    await flushing
    expect(pending.compactNow).not.toHaveBeenCalled()
  })

  it('#166：自动模式在 inbox 清空后重试，系统通知默认同等中止', async () => {
    const agent = { session: SESSION, inbox: { nextStep: [], nextTurn: [{ id: 'job' }] } }
    let attempts = 0
    const first = vi.fn<CompactNow>((_agent, signal) => {
      attempts += 1
      if (attempts > 1) return Promise.resolve({ id: 'after-notice' })
      return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) })
    })
    const { controller, compactNow, flush } = automatic(() => true, first)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(agent, 'idle')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    expect(controller.state('s1').last).toMatchObject({ kind: 'deferred' })

    agent.inbox.nextTurn = []
    controller.onStatus(agent, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
    controller.observe(SESSION, { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'tool-jobs' } }] } })
    await flush()
    expect(controller.state('s1').last).toMatchObject({ kind: 'deferred' })
    controller.onStatus(agent, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(2)
  })

  it('#166：配置关闭后系统通知不中止，自身 compaction 事件也不中止', async () => {
    const tasks: Array<() => void> = []
    let release!: (value: unknown) => void
    const compactNow = vi.fn(() => new Promise(resolve => { release = resolve }))
    const controller = new CompactAfterTurnController({
      compactor: () => compactNow,
      autoCompact: () => true,
      abortOnSystemInput: () => false,
      defer: task => { tasks.push(task) },
    })
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    for (const task of tasks.splice(0)) task()
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.observe(SESSION, { type: 'compaction/start', data: {} })
    controller.observe(SESSION, { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'tool-jobs' } }] } })
    release({ id: 'done' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(controller.state('s1').last).toMatchObject({ kind: 'compacted' })
  })

  it('resolves provider across DSH 0.2.3-alpha.3 agent.model, session.requestHeader, and legacy agent.options', () => {
    expect(resolveCompactAgentProvider({
      model: { current: () => ({ provider: 'claude-api' }) },
      session: { requestHeader: () => ({ config: { provider: 'kimi-code' } }) },
      options: { provider: 'codex-chatgpt' },
    })).toBe('claude-api')
    expect(resolveCompactAgentProvider({
      session: { requestHeader: () => ({ config: { provider: 'claude' } }) },
      options: { provider: 'codex-chatgpt' },
    })).toBe('claude')
    expect(resolveCompactAgentProvider({
      options: { provider: 'claude-subscription' },
    })).toBe('claude-subscription')
  })

  it('resolves the active model across agent.model and the durable request header', () => {
    expect(resolveCompactAgentModel({
      model: { current: () => ({ provider: 'kimi-code', model: 'k3.1-pro' }) },
      session: { id: 's1', requestHeader: () => ({ config: { provider: 'kimi-code', model: 'k3' } }) },
    })).toBe('k3.1-pro')
    expect(resolveCompactAgentModel({
      model: { current: () => ({ provider: 'kimi-code', id: 'k3.1-pro' }) },
    })).toBe('k3.1-pro')
    expect(resolveCompactAgentModel({
      session: { id: 's1', requestHeader: () => ({ config: { provider: 'kimi-code', model: 'k3' } }) },
    })).toBe('k3')
    expect(resolveCompactAgentModel({ model: { current: () => { throw new Error('unreadable') } } })).toBeUndefined()
  })

  it('builds a plugin notice that can seed the compacted prefix without becoming a real user turn', () => {
    const message = createPostCompactionWarmupMessage() as {
      role?: string
      content?: Array<{ type?: string; text?: string }>
      source?: { kind?: string; form?: string }
    }
    expect(message.role).toBe('user')
    expect(message.source).toMatchObject({ kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice' })
    expect(message.content?.[0]?.text).toContain('Automatic cache maintenance after context compaction')
    expect(message.content?.[0]?.text).toContain("wait for the user's next request")
  })

  it('compacts immediately when a drained delegation batch arrives on an idle agent', async () => {
    const { controller, compactNow, flush } = automatic(() => true)
    controller.onStatus(AGENT, 'idle')
    controller.requestTaskComplete('s1')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
  })

  it('queues a drained batch until a busy agent goes idle, and a new turn cancels it', async () => {
    const { controller, compactNow, flush } = automatic(() => true)
    controller.onStatus(AGENT, 'running')
    controller.requestTaskComplete('s1')
    await flush()
    expect(compactNow).not.toHaveBeenCalled()
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)

    controller.onStatus(AGENT, 'running')
    controller.requestTaskComplete('s1')
    controller.observe(SESSION, { type: 'turn/start', data: { turn: 2 } })
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
  })

  it('does not repeat a task-complete compaction on duplicate idle notices', async () => {
    const { controller, compactNow, flush } = automatic(() => true)
    controller.onStatus(AGENT, 'idle')
    controller.requestTaskComplete('s1')
    await flush()
    controller.onStatus(AGENT, 'idle')
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(compactNow).toHaveBeenCalledTimes(1)
  })
})

function request(method: string, url: string, body?: unknown, headers: Record<string, string> = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }) {
  const req = Object.assign(new EventEmitter(), { method, url, headers }) as unknown as IncomingMessage
  ;(req as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<Buffer> })[Symbol.asyncIterator] = async function* () {
    if (body !== undefined) yield Buffer.from(JSON.stringify(body))
  }
  return req
}

function response() {
  const res = { status: 0, body: '' as string, writeHead(status: number) { res.status = status }, setHeader() {}, end(text: string) { res.body = text } }
  return res as typeof res & ServerResponse
}

describe('compact-after-turn route', () => {
  it('reads state, arms same-origin writes, and refuses cross-origin ones', async () => {
    const { controller } = setup()
    const handler = createCompactAfterTurnHandler(controller)

    const read = response()
    await handler(request('GET', `${COMPACT_AFTER_TURN_PATH}?session=s1`), read)
    expect(JSON.parse(read.body)).toEqual({ ok: true, value: { sessionId: 's1', phase: 'off', available: true, last: null } })

    const foreign = response()
    await handler(request('POST', COMPACT_AFTER_TURN_PATH, { sessionId: 's1', armed: true }, { host: '127.0.0.1:3080', origin: 'http://evil.example' }), foreign)
    expect(foreign.status).toBe(403)
    expect(controller.state('s1').phase).toBe('off')

    const write = response()
    await handler(request('POST', COMPACT_AFTER_TURN_PATH, { sessionId: 's1', armed: true }), write)
    expect(write.status).toBe(200)
    expect(controller.state('s1').phase).toBe('armed')

    const bad = response()
    await handler(request('POST', COMPACT_AFTER_TURN_PATH, { sessionId: 's1', armed: 'yes' }), bad)
    expect(bad.status).toBe(400)
  })

  it('answers 409 while the compaction runs', async () => {
    const { controller, flush } = setup(vi.fn(() => new Promise(() => undefined)))
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    const res = response()
    await createCompactAfterTurnHandler(controller)(request('POST', COMPACT_AFTER_TURN_PATH, { sessionId: 's1', armed: false }), res)
    expect(res.status).toBe(409)
    expect(JSON.parse(res.body).error.code).toBe('busy')
  })
})

describe('installCompactAfterTurn', () => {
  it('turns off with a failure when the agent turns out to have no engine', async () => {
    const { controller, flush } = setup(null)
    controller.setArmed('s1', true)
    controller.observe(SESSION, turnEnd('completed'))
    controller.onStatus(AGENT, 'idle')
    await flush()
    expect(controller.state('s1')).toMatchObject({ phase: 'off', available: false, last: { kind: 'failed' } })
  })
})

describe('installCompactAfterTurn engine lookup', () => {
  it('reads the engine from the agent scope its preset loaded it into', async () => {
    const compactNow = vi.fn(async () => ({ id: 'c1' }))
    const listeners = new Map<string, (...args: any[]) => void>()
    let route: { handler: (req: IncomingMessage, res: ServerResponse) => unknown } | undefined
    installCompactAfterTurn({
      on: (event, listener) => { listeners.set(event, listener); return () => undefined },
      get: () => undefined,
      webServer: { register: (entry) => { route = entry; return () => undefined } },
    })
    const agent = { session: SESSION, ctx: { get: (name: string) => name === 'compaction' ? { compactNow } : undefined } }
    listeners.get('agent/status')!({ agent, status: 'running' })
    const read = response()
    await route!.handler(request('GET', `${COMPACT_AFTER_TURN_PATH}?session=s1`), read)
    expect(JSON.parse(read.body).value.available).toBe(true)
    await route!.handler(request('POST', COMPACT_AFTER_TURN_PATH, { sessionId: 's1', armed: true }), response())
    listeners.get('session/event')!(SESSION, turnEnd('completed'))
    listeners.get('agent/status')!({ agent, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(compactNow).toHaveBeenCalledWith(agent, expect.any(AbortSignal))
  })

  it('uses the agent-scoped compact command when its engine lives in an isolated preset realm', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ commandId: 'cmd-1', result: { kind: 'error', text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.' } })
      .mockResolvedValueOnce({ commandId: 'cmd-2', result: { kind: 'success', sourceEventSeq: 1 } })
    const find = vi.fn(() => ({ name: 'compact' }))
    const listeners = new Map<string, (...args: any[]) => void>()
    let route: { handler: (req: IncomingMessage, res: ServerResponse) => unknown } | undefined
    installCompactAfterTurn({
      on: (event, listener) => { listeners.set(event, listener); return () => undefined },
      get: (name: string) => name === 'commands' ? { find, execute } : undefined,
      webServer: { register: (entry) => { route = entry; return () => undefined } },
    })
    // The preset registry shares scoped commands with the agent, but its isolated Cordis realm is not `agent.ctx`'s realm.
    const agent = { session: SESSION, status: 'idle', ctx: { get: () => undefined } }
    listeners.get('agent/status')!({ agent, status: 'running' })
    const read = response()
    await route!.handler(request('GET', `${COMPACT_AFTER_TURN_PATH}?session=s1`), read)
    expect(JSON.parse(read.body).value.available).toBe(true)
    await route!.handler(request('POST', COMPACT_AFTER_TURN_PATH, { sessionId: 's1', armed: true }), response())
    listeners.get('session/event')!(SESSION, turnEnd('completed'))
    listeners.get('agent/status')!({ agent, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(execute).toHaveBeenCalledTimes(1)
    const busy = response()
    await route!.handler(request('GET', `${COMPACT_AFTER_TURN_PATH}?session=s1`), busy)
    expect(JSON.parse(busy.body).value.phase).toBe('armed')
    listeners.get('session/event')!(SESSION, turnEnd('completed'))
    listeners.get('agent/status')!({ agent, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(find).toHaveBeenCalledWith(agent, 'compact')
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledWith(agent, '/compact', [], expect.any(AbortSignal))
  })

  it('prefers the engine the caller tracks over a plain lookup', async () => {
    const compactNow = vi.fn(async () => ({ id: 'c1' }))
    const listeners = new Map<string, (...args: any[]) => void>()
    let route: { handler: (req: IncomingMessage, res: ServerResponse) => unknown } | undefined
    installCompactAfterTurn({
      on: (event, listener) => { listeners.set(event, listener); return () => undefined },
      get: () => undefined,
      webServer: { register: (entry) => { route = entry; return () => undefined } },
    }, { engine: () => ({ compactNow }) })
    const read = response()
    await route!.handler(request('GET', `${COMPACT_AFTER_TURN_PATH}?session=s1`), read)
    expect(JSON.parse(read.body).value.available).toBe(true)
  })

  it('stays inert on a Host without an event bus', () => {
    expect(installCompactAfterTurn({})).toBeUndefined()
  })

  it('wires the Host events, the engine and the route, and releases them on dispose', async () => {
    const listeners = new Map<string, (...args: any[]) => void>()
    const released: string[] = []
    const compactNow = vi.fn(async () => ({ id: 'c1' }))
    let route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown } | undefined
    const dispose = installCompactAfterTurn({
      on: (event, listener) => { listeners.set(event, listener); return () => released.push(event) },
      get: (name) => name === 'compaction' ? { compactNow } : undefined,
      webServer: { register: (entry) => { route = entry; return () => released.push('route') } },
    })!
    expect(route?.path).toBe(COMPACT_AFTER_TURN_PATH)
    await route!.handler(request('POST', COMPACT_AFTER_TURN_PATH, { sessionId: 's1', armed: true }), response())
    listeners.get('session/event')!(SESSION, turnEnd('completed'))
    listeners.get('agent/status')!({ agent: AGENT, status: 'idle' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(compactNow).toHaveBeenCalledTimes(1)
    dispose()
    expect(released.sort()).toEqual(['agent/disposed', 'agent/status', 'route', 'session/event'])
  })
})
