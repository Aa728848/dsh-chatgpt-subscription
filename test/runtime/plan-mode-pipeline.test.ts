import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  APPROVAL_EXIT_TOOL,
  ENTER_DESCRIPTION,
  ENTER_PLAN_MODE_TOOL,
  LEAVE_DESCRIPTION,
  LEAVE_PLAN_MODE_TOOL,
  PlanModePipelineError,
  apply,
  attachPlanModePipelineSettings,
  enterResultText,
  leaveResultText,
  readPlanModePipelineEnabled,
  type PlanModeTransitionResult,
} from '../../src/entries/plan-mode-pipeline.ts'


interface RegisteredTool {
  definition: ToolDefinition
  options?: { when?: () => boolean }
}

type InjectMode = 'live' | 'deferred' | 'absent'

interface FakeHost {
  ctx: Context
  tools: Map<string, RegisteredTool>
  disposers: (() => void)[]
  infos: string[]
  requested: string[][]
  parked(): number
  deliver(): void
  drop(service: string): void
}

interface FakeHostOptions {
  planMode?: unknown
  agents?: unknown
  inject?: InjectMode
}

function fakeHost(options: FakeHostOptions = {}): FakeHost {
  const registered = new Map<string, RegisteredTool>()
  const disposers: (() => void)[] = []
  const infos: string[] = []
  const requested: string[][] = []
  const queue: (() => void)[] = []
  const registry = {
    register(definition: ToolDefinition, toolOptions?: { when?: () => boolean }): () => void {
      registered.set(definition.name, { definition, options: toolOptions })
      const dispose = (): void => { registered.delete(definition.name) }
      disposers.push(dispose)
      return dispose
    },
  }
  const table: Record<string, unknown> = { tools: registry }
  if (options.planMode !== undefined) table.planMode = options.planMode
  if (options.agents !== undefined) table.agents = options.agents

  const face = {
    get: (name: string): unknown => table[name],
    logger: { info: (message: string): void => { infos.push(message) } },
    effect: (body: () => () => void): (() => void) => body(),
  }

  const mode: InjectMode = options.inject ?? 'live'
  const ctx = {
    ...face,
    ...(mode === 'absent' ? {} : {
      inject: (deps: string[], callback: (scope: Context) => void): void => {
        requested.push(deps)
        const fire = (): void => { callback(face as unknown as Context) }
        if (mode === 'live' && deps.every((name) => table[name] !== undefined)) fire()
        else queue.push(fire)
      },
    }),
  } as unknown as Context

  return {
    ctx,
    tools: registered,
    disposers,
    infos,
    requested,
    parked: () => queue.length,
    deliver: () => { for (const fire of queue) fire() },
    drop: (service: string) => { delete table[service] },
  }
}

function fakePlanMode(...reported: unknown[]): { service: { set: (agent: unknown, active: boolean) => unknown }, set: ReturnType<typeof vi.fn> } {
  let index = 0
  const set = vi.fn((_agent: unknown, _active: boolean): unknown => {
    const value = reported[Math.min(index, reported.length - 1)]
    index += 1
    return value
  })
  return { service: { set }, set }
}

async function callTool(
  host: FakeHost,
  name: string,
  exec: { agent?: unknown },
): Promise<PlanModeTransitionResult> {
  const registered = host.tools.get(name)
  if (registered === undefined) throw new Error(`the row registered no "${name}" tool`)
  const execute = registered.definition.execute as unknown as (
    args: Record<string, unknown>,
    execution: { agent?: unknown },
  ) => Promise<PlanModeTransitionResult>
  return execute({}, exec)
}

const ROOT = { id: 'root' }

const CHILD = { id: 'child' }

function fakeAgents(live: Record<string, unknown>, roots?: readonly unknown[]) {
  const service: { get: (id: string) => unknown, roots?: () => readonly unknown[] } = {
    get: (id: string) => live[id],
  }
  if (roots !== undefined) service.roots = () => roots
  return service
}

// 开关走进程级 symbol 槽位，用例之间必须复位，否则一条关闭的用例会污染后面。
beforeEach(() => { attachPlanModePipelineSettings(() => true) })
afterEach(() => { attachPlanModePipelineSettings(() => true) })

