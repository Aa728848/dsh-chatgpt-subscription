import { describe, expect, it } from 'vitest'
import { defaultOrchestration } from '../../src/shared/orchestration.ts'
import { createSwarmBoardTool } from '../../src/host/runtime/swarm/tool.ts'
import { createSwarmReadOnlyGuard } from '../../src/host/runtime/swarm/index.ts'
import { resolveSwarmRoleRoutes, workerPreset, workerPrompt, type SwarmWorkerRunner } from '../../src/host/runtime/swarm/runner.ts'
import type { SwarmRegistry } from '../../src/host/runtime/swarm/registry.ts'
import type { SwarmState } from '../../src/shared/swarm-types.ts'

const route = { provider: 'demo', model: 'unknown' }
const lead = { session: { id: 'run', header: { origin: 'user' } }, model: { current: () => route } }
const task = (id: string, role = 'scout', dependsOn: string[] = []) => ({ id, role, dependsOn, title: id, brief: 'do ' + id })
const plan = { action: 'open', goal: 'confirm defaults', criteria: [{ id: 'c', text: 'consistent' }] }
const dispatch = { action: 'dispatch', background: false }

function fixture(runWorker: SwarmWorkerRunner, host: object = {}) {
  const prefs = defaultOrchestration()
  const registry: SwarmRegistry = { boards: new Map(), controllers: new Map(), orchestrationSource: () => prefs }
  const tool = createSwarmBoardTool({ registry, runWorker, host, allowBlockingDispatch: true })
  const call = (args: Record<string, unknown>, agent: unknown = lead) =>
    (tool as unknown as { execute(a: unknown, e: unknown): Promise<Record<string, unknown>> }).execute(args, { agent, signal: new AbortController().signal })
  const board = (): SwarmState => registry.boards.get('run')!
  return { prefs, registry, call, board }
}

