import { describe, expect, it } from 'vitest'
import { createSwarmBoardTool as createPromptSwarmBoardTool } from '../../src/host/runtime/swarm/tool.ts'

const createSwarmBoardTool: typeof createPromptSwarmBoardTool = (deps = {}) => createPromptSwarmBoardTool({ allowBlockingDispatch: true, ...deps })
import { createSwarmWorkerRunner, resolveSwarmRoutes, type SwarmWorkerRunner } from '../../src/host/runtime/swarm/runner.ts'
import type { SwarmRegistry } from '../../src/host/runtime/swarm/registry.ts'
import type { SwarmState } from '../../src/shared/swarm-types.ts'

const ROOT = { session: { id: 'root-session', header: { origin: 'user' } } }
const WORKER = { session: { id: 'worker-session', header: { origin: 'subagent', parentSession: 'root-session' } } }
function freshRegistry(): SwarmRegistry { return { boards: new Map(), controllers: new Map() } }
function call(tool: ReturnType<typeof createSwarmBoardTool>, args: Record<string, unknown>, agent: unknown = ROOT) {
  return (tool as unknown as { execute(a: Record<string, unknown>, e: unknown): Promise<Record<string, unknown>> }).execute(args, { agent, signal: new AbortController().signal })
}
const PLAN = {
  action: 'open', goal: 'ship the bounded change',
  criteria: [{ id: 'c1', text: 'tests pass' }, { id: 'c2', text: 'diff is scoped' }],
  tasks: [
    { id: 't1', title: 'Inspect', brief: 'read src', role: 'scout', writeScope: [] },
    { id: 't2', title: 'Build', brief: 'edit src/index.ts', role: 'builder', writeScope: ['src/index.ts'] },
    { id: 't3', title: 'Review', brief: 'review t2 diff', role: 'critic', dependsOn: ['t2'] },
  ],
}

