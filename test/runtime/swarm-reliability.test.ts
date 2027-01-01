import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSwarmBoardTool as createPromptSwarmBoardTool } from '../../src/host/runtime/swarm/tool.ts'

const createSwarmBoardTool: typeof createPromptSwarmBoardTool = (deps = {}) => createPromptSwarmBoardTool({ allowBlockingDispatch: true, ...deps })
import { createSwarmWorkerRunner, workerPrompt, type SwarmWorkerRunner } from '../../src/host/runtime/swarm/runner.ts'
import { installSwarmBoard, installSwarmReadOnlyGuard, createSwarmReadOnlyGuard, isMutatingShellCommand } from '../../src/host/runtime/swarm/index.ts'
import { ensureSwarmRuntimeMaps, rememberSwarmBoard, type SwarmRegistry } from '../../src/host/runtime/swarm/registry.ts'
import { touchSwarm, type SwarmState, type SwarmTask } from '../../src/host/runtime/swarm/model.ts'
import { createSwarmBoardStore } from '../../src/host/runtime/swarm/store.ts'
import { makeSwarmActionRoute, makeSwarmBoardRoute } from '../../src/host/runtime/swarm/routes.ts'

const ROOT = { session: { id: 'root-session', header: { origin: 'user' } } }

function freshRegistry(): SwarmRegistry { return { boards: new Map(), controllers: new Map() } }
function call(tool: ReturnType<typeof createSwarmBoardTool>, args: Record<string, unknown>, signal?: AbortSignal, agent: unknown = ROOT) {
  return (tool as unknown as { execute(a: Record<string, unknown>, e: unknown): Promise<Record<string, unknown>> }).execute(args, { agent, signal: signal ?? new AbortController().signal })
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve()
}
function stateBoard(registry: SwarmRegistry): SwarmState {
  return registry.boards.get('root-session')!
}

const BASE_PLAN = {
  action: 'open', goal: 'goal',
  criteria: [{ id: 'c1', text: 'works' }, { id: 'c2', text: 'scoped' }],
  tasks: [{ id: 'a', title: 'A', brief: 'do A' }, { id: 'b', title: 'B', brief: 'do B' }],
}

afterEach(() => { vi.useRealTimers() })