describe('when the row registers its tools', () => {
  it('waits for the planMode service instead of probing once at apply time', () => {
    // 行序 ≠ apply 顺序：apply 时 planMode 可能还没到。这里模拟「先 apply、服务后到」，
    // 注册必须发生在注入回调触发之后。
    const host = fakeHost({ planMode: fakePlanMode('committed').service, inject: 'deferred' })

    apply(host.ctx)

    expect(host.requested).toEqual([['planMode']])
    expect(host.tools.size).toBe(0)
    expect(host.disposers).toEqual([])

    host.deliver()

    expect([...host.tools.keys()]).toEqual([ENTER_PLAN_MODE_TOOL, LEAVE_PLAN_MODE_TOOL])
    expect(host.disposers).toHaveLength(2)
  })

  it('registers nothing and does not throw where the planMode service never arrives', async () => {
    const host = fakeHost()

    expect(() => { apply(host.ctx) }).not.toThrow()
    expect(host.tools.size).toBe(0)
    expect(host.disposers).toEqual([])
    expect(host.parked()).toBe(1)

    await Promise.resolve()
    expect(host.infos.join('\n')).toContain('waiting for the planMode service')
  })

  it('registers both tools on an old-generation context without ctx.inject when planMode is already there', () => {
    const host = fakeHost({ planMode: fakePlanMode('committed').service, inject: 'absent' })

    apply(host.ctx)

    expect(host.requested).toEqual([])
    expect([...host.tools.keys()]).toEqual([ENTER_PLAN_MODE_TOOL, LEAVE_PLAN_MODE_TOOL])
  })

  it('logs the old-generation degradation where ctx.inject is missing and planMode never appears', () => {
    const host = fakeHost({ inject: 'absent' })

    expect(() => { apply(host.ctx) }).not.toThrow()
    expect(host.tools.size).toBe(0)
    expect(host.disposers).toEqual([])
    expect(host.infos.join('\n')).toContain('plan-mode pipeline inactive')
  })

  it('registers exactly enter_plan_mode and leave_plan_mode when planMode is already present', () => {
    const host = fakeHost({ planMode: fakePlanMode('committed').service })

    apply(host.ctx)

    expect(host.requested).toEqual([['planMode']])
    expect([...host.tools.keys()]).toEqual([ENTER_PLAN_MODE_TOOL, LEAVE_PLAN_MODE_TOOL])
    expect(ENTER_PLAN_MODE_TOOL).toBe('enter_plan_mode')
    expect(LEAVE_PLAN_MODE_TOOL).toBe('leave_plan_mode')
    expect(host.infos).toEqual([])
  })

  it('does not register twice when the injection callback runs again after a service change', () => {
    const host = fakeHost({ planMode: fakePlanMode('committed').service, inject: 'deferred' })

    apply(host.ctx)
    host.deliver()
    host.deliver()

    expect(host.tools.size).toBe(2)
    expect(host.disposers).toHaveLength(2)
  })

  it('unregisters both tools through the disposer it registered with ctx.effect', () => {
    const host = fakeHost({ planMode: fakePlanMode('committed').service })

    apply(host.ctx)
    expect(host.disposers).toHaveLength(2)
    for (const dispose of host.disposers) dispose()
    expect(host.tools.size).toBe(0)
  })
})

describe('the planModePipeline switch', () => {
  it('treats a failing settings read as "still on" instead of dropping the tools', () => {
    // 读设置本身出错不是「用户关了」：缺省按开启工作，否则一次读失败就会静默
    // 吃掉两个工具，而面板上那个开关还显示为开。
    attachPlanModePipelineSettings(() => { throw new Error('the settings store is unavailable') })
    expect(readPlanModePipelineEnabled()).toBe(true)
  })

  it('reports disabled and never touches the service when it is off', async () => {
    attachPlanModePipelineSettings(() => false)
    const planMode = fakePlanMode('committed')
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT }, [ROOT]) })

    apply(host.ctx)
    const entered = await callTool(host, ENTER_PLAN_MODE_TOOL, { agent: ROOT })
    const left = await callTool(host, LEAVE_PLAN_MODE_TOOL, { agent: ROOT })

    expect(entered).toEqual({ active: false, transition: 'disabled' })
    expect(left).toEqual({ active: false, transition: 'disabled' })
    expect(planMode.set).not.toHaveBeenCalled()
  })

  it('keeps the tools out of a step through the admission gate it registers with', () => {
    const host = fakeHost({ planMode: fakePlanMode('committed').service })

    apply(host.ctx)
    const admission = host.tools.get(ENTER_PLAN_MODE_TOOL)?.options?.when
    expect(admission).toBeTypeOf('function')
    expect(admission!()).toBe(true)
    attachPlanModePipelineSettings(() => false)
    expect(admission!()).toBe(false)
  })

  it('keeps the admission gate and the execute fallback tied to the switch when the tools arrive late', async () => {
    const planMode = fakePlanMode('committed')
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT }, [ROOT]), inject: 'deferred' })

    apply(host.ctx)
    host.deliver()

    const admission = host.tools.get(ENTER_PLAN_MODE_TOOL)?.options?.when
    expect(admission).toBeTypeOf('function')
    expect(admission!()).toBe(true)
    attachPlanModePipelineSettings(() => false)
    expect(admission!()).toBe(false)
    expect(await callTool(host, ENTER_PLAN_MODE_TOOL, { agent: ROOT })).toEqual({ active: false, transition: 'disabled' })
    expect(planMode.set).not.toHaveBeenCalled()
  })
})