describe('swarm board', () => {
  it('runs only its own concurrency, rotates the subagent pool, and reserves acceptance for the lead', async () => {
    const registry = freshRegistry()
    let active = 0
    let peak = 0
    const routes: string[] = []
    const runner: SwarmWorkerRunner = async ({ task, route, signal }) => {
      expect(signal.aborted).toBe(false)
      active += 1; peak = Math.max(peak, active)
      routes.push(route.provider + '/' + route.model)
      await new Promise(resolve => setTimeout(resolve, 5))
      active -= 1
      return { memberId: 'member-' + task.id, summary: 'evidence for ' + task.id }
    }
    const tool = createSwarmBoardTool({
      registry, runWorker: runner, getLimits: () => ({ maxActiveMembers: 2, maxDepth: 3 }),
      getRoutes: () => [{ provider: 'pool-a', model: 'one' }, { provider: 'pool-b', model: 'two' }],
    })
    const opened = await call(tool, PLAN) as { state: SwarmState }
    expect(opened.state.stage).toBe('planned')
    expect(opened.state.limits).toEqual({ maxActiveMembers: 2, maxDepth: 3 })
    const dispatched = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState; limitsSource: string }
    expect(peak).toBe(2)
    expect(routes).toEqual(['pool-a/one', 'pool-b/two', 'pool-a/one'])
    expect(dispatched.state.tasks.map(task => task.status)).toEqual(['done', 'done', 'done'])
    expect(dispatched.state.stage).toBe('review')
    expect(dispatched.limitsSource).toBe('swarm')
    await expect(call(tool, { action: 'verify', criterionId: 'c1', evidence: 'vitest passed' })).resolves.toBeTruthy()
    await expect(call(tool, { action: 'verify', criterionId: 'c1', evidence: 'rewritten later' })).rejects.toThrow(/already verified/)
    await expect(call(tool, { action: 'accept', summary: 'partial' })).rejects.toThrow(/lead verification is missing for c2/)
    await expect(call(tool, { action: 'accept', summary: 'nope' }, WORKER)).rejects.toThrow(/no swarm plan in this session/)
    await call(tool, { action: 'verify', criterionId: 'c2', evidence: 'git diff checked' })
    const accepted = await call(tool, { action: 'accept', summary: 'accepted after lead checks' }) as { state: SwarmState }
    expect(accepted.state.stage).toBe('accepted')
    expect(accepted.state.acceptedAt).toBeTypeOf('number')
    await expect(call(tool, { action: 'stop' })).rejects.toThrow(/cannot stop an accepted swarm/)
    await expect(call(tool, { action: 'verify', criterionId: 'c1', evidence: 'late edit' })).rejects.toThrow(/cannot change verification/) 
  })

  it('uses the plugin-owned limits source rather than any global subagent capacity', async () => {
    const registry = freshRegistry()
    registry.limitsSource = () => ({ maxActiveMembers: 1, maxDepth: 4 })
    let peak = 0, active = 0
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => {
      active += 1; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 3)); active -= 1; return { summary: 'ok' }
    } })
    const opened = await call(tool, { ...PLAN, tasks: PLAN.tasks.slice(0, 2) }) as { state: SwarmState }
    expect(opened.state.limits).toEqual({ maxActiveMembers: 1, maxDepth: 4 })
    await call(tool, { action: 'dispatch', background: false })
    expect(peak).toBe(1)
  })

  it('surfaces a blocked member, retries only after explicit action, and refuses premature acceptance', async () => {
    const registry = freshRegistry()
    let fail = true
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async ({ task }) => {
      if (fail && task.id === 't2') throw new Error('worker exploded')
      return { summary: 'done' }
    } })
    await call(tool, { ...PLAN, tasks: PLAN.tasks.slice(0, 2), criteria: [{ id: 'c1', text: 'all done' }] })
    const blocked = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState }
    expect(blocked.state.stage).toBe('blocked')
    expect(blocked.state.tasks[1]?.status).toBe('failed')
    expect(blocked.state.tasks[1]?.error).toContain('worker exploded')
    await expect(call(tool, { action: 'accept', summary: 'not yet' })).rejects.toThrow(/not done/)
    const retried = await call(tool, { action: 'retry' }) as { state: SwarmState }
    expect(retried.state.stage).toBe('planned')
    expect(retried.state.tasks[1]?.status).toBe('queued')
    fail = false
    const done = await call(tool, { action: 'dispatch', background: false }) as { state: SwarmState }
    expect(done.state.stage).toBe('review')
  })

  it('rejects cyclic plans and empty model pools before starting any worker', async () => {
    const registry = freshRegistry()
    const tool = createSwarmBoardTool({ registry, getRoutes: () => [], runWorker: async () => ({ summary: 'never' }) })
    await expect(call(tool, { ...PLAN, tasks: [{ id: 'a', title: 'A', brief: 'a', dependsOn: ['b'] }, { id: 'b', title: 'B', brief: 'b', dependsOn: ['a'] }] })).rejects.toThrow(/cycle/)
    await call(tool, PLAN)
    await expect(call(tool, { action: 'dispatch', background: false })).rejects.toThrow(/configure the default subagent model/)
  })

  it('does not expose blocking dispatch to prompt-facing callers', async () => {
    const registry = freshRegistry()
    let starts = 0
    const tool = createPromptSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => { starts += 1; return { summary: 'never' } } })
    const parameters = (tool as unknown as { parameters: Record<string, unknown> }).parameters
    expect(parameters).not.toHaveProperty('background')
    await call(tool, PLAN)
    await expect(call(tool, { action: 'dispatch', background: false })).rejects.toThrow(/blocking dispatch is disabled/)
    expect(starts).toBe(0)
  })

  it('removes wait and its timeout from the model contract', async () => {
    const registry = freshRegistry()
    const tool = createPromptSwarmBoardTool({ registry, getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => ({ summary: 'never' }) })
    const properties = (tool as unknown as { parameters: { properties: Record<string, unknown> } }).parameters.properties
    expect((properties.action as { enum?: string[] }).enum).not.toContain('wait')
    expect(properties).not.toHaveProperty('waitMs')
    await call(tool, PLAN)
    await expect(call(tool, { action: 'wait', waitMs: 60_000 })).rejects.toThrow(/action.*must be one of/)
  })

  it('reports task-graph width and suggests safe parallel slicing without removing real dependencies', async () => {
    const registry = freshRegistry()
    const tool = createSwarmBoardTool({ registry, getLimits: () => ({ maxActiveMembers: 4, maxDepth: 2 }), getRoutes: () => [{ provider: 'p', model: 'm' }], runWorker: async () => ({ summary: 'never' }) })
    const tasks = [
      { id: 'a', title: 'A', brief: 'a' },
      { id: 'b', title: 'B', brief: 'b', dependsOn: ['a'] },
      { id: 'c', title: 'C', brief: 'c', dependsOn: ['b'] },
      { id: 'd', title: 'D', brief: 'd', dependsOn: ['c'] },
    ]
    const narrow = await call(tool, { action: 'open', goal: 'serial work', criteria: [{ id: 'c', text: 'works' }], tasks }) as { parallelism: { firstWave: number; widestWave: number; waves: number[]; slots: number }; warnings?: string[]; state: SwarmState }
    expect(narrow.parallelism).toEqual({ taskCount: 4, firstWave: 1, widestWave: 1, waves: [1, 1, 1, 1], slots: 4 })
    expect(narrow.warnings?.some(warning => warning.includes('widest wave 1 of 4 slots'))).toBe(true)
    expect(narrow.state.tasks[3]!.dependsOn).toEqual(['c'])

    const wide = await call(tool, {
      action: 'open', goal: 'parallel work', criteria: [{ id: 'c', text: 'works' }],
      tasks: ['a', 'b', 'c', 'd'].map(id => ({ id, title: id.toUpperCase(), brief: id })),
    }) as { parallelism: { firstWave: number; widestWave: number; waves: number[] }; warnings?: string[] }
    expect(wide.parallelism).toEqual({ taskCount: 4, firstWave: 4, widestWave: 4, waves: [4], slots: 4 })
    expect(wide.warnings).toBeUndefined()
  })
})