describe('swarm board reliability and efficiency', () => {
  it('keeps the queue alive after the launching call is aborted and wakes the lead once when it settles', async () => {
    const registry = freshRegistry()
    const queueSettled = vi.fn()
    registry.runSettledSource = queueSettled
    const gate = deferred<{ summary: string }>()
    const notices: unknown[] = []
    const followup = vi.fn((message: unknown) => { notices.push(message) })
    const lead = { ...ROOT, followup }
    let workerSignal: AbortSignal | undefined
    const tool = createSwarmBoardTool({
      registry,
      getRoutes: () => [{ provider: 'p', model: 'm' }],
      runWorker: async ({ signal }) => { workerSignal = signal; return await gate.promise },
    })
    await call(tool, { ...BASE_PLAN, criteria: [BASE_PLAN.criteria[0]] }, undefined, lead)
    const caller = new AbortController()
    const launched = await call(tool, { action: 'dispatch' }, caller.signal, lead) as { meta: { background: boolean }; state: SwarmState }
    expect(launched.meta.background).toBe(true)
    await flush()
    expect(workerSignal?.aborted).toBe(false)

    caller.abort(new Error('code_run deadline'))
    await flush()
    expect(workerSignal?.aborted).toBe(false)
    await expect(call(tool, { ...BASE_PLAN, goal: 'replacement' }, undefined, lead)).rejects.toThrow(/running workers/)
    await expect(call(tool, { action: 'wait', waitMs: 1 }, undefined, lead)).rejects.toThrow(/action.*must be one of/)
    const pending = await call(tool, { action: 'status' }, undefined, lead) as { state: SwarmState }
    expect(pending.state.tasks[0]!.status).toBe('running')
    expect(notices).toHaveLength(0)

    gate.resolve({ summary: 'finished after the caller deadline' })
    await vi.waitFor(() => expect(notices).toHaveLength(1))
    expect(queueSettled).toHaveBeenCalledTimes(1)
    expect(queueSettled).toHaveBeenCalledWith('root-session')
    await flush(20)
    expect(notices).toHaveLength(1)
    const notice = notices[0] as { source?: { kind?: string; form?: string }; content?: Array<{ type?: string; text?: string }> }
    expect(notice.source).toMatchObject({ kind: 'dsh-chatgpt-subscription', form: 'notice' })
    expect(notice.content?.map(block => block.text ?? '').join('')).toContain('done: 2/2')
    const completed = await call(tool, { action: 'status' }, undefined, lead) as { state: SwarmState }
    expect(completed.state.tasks[0]!.status).toBe('done')
    expect(completed.state.tasks[0]!.summary).toBe('finished after the caller deadline')
    expect(registry.controllers.has('root-session')).toBe(false)
  })

  it('never lets an old dispatch settlement overwrite a newer plan opened after stop', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    const gates = new Map<string, ReturnType<typeof deferred<{ summary: string }>>>()
    const runner: SwarmWorkerRunner = ({ task }) => {
      const d = deferred<{ summary: string }>()
      gates.set(task.id, d)
      return d.promise
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, goal: 'OLD GOAL', tasks: [{ id: 'oldTask', title: 'Old', brief: 'old' }], options: { stopGraceMs: 100 } })
    const dp = call(tool, { action: 'dispatch', background: false })
    await flush()
    await call(tool, { action: 'stop' })
    await call(tool, { ...BASE_PLAN, goal: 'NEW GOAL', tasks: [{ id: 'newTask', title: 'New', brief: 'new' }] })
    expect(stateBoard(registry).goal).toBe('NEW GOAL')

    await vi.advanceTimersByTimeAsync(200)
    await flush()
    const oldResult = await dp as Record<string, unknown>
    expect(oldResult.cancelled).toBe(true)
    // Even a very late worker promise resolution touches only the old state object.
    gates.get('oldTask')!.resolve({ summary: 'late output' })
    await flush()
    expect(stateBoard(registry).goal).toBe('NEW GOAL')
    expect(stateBoard(registry).tasks[0]!.id).toBe('newTask')
  })

  it('keeps partial summary and memberId when the default runner sees a non-completed stopReason', async () => {
    const registry = freshRegistry()
    const host = { get(name: string) {
      if (name !== 'subagents') return undefined
      return {
        getProvider: (p: string) => p === 'spawn' ? {} : undefined,
        startActivation: async () => ({
          childId: 'child-partial-1',
          result: Promise.resolve({ stopReason: 'max_tokens', output: [{ type: 'text', text: 'PARTIAL finding in src/a.ts:10' }] }),
        }),
      }
    } }
    const tool = createSwarmBoardTool({ host, registry, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'k', title: 'K', brief: 'k' }] })
    await call(tool, { action: 'dispatch', background: false })
    const task = stateBoard(registry).tasks[0]!
    expect(task.status).toBe('failed')
    expect(task.summary).toContain('PARTIAL finding in src/a.ts:10')
    expect(task.partial).toBe(true)
    expect(task.memberId).toBe('child-partial-1')
  })

  it('publishes memberId during execution and stops an unresponsive worker via interrupt plus dispose grace', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    const interrupts: Array<{ id: string; auth: unknown }> = []
    let disposeCalls = 0
    const host = { get(name: string) {
      if (name !== 'subagents') return undefined
      return {
        getProvider: () => ({}),
        startActivation: async () => ({ childId: 'child-live-1', result: new Promise(() => undefined), dispose: () => { disposeCalls += 1 } }),
        interrupt: (id: string, auth: unknown) => { interrupts.push({ id, auth }) },
      }
    } }
    const tool = createSwarmBoardTool({ host, registry, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'live', title: 'Live', brief: 'b' }], options: { stopGraceMs: 400 } })
    let settled = false
    const dp = call(tool, { action: 'dispatch', background: false }).then(r => { settled = true; return r })
    await flush()
    const mid = await call(tool, { action: 'status' }) as { state: SwarmState }
    expect(mid.state.tasks[0]!.memberId).toBe('child-live-1')
    expect(settled).toBe(false)

    await call(tool, { action: 'stop' })
    expect(interrupts.filter(entry => entry.id === 'child-live-1')).toHaveLength(1)
    expect(disposeCalls).toBe(0)
    await vi.advanceTimersByTimeAsync(450)
    await flush()
    const result = await dp as { cancelled?: boolean; stage: string }
    expect(settled).toBe(true)
    expect(result.cancelled).toBe(true)
    expect(disposeCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('tears down a worker handle that reports started after its grace deadline already settled', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    let lateStarted: ((hooks: { memberId: string; interrupt: () => boolean; dispose: () => void }) => void) | undefined
    let interrupts = 0
    let disposes = 0
    const runner: SwarmWorkerRunner = ({ task, onStarted }) => {
      expect(task.status).toBe('running')
      lateStarted = hooks => onStarted?.(hooks)
      return new Promise(() => undefined)
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'late', title: 'Late', brief: 'b', role: 'scout' }], options: { stopGraceMs: 50 } })
    const dp = call(tool, { action: 'dispatch', background: false })
    await flush()
    await call(tool, { action: 'stop' })
    await vi.advanceTimersByTimeAsync(80)
    await flush()
    const result = await dp as { cancelled: boolean; state: SwarmState }
    expect(result.cancelled).toBe(true)
    expect(result.state.tasks[0]!.status).toBe('cancelled')

    lateStarted!({ memberId: 'late-scout', interrupt: () => { interrupts += 1; return true }, dispose: () => { disposes += 1 } })
    expect(interrupts).toBe(1)
    expect(disposes).toBe(1)
    const maps = ensureSwarmRuntimeMaps(registry)
    expect(maps.workerRoles?.has('late-scout')).toBe(false)
    expect(maps.runs?.has('root-session')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('registers read-only roles reported during cancellation grace and removes them after disposal', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    let interrupts = 0
    let disposes = 0
    let reportStarted: ((hooks: { memberId: string; interrupt: () => boolean; dispose: () => void }) => void) | undefined
    const runner: SwarmWorkerRunner = ({ onStarted }) => {
      reportStarted = hooks => onStarted?.(hooks)
      return new Promise(() => undefined)
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'unwind', title: 'Unwind', brief: 'b', role: 'critic' }], options: { stopGraceMs: 100 } })
    const dp = call(tool, { action: 'dispatch', background: false })
    await flush()
    await call(tool, { action: 'stop' })
    const maps = ensureSwarmRuntimeMaps(registry)
    reportStarted!({ memberId: 'critic-unwinding', interrupt: () => { interrupts += 1; return true }, dispose: () => { disposes += 1 } })
    expect(interrupts).toBe(1)
    expect(maps.workerRoles?.get('critic-unwinding')?.role).toBe('critic')
    expect(createSwarmReadOnlyGuard(registry)({ name: 'write', agent: { session: { id: 'critic-unwinding' } } })).toBeDefined()
    expect(maps.runs?.get('root-session')?.tasks.get('unwind')?.activeMemberId()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(150)
    await flush()
    await dp
    expect(disposes).toBe(1)
    expect(interrupts).toBe(1)
    expect(maps.workerRoles?.has('critic-unwinding')).toBe(false)
  })

  it('returns a partial snapshot on external caller abort and keeps done tasks across retry', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    const runner: SwarmWorkerRunner = ({ task, signal }) => {
      if (task.id === 'fast') return Promise.resolve({ summary: 'FAST DONE RESULT' })
      return new Promise((_res, rej) => { signal.addEventListener('abort', () => rej(new Error('aborted mid-way')), { once: true }) })
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'fast', title: 'F', brief: 'f' }, { id: 'slow', title: 'S', brief: 's' }], options: { stopGraceMs: 100 } })
    const ac = new AbortController()
    const dp = call(tool, { action: 'dispatch', background: false }, ac.signal)
    await flush()
    ac.abort(new Error('user cancelled'))
    await vi.advanceTimersByTimeAsync(150)
    const result = await dp as { ok: boolean; cancelled: boolean; stage: string; nextAction: string; state: SwarmState }
    expect(result.ok).toBe(false)
    expect(result.cancelled).toBe(true)
    expect(result.stage).not.toBe('stopped')
    expect(result.state.tasks[0]!.status).toBe('done')
    expect(result.state.tasks[0]!.summary).toContain('FAST DONE RESULT')
    expect(result.state.tasks[1]!.status).toBe('cancelled')
    expect(typeof result.nextAction).toBe('string')

    const retried = await call(tool, { action: 'retry' }) as { state: SwarmState }
    expect(retried.state.tasks[0]!.status).toBe('done')
    expect(retried.state.tasks[1]!.status).toBe('queued')
  })

  it('resumes a stopped plan through retry once workers settle', async () => {
    const registry = freshRegistry()
    let failFirst = true
    const runner: SwarmWorkerRunner = async ({ signal }) => {
      if (!failFirst) return { summary: 'recovered cleanly' }
      return new Promise((_res, rej) => { signal.addEventListener('abort', () => rej(new Error('aborted by stop')), { once: true }) })
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'a', title: 'A', brief: 'a' }] })
    const dp = call(tool, { action: 'dispatch', background: false })
    await flush()
    await call(tool, { action: 'stop' })
    await dp
    expect(stateBoard(registry).stage).toBe('stopped')
    const retried = await call(tool, { action: 'retry' }) as { state: SwarmState }
    expect(retried.state.stage).toBe('planned')
    failFirst = false
    const done = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState }
    expect(done.state.stage).toBe('review')
    expect(done.state.tasks[0]!.summary).toBe('recovered cleanly')
  })

  it('injects upstream digests, role boundaries, filtered criteria, and prior attempts into worker prompts', () => {
    const baseTask = (over: Partial<SwarmTask>): SwarmTask => ({
      id: 'x', title: 'X', brief: 'brief', role: 'scout', dependsOn: [], writeScope: [], status: 'queued', attempts: 1, ...over,
    })
    const state: SwarmState = {
      version: 1, id: 's', sessionId: 'root-session', goal: 'g', stage: 'planned', limits: { maxActiveMembers: 2, maxDepth: 2 },
      criteria: [{ id: 'c1', text: 'CRIT_ONE_ONLY', verified: false }, { id: 'c2', text: 'CRIT_TWO_YES', verified: false }],
      tasks: [baseTask({ id: 'up', title: 'Upstream', status: 'done', summary: 'FOUND module at lib/x.ts:77' })],
      revision: 1, createdAt: 1, updatedAt: 1,
    }
    const scoutPrompt = workerPrompt(baseTask({
      dependsOn: ['up'], criteriaIds: ['c2'],
      priorAttempts: [{ attempt: 1, error: 'prev timeout', summary: 'draft at out/draft.md' }],
    }), state, false)
    expect(scoutPrompt).toContain('lib/x.ts:77')
    expect(scoutPrompt).toContain('CRIT_TWO_YES')
    expect(scoutPrompt).not.toContain('CRIT_ONE_ONLY')
    expect(scoutPrompt).toContain('SCOUT')
    expect(scoutPrompt).toContain('draft at out/draft.md')
    expect(scoutPrompt).toContain('swarm_board is not available')
    const builderPrompt = workerPrompt(baseTask({ role: 'builder', writeScope: ['src/a.ts'] }), state, true)
    expect(builderPrompt).toContain('Write scope: src/a.ts')
    expect(builderPrompt).toContain('may call swarm_board inside your own session')
  })

  it('shares the prerequisite summary budget across every upstream task', () => {
    const upstream = Array.from({ length: 10 }, (_, i) => ({
      id: 'up' + i, title: 'Up ' + i, brief: 'brief', role: 'builder' as const, dependsOn: [], writeScope: [],
      status: 'done' as const, attempts: 1, summary: '§'.repeat(1000),
    }))
    const target: SwarmTask = {
      id: 'down', title: 'Down', brief: 'use upstream', role: 'builder', dependsOn: upstream.map(task => task.id), writeScope: [], status: 'queued', attempts: 0,
    }
    const state: SwarmState = {
      version: 1, id: 's', sessionId: 'root-session', goal: 'g', stage: 'planned',
      limits: { maxActiveMembers: 2, maxDepth: 2 }, criteria: [{ id: 'c1', text: 'works', verified: false }],
      options: { prereqSummaryChars: 4500, prereqTotalChars: 500 }, tasks: [...upstream, target], revision: 1, createdAt: 1, updatedAt: 1,
    }
    const prompt = workerPrompt(target, state, false)
    expect(prompt.match(/§/g)?.length).toBe(500)
    expect(prompt).toContain('9 prerequisite summaries omitted: prereqTotalChars budget reached')
  })

  it('blocks write tools for scout/critic sessions only and cleans workerRoles after settlement', async () => {
    const registry = freshRegistry()
    const guard = createSwarmReadOnlyGuard(registry)
    const maps = ensureSwarmRuntimeMaps(registry)
    maps.workerRoles.set('s-child', { role: 'scout', taskId: 's1' })
    maps.workerRoles.set('c-child', { role: 'critic', taskId: 'c1' })
    maps.workerRoles.set('b-child', { role: 'builder', taskId: 'b1' })
    const scoutAgent = { session: { id: 's-child' } }
    expect(guard({ name: 'write', agent: scoutAgent })).toBeDefined()
    expect(guard({ name: 'edit', agent: scoutAgent })).toBeDefined()
    expect(guard({ name: 'apply_patch', agent: scoutAgent })).toBeDefined()
    expect(guard({ name: 'read', agent: scoutAgent })).toBeUndefined()
    expect(guard({ name: 'write', agent: { session: { id: 'c-child' } } })).toBeDefined()
    expect(guard({ name: 'write', agent: { session: { id: 'b-child' } } })).toBeUndefined()
    expect(guard({ name: 'write', agent: ROOT })).toBeUndefined()

    // Full mount through installSwarmBoard wires guard lifecycle onto the same shared workerRoles map.
    const guards: Array<(e: unknown) => unknown> = []
    const registered: unknown[] = []
    const scoutResult = deferred<unknown>()
    const fakeSubagents = {
      getProvider: () => ({}),
      startActivation: async () => ({ childId: 'scout-mounted-child', result: scoutResult.promise }),
      interrupt: () => undefined,
    }
    const fakeHost = {
      get(name: string) {
        if (name === 'tools') return { register: (t: unknown) => { registered.push(t); return () => {} }, guard: (g: (e: unknown) => unknown) => { guards.push(g); return () => {} } }
        if (name === 'subagents') return fakeSubagents
        return undefined
      },
      logger: { info: () => {} },
    }
    const disposeInstall = installSwarmBoard(fakeHost)
    expect(guards).toHaveLength(1)
    const tool = registered[0] as ReturnType<typeof createSwarmBoardTool>
    const shared = (globalThis as unknown as Record<PropertyKey, unknown>)[Symbol.for('@eddyskywalker/dsh-chatgpt-subscription/swarm-registry-v1')] as SwarmRegistry | undefined
    const reg = shared!
    expect(reg.workerRoles).toBeDefined()
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'sc', title: 'SC', brief: 'read', role: 'scout' }] })
    const routedAgent = { session: { id: 'root-session', header: { origin: 'user', provider: 'p', model: 'm' } }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
    await call(tool, { action: 'dispatch' }, undefined, routedAgent)
    await flush(30)
    expect(reg.workerRoles!.has('scout-mounted-child')).toBe(true)
    expect(guards[0]!({ name: 'write', agent: { session: { id: 'scout-mounted-child' } } })).toBeDefined()
    scoutResult.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'scout ok' }] })
    await vi.waitFor(() => { expect(reg.workerRoles!.has('scout-mounted-child')).toBe(false) })
    expect(guards[0]?.({ name: 'write', agent: { session: { id: 'scout-mounted-child' } } })).toBeUndefined()
    disposeInstall()
  })

  it('installs the read-only gate on the host root so independently mounted direct leaves are covered', () => {
    const registry = freshRegistry()
    ensureSwarmRuntimeMaps(registry).workerRoles.set('direct-leaf', { role: 'critic', taskId: 'review' })
    const guards: Array<(exec: { name?: unknown; agent?: unknown }) => { reason: string } | undefined> = []
    let disposed = false
    const rootCtx = { tools: { guard(guard: (typeof guards)[number]) { guards.push(guard); return () => { disposed = true } } } }
    const dispose = installSwarmReadOnlyGuard(rootCtx, registry)
    expect(guards).toHaveLength(1)
    // Root guard evaluation does not depend on a child-preset guard layer: the direct leaf's
    // session id is enough, whether it invokes native tools or code-only wrappers.
    expect(guards[0]!({ name: 'apply_patch', agent: { session: { id: 'direct-leaf' } } })).toEqual({
      reason: expect.stringContaining('read-only by policy'),
    })
    expect(guards[0]!({ name: 'read', agent: { session: { id: 'direct-leaf' } } })).toBeUndefined()
    dispose()
    expect(disposed).toBe(true)
    expect(() => installSwarmReadOnlyGuard({ tools: {} }, registry)).not.toThrow()
    expect(typeof installSwarmReadOnlyGuard(undefined, registry)).toBe('function')
  })

  it('returns compact snapshots by default and full detail on demand', async () => {
    const registry = freshRegistry()
    const longSummary = 'S'.repeat(9000)
    const longBrief = 'B'.repeat(1600)
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => ({ summary: longSummary }) })
    await call(tool, { ...BASE_PLAN, tasks: [1, 2, 3, 4].map(i => ({ id: 't' + i, title: 'T' + i, brief: longBrief })) })
    const d = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState }
    const compactText = JSON.stringify(d)
    const compactRender = (tool as unknown as { output: { render(a: unknown, v: unknown): Array<{ text: string }> } }).output.render({}, d)[0]!.text
    expect(compactRender).toBe(compactText)
    expect(d.state.tasks[0]!.brief).toBeUndefined()
    expect((d.state.tasks[0]!.summary ?? '').length).toBeLessThanOrEqual(2500)
    expect((d.state.tasks[0]!.summary ?? '').length).toBeGreaterThan(0)

    const full = await call(tool, { action: 'status', full: true }) as { state: SwarmState }
    expect(full.state.tasks[0]!.brief).toBe(longBrief)
    expect(full.state.tasks[0]!.summary).toBe(longSummary)
    expect(JSON.stringify(full).length).toBeGreaterThan(compactText.length * 2)

    const partialDetail = await call(tool, { action: 'status', taskIds: ['t2'] }) as { state: SwarmState }
    expect(partialDetail.state.tasks[1]!.summary).toBe(longSummary)
    expect((partialDetail.state.tasks[0]!.summary ?? '').length).toBeLessThan(3000)
  })

  it('reports no-progress blockers instead of silently looping dispatch and keeps touchSwarm stage consistent', async () => {
    const registry = freshRegistry()
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async ({ task }) => {
      if (task.id === 'up') throw new Error('upstream exploded')
      return { summary: 'downstream ran' }
    } })
    await call(tool, { ...BASE_PLAN, tasks: [
      { id: 'up', title: 'Up', brief: 'u' },
      { id: 'down', title: 'Down', brief: 'd', dependsOn: ['up'] },
    ] })
    const d1 = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState }
    expect(d1.state.stage).toBe('blocked')
    expect(d1.state.tasks[1]!.status).toBe('queued')
    const d2 = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState; run: { dispatchedCount: number; blockedOn: Array<{ taskId: string }>; noProgressReason?: string }; nextAction: string }
    expect(d2.run.dispatchedCount).toBe(0)
    expect(d2.run.noProgressReason).toBe('prerequisite_failed_or_cancelled')
    expect(d2.run.blockedOn[0]?.taskId).toBe('down')
    expect(d2.nextAction).toContain('do NOT loop dispatch')

    const synthetic = { stage: 'running', tasks: [{ id: 'a', status: 'done', dependsOn: [] }, { id: 'b', status: 'queued', dependsOn: ['a'] }], revision: 1, updatedAt: 0 } as unknown as SwarmState
    touchSwarm(synthetic, 10)
    expect(synthetic.stage).toBe('planned')
  })

  it('resets verified criteria on retry and supports explicit verify replacement', async () => {
    const registry = freshRegistry()
    let failB = true
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async ({ task }) => {
      if (task.id === 'b' && failB) throw new Error('b failed')
      return { summary: 'ok ' + task.id }
    } })
    await call(tool, { ...BASE_PLAN, criteria: [{ id: 'c1', text: 'all pass' }, { id: 'c2', text: 'b ok' }] })
    await call(tool, { action: 'dispatch', background: false })
    await call(tool, { action: 'verify', criterionId: 'c1', evidence: 'old check' })
    await expect(call(tool, { action: 'verify', criterionId: 'c1', evidence: 'rewrite' })).rejects.toThrow(/already verified/)
    await call(tool, { action: 'verify', criterionId: 'c1', evidence: 'updated check', replace: true })
    expect(stateBoard(registry).criteria[0]!.evidence).toBe('updated check')

    await call(tool, { action: 'retry' })
    expect(stateBoard(registry).criteria[0]!.verified).toBe(false)
    expect(stateBoard(registry).criteria[0]!.previousEvidence).toBe('updated check')
    failB = false
    await call(tool, { action: 'dispatch', background: false })
    await expect(call(tool, { action: 'accept', summary: 'premature' })).rejects.toThrow(/lead verification is missing/)
    await call(tool, { action: 'verify', criterionId: 'c1', evidence: 'fresh run checked' })
    await call(tool, { action: 'verify', criterionId: 'c2', evidence: 'b verified' })
    const acc = await call(tool, { action: 'accept', summary: 'accepted' }) as { state: SwarmState }
    expect(acc.state.stage).toBe('accepted')
  })

  it('carries prior attempts into retry and applies updates atomically', async () => {
    const registry = freshRegistry()
    const prompts: string[] = []
    let attempt = 0
    const runner: SwarmWorkerRunner = async ({ task, state }) => {
      attempt += 1
      prompts.push(workerPrompt(task, state, false))
      if (attempt === 1) throw new Error('section 3 failed')
      return { summary: 'finished' }
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 't1', title: 'T', brief: 'write all sections' }] })
    await call(tool, { action: 'dispatch', background: false })
    // Cyclic update is rejected before mutating any task.
    await expect(call(tool, { action: 'retry', updates: { t1: { brief: 'cyclic bad', dependsOn: ['t1'] } } })).rejects.toThrow(/itself|cycle/)
    expect(stateBoard(registry).tasks[0]!.brief).toBe('write all sections')

    await call(tool, { action: 'retry', updates: { t1: { brief: 'NARROWED: only section 3' } } })
    await call(tool, { action: 'dispatch', background: false })
    expect(prompts[1]).toContain('NARROWED: only section 3')
    expect(prompts[1]).toContain('section 3 failed')
    expect(prompts[1]).toContain('Check files and artifacts')
  })

  it('refuses to edit a completed task without explicitly rerunning it', async () => {
    const registry = freshRegistry()
    const prompts: string[] = []
    const runner: SwarmWorkerRunner = async ({ task, state }) => {
      prompts.push(workerPrompt(task, state, false))
      return { summary: 'produced: ' + task.brief }
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, {
      ...BASE_PLAN, criteria: [{ id: 'c1', text: 'works' }],
      tasks: [{ id: 'a', title: 'A', brief: 'do A', writeScope: ['a.ts'] }],
    })
    await call(tool, { action: 'dispatch', background: false })
    await call(tool, { action: 'verify', criterionId: 'c1', evidence: 'checked old A' })

    await expect(call(tool, {
      action: 'retry', preserveEvidence: true, updates: { a: { brief: 'unexecuted B', writeScope: ['b.ts'] } },
    })).rejects.toThrow(/not selected for retry/)
    const board = stateBoard(registry)
    expect(board.tasks[0]).toMatchObject({
      status: 'done', brief: 'do A', writeScope: ['a.ts'], attempts: 1, summary: 'produced: do A',
    })
    expect(board.stage).toBe('review')
    expect(board.criteria[0]).toMatchObject({ verified: true, evidence: 'checked old A' })
    expect(prompts).toHaveLength(1)

    const forced = await call(tool, {
      action: 'retry', taskIds: ['a'], force: true, preserveEvidence: true,
      updates: { a: { brief: 'rerun B', writeScope: ['b.ts'] } },
    }) as { meta: { requeuedIds: string[]; updatedBriefIds: string[] } }
    expect(forced.meta.requeuedIds).toEqual(['a'])
    expect(forced.meta.updatedBriefIds).toEqual(['a'])
    expect(board.tasks[0]).toMatchObject({ status: 'queued', brief: 'rerun B', writeScope: ['b.ts'], attempts: 1 })
    expect(board.tasks[0]!.priorAttempts).toHaveLength(1)
    expect(board.stage).toBe('planned')

    await call(tool, { action: 'dispatch', background: false })
    expect(board.tasks[0]).toMatchObject({ status: 'done', attempts: 2, summary: 'produced: rerun B' })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('Brief: rerun B')
    expect(prompts[1]).toContain('Write scope: b.ts')
  })

  it('cancel_task stops only its target while sibling tasks finish cleanly', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    const gates = new Map<string, ReturnType<typeof deferred<{ summary: string }>>>()
    const runner: SwarmWorkerRunner = ({ task, signal }) => {
      if (task.id === 'stuck') {
        return new Promise((_res, rej) => { signal.addEventListener('abort', () => rej(new Error('cancelled stuck task')), { once: true }) })
      }
      const d = deferred<{ summary: string }>()
      gates.set(task.id, d)
      return d.promise
    }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, getLimits: () => ({ maxActiveMembers: 3, maxDepth: 2 }), getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'a', title: 'A', brief: 'a' }, { id: 'stuck', title: 'S', brief: 's' }, { id: 'b', title: 'B', brief: 'b' }], options: { stopGraceMs: 200 } })
    const dp = call(tool, { action: 'dispatch', background: false })
    await flush()
    const cancelRes = await call(tool, { action: 'cancel_task', taskId: 'stuck' }) as { ok: boolean }
    expect(cancelRes.ok).toBe(true)
    const unwinding = await call(tool, { action: 'steer', taskId: 'stuck', message: 'late nudge' }) as { ok: boolean; error: string }
    expect(unwinding.ok).toBe(false)
    expect(unwinding.error).toMatch(/not running in an active dispatch/)
    gates.get('a')!.resolve({ summary: 'a result' })
    gates.get('b')!.resolve({ summary: 'b result' })
    await vi.advanceTimersByTimeAsync(250)
    await flush()
    const res = await dp as { state: SwarmState }
    const byId = Object.fromEntries(res.state.tasks.map(t => [t.id, t]))
    expect(byId.a!.status).toBe('done')
    expect(byId.b!.status).toBe('done')
    expect(byId.b!.summary).toBe('b result')
    expect(byId.stuck!.status).toBe('cancelled')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cools down rate-limited pool routes and supports steer messaging via host sendMessage', async () => {
    const registry = freshRegistry()
    const usedModels: string[] = []
    const steered: Array<{ targetId: string; text: string }> = []
    const host = { get(name: string) {
      if (name === 'subagents') return { sendMessage: async (_s: unknown, targetId: string, content: Array<{ text: string }>) => { steered.push({ targetId, text: content[0]!.text }); return 'm1' } }
      return undefined
    } }
    const runner: SwarmWorkerRunner = async ({ route }) => {
      usedModels.push(route.model)
      if (route.model === 'bad') throw new Error('HTTP 429 rate limit exceeded')
      return { summary: 'good result' }
    }
    const tool = createSwarmBoardTool({
      host, registry, runWorker: runner, getLimits: () => ({ maxActiveMembers: 1, maxDepth: 1 }),
      getRoutes: () => [{ provider: 'p', model: 'bad' }, { provider: 'p', model: 'good' }],
    })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 't1', title: 'T1', brief: '1' }, { id: 't2', title: 'T2', brief: '2' }] })
    const d = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState }
    expect(usedModels).toEqual(['bad', 'good'])
    expect(d.state.tasks[0]!.status).toBe('failed')
    expect(d.state.tasks[1]!.status).toBe('done')
    await call(tool, { action: 'retry' })
    await call(tool, { action: 'dispatch', background: false })
    expect(usedModels).toEqual(['bad', 'good', 'good'])
    expect(stateBoard(registry).tasks[0]!.status).toBe('done')

    // A finished task keeps its id for display, but steering must never wake that idle child.
    stateBoard(registry).tasks[0]!.memberId = 'member-steer-old'
    const afterDone = await call(tool, { action: 'steer', taskId: 't1', message: 'focus on file Y' }) as { ok: boolean; error: string }
    expect(afterDone.ok).toBe(false)
    expect(afterDone.error).toMatch(/not running in an active dispatch/)
    expect(steered).toEqual([])

    // A forced requeue leaves no live child, so the instruction is kept in the queued brief.
    await call(tool, { action: 'retry', taskIds: ['t1'], force: true })
    const queued = await call(tool, { action: 'steer', taskId: 't1', message: 'focus on file Y' }) as { ok: boolean; status: string; queued: boolean; steered: boolean }
    expect(queued).toMatchObject({ ok: true, status: 'queued', queued: true, steered: false })
    expect(steered).toEqual([])
    expect(stateBoard(registry).tasks[0]!.brief).toContain('focus on file Y')
  })

  it('delivers an instruction saved for a queued task in its worker brief when its dependency wave starts', async () => {
    const registry = freshRegistry()
    const gate = deferred<{ summary: string }>()
    let deliveredBrief = ''
    const tool = createSwarmBoardTool({
      registry,
      getRoutes: () => [{ provider: 'p', model: 'm' }],
      getLimits: () => ({ maxActiveMembers: 1, maxDepth: 1 }),
      runWorker: async ({ task }) => {
        if (task.id === 'a') return await gate.promise
        deliveredBrief = task.brief
        return { summary: 'b done' }
      },
    })
    await call(tool, {
      ...BASE_PLAN,
      tasks: [{ id: 'a', title: 'A', brief: 'first' }, { id: 'b', title: 'B', brief: 'second', dependsOn: ['a'] }],
    })
    const running = call(tool, { action: 'dispatch', background: false })
    await flush()
    const queued = await call(tool, { action: 'steer', taskId: 'b', message: 'include the new acceptance case' }) as { ok: boolean; queued: boolean }
    expect(queued).toMatchObject({ ok: true, queued: true })
    gate.resolve({ summary: 'a done' })
    await running
    expect(deliveredBrief).toContain('include the new acceptance case')
  })

  it('steers only the current live attempt, not a completed or accepted task', async () => {
    const registry = freshRegistry()
    const gate = deferred<{ summary: string; memberId: string }>()
    const delivered: Array<{ targetId: string; text: string }> = []
    const host = { get(name: string) {
      if (name === 'subagents') return { sendMessage: async (_sender: unknown, targetId: string, content: Array<{ text: string }>) => { delivered.push({ targetId, text: content[0]!.text }); return 'message-1' } }
      return undefined
    } }
    const runner: SwarmWorkerRunner = ({ onStarted }) => {
      onStarted?.({ memberId: 'live-member', interrupt: () => false, dispose: () => undefined })
      return gate.promise
    }
    const tool = createSwarmBoardTool({ host, registry, runWorker: runner, getRoutes: () => [{ provider: 'p', model: 'm' }] })
    await call(tool, { ...BASE_PLAN, criteria: [{ id: 'c1', text: 'works' }], tasks: [{ id: 'a', title: 'A', brief: 'a' }] })
    const dp = call(tool, { action: 'dispatch', background: false })
    await flush()

    const live = await call(tool, { action: 'steer', taskId: 'a', message: 'focus on file Y' }) as { ok: boolean; memberId: string; steered: boolean }
    expect(live).toMatchObject({ ok: true, memberId: 'live-member', steered: true })
    expect(delivered).toEqual([{ targetId: 'live-member', text: 'focus on file Y' }])

    gate.resolve({ summary: 'finished', memberId: 'live-member' })
    await dp
    const done = await call(tool, { action: 'steer', taskId: 'a', message: 'late nudge' }) as { ok: boolean; steered: boolean }
    expect(done).toMatchObject({ ok: false, steered: false })
    await call(tool, { action: 'verify', criterionId: 'c1', evidence: 'checked output' })
    await call(tool, { action: 'accept', summary: 'accepted' })
    const accepted = await call(tool, { action: 'steer', taskId: 'a', message: 'late nudge' }) as { ok: boolean; steered: boolean }
    expect(accepted).toMatchObject({ ok: false, steered: false })
    expect(delivered).toHaveLength(1)
  })

  it('validates criteriaIds and rejects automatic elapsed deadlines at open', async () => {
    const registry = freshRegistry()
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => ({ summary: 'ok' }) })
    await expect(call(tool, { ...BASE_PLAN, tasks: [{ id: 'x', title: 'X', brief: 'x', criteriaIds: ['missing'] }] })).rejects.toThrow(/unknown criterion/)
    await expect(call(tool, { ...BASE_PLAN, tasks: [{ id: 'x', title: 'X', brief: 'x', timeoutMs: 100 }] })).rejects.toThrow(/timeoutMs is not supported/)
    await expect(call(tool, { ...BASE_PLAN, options: { taskTimeoutMs: 100 } })).rejects.toThrow(/automatic elapsed-time deadlines/)
    await expect(call(tool, { ...BASE_PLAN, options: { wallClockMs: 100 } })).rejects.toThrow(/automatic elapsed-time deadlines/)
  })

  it('wires enforceReadOnly, blocks mutating shell commands for read-only roles, and enforces builder writeScope', () => {
    const registry = freshRegistry()
    const guard = createSwarmReadOnlyGuard(registry)
    const maps = ensureSwarmRuntimeMaps(registry)
    maps.workerRoles.set('scout-on', { role: 'scout', taskId: 's1', enforceReadOnly: true })
    maps.workerRoles.set('scout-off', { role: 'scout', taskId: 's2', enforceReadOnly: false })
    maps.workerRoles.set('builder-scoped', { role: 'builder', taskId: 'b1', enforceReadOnly: true, writeScope: ['src/features/**'], cwd: '/repo' })

    expect(isMutatingShellCommand('git status && git diff')).toBe(false)
    expect(isMutatingShellCommand('npm test 2>&1')).toBe(false)
    expect(isMutatingShellCommand('echo hi > out.txt')).toBe(true)
    expect(isMutatingShellCommand('git checkout -- src/a.ts')).toBe(true)
    expect(isMutatingShellCommand('Set-Content a.txt "x"')).toBe(true)
    expect(guard({ name: 'bash', agent: { session: { id: 'scout-on' } }, args: { command: 'git status' } })).toBeUndefined()
    expect(guard({ name: 'bash', agent: { session: { id: 'scout-on' } }, args: { command: 'rm -f src/a.ts' } })).toBeDefined()
    expect(guard({ name: 'write', agent: { session: { id: 'scout-off' } }, args: { file_path: 'src/a.ts' } })).toBeUndefined()
    expect(guard({ name: 'write', agent: { session: { id: 'builder-scoped' } }, args: { file_path: '/repo/src/features/a.ts' } })).toBeUndefined()
    expect(guard({ name: 'write', agent: { session: { id: 'builder-scoped' } }, args: { file_path: '/repo/other/b.ts' } })).toBeDefined()
  })

  it('skips duplicate guard mounting when the root guard is already active', () => {
    const registry = (globalThis as unknown as Record<PropertyKey, unknown>)[Symbol.for('@eddyskywalker/dsh-chatgpt-subscription/swarm-registry-v1')] as SwarmRegistry | undefined
    const rootGuards: unknown[] = []
    const presetGuards: unknown[] = []
    const disposeRoot = installSwarmReadOnlyGuard({ tools: { guard: (g: unknown) => { rootGuards.push(g); return () => undefined } } }, registry)
    const disposePreset = installSwarmBoard({
      get(name: string) {
        if (name === 'tools') return { register: () => () => undefined, guard: (g: unknown) => { presetGuards.push(g); return () => undefined } }
        return undefined
      },
      logger: { info: () => undefined },
    })
    expect(rootGuards).toHaveLength(1)
    expect(presetGuards).toHaveLength(0)
    disposePreset()
    disposeRoot()
  })

  it('reports STOPPING when dispatching a replacement while a stopped run winds down and preserves cancelled state on late stop completion', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    const gate = deferred<{ summary: string }>()
    const tool = createSwarmBoardTool({
      registry,
      getRoutes: () => [{ provider: 'p', model: 'm' }],
      runWorker: () => gate.promise,
    })
    await call(tool, { ...BASE_PLAN, goal: 'old', tasks: [{ id: 'old', title: 'Old', brief: 'old' }], options: { stopGraceMs: 500 } })
    const dp = call(tool, { action: 'dispatch', background: false })
    await flush()
    const stopRes = await call(tool, { action: 'stop' }) as { state: SwarmState }
    const oldState = stopRes.state
    expect(oldState.stopping).toBe(true)
    await call(tool, { ...BASE_PLAN, goal: 'new', tasks: [{ id: 'new', title: 'New', brief: 'new' }] })
    expect(stateBoard(registry).history).toHaveLength(1)
    expect(stateBoard(registry).history?.[0]?.goal).toBe('old')
    await expect(call(tool, { action: 'dispatch', background: false })).rejects.toThrow(/winding down/)
    gate.resolve({ summary: 'late finished output' })
    await flush()
    const oldRes = await dp as { state: SwarmState }
    expect(oldRes.state.tasks[0]?.status).toBe('cancelled')
    expect(oldRes.state.tasks[0]?.summary).toContain('late finished output')
    expect(oldRes.state.tasks[0]?.partial).toBe(true)
    expect(oldRes.state.stopping).toBeUndefined()
  })

  it('waits for cooldown instead of hammering the pool when every route is cooling down', async () => {
    vi.useFakeTimers()
    const registry = freshRegistry()
    const timestamps: number[] = []
    let fail = true
    const tool = createSwarmBoardTool({
      registry,
      getLimits: () => ({ maxActiveMembers: 3, maxDepth: 1 }),
      getRoutes: () => [{ provider: 'p', model: 'only' }],
      runWorker: async () => {
        timestamps.push(Date.now())
        if (fail) throw new Error('HTTP 429 quota exceeded')
        return { summary: 'recovered' }
      },
    })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'a', title: 'A', brief: 'a' }, { id: 'b', title: 'B', brief: 'b' }], options: { routeCooldownMs: 1000 } })
    await call(tool, { action: 'dispatch', background: false })
    expect(stateBoard(registry).tasks[0]?.status).toBe('failed')
    await call(tool, { action: 'retry' })
    fail = false
    const dp = call(tool, { action: 'dispatch', background: false })
    for (let i = 0; i < 6; i += 1) {
      await flush()
      await vi.advanceTimersByTimeAsync(1100)
    }
    await dp
    expect(stateBoard(registry).stage).toBe('review')
    expect(timestamps.length).toBeGreaterThanOrEqual(3)
    expect(timestamps[2]! - timestamps[0]!).toBeGreaterThanOrEqual(900)
  })

  it('detects normalized Windows/glob writeScope overlaps and evicts idle LRU boards', () => {
    const registry = freshRegistry()
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => ({ summary: 'ok' }) })
    return call(tool, {
      action: 'open', goal: 'overlap check', criteria: [{ id: 'c1', text: 'ok' }],
      tasks: [
        { id: 'a', title: 'A', brief: 'a', role: 'builder', writeScope: ['./src\\features/**'] },
        { id: 'b', title: 'B', brief: 'b', role: 'builder', writeScope: ['src/features/panel.ts'] },
      ],
    }).then((res) => {
      const warnings = (res as { warnings?: string[] }).warnings ?? []
      expect(warnings.some(w => w.includes('overlapping writeScope'))).toBe(true)
      for (let i = 0; i < 6; i += 1) {
        const s = { ...stateBoard(registry), sessionId: `s-${i}`, id: `swarm-s-${i}`, stage: 'accepted' as const }
        rememberSwarmBoard(registry, `s-${i}`, s, 3, false)
      }
      expect(registry.boards.size).toBe(3)
      expect(registry.boards.has('s-5')).toBe(true)
      expect(registry.boards.has('s-0')).toBe(false)
    })
  })

  it('persists boards atomically and marks in-flight runs interrupted after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-swarm-store-'))
    const filePath = join(dir, 'boards.json')
    try {
      const regA = freshRegistry()
      const board: SwarmState = {
        version: 1, id: 'swarm-r1', sessionId: 'r1', goal: 'persist me', stage: 'running',
        limits: { maxActiveMembers: 2, maxDepth: 2 },
        criteria: [{ id: 'c1', text: 'ok', verified: false }],
        tasks: [{ id: 't1', title: 'T1', brief: 'b1', role: 'builder', dependsOn: [], writeScope: [], status: 'running', attempts: 1, summary: 'halfway' }],
        revision: 2, createdAt: 100, updatedAt: 200,
      }
      regA.boards.set('r1', board)
      const storeA = createSwarmBoardStore({ registry: regA, filePath, debounceMs: 0, now: () => 500 })
      await storeA.flush()
      await storeA.dispose()

      const regB = freshRegistry()
      const storeB = createSwarmBoardStore({ registry: regB, filePath, debounceMs: 0, now: () => 900 })
      expect(await storeB.hydrate()).toBe(1)
      const restored = regB.boards.get('r1')!
      expect(restored.stage).toBe('blocked')
      expect(restored.interruptedByRestart).toBe(true)
      expect(restored.tasks[0]?.status).toBe('cancelled')
      expect(restored.tasks[0]?.partial).toBe(true)
      expect(restored.tasks[0]?.summary).toBe('halfway')
      await storeB.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces loopback and same-origin POST checks on the swarm action route', async () => {
    const registry = freshRegistry()
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => ({ summary: 'ok' }) })
    await call(tool, { ...BASE_PLAN, tasks: [{ id: 'a', title: 'A', brief: 'a' }] })
    const route = makeSwarmActionRoute(registry, () => 123)
    const getRoute = makeSwarmBoardRoute(registry)

    const invoke = async (target: typeof route, opts: { method: string; url?: string; ip?: string; host?: string; origin?: string; contentType?: string; body?: unknown }) => {
      const chunks = opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))]
      const req = Object.assign(Readable.from(chunks), {
        method: opts.method,
        url: opts.url ?? '/api/dsh-swarm/action',
        headers: {
          host: opts.host ?? '127.0.0.1:3000',
          ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
          ...(opts.contentType !== undefined ? { 'content-type': opts.contentType } : {}),
        },
        socket: { remoteAddress: opts.ip ?? '127.0.0.1' },
      }) as unknown as IncomingMessage
      let status = 200
      let text = ''
      const res = {
        setHeader: () => undefined,
        writeHead: (code: number) => { status = code },
        end: (payload?: string) => { text = payload ?? '' },
      } as unknown as ServerResponse
      await target.handler(req, res)
      return { status, body: JSON.parse(text || '{}') as Record<string, unknown> }
    }

    expect((await invoke(getRoute, { method: 'GET', url: '/api/dsh-swarm/board?session=root-session' })).status).toBe(200)
    expect((await invoke(route, { method: 'POST', origin: 'https://evil.example', contentType: 'application/json', body: { sessionId: 'root-session', action: 'stop' } })).status).toBe(403)
    expect((await invoke(route, { method: 'POST', origin: 'http://127.0.0.1:3000', contentType: 'text/plain', body: {} })).status).toBe(415)
    const stopped = await invoke(route, { method: 'POST', origin: 'http://127.0.0.1:3000', contentType: 'application/json', body: { sessionId: 'root-session', action: 'stop' } })
    expect(stopped.status).toBe(200)
    expect((stopped.body.state as SwarmState).stage).toBe('stopped')
    const retried = await invoke(route, { method: 'POST', origin: 'http://127.0.0.1:3000', contentType: 'application/json', body: { sessionId: 'root-session', action: 'retry', dispatch: false } })
    expect(retried.status).toBe(200)
    expect((retried.body.state as SwarmState).stage).toBe('planned')
  })
})