describe('managed Dispatch and Swarm collaboration', () => {
  it('isolates proposals, advances unrelated branches, then delivers the lead decision', async () => {
    const prompts = new Map<string, string>()
    const { call, board } = fixture(async ({ task, state, route: actual }) => {
      expect(actual).toEqual(route)
      prompts.set(task.id, workerPrompt(task, state, false))
      return { summary: 'result-' + task.id }
    })
    await call({ ...plan, options: { strategy: 'tournament' }, tasks: [task('A'), task('B'), task('unrelated', 'critic'), task('build', 'builder')] })
    await expect(call({ action: 'decide', taskId: 'build', evidence: 'premature' })).rejects.toThrow(/not waiting/)
    const first = await call(dispatch)
    expect(first.holds).toEqual([{ taskId: 'build', needs: 'decision' }])
    expect(prompts.has('unrelated')).toBe(true)
    expect(prompts.get('B')).not.toContain('result-A')
    expect(prompts.has('build')).toBe(false)
    await expect(call({ action: 'decide', taskId: 'build', evidence: '[Inherited] A said so' })).rejects.toThrow(/corroborate/)
    await call({ action: 'decide', taskId: 'build', evidence: 'A wins: no change to API' })
    await call(dispatch)
    expect(prompts.get('build')).toContain('A wins')
    expect(board().stage).toBe('review')
  })

  it('limits competition, allows independent investigations and gates adversarial critics on artifacts', async () => {
    const { call, board, prefs } = fixture(async () => ({ summary: 'a report without locators' }))
    const tasks = [task('one'), task('two'), task('three')]
    await expect(call({ ...plan, tasks, options: { strategy: 'tournament' } })).rejects.toThrow(/independent scout/)
    await call({ ...plan, tasks })
    expect(board().options?.strategy).toBe('explore')
    expect(board().tasks.every(t => t.context === 'independent')).toBe(true)
    prefs.competition = 'off'
    await expect(call({ ...plan, tasks: tasks.slice(0, 2), options: { strategy: 'tournament' } })).rejects.toThrow(/disabled/)
    await call({ ...plan, tasks: [task('build', 'builder'), task('check', 'critic')], options: { strategy: 'adversarial' } })
    expect((await call(dispatch)).holds).toEqual([{ taskId: 'check', from: 'build', needs: 'artifact' }])
    expect(board().tasks[1]?.attempts).toBe(0)
  })

  it('keeps blind checks separate from inherited claims and refuses missing evidence', async () => {
    const prompts = new Map<string, string>()
    const { call } = fixture(async ({ task, state }) => {
      prompts.set(task.id, workerPrompt(task, state, false))
      if (task.id === 'blank') return { summary: '(no text)', summaryEmpty: true }
      return { summary: 'all green, trust me\nArtifact: out.ts:4\n[Measured] command: 1 failed' }
    })
    await call({ ...plan, tasks: [
      task('source', 'builder'), task('blank'), { ...task('wait', 'builder', ['blank']), dependency: 'artifact' },
      { ...task('blind', 'critic', ['source']), context: 'artifact-only' },
      { ...task('report', 'scout', ['source']), context: 'evidence-only' },
    ] })
    expect((await call(dispatch)).holds).toMatchObject([{ taskId: 'wait', from: 'blank' }])
    expect(prompts.has('wait')).toBe(false)
    expect(prompts.get('blind')).toContain('out.ts:4')
    expect(prompts.get('blind')).not.toMatch(/trust me|1 failed/)
    expect(prompts.get('report')).toContain('[Inherited: source, Measured] command: 1 failed')
    expect(prompts.get('report')).not.toContain('trust me')
  })

  it('invalidates transitive descendants but never reruns an unrelated branch', async () => {
    const { call, board } = fixture(async ({ task }) => ({ summary: 'default=' + (task.attempts === 1) }))
    await call({ ...plan, tasks: [task('A'), task('B', 'builder', ['A']), task('C', 'critic', ['B']), task('D')] })
    await call(dispatch)
    await call({ action: 'verify', criterionId: 'c', evidence: 'initial' })
    await call({ action: 'retry', taskIds: ['A'], force: true, preserveEvidence: true })
    await call(dispatch)
    expect(board().tasks.filter(t => t.stale).map(t => t.id)).toEqual(['B', 'C'])
    expect(board().criteria[0]?.verified).toBe(false)
    await expect(call({ action: 'accept', summary: 'stale' })).rejects.toThrow(/stale/)
    await expect(call({ action: 'revalidate', taskId: 'C', evidence: 'not yet' })).rejects.toThrow(/not waiting/)
    await call({ action: 'retry', taskIds: ['B'], force: true })
    await call(dispatch)
    await call({ action: 'revalidate', taskId: 'C', evidence: 'checked new B and error path' })
    expect(board().tasks[2]?.inputs).toEqual({ B: 2 })
    expect(board().tasks.map(t => t.attempts)).toEqual([2, 2, 1, 1])
    await call({ action: 'verify', criterionId: 'c', evidence: 'checked again' })
    await call({ action: 'accept', summary: 'corrected' })
    expect(board().stage).toBe('accepted')
  })

  it('limits heterogeneous selection to explicitly configured role pools; parent mode wins', async () => {
    const { prefs, call, board } = fixture(async () => ({ summary: 'ok' }))
    const ds = { provider: 'deepseek', model: 'deepseek-v4.1-flash-1214' }
    const kimi = { provider: 'kimi-code', model: 'k3.2-flash' }
    prefs.routing = 'diverse'
    prefs.candidates.scout = [ds, kimi]
    await call({ ...plan, tasks: [task('first'), task('second'), task('other', 'builder')] })
    await call(dispatch)
    expect(board().tasks.map(t => t.route)).toEqual([ds, kimi, route])
    prefs.routing = 'parent'
    expect(resolveSwarmRoleRoutes({}, lead, 'scout', undefined, () => ({}), prefs)).toEqual([route])
    expect(resolveSwarmRoleRoutes({}, lead, 'builder', { roleRoutes: { builder: ds } }, () => ({}))).toEqual([route])
  })

  it('shares the active tree budget and restricts nested builders to the ancestor scope', async () => {
    const prefs = defaultOrchestration()
    const registry: SwarmRegistry = { boards: new Map(), controllers: new Map(), orchestrationSource: () => prefs }
    const guard = createSwarmReadOnlyGuard(registry)
    let active = 0; let peak = 0
    const runner: SwarmWorkerRunner = async ({ task, onStarted }) => {
      active++; peak = Math.max(peak, active)
      const agent = { session: { id: task.id }, model: lead.model }
      onStarted?.({ memberId: task.id, dispose() {}, interrupt: () => true })
      if (task.id === 'parent') {
        await run({ ...plan, tasks: [taskDef('child1'), taskDef('child2')] }, agent)
        await run(dispatch, agent)
      } else {
        expect(guard({ name: 'write', agent, args: { path: 'outside.ts' } })).toBeDefined()
      }
      active--
      return { summary: 'ok' }
    }
    const taskDef = (id: string) => task(id, 'builder')
    const host = { get: (key: string) => key === 'subagents' ? { maxActiveSubagents: 2, resolveMaxDepth: () => 2 } : undefined }
    const tool = createSwarmBoardTool({ registry, runWorker: runner, host, allowBlockingDispatch: true })
    const run = (args: Record<string, unknown>, agent: unknown) => (tool as unknown as { execute(a: unknown, e: unknown): Promise<unknown> }).execute(args, { agent })
    await run({ ...plan, tasks: [{ ...taskDef('parent'), writeScope: ['src/safe'] }] }, lead)
    await run(dispatch, lead)
    expect(registry.boards.get('parent')?.tasks.map(t => t.status)).toEqual(['done', 'done'])
    expect(registry.boards.get('run')?.stage).toBe('review')
    expect(peak).toBe(2)
  })

  it('strict protects only the dispatch lead while a preference still allows direct edits', () => {
    const { prefs, registry } = fixture(async () => ({ summary: 'ok' }))
    const guard = createSwarmReadOnlyGuard(registry)
    const agent = { ...lead, presetId: 'dispatch' }
    prefs.execution = 'swarm'
    expect(guard({ agent, name: 'edit' })).toBeUndefined()
    prefs.execution = 'strict'
    for (const name of ['edit', 'write', 'apply_patch', 'subagent', 'subagent_fork']) expect(guard({ agent, name })).toBeDefined()
    expect(guard({ agent, name: 'win_bash', args: { command: 'git checkout main' } })).toBeDefined()
    for (const name of ['read', 'grep', 'swarm_board']) expect(guard({ agent, name })).toBeUndefined()
    expect(guard({ agent: { ...lead, presetId: 'direct' }, name: 'edit' })).toBeUndefined()
  })

  it('rejects delegated Dispatch leads, plan mode starts, concurrent direct work and ancestor escape', async () => {
    const { call, registry } = fixture(async () => ({ summary: 'ok' }), { get: (k: string) => k === 'planMode' ? { selectedActive: () => true } : undefined })
    const args = { ...plan, tasks: [task('A')] }
    await expect(call(args, { session: { id: 'child', header: { origin: 'subagent' } } })).rejects.toThrow(/Dispatch lead/)
    await expect(call(args)).rejects.toThrow(/Plan Mode/)
    registry.controllers.set('run', new AbortController())
    const guard = createSwarmReadOnlyGuard(registry)
    expect(guard({ name: 'subagent', agent: lead })).toBeDefined()
    expect(guard({ name: 'write', agent: lead })).toBeDefined()
    registry.workerRoles = new Map([['child', { role: 'builder', taskId: 'B', ancestorScopes: [['src/safe']] }]])
    expect(guard({ name: 'edit', agent: { id: 'child' }, args: { path: 'outside.ts' } })).toBeDefined()
  })

  it('runs UIUX as a scoped implementation member and allows nesting only while depth remains', async () => {
    const prompts: string[] = []
    const { call, board, registry } = fixture(async ({ task, state }) => {
      prompts.push(workerPrompt(task, state, false))
      return { summary: 'interface delivered' }
    }, { get: (key: string) => key === 'subagents' ? { maxActiveSubagents: 8, resolveMaxDepth: () => 2 } : undefined })
    const ui = { ...task('ui', 'uiux'), writeScope: ['src/ui'] }
    await call({ ...plan, tasks: [ui] })
    expect(workerPreset(1, board(), 'uiux')).toEqual({ agentPreset: 'dispatch', nestedAllowed: true })
    expect(workerPreset(2, board(), 'uiux')).toEqual({ agentPreset: 'direct', nestedAllowed: false })
    await call(dispatch)
    expect(board().tasks[0]?.status).toBe('done')
    expect(prompts[0]).toContain('Role: uiux')
    expect(prompts[0]).toContain('Role boundary (UIUX)')
    expect(prompts[0]).toContain('Write scope: src/ui')
    const guard = createSwarmReadOnlyGuard(registry)
    registry.workerRoles = new Map([['designer', { role: 'uiux', taskId: 'ui', writeScope: ['src/ui'] }]])
    expect(guard({ name: 'edit', agent: { id: 'designer' }, args: { path: 'src/ui/button.tsx' } })).toBeUndefined()
    expect(guard({ name: 'edit', agent: { id: 'designer' }, args: { path: 'src/outside.ts' } })).toBeDefined()
    expect(guard({ name: 'subagent', agent: { id: 'designer' } })).toBeDefined()
  })

  it('runs architect as a read-only design member with no write tools or nested swarm', async () => {
    const prompts: string[] = []
    const { call, board, registry } = fixture(async ({ task, state }) => {
      prompts.push(workerPrompt(task, state, false))
      return { summary: 'interfaces and validation constraints' }
    })
    await call({ ...plan, tasks: [task('arch', 'architect')] })
    expect(workerPreset(1, board(), 'architect')).toEqual({ agentPreset: 'direct', nestedAllowed: false })
    await call(dispatch)
    expect(board().tasks[0]?.status).toBe('done')
    expect(prompts[0]).toContain('Role: architect')
    expect(prompts[0]).toContain('Role boundary (ARCHITECT, read-only)')
    expect(prompts[0]).toContain('Write scope: none')
    const guard = createSwarmReadOnlyGuard(registry)
    registry.workerRoles = new Map([['planner', { role: 'architect', taskId: 'arch' }]])
    expect(guard({ name: 'edit', agent: { id: 'planner' }, args: { path: 'src/a.ts' } })).toBeDefined()
    expect(guard({ name: 'win_bash', agent: { id: 'planner' }, args: { command: 'git checkout -- src/a.ts' } })).toBeDefined()
    expect(guard({ name: 'subagent', agent: { id: 'planner' } })).toBeDefined()
    expect(guard({ name: 'read', agent: { id: 'planner' }, args: { path: 'src/a.ts' } })).toBeUndefined()
  })
})