describe('production worker adapter', () => {
  it('takes only ranked pool routes and forwards the swarm depth to managed activation', async () => {
    let captured: Record<string, unknown> | undefined
    const pool = { defaultRoute: () => ({ provider: 'pool-a', model: 'one' }), allowedRoutes: () => [{ provider: 'pool-a', model: 'one' }, { provider: 'pool-b', model: 'two' }] }
    const host = { get(name: string) {
      if (name === 'subagentModelSelection') return pool
      if (name === 'sessions') return { get: () => undefined }
      if (name === 'subagents') return { getProvider: (provider: string) => provider === 'spawn' ? {} : undefined, startActivation: async (spec: Record<string, unknown>) => { captured = spec; return { childId: 'child-42', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'verified by worker' }] }) } } }
      return undefined
    } }
    const agent = { session: { id: 'root', header: { origin: 'user' } }, model: { current: () => ({ provider: 'main', model: 'main' }) } }
    const routes = resolveSwarmRoutes(host, agent)
    expect(routes).toEqual([{ provider: 'pool-a', model: 'one' }, { provider: 'pool-b', model: 'two' }])
    const state: SwarmState = { version: 1, id: 'swarm-root', sessionId: 'root', goal: 'goal', stage: 'running', limits: { maxActiveMembers: 2, maxDepth: 3 }, criteria: [{ id: 'c', text: 'criterion', verified: false }], tasks: [], revision: 1, createdAt: 1, updatedAt: 1 }
    const task: SwarmState['tasks'][number] = { id: 't1', title: 'Inspect', brief: 'inspect files', role: 'scout', dependsOn: [], writeScope: ['src'], status: 'running', attempts: 1 }
    const outcome = await createSwarmWorkerRunner(host)({ agent, task, state, route: routes[1]!, signal: new AbortController().signal })
    expect(outcome).toEqual({ memberId: 'child-42', summary: 'verified by worker', stopReason: 'completed' })
    expect(captured?.['provider']).toBe('spawn')
    expect(captured?.['delivery']).toBe('caller')
    expect(captured?.['maxDepth']).toBe(3)
    expect(captured?.['agentOptions']).toEqual({ provider: 'pool-b', model: 'two' })
    const prompt = (captured?.['prompt'] as Array<{ text: string }>)[0]!.text
    expect(captured?.['agentPreset']).toBe('swarm')
    expect(prompt).toContain('may call swarm_board inside your own session')
    expect(prompt).toContain('never mutate or accept the parent swarm')
    expect(prompt).toContain('Write scope: src')
  })

  it('uses the default subagent model when the pool is empty and inherits the parent route when no default is set', () => {
    const agent = { session: { id: 'root', header: { origin: 'user' } }, model: { current: () => ({ provider: 'parent', model: 'live' }) } }
    const hostWith = (poolRoutes: unknown, defaultRoute?: unknown) => ({ get(name: string) {
      if (name === 'subagentModelSelection') return { allowedRoutes: () => poolRoutes, defaultRoute: () => defaultRoute }
      if (name === 'sessions') return { get: () => undefined }
      return undefined
    } })
    expect(resolveSwarmRoutes(hostWith([{ provider: 'pool', model: 'only' }], { provider: 'default', model: 'chosen' }), agent))
      .toEqual([{ provider: 'pool', model: 'only' }])
    expect(resolveSwarmRoutes(hostWith([], { provider: 'default', model: 'chosen' }), agent))
      .toEqual([{ provider: 'default', model: 'chosen' }])
    expect(resolveSwarmRoutes(hostWith([], undefined), agent)).toEqual([{ provider: 'parent', model: 'live' }])
    expect(resolveSwarmRoutes({ get: () => undefined }, agent)).toEqual([{ provider: 'parent', model: 'live' }])
  })

  it('gives leaf workers the plain direct preset with no swarm policy once nesting depth is exhausted', async () => {
    let captured: Record<string, unknown> | undefined
    const host = { get(name: string) {
      if (name === 'subagents') return { getProvider: () => ({}), startActivation: async (spec: Record<string, unknown>) => { captured = spec; return { childId: 'leaf', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'leaf done' }] }) } } }
      return undefined
    } }
    const state: SwarmState = { version: 1, id: 'swarm-root', sessionId: 'root', goal: 'goal', stage: 'running', limits: { maxActiveMembers: 2, maxDepth: 2 }, criteria: [{ id: 'c', text: 'criterion', verified: false }], tasks: [], revision: 1, createdAt: 1, updatedAt: 1 }
    const task: SwarmState['tasks'][number] = { id: 't2', title: 'Leaf task', brief: 'do leaf work', role: 'builder', dependsOn: [], writeScope: [], status: 'running', attempts: 1 }
    const leafParent = { session: { id: 'worker', header: { origin: 'subagent', delegationDepth: 1 } }, options: { subagentDepth: 1 } }
    await createSwarmWorkerRunner(host)({ agent: leafParent, task, state, route: { provider: 'p', model: 'm' }, signal: new AbortController().signal })
    expect(captured?.['agentPreset']).toBe('direct')
    expect(captured?.['maxDepth']).toBe(2)
    const prompt = (captured?.['prompt'] as Array<{ text: string }>)[0]!.text
    expect(prompt).toContain('swarm_board is not available')
    expect(prompt).toContain('do not delegate or spawn another swarm or subagent')
  })
})