describe('the live-root check, in the three levels the hosts offer', () => {
  it('rejects a live child where the host can read its root set', async () => {
    const planMode = fakePlanMode('committed')
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT, child: CHILD }, [ROOT]) })

    apply(host.ctx)
    const call = callTool(host, ENTER_PLAN_MODE_TOOL, { agent: CHILD })

    await expect(call).rejects.toBeInstanceOf(PlanModePipelineError)
    await expect(call).rejects.toMatchObject({ code: 'DELEGATED_CALLER' })
    expect(planMode.set).not.toHaveBeenCalled()
  })

  it('rejects a live child on 0.2.2-rc.2+ where agents.roots() is gone and session.header.origin is subagent', async () => {
    const planMode = fakePlanMode('committed')
    const subagent = { id: 'child', session: { header: { id: 'child', origin: 'subagent' } } }
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT, child: subagent }) })

    apply(host.ctx)
    await expect(callTool(host, ENTER_PLAN_MODE_TOOL, { agent: subagent })).rejects.toMatchObject({ code: 'DELEGATED_CALLER' })
    await expect(callTool(host, LEAVE_PLAN_MODE_TOOL, { agent: subagent })).rejects.toMatchObject({ code: 'DELEGATED_CALLER' })
    expect(planMode.set).not.toHaveBeenCalled()
  })

  it('lets the call through where agents has no roots function (old generation)', async () => {
    const planMode = fakePlanMode('committed')
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT, child: CHILD }) })

    apply(host.ctx)
    const result = await callTool(host, ENTER_PLAN_MODE_TOOL, { agent: CHILD })

    expect(result).toEqual({ active: true, transition: 'committed' })
    expect(planMode.set).toHaveBeenCalledWith(CHILD, true)
  })

  it('lets the call through where the host exposes no agents service at all', async () => {
    // 第三级：存活与根都无从判定 —— 放行，否则切换会在整个老代上永久失败。
    const planMode = fakePlanMode('committed')
    const host = fakeHost({ planMode: planMode.service })

    apply(host.ctx)
    const result = await callTool(host, ENTER_PLAN_MODE_TOOL, { agent: ROOT })

    expect(result).toEqual({ active: true, transition: 'committed' })
    expect(planMode.set).toHaveBeenCalledWith(ROOT, true)
  })

  it('rejects a call that carries no agent at all', async () => {
    const planMode = fakePlanMode('committed')
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT }, [ROOT]) })

    apply(host.ctx)
    await expect(callTool(host, ENTER_PLAN_MODE_TOOL, {})).rejects.toMatchObject({ code: 'CALLER_MISSING' })
    expect(planMode.set).not.toHaveBeenCalled()
  })

  it('rejects a caller the session no longer owns', async () => {
    const planMode = fakePlanMode('committed')
    const stale = { id: 'root' }
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: stale }, [stale]) })

    apply(host.ctx)
    await expect(callTool(host, ENTER_PLAN_MODE_TOOL, { agent: ROOT })).rejects.toMatchObject({ code: 'CALLER_NOT_LIVE' })
    expect(planMode.set).not.toHaveBeenCalled()
  })
})

describe('what the two tools report', () => {
  it('enters plan mode for a root caller and passes the reported transition through', async () => {
    for (const transition of ['committed', 'noop']) {
      const planMode = fakePlanMode(transition)
      const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT }, [ROOT]) })
      apply(host.ctx)

      const result = await callTool(host, ENTER_PLAN_MODE_TOOL, { agent: ROOT })

      expect(result).toEqual({ active: true, transition })
      expect(planMode.set).toHaveBeenCalledTimes(1)
      expect(planMode.set).toHaveBeenCalledWith(ROOT, true)
    }
  })

  it('leaves plan mode through leave_plan_mode, reporting active false', async () => {
    const planMode = fakePlanMode('committed')
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT }, [ROOT]) })

    apply(host.ctx)
    const result = await callTool(host, LEAVE_PLAN_MODE_TOOL, { agent: ROOT })

    expect(result).toEqual({ active: false, transition: 'committed' })
    expect(planMode.set).toHaveBeenCalledWith(ROOT, false)
  })

  it('enters and leaves for calls that arrive after a late registration', async () => {
    const planMode = fakePlanMode('committed', 'noop')
    const host = fakeHost({ planMode: planMode.service, agents: fakeAgents({ root: ROOT }, [ROOT]), inject: 'deferred' })

    apply(host.ctx)
    host.deliver()

    expect(await callTool(host, ENTER_PLAN_MODE_TOOL, { agent: ROOT })).toEqual({ active: true, transition: 'committed' })
    expect(await callTool(host, LEAVE_PLAN_MODE_TOOL, { agent: ROOT })).toEqual({ active: false, transition: 'noop' })
    expect(planMode.set.mock.calls).toEqual([[ROOT, true], [ROOT, false]])
  })

  it('reports PLAN_MODE_UNAVAILABLE where the service leaves after the tools were registered', async () => {
    const host = fakeHost({ planMode: fakePlanMode('committed').service, agents: fakeAgents({ root: ROOT }, [ROOT]) })

    apply(host.ctx)
    host.drop('planMode')

    expect(host.tools.size).toBe(2)
    await expect(callTool(host, ENTER_PLAN_MODE_TOOL, { agent: ROOT })).rejects.toMatchObject({ code: 'PLAN_MODE_UNAVAILABLE' })
    await expect(callTool(host, LEAVE_PLAN_MODE_TOOL, { agent: ROOT })).rejects.toMatchObject({ code: 'PLAN_MODE_UNAVAILABLE' })
  })
})

describe('the plan-mode texts: resident budgets and the rules they still carry', () => {
  it('keeps both tool descriptions inside their resident budgets', () => {
    expect(ENTER_DESCRIPTION.length).toBeLessThanOrEqual(380)
    expect(LEAVE_DESCRIPTION.length).toBeLessThanOrEqual(220)
  })

  it('keeps the trigger conditions in the enter description', () => {
    expect(ENTER_DESCRIPTION).toContain('Dispatch mode only')
    expect(ENTER_DESCRIPTION).toContain('triaged L2-Governed')
    expect(ENTER_DESCRIPTION).toContain('R-G interview has converged')
    expect(ENTER_DESCRIPTION).toContain('frontier empty')
    expect(ENTER_DESCRIPTION).toContain('all open decisions answered')
    expect(ENTER_DESCRIPTION).toContain('This step completes only the entry')
    expect(ENTER_DESCRIPTION).toContain('exploring and writing the plan happen in your next step')
    expect(ENTER_DESCRIPTION).toContain('Never call it for L0/L1/L2-Clear')
    expect(ENTER_DESCRIPTION).toContain('while a frontier question is open')
  })

  it('keeps the leave description from being read as an approval path', () => {
    expect(LEAVE_DESCRIPTION).toContain('without submitting a plan')
    expect(LEAVE_DESCRIPTION).toContain('It is NOT the approval exit')
    expect(LEAVE_DESCRIPTION).toContain('exit_plan_mode')
    expect(LEAVE_DESCRIPTION).toContain('use it only when the user explicitly says no plan is wanted')
  })

  it('carries the decision-complete manual in the enter result instead of the description', () => {
    const text = enterResultText({ active: true, transition: 'committed' })
    expect(text.length).toBeLessThanOrEqual(1400)
    expect(text).toContain('explore read-only')
    expect(text).toContain('never edit or write files, mutate config')
    expect(text).toContain('any command that rewrites tracked files')
    expect(text).toContain('list_subagent_models')
    for (const item of [
      'goal and success criteria',
      'changes grouped by subsystem',
      'public API, schema and data-flow changes',
      'boundaries and failure modes',
      'test strategy',
      'acceptance criteria',
      'explicit assumptions',
    ]) {
      expect(text).toContain(item)
    }
    // 唯一且最后的顶层程序调用，且不得用散文问「是否继续」。
    expect(text).toContain('that code_run is the sole and final top-level tool call of that turn')
    expect(text).toContain('never ask "should I proceed?" in prose or via tools.ask_user_question inside code_run')
    expect(text).toContain('If the plan is rejected, fold the feedback in and submit it again')
    expect(text).toContain('a rejection keeps you in Plan Mode, it is not an exit')
    expect(text).toContain('implement nothing and dispatch nothing before approval')
    expect(text).toContain('abandons planning without approving anything')
    const already = enterResultText({ active: true, transition: 'queued' })
    expect(already.length).toBeLessThanOrEqual(1400)
    expect(already).toContain('implement nothing and dispatch nothing before approval')
  })

  it('keeps the leave result pointing at the approval exit without describing an approval', () => {
    const text = leaveResultText({ active: false, transition: 'committed' })
    expect(text).toContain('Left plan mode without submitting a plan')
    expect(text).toContain('this is the abandon path, not the approval exit')
    expect(text).toContain(APPROVAL_EXIT_TOOL + ' is the only way to present a plan')
    expect(text).toContain('re-enter with ' + ENTER_PLAN_MODE_TOOL)
  })
})
