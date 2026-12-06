import { Context, Service } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import PlanModeController, {
  PlanModeError,
  APPROVE_LABEL,
  EXIT_PLAN_MODE,
  KEEP_PLANNING_LABEL,
  LEGACY_PLAN_STATE_VERSION,
  PLAN_EXIT_REMINDER_TEXT,
  PLAN_NOTICE_SOURCE_KIND,
  PLAN_POLICY_SECTION,
  PLAN_STATE_VERSION,
  REVIEW_ID,
  createPlanProjectionDefinition,
  installPlanModeExitReminder,
  planProjectionDefinition,
  resolveConfig,
} from '../../src/entries/plan-mode.ts'
import { installPlanModeCacheGuard } from '../../src/host/runtime/guards/plan-mode-cache-guard.ts'
import { installPtcSdkCacheGuard } from '../../src/host/runtime/guards/ptc-sdk-cache-guard.ts'


interface RegisteredTool {
  definition: { name?: string }
  options?: unknown
}

interface FakeHost {
  ctx: unknown
  table: Record<string, unknown>
  listeners: Map<string, ((...args: never[]) => unknown)[]>
  infos: string[]
  warns: string[]
  put(service: string, value: unknown): void
}

function fakeHost(
  services: Record<string, unknown> = {},
  options: { inject?: (deps: string[], callback: (scope: unknown) => void) => void } = {},
): FakeHost {
  const table: Record<string, unknown> = { ...services }
  const listeners = new Map<string, ((...args: never[]) => unknown)[]>()
  const infos: string[] = []
  const warns: string[] = []
  const host: FakeHost = {
    ctx: undefined,
    table,
    listeners,
    infos,
    warns,
    put(service: string, value: unknown): void {
      table[service] = value
    },
  }
  host.ctx = {
    reflect: { provide: () => () => {} },
    get: (serviceName: string): unknown => table[serviceName],
    effect: (body: () => () => void): (() => void) => body(),
    on: (eventName: string, listener: (...args: never[]) => unknown): (() => void) => {
      const list = listeners.get(eventName) ?? []
      list.push(listener)
      listeners.set(eventName, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    logger: {
      info: (message: string): void => { infos.push(message) },
      warn: (message: string): void => { warns.push(message) },
    },
    ...options.inject === undefined ? {} : { inject: options.inject },
  }
  return host
}

async function runChain(
  host: FakeHost,
  event: string,
  args: unknown[],
  base: unknown,
): Promise<unknown> {
  const list = host.listeners.get(event) ?? []
  let index = 0
  const next = async (): Promise<unknown> => {
    const listener = list[index]
    index += 1
    if (listener === undefined) return base
    return (listener as unknown as (...params: unknown[]) => unknown)(...args, next)
  }
  return next()
}

async function runPreStep(
  host: FakeHost,
  payload: unknown,
  base: unknown = { kind: 'enter', messages: [] },
): Promise<{ kind?: string, messages?: unknown[] }> {
  return await runChain(host, 'agent/pre-step', [payload], base) as { kind?: string, messages?: unknown[] }
}

function messageText(value: unknown): string {
  const content = (value as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const text = (block as { text?: unknown } | undefined)?.text
      return typeof text === 'string' ? text : ''
    })
    .join('\n')
}

const STATE_TEMPLATE = {
  active: false,
  wanted: null as boolean | null,
  running: null as { commandId: string, wanted: boolean } | null,
  activeAtLastHeader: null as boolean | null,
  entered: false,
}

interface FakeFn {
  (...args: unknown[]): unknown
  mock: { calls: unknown[][], mockReturnValue(value: unknown): void }
}

function fakeFn(impl: (...args: unknown[]) => unknown = () => undefined): FakeFn {
  return vi.fn(impl) as unknown as FakeFn
}

type AppendFn = ((type: string, data: unknown) => void) & { mock: { calls: unknown[][] } }

type AskFn = ((request: unknown) => Promise<unknown>) & { mock: { calls: unknown[][] } }

function fakeSession(): { append: AppendFn } {
  return { append: fakeFn() as unknown as AppendFn }
}

function fakeAgent(session: unknown): {
  session: unknown
  inject: FakeFn
  steer: FakeFn
} {
  return { session, inject: fakeFn(), steer: fakeFn() }
}

function fakeTools(existing?: unknown): {
  register: FakeFn
  get: FakeFn
  calls(): RegisteredTool[]
} {
  const calls: RegisteredTool[] = []
  const register = fakeFn((...args: unknown[]) => {
    calls.push({ definition: args[0] as { name?: string }, options: args[1] })
    return () => {}
  })
  const get = fakeFn(() => existing)
  return { register, get, calls: () => calls }
}

function fakeQuestions(ask: (request: unknown) => Promise<unknown>): { ask: AskFn } {
  return { ask: vi.fn(ask) as unknown as AskFn }
}

function idleProjections(stateOf?: (session: unknown, key: string) => unknown): Record<string, unknown> {
  const service: Record<string, unknown> = {
    register: vi.fn(() => Promise.resolve({ stateOf: () => ({ ...STATE_TEMPLATE }) })),
  }
  if (stateOf !== undefined) service.stateOf = stateOf
  return service
}

async function mount(controller: PlanModeController): Promise<void> {
  const init = (controller as unknown as Record<symbol, () => Promise<void>>)[Service.init]
  await init.call(controller)
}

async function mountedController(options: {
  services?: Record<string, unknown>
  inject?: (deps: string[], callback: (scope: unknown) => void) => void
  section?: string
  state?: Partial<typeof STATE_TEMPLATE>
} = {}): Promise<{
    host: FakeHost
    controller: PlanModeController
    state: typeof STATE_TEMPLATE
    tools: ReturnType<typeof fakeTools>
  }> {
  const tools = fakeTools()
  const state = { ...STATE_TEMPLATE, ...options.state }
  const services: Record<string, unknown> = {
    tools,
    sessionProjections: {
      register: vi.fn(() => Promise.resolve({ stateOf: () => state })),
    },
    ...options.services,
  }
  const host = fakeHost(services, { inject: options.inject })
  const controller = new PlanModeController(host.ctx as never, { section: options.section ?? 'PLAN GUIDANCE' })
  await mount(controller)
  return { host, controller, state, tools }
}

describe('the config contract', () => {
  it('accepts a non-empty section and returns a detached copy', () => {
    const config = { section: 'Guidance.' }
    const resolved = resolveConfig(config)
    expect(resolved).toEqual({ section: 'Guidance.' })
    expect(resolved).not.toBe(config)
  })

  it('rejects a missing, non-string, blank, or unknown-keyed config', () => {
    expect(() => resolveConfig({} as never)).toThrow('needs a string')
    expect(() => resolveConfig({ section: 1 } as never)).toThrow('needs a string')
    expect(() => resolveConfig({ section: '   ' })).toThrow('needs a non-empty')
    expect(() => resolveConfig({ section: 'x', extra: true } as never)).toThrow('unknown key(s) extra')
  })
})

describe('the plan projection definition', () => {
  it('folds the plan command lifecycle, plan/mode, and request headers', () => {
    const definition = createPlanProjectionDefinition()
    expect(definition.key).toBe('plan')
    expect(definition.stateVersion).toBe(PLAN_STATE_VERSION)
    let state = definition.init()
    expect(state).toEqual(STATE_TEMPLATE)

    state = definition.apply(state, { type: 'command/run', data: { name: 'plan', args: '', commandId: 'c1' } })
    expect(state.running).toEqual({ commandId: 'c1', wanted: true })
    expect(definition.wire.view(state)).toEqual({ active: false, pending: true })
    state = definition.apply(state, { type: 'command/done', data: { commandId: 'c1', kind: 'success' } })
    expect(state.wanted).toBe(true)
    expect(state.running).toBeNull()

    state = definition.apply(state, { type: 'plan/mode', data: { active: true } })
    expect(state.active).toBe(true)
    expect(state.entered).toBe(true)
    expect(state.wanted).toBeNull()
    expect(definition.wire.view(state)).toEqual({ active: true, pending: false })

    state = definition.apply(state, { type: 'request/header', data: {} })
    expect(state.activeAtLastHeader).toBe(true)

    const same = definition.apply(state, { type: 'turn/start', data: { turn: 1 } })
    expect(same).toBe(state)
  })

  it('accepts a legacy stateVersion-3 row that has no entered field', () => {
    const definition = createPlanProjectionDefinition(LEGACY_PLAN_STATE_VERSION)
    expect(definition.stateVersion).toBe(LEGACY_PLAN_STATE_VERSION)
    const parsed = definition.stateSchema.parse({
      active: true,
      wanted: null,
      running: null,
      activeAtLastHeader: true,
    })
    expect(parsed.active).toBe(true)
    expect(parsed.entered).toBe(false)
  })

  it('exports a ready-to-register definition for the newest generation', () => {
    expect(planProjectionDefinition.key).toBe('plan')
    expect(planProjectionDefinition.stateVersion).toBeGreaterThanOrEqual(LEGACY_PLAN_STATE_VERSION)
    expect(typeof planProjectionDefinition.wire.view).toBe('function')
  })
})

describe('the tool and prompt surfaces (no dynamic rebuilds)', () => {
  it('registers exit_plan_mode with no registration options at all', async () => {
    const { tools } = await mountedController()
    expect(tools.calls()).toHaveLength(1)
    expect(tools.calls()[0].definition.name).toBe(EXIT_PLAN_MODE)
    expect(tools.calls()[0].options).toBeUndefined()
    expect(tools.register.mock.calls[0]).toHaveLength(1)
  })

  it('never registers a plan:policy section and does not depend on systemPrompt', async () => {
    const section = vi.fn()
    const { host, controller } = await mountedController({
      services: { systemPrompt: { section, getSectionOrder: vi.fn(() => 500) } },
    })
    expect(section).not.toHaveBeenCalled()
    expect([...host.listeners.keys()]).not.toContain('system-prompt/assemble')
    expect((PlanModeController as unknown as { inject: string[] }).inject).not.toContain('systemPrompt')
    expect((controller as unknown as { inject?: unknown }).inject).toBeUndefined()
  })

  it('subscribes to agent/pre-step and exit_plan_mode survives a missing tools service', async () => {
    const host = fakeHost({ sessionProjections: idleProjections() })
    const controller = new PlanModeController(host.ctx as never, { section: 'G' })
    await mount(controller)
    expect([...host.listeners.keys()]).toContain('agent/pre-step')
    expect(host.warns).toEqual([])
    expect(host.infos.join('\n')).toContain('exit_plan_mode was not registered')
  })
})

describe('stateVersion negotiation with an already-registered plan projection', () => {
  it('retries with the version the existing registration reports', async () => {
    const seen: number[] = []
    const state = { ...STATE_TEMPLATE, active: true, entered: true }
    const register = vi.fn((definition: { stateVersion: number }) => {
      seen.push(definition.stateVersion)
      if (definition.stateVersion !== LEGACY_PLAN_STATE_VERSION) {
        return Promise.reject(new Error('session projection key "plan" is already registered at stateVersion 3; '
          + 'refusing to share it with stateVersion 4'))
      }
      return Promise.resolve({ stateOf: () => state })
    })
    const host = fakeHost({ tools: fakeTools(), sessionProjections: { register } })
    const controller = new PlanModeController(host.ctx as never, { section: 'G' })
    await mount(controller)

    expect(seen).toEqual([PLAN_STATE_VERSION, LEGACY_PLAN_STATE_VERSION])
    expect(controller.loggedActive('session')).toBe(true)
  })

  it('gives up quietly when the collision is not a version mismatch', async () => {
    const register = vi.fn(() => Promise.reject(new Error('something else went wrong')))
    const host = fakeHost({ tools: fakeTools(), sessionProjections: { register } })
    const controller = new PlanModeController(host.ctx as never, { section: 'G' })
    await mount(controller)

    expect(register).toHaveBeenCalledTimes(1)
    expect(host.warns.join('\n')).toContain('could not register the plan projection')
    expect(controller.loggedActive('session')).toBe(false)
  })

  it('reads state through the legacy registry-level stateOf when register is synchronous', async () => {
    const register = vi.fn(() => () => {})
    const stateOf = vi.fn((_session: unknown, key: string) => key === 'plan'
      ? { ...STATE_TEMPLATE, active: true }
      : undefined)
    const host = fakeHost({ tools: fakeTools(), sessionProjections: { register, stateOf } })
    const controller = new PlanModeController(host.ctx as never, { section: 'G' })
    await mount(controller)

    expect(controller.loggedActive('session')).toBe(true)
    expect(stateOf).toHaveBeenCalledWith('session', 'plan')
  })
})
function foldingSession(state: typeof STATE_TEMPLATE): { append: AppendFn } {
  const append = fakeFn((type: unknown, data: unknown) => {
    if (type === 'plan/mode') {
      const active = (data as { active?: unknown } | undefined)?.active === true
      state.active = active
      state.entered = state.entered || active
      state.wanted = null
    }
  })
  return { append: append as unknown as AppendFn }
}

describe('the tail narration carries the deployment section', () => {
  it('commits between turns and delivers the section in one tail message', async () => {
    const { controller, state } = await mountedController()
    const session = foldingSession(state)
    const agent = fakeAgent(session)

    expect(controller.set(agent, true)).toBe('committed')

    expect(session.append).toHaveBeenCalledWith('plan/mode', { active: true })
    expect(agent.inject).toHaveBeenCalledTimes(1)
    const text = messageText(agent.inject.mock.calls[0][0])
    expect(text).toContain('switched this session to plan mode')
    expect(text).toContain('PLAN GUIDANCE')
  })

  it('narrates the way back without the section', async () => {
    const { controller, state } = await mountedController({ state: { active: true, activeAtLastHeader: true } })
    const session = foldingSession(state)
    const agent = fakeAgent(session)

    expect(controller.set(agent, false)).toBe('committed')

    expect(agent.inject).toHaveBeenCalledTimes(1)
    const text = messageText(agent.inject.mock.calls[0][0])
    expect(text).toContain('back to the default mode')
    expect(text).not.toContain('PLAN GUIDANCE')
  })

  it('stays quiet once the last request header already told the model', async () => {
    const { controller, state } = await mountedController({ state: { activeAtLastHeader: true } })
    const session = foldingSession(state)
    expect(controller.narration(session, true)).toBeUndefined()
    expect(controller.narration(session, false)).toBeDefined()
  })

  it('speaks on entry even before the first request header (told === undefined)', async () => {
    const { controller } = await mountedController()
    const session = foldingSession({ ...STATE_TEMPLATE })
    expect(controller.narration(session, true)).toBeDefined()
    expect(controller.narration(session, false)).toBeUndefined()
  })
})

describe('an in-turn selection waits for the next accepted pre-step', () => {
  it('queues the selection and appends it — with the section — at pre-step', async () => {
    const { host, controller, state } = await mountedController({
      services: { agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 3 }) } },
    })
    const session = foldingSession(state)
    const agent = fakeAgent(session)

    expect(controller.set(agent, true)).toBe('queued')
    expect(session.append).not.toHaveBeenCalled()
    expect(agent.inject).not.toHaveBeenCalled()

    const decision = await runPreStep(host, { agent })

    expect(session.append).toHaveBeenCalledWith('plan/mode', { active: true })
    expect(decision.messages).toHaveLength(1)
    expect(messageText(decision.messages?.[0])).toContain('PLAN GUIDANCE')

    const again = await runPreStep(host, { agent })
    expect(again.messages).toHaveLength(0)
  })

  it('leaves the selection pending when the step is rejected', async () => {
    const { host, controller, state } = await mountedController({
      services: { agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 1 }) } },
    })
    const session = foldingSession(state)
    const agent = fakeAgent(session)
    controller.set(agent, true)

    const decision = await runPreStep(host, { agent }, { kind: 'reject', messages: [] })

    expect(decision.kind).toBe('reject')
    expect(session.append).not.toHaveBeenCalled()
  })

  it('treats a cancelled selection as cancelled, not as a new entry', async () => {
    const { controller, state } = await mountedController({
      services: { agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 1 }) } },
      state: { active: true },
    })
    const session = foldingSession(state)
    const agent = fakeAgent(session)
    expect(controller.set(agent, false)).toBe('queued')
    expect(controller.set(agent, true)).toBe('cancelled')
  })
})

describe('exit_plan_mode', () => {
  function definitionOf(tools: ReturnType<typeof fakeTools>): {
    execute(args: unknown, exec: unknown): Promise<{ approved: boolean }>
    output: { render(args: unknown, value: unknown): { text: string }[] }
  } {
    return tools.calls()[0].definition as never
  }

  it('refuses to run outside plan mode (the only admission gate it has)', async () => {
    const { tools } = await mountedController()
    const definition = definitionOf(tools)
    const inactive = definition.execute({ plan: '# P' }, { agent: fakeAgent(fakeSession()) })
    const missingAgent = definition.execute({ plan: '# P' }, {})
    await Promise.all([
      expect(inactive).rejects.toThrow(EXIT_PLAN_MODE + ' is only available in plan mode'),
      expect(inactive).rejects.toBeInstanceOf(PlanModeError),
      expect(inactive).rejects.toMatchObject({ code: 'PLAN_NOT_ACTIVE' }),
      expect(missingAgent).rejects.toThrow('is only available in plan mode'),
      expect(missingAgent).rejects.toBeInstanceOf(HarnessError),
      expect(missingAgent).rejects.toMatchObject({ code: 'TOOL_CONTEXT_UNAVAILABLE' }),
    ])
  })

  it('refuses a plan that does not start with a markdown heading', async () => {
    const { tools } = await mountedController({ state: { active: true } })
    const definition = definitionOf(tools)
    const questions = fakeQuestions(async () => ({ answers: [] }))
    const exec = { agent: fakeAgent(fakeSession()), callId: 'c1' }
    const rejected = definition.execute({ plan: 'no heading' }, exec)
    await Promise.all([
      expect(rejected).rejects.toThrow('starting with a # heading'),
      expect(rejected).rejects.toBeInstanceOf(HarnessError),
      expect(rejected).rejects.toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' }),
    ])
    expect(questions.ask).not.toHaveBeenCalled()
  })

  it('refuses when no user-questions channel exists', async () => {
    const { tools } = await mountedController({ state: { active: true } })
    const definition = definitionOf(tools)
    const rejected = definition.execute({ plan: '# P' }, { agent: fakeAgent(fakeSession()) })
    await Promise.all([
      expect(rejected).rejects.toThrow('no user-questions channel'),
      expect(rejected).rejects.toBeInstanceOf(HarnessError),
      expect(rejected).rejects.toMatchObject({
        name: 'ToolContextUnavailableError',
        code: 'TOOL_CONTEXT_UNAVAILABLE',
      }),
    ])
  })

  it('asks with the frozen review contract and, on approval, exits silently', async () => {
    const questions = fakeQuestions(async () => ({
      answers: [{ id: REVIEW_ID, selected: [APPROVE_LABEL] }],
    }))
    const { host, tools, state } = await mountedController({
      services: { userQuestions: questions },
      state: { active: true },
    })
    const definition = definitionOf(tools)
    const session = foldingSession(state)
    const agent = fakeAgent(session)

    await expect(definition.execute({ plan: '# The plan' }, { agent, callId: 'call-1', signal: 'sig' }))
      .resolves.toEqual({ approved: true })

    const request = questions.ask.mock.calls[0][0] as {
      questions: { id: string, options: { label: string }[], intent: { kind: string, callId: string } }[]
      agent: unknown
      signal: unknown
    }
    expect(request.questions[0].id).toBe(REVIEW_ID)
    expect(request.questions[0].options.map(option => option.label)).toEqual([APPROVE_LABEL, KEEP_PLANNING_LABEL])
    expect(request.questions[0].intent).toEqual({ kind: 'plan-review', approve: APPROVE_LABEL, callId: 'call-1' })
    expect(request.agent).toBe(agent)

    const decision = await runPreStep(host, { agent })
    expect(session.append).toHaveBeenCalledWith('plan/mode', { active: false })
    expect(decision.messages).toHaveLength(0)
    expect(definition.output.render({ plan: '# P' }, { approved: true })[0].text).toContain('Plan approved')
    expect(definition.output.render({ plan: '# P' }, { approved: false })[0].text).toContain('remains active')
  })

  it('keeps planning and hands the user feedback back as an error', async () => {
    const questions = fakeQuestions(async () => ({
      answers: [{ id: REVIEW_ID, selected: [KEEP_PLANNING_LABEL], custom: 'add a rollback step' }],
    }))
    const { tools } = await mountedController({
      services: { userQuestions: questions },
      state: { active: true },
    })
    const definition = definitionOf(tools)
    const rejected = definition.execute({ plan: '# P' }, { agent: fakeAgent(fakeSession()) })
    await Promise.all([
      expect(rejected).rejects.toThrow('their feedback: add a rollback step'),
      expect(rejected).rejects.toBeInstanceOf(PlanModeError),
      expect(rejected).rejects.toMatchObject({ code: 'PLAN_REVISION_REQUESTED' }),
    ])
  })

  it('keeps planning with a generic message when the user gave no feedback', async () => {
    const questions = fakeQuestions(async () => ({ answers: [{ id: REVIEW_ID, selected: [KEEP_PLANNING_LABEL] }] }))
    const { tools } = await mountedController({
      services: { userQuestions: questions },
      state: { active: true },
    })
    const rejected = definitionOf(tools).execute({ plan: '# P' }, { agent: fakeAgent(fakeSession()) })
    await Promise.all([
      expect(rejected).rejects.toThrow('revise the plan and present it again'),
      expect(rejected).rejects.toBeInstanceOf(PlanModeError),
      expect(rejected).rejects.toMatchObject({ code: 'PLAN_REVISION_REQUESTED' }),
    ])
  })

  it('concludes the turn when the review is dismissed and the harness can do it', async () => {
    const questions = fakeQuestions(async () => {
      throw Object.assign(new Error('cancelled'), { code: 'ASK_CANCELLED' })
    })
    const { tools } = await mountedController({
      services: { userQuestions: questions },
      state: { active: true },
    })
    const concludeTurn = vi.fn()
    await expect(definitionOf(tools).execute({ plan: '# P' }, { agent: fakeAgent(fakeSession()), concludeTurn }))
      .resolves.toEqual({ approved: false })
    expect(concludeTurn).toHaveBeenCalledTimes(1)
  })

  it('names the missing capability when an older harness cannot conclude a turn', async () => {
    const questions = fakeQuestions(async () => {
      throw Object.assign(new Error('cancelled'), { code: 'ASK_CANCELLED' })
    })
    const { tools } = await mountedController({
      services: { userQuestions: questions },
      state: { active: true },
    })
    const rejected = definitionOf(tools).execute({ plan: '# P' }, { agent: fakeAgent(fakeSession()) })
    await Promise.all([
      expect(rejected).rejects.toThrow('cannot conclude the turn'),
      expect(rejected).rejects.toBeInstanceOf(HarnessError),
      expect(rejected).rejects.toMatchObject({
        name: 'ToolContextUnavailableError',
        code: 'TOOL_CONTEXT_UNAVAILABLE',
      }),
    ])
  })

  it('keeps a non-cancellation failure as itself', async () => {
    const questions = fakeQuestions(async () => {
      throw new Error('the channel went away')
    })
    const { tools } = await mountedController({
      services: { userQuestions: questions },
      state: { active: true },
    })
    await expect(definitionOf(tools).execute({ plan: '# P' }, { agent: fakeAgent(fakeSession()) }))
      .rejects.toThrow('the channel went away')
  })
})

describe('the host-level cache guard', () => {
  function guardHost(
    services: Record<string, unknown> = {},
    options: { inject?: (deps: string[], callback: (scope: unknown) => void) => void } = {},
  ): { host: FakeHost; guard: { dispose(): void }; tools: ReturnType<typeof fakeTools> } {
    const tools = (services.tools as ReturnType<typeof fakeTools> | undefined) ?? fakeTools()
    const host = fakeHost({ tools, ...services }, options)
    const guard = installPlanModeCacheGuard(host.ctx)
    return { host, guard, tools: host.table.tools as ReturnType<typeof fakeTools> }
  }

  it('strips plan:policy from the assembled presentation and keeps the rest intact', async () => {
    const { host } = guardHost()
    const agent = fakeAgent(fakeSession())
    const assembly = {
      sections: [
        { name: 'harness:identity', text: 'You are an AI agent.' },
        { name: PLAN_POLICY_SECTION, text: 'POLICY TEXT' },
      ],
      contexts: [],
      variables: {},
    }

    const result = await runChain(host, 'system-prompt/assemble', [assembly, { scope: agent }], assembly)

    expect(PLAN_POLICY_SECTION).toBe('plan:policy')
    expect((result as { sections: { name: string }[] }).sections.map(section => section.name))
      .toEqual(['harness:identity'])
    expect((result as { contexts: unknown }).contexts).toEqual([])
  })

  it('leaves an assembly without the section untouched by reference', async () => {
    const { host } = guardHost()
    const assembly = { sections: [{ name: 'x', text: 'y' }] }
    const result = await runChain(host, 'system-prompt/assemble', [assembly, {}], assembly)
    expect(result).toBe(assembly)
  })

  it('delivers the stripped policy once per activation as a tail message', async () => {
    const { host } = guardHost()
    const agent = fakeAgent(fakeSession())
    const enter = { sections: [{ name: PLAN_POLICY_SECTION, text: 'POLICY TEXT' }] }

    await runChain(host, 'system-prompt/assemble', [enter, { scope: agent }], enter)
    const first = await runPreStep(host, { agent })
    expect(first.messages).toHaveLength(1)
    expect(messageText(first.messages?.[0])).toBe('POLICY TEXT')

    const second = await runPreStep(host, { agent })
    expect(second.messages).toHaveLength(0)

    const leave = { sections: [{ name: PLAN_POLICY_SECTION, text: '' }] }
    await runChain(host, 'system-prompt/assemble', [leave, { scope: agent }], leave)
    await runChain(host, 'system-prompt/assemble', [enter, { scope: agent }], enter)
    const third = await runPreStep(host, { agent })
    expect(third.messages).toHaveLength(1)
  })

  it('re-arms through the plan projection when the session left plan mode', async () => {
    const projection = { active: true }
    const stateOf = vi.fn((_session: unknown, key: string) => key === 'plan' ? projection : undefined)
    const { host } = guardHost({ sessionProjections: { stateOf } })
    const agent = fakeAgent(fakeSession())
    const enter = { sections: [{ name: PLAN_POLICY_SECTION, text: 'POLICY TEXT' }] }

    await runChain(host, 'system-prompt/assemble', [enter, { scope: agent }], enter)
    expect((await runPreStep(host, { agent })).messages).toHaveLength(1)

    projection.active = false
    expect((await runPreStep(host, { agent })).messages).toHaveLength(0)

    await runChain(host, 'system-prompt/assemble', [enter, { scope: agent }], enter)
    expect((await runPreStep(host, { agent })).messages).toHaveLength(1)
  })

  it('neutralizes the conditional admission of exit_plan_mode and nothing else', () => {
    const { tools } = guardHost()
    const when = (): boolean => false

    tools.register({ name: EXIT_PLAN_MODE }, { when })
    tools.register({ name: 'some_other_tool' }, { when })

    const exitOptions = tools.calls()[0].options as Record<string, unknown>
    expect('when' in exitOptions).toBe(false)
    expect(exitOptions).toEqual({})
    expect((tools.calls()[1].options as Record<string, unknown>).when).toBe(when)
  })

  it('wraps the registry that arrives after the guard was installed', () => {
    const tools = fakeTools()
    let host: FakeHost | undefined
    host = fakeHost({}, {
      inject: (_deps: string[], callback: (scope: unknown) => void) => {
        host?.put('tools', tools)
        callback(host?.ctx)
      },
    })
    installPlanModeCacheGuard(host.ctx)

    tools.register({ name: EXIT_PLAN_MODE }, { when: () => false })

    expect('when' in (tools.calls()[0].options as Record<string, unknown>)).toBe(false)
  })

  it('warns when it was installed after exit_plan_mode already existed', () => {
    const tools = fakeTools({ name: EXIT_PLAN_MODE })
    const { host } = guardHost({ tools })
    expect(host.warns.join('\n')).toContain('installed after exit_plan_mode')
  })

  it('dispose restores the registry and unsubscribes both listeners', async () => {
    const { host, guard, tools } = guardHost()
    const when = (): boolean => false

    guard.dispose()
    guard.dispose()

    tools.register({ name: EXIT_PLAN_MODE }, { when })
    expect((tools.calls()[0].options as Record<string, unknown>).when).toBe(when)
    expect(host.listeners.get('agent/pre-step') ?? []).toHaveLength(0)
    expect(host.listeners.get('system-prompt/assemble') ?? []).toHaveLength(0)
  })

  it('does not disturb a host whose presentation has no sections', async () => {
    const { host } = guardHost()
    const assembly = { contexts: [] }
    const result = await runChain(host, 'system-prompt/assemble', [assembly, {}], assembly)
    expect(result).toBe(assembly)
  })
})

/**
 * On a real Cordis service, methods bind to the reading scope; passing a
 * bound `tools.register` into a guard puts every preset registration at the
 * root scope and collides. Use the prototype method with the caller receiver.
 */
const SCOPE_KEY = Symbol('dsh-chatgpt-subscription.test.scope')

interface ScopeRegistration {
  name: string
  options: unknown
  ctx: unknown
  scope: unknown
}

class ScopedToolsService extends Service {
  readonly registrations: ScopeRegistration[] = []
  readonly definitionCalls: { ctx: unknown; scope: unknown }[] = []
  readonly globalNames = new Set<string>()
  readonly scopedNames = new Map<unknown, Set<string>>()

  constructor(ctx: Context, name: string) {
    super(ctx, name)
  }

  register(definition: { name: string }, options?: unknown): () => void {
    const scope = (this.ctx as unknown as Record<symbol, unknown>)[SCOPE_KEY]
    this.registrations.push({ name: definition.name, options, ctx: this.ctx, scope })
    const names = scope === undefined ? this.globalNames : this.scopedNamesOf(scope)
    if (names.has(definition.name)) {
      throw new Error(scope === undefined
        ? `tool "${definition.name}" is already registered (for a per-agent variant, register through that agent's agent.ctx instead)`
        : `tool "${definition.name}" is already registered in this scope`)
    }
    names.add(definition.name)
    return () => { names.delete(definition.name) }
  }

  definitions(_scope?: unknown, _toolSet?: unknown): readonly { name: string }[] {
    this.definitionCalls.push({
      ctx: this.ctx,
      scope: (this.ctx as unknown as Record<symbol, unknown>)[SCOPE_KEY],
    })
    return [{ name: 'list_subagent_models' }]
  }

  private scopedNamesOf(scope: unknown): Set<string> {
    let names = this.scopedNames.get(scope)
    if (names === undefined) {
      names = new Set<string>()
      this.scopedNames.set(scope, names)
    }
    return names
  }
}

function toolsOf(ctx: Context): {
  register(definition: { name: string }, options?: unknown): unknown
  definitions(scope?: unknown, toolSet?: unknown): readonly { name: string }[]
} {
  return (ctx as unknown as { get(name: string): unknown }).get('tools') as never
}

describe('the cache guards on a real Cordis service', () => {
  it('keeps the calling scope, so two child scopes can register the same tool', () => {
    const root = new Context()
    const tools = new ScopedToolsService(root, 'tools')
    const childA = root.extend({ [SCOPE_KEY]: 'A' })
    const childB = root.extend({ [SCOPE_KEY]: 'B' })

    const planGuard = installPlanModeCacheGuard(root)
    const sdkGuard = installPtcSdkCacheGuard(root)
    try {
      toolsOf(childA).register({ name: 'list_subagent_models' })
      toolsOf(childB).register({ name: 'list_subagent_models' })

      expect(tools.registrations).toHaveLength(2)
      expect(tools.registrations[0].scope).toBe('A')
      expect(tools.registrations[1].scope).toBe('B')
      expect(Object.getPrototypeOf(tools.registrations[0].ctx)).toBe(childA)
      expect(Object.getPrototypeOf(tools.registrations[1].ctx)).toBe(childB)
      expect(tools.globalNames.size).toBe(0)
    } finally {
      planGuard.dispose()
      sdkGuard.dispose()
    }
  })

  it('still strips the conditional admission, and definitions keeps the scope too', () => {
    const root = new Context()
    const tools = new ScopedToolsService(root, 'tools')
    const childA = root.extend({ [SCOPE_KEY]: 'A' })

    const planGuard = installPlanModeCacheGuard(root)
    const sdkGuard = installPtcSdkCacheGuard(root)
    try {
      const when = (): boolean => false
      toolsOf(childA).register({ name: EXIT_PLAN_MODE }, { when })
      expect('when' in (tools.registrations[0].options as Record<string, unknown>)).toBe(false)
      expect(tools.registrations[0].scope).toBe('A')

      // tools.definitions 走的是同一个接缝：作用域也不能丢。
      toolsOf(childA).definitions({ options: { provider: 'kimi-code' } }, { admitted: ['a'] })
      expect(tools.definitionCalls).toHaveLength(1)
      expect(tools.definitionCalls[0].scope).toBe('A')
      expect(Object.getPrototypeOf(tools.definitionCalls[0].ctx)).toBe(childA)
    } finally {
      planGuard.dispose()
      sdkGuard.dispose()
    }
  })

  it('restores the prototype methods on dispose', () => {
    const root = new Context()
    const tools = new ScopedToolsService(root, 'tools')
    const originalRegister = ScopedToolsService.prototype.register
    const originalDefinitions = ScopedToolsService.prototype.definitions

    const planGuard = installPlanModeCacheGuard(root)
    const sdkGuard = installPtcSdkCacheGuard(root)
    expect(ScopedToolsService.prototype.register).not.toBe(originalRegister)
    expect(ScopedToolsService.prototype.definitions).not.toBe(originalDefinitions)

    planGuard.dispose()
    sdkGuard.dispose()
    expect(ScopedToolsService.prototype.register).toBe(originalRegister)
    expect(ScopedToolsService.prototype.definitions).toBe(originalDefinitions)
    expect(tools.registrations).toHaveLength(0)
  })
})


const REMINDER_SESSION = 'reminder-session'

const PROSE_STOP: { type: string, text?: string, blockType?: string, reason?: { kind: string } }[] = [
  { type: 'block-start', blockType: 'text' },
  { type: 'text-delta', text: 'Here is what I found so far.' },
  { type: 'block-end' },
  { type: 'finish', reason: { kind: 'stop' } },
]

const TOOL_TURN: { type: string, text?: string, blockType?: string, reason?: { kind: string } }[] = [
  { type: 'block-start', blockType: 'text' },
  { type: 'text-delta', text: 'Reading the file.' },
  { type: 'tool-call-delta' },
  { type: 'finish', reason: { kind: 'stop' } },
]

const BLANK_STOP: { type: string, text?: string, reason?: { kind: string } }[] = [
  { type: 'text-delta', text: '   \n' },
  { type: 'finish', reason: { kind: 'stop' } },
]

const CUT_STOP: { type: string, text?: string, reason?: { kind: string } }[] = [
  { type: 'text-delta', text: 'and then' },
  { type: 'finish', reason: { kind: 'max-tokens' } },
]

interface IdleAgent {
  agent: { session: unknown, whenIdle: FakeFn, steer?: FakeFn, inject: FakeFn }
  steered: unknown[]
  injected: unknown[]
  goIdle(): void
}

function fakeIdleAgent(session: unknown, options: { steer?: boolean } = {}): IdleAgent {
  let release: () => void = () => undefined
  let idle = new Promise<void>((resolve) => { release = resolve })
  const steered: unknown[] = []
  const injected: unknown[] = []
  const agent: IdleAgent['agent'] = {
    session,
    whenIdle: fakeFn(() => idle),
    inject: fakeFn((message: unknown) => { injected.push(message) }),
  }
  if (options.steer !== false) {
    agent.steer = fakeFn((message: unknown) => { steered.push(message) })
  }
  return {
    agent,
    steered,
    injected,
    goIdle: () => {
      release()
      idle = new Promise<void>((resolve) => { release = resolve })
    },
  }
}

async function runStream(
  host: FakeHost,
  request: unknown,
  chunks: readonly unknown[],
): Promise<unknown[]> {
  const listeners = host.listeners.get('llm/stream') ?? []
  let index = 0
  const source = async function* (): AsyncGenerator<unknown> {
    for (const chunk of chunks) yield chunk
  }
  const next = (): AsyncIterable<unknown> => {
    const listener = listeners[index]
    index += 1
    if (listener === undefined) return source()
    const waterfall = listener as unknown as (
      request: unknown,
      next: () => AsyncIterable<unknown>,
    ) => AsyncIterable<unknown>
    return waterfall(request, next)
  }
  const seen: unknown[] = []
  for await (const chunk of next()) seen.push(chunk)
  return seen
}

async function abandonStream(
  host: FakeHost,
  request: unknown,
  chunks: readonly unknown[],
  count: number,
): Promise<void> {
  const listeners = host.listeners.get('llm/stream') ?? []
  let index = 0
  const source = async function* (): AsyncGenerator<unknown> {
    for (const chunk of chunks) yield chunk
  }
  const next = (): AsyncIterable<unknown> => {
    const listener = listeners[index]
    index += 1
    if (listener === undefined) return source()
    const waterfall = listener as unknown as (
      request: unknown,
      next: () => AsyncIterable<unknown>,
    ) => AsyncIterable<unknown>
    return waterfall(request, next)
  }
  const iterator = next()[Symbol.asyncIterator]()
  for (let i = 0; i < count; i += 1) {
    const step = await iterator.next()
    if (step.done === true) return
  }
  await iterator.return?.(undefined)
}

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

interface ReminderCase {
  host: FakeHost
  state: typeof STATE_TEMPLATE
  tools: ReturnType<typeof fakeTools>
  agent: IdleAgent['agent']
  steered: unknown[]
  injected: unknown[]
  stream(chunks?: readonly unknown[], request?: Record<string, unknown>): Promise<unknown[]>
  turn(chunks?: readonly unknown[], request?: Record<string, unknown>): Promise<void>
  goIdle(): void
  disposeAgent(): void
  put(service: string, value: unknown): void
}

async function reminderCase(options: {
  active?: boolean
  session?: Record<string, unknown>
  services?: Record<string, unknown>
  steer?: boolean
  registerAgent?: boolean
} = {}): Promise<ReminderCase> {
  const session: Record<string, unknown> = { ...fakeSession(), ...options.session }
  const idle = fakeIdleAgent(session, { steer: options.steer })
  const agents = new Map<string, unknown>()
  if (options.registerAgent !== false) agents.set(REMINDER_SESSION, idle.agent)
  const mounted = await mountedController({
    services: { agents: { get: (id: string) => agents.get(id) }, ...options.services },
    state: { active: options.active ?? true },
  })
  const stream = async (
    chunks: readonly unknown[] = PROSE_STOP,
    request: Record<string, unknown> = {},
  ): Promise<unknown[]> => await runStream(mounted.host, { sessionId: REMINDER_SESSION, ...request }, chunks)
  return {
    host: mounted.host,
    state: mounted.state,
    tools: mounted.tools,
    agent: idle.agent,
    steered: idle.steered,
    injected: idle.injected,
    stream,
    turn: async (chunks, request) => {
      await stream(chunks, request)
      await settleMicrotasks()
      idle.goIdle()
      await settleMicrotasks()
    },
    goIdle: idle.goIdle,
    disposeAgent: () => {
      for (const notify of [...(mounted.host.listeners.get('agent/disposed') ?? [])]) {
        ;(notify as unknown as (payload: { agent: unknown }) => unknown)({ agent: idle.agent })
      }
    },
    put: (service, value) => { mounted.host.put(service, value) },
  }
}

describe('the plan mode exit reminder', () => {
  it('steers one reminder after the agent goes idle on a prose stop', async () => {
    const reminder = await reminderCase()

    expect(await reminder.stream(PROSE_STOP)).toEqual(PROSE_STOP)
    await settleMicrotasks()
    expect(reminder.steered).toHaveLength(0)

    reminder.goIdle()
    await settleMicrotasks()

    expect(reminder.steered).toHaveLength(1)
    const text = messageText(reminder.steered[0])
    expect(text).toBe(PLAN_EXIT_REMINDER_TEXT)
    for (const tool of [EXIT_PLAN_MODE, 'ask_user_question', 'leave_plan_mode']) {
      expect(text).toContain(tool)
    }
    expect(text).toContain('code_run')
    expect((reminder.steered[0] as { source?: unknown }).source).toMatchObject({
      kind: PLAN_NOTICE_SOURCE_KIND,
      form: 'notice',
      summary: 'Plan mode exit reminder',
    })
  })

  it('caps the streak at one reminder and re-arms after a tool call', async () => {
    const reminder = await reminderCase()

    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(1)

    // 连续第二次纯文本收尾：cap = 1，不再提醒。
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(1)

    await reminder.turn(TOOL_TURN)
    expect(reminder.steered).toHaveLength(1)

    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(2)
  })

  it('stays quiet when the turn called a tool', async () => {
    const reminder = await reminderCase()
    await reminder.turn(TOOL_TURN)
    expect(reminder.steered).toHaveLength(0)
    expect(reminder.injected).toHaveLength(0)
  })

  it('leaves an answerless turn to the resume hook', async () => {
    const reminder = await reminderCase()
    await reminder.turn(BLANK_STOP)
    expect(reminder.steered).toHaveLength(0)
  })

  it('does not fire for a truncated or an abandoned stream', async () => {
    const truncated = await reminderCase()
    await truncated.turn(CUT_STOP)
    expect(truncated.steered).toHaveLength(0)

    const abandoned = await reminderCase()
    await abandonStream(abandoned.host, { sessionId: REMINDER_SESSION }, PROSE_STOP, 2)
    await settleMicrotasks()
    abandoned.goIdle()
    await settleMicrotasks()
    expect(abandoned.steered).toHaveLength(0)
  })

  it('ignores auxiliary requests', async () => {
    const reminder = await reminderCase()
    await reminder.turn(PROSE_STOP, { purpose: 'session-title' })
    expect(reminder.steered).toHaveLength(0)
  })

  it('stays quiet when plan mode is off', async () => {
    const reminder = await reminderCase({ active: false })
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(0)
  })

  it('stays quiet for a delegated subagent', async () => {
    const reminder = await reminderCase({ session: { header: { origin: 'subagent' } } })
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(0)
  })

  it('does not disturb a dispatcher that is waiting on a child subagent', async () => {
    const reminder = await reminderCase({ services: { subagents: { list: () => [{ status: 'running' }] } } })
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(0)

    reminder.put('subagents', { list: () => [] })
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(1)
  })

  it('stays quiet when the session has no live agent', async () => {
    const reminder = await reminderCase({ registerAgent: false })
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(0)
  })

  it('falls back to inject on a generation without steer', async () => {
    const reminder = await reminderCase({ steer: false })
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(0)
    expect(reminder.injected).toHaveLength(1)
    expect(messageText(reminder.injected[0])).toBe(PLAN_EXIT_REMINDER_TEXT)
  })

  it('drops the streak when the agent is disposed', async () => {
    const reminder = await reminderCase()
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(1)
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(1)

    reminder.disposeAgent()
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(2)
  })

  it('stays quiet once exit_plan_mode has queued leaving plan mode', async () => {
    const questions = fakeQuestions(async () => ({ answers: [{ id: REVIEW_ID, selected: [APPROVE_LABEL] }] }))
    const reminder = await reminderCase({ services: { userQuestions: questions } })
    const definition = reminder.tools.calls()[0].definition as unknown as {
      execute(args: unknown, exec: unknown): Promise<{ approved: boolean }>
    }

    await expect(definition.execute({ plan: '# The plan' }, { agent: reminder.agent, callId: 'c1' }))
      .resolves.toEqual({ approved: true })
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(0)

    reminder.state.active = false
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(0)
  })

  it('adds no system section and no tool declaration (zero cache drift)', async () => {
    const reminder = await reminderCase()
    await reminder.turn(PROSE_STOP)
    expect(reminder.steered).toHaveLength(1)

    expect(reminder.tools.calls().map(call => call.definition.name)).toEqual([EXIT_PLAN_MODE])
    expect(reminder.host.listeners.get('system-prompt/assemble') ?? []).toHaveLength(0)
  })

  it('installs standalone and degrades to a microtask without whenIdle', async () => {
    const session = fakeSession()
    const steered: unknown[] = []
    const agent = { session, steer: (message: unknown): void => { steered.push(message) } }
    const agents = new Map<string, unknown>([[REMINDER_SESSION, agent]])
    const host = fakeHost({ agents: { get: (id: string) => agents.get(id) } })

    const dispose = installPlanModeExitReminder(host.ctx, { isActive: () => true })
    expect(dispose).toBeDefined()

    await runStream(host, { sessionId: REMINDER_SESSION }, PROSE_STOP)
    await settleMicrotasks()
    expect(steered).toHaveLength(1)

    dispose?.()
    expect(host.listeners.get('llm/stream') ?? []).toHaveLength(0)
    expect(host.listeners.get('agent/disposed') ?? []).toHaveLength(0)
  })

  it('is inert on a host with no event bus', () => {
    expect(installPlanModeExitReminder({})).toBeUndefined()
  })
})

describe('the exit reminder under both mounts', () => {
  async function bothMounts(order: 'guard-first' | 'controller-first'): Promise<{
    host: FakeHost
    projection: { active: boolean }
    idle: IdleAgent
    close(): void
  }> {
    const projection = { active: true }
    const session = fakeSession()
    const idle = fakeIdleAgent(session)
    const agents = new Map<string, unknown>([[REMINDER_SESSION, idle.agent]])
    const host = fakeHost({
      tools: fakeTools(),
      sessionProjections: {
        register: vi.fn(() => Promise.resolve({ stateOf: () => projection })),
        stateOf: (_session: unknown, key: string) => (key === 'plan' ? projection : undefined),
      },
      agents: { get: (id: string) => agents.get(id) },
    })
    const mountController = async (): Promise<PlanModeController> => {
      const controller = new PlanModeController(host.ctx as never, { section: 'PLAN GUIDANCE' })
      await mount(controller)
      return controller
    }
    let guard: { dispose(): void } | undefined
    if (order === 'guard-first') {
      guard = installPlanModeCacheGuard(host.ctx)
      await mountController()
    } else {
      await mountController()
      guard = installPlanModeCacheGuard(host.ctx)
    }
    return {
      host,
      projection,
      idle,
      close: () => { guard?.dispose() },
    }
  }

  async function proseTurn(host: FakeHost, idle: IdleAgent): Promise<void> {
    await runStream(host, { sessionId: REMINDER_SESSION }, PROSE_STOP)
    await settleMicrotasks()
    idle.goIdle()
    await settleMicrotasks()
  }

  it('never double-steers when the guard was installed first', async () => {
    const mounted = await bothMounts('guard-first')
    try {
      await proseTurn(mounted.host, mounted.idle)
      expect(mounted.idle.steered).toHaveLength(1)
      expect((mounted.host.listeners.get('llm/stream') ?? [])).toHaveLength(2)
    } finally {
      mounted.close()
    }
  })

  it('never double-steers when the controller was mounted first', async () => {
    const mounted = await bothMounts('controller-first')
    try {
      await proseTurn(mounted.host, mounted.idle)
      expect(mounted.idle.steered).toHaveLength(1)
    } finally {
      mounted.close()
    }
  })

  it('lets exactly one listener process each stream, whichever it is', async () => {
    const session = fakeSession()
    const idle = fakeIdleAgent(session)
    const agents = new Map<string, unknown>([[REMINDER_SESSION, idle.agent]])
    const host = fakeHost({ agents: { get: (id: string) => agents.get(id) } })
    const first = installPlanModeExitReminder(host.ctx, { isActive: () => false })
    const second = installPlanModeExitReminder(host.ctx, { isActive: () => true })
    try {
      await runStream(host, { sessionId: REMINDER_SESSION }, PROSE_STOP)
      await settleMicrotasks()
      idle.goIdle()
      await settleMicrotasks()
      expect(idle.steered).toHaveLength(0)
    } finally {
      first?.()
      second?.()
    }
  })

  it('reminds on a built-in preset through the host guard alone', async () => {
    const projection = { active: true }
    const session = fakeSession()
    const idle = fakeIdleAgent(session)
    const agents = new Map<string, unknown>([[REMINDER_SESSION, idle.agent]])
    const host = fakeHost({
      tools: fakeTools(),
      sessionProjections: { stateOf: (_session: unknown, key: string) => (key === 'plan' ? projection : undefined) },
      agents: { get: (id: string) => agents.get(id) },
    })
    const guard = installPlanModeCacheGuard(host.ctx)
    try {
      await proseTurn(host, idle)
      expect(idle.steered).toHaveLength(1)

      projection.active = false
      await proseTurn(host, idle)
      expect(idle.steered).toHaveLength(1)
    } finally {
      guard.dispose()
      expect(host.listeners.get('llm/stream') ?? []).toHaveLength(0)
    }
  })

  async function isolatedRealm(options: {
    projections?: Record<string, unknown>
    activate?: boolean
  } = {}): Promise<{
    host: FakeHost
    controller: PlanModeController
    idle: IdleAgent
    close(): void
  }> {
    const session = fakeSession()
    const idle = fakeIdleAgent(session)
    const agents = new Map<string, unknown>([[REMINDER_SESSION, idle.agent]])
    const host = fakeHost({
      tools: fakeTools(),
      agents: { get: (id: string) => agents.get(id) },
      ...options.projections === undefined ? {} : { sessionProjections: options.projections },
    })
    let planService: unknown
    const childCtx = {
      ...host.ctx as Record<string, unknown>,
      get: (name: string): unknown => (name === 'planMode' ? planService : host.table[name]),
    }

    // 顺序即生产顺序：守卫先装，控制器后挂。
    const guard = installPlanModeCacheGuard(host.ctx)
    const controller = new PlanModeController(childCtx as never, { section: 'PLAN GUIDANCE' })
    planService = controller
    await mount(controller)
    if (options.activate === true) controller.set(idle.agent as never, true)

    return {
      host,
      controller,
      idle,
      close: () => { guard.dispose() },
    }
  }

  it('reminds from the isolated controller the root context cannot see', async () => {
    const mounted = await isolatedRealm({ activate: true })
    try {
      const rootGet = (mounted.host.ctx as { get: (name: string) => unknown }).get
      expect(rootGet('planMode')).toBeUndefined()
      expect(mounted.host.table.sessionProjections).toBeUndefined()
      expect(mounted.host.listeners.get('llm/stream') ?? []).toHaveLength(2)

      await proseTurn(mounted.host, mounted.idle)

      expect(mounted.idle.steered).toHaveLength(1)
      expect(messageText(mounted.idle.steered[0])).toBe(PLAN_EXIT_REMINDER_TEXT)
    } finally {
      mounted.close()
    }
  })

  it('honours a queued exit the isolated controller holds over a stale projection', async () => {
    const projection = { active: true }
    const mounted = await isolatedRealm({
      projections: {
        register: (): Promise<unknown> => Promise.resolve({ stateOf: () => projection }),
        stateOf: (_session: unknown, key: string): unknown => {
          if (key === 'plan') return projection
          if (key === 'turnBoundary') return { openTurnStartSeq: 1 }
          return undefined
        },
      },
    })
    try {
      const rootGet = (mounted.host.ctx as { get: (name: string) => unknown }).get
      expect(rootGet('planMode')).toBeUndefined()

      expect(mounted.controller.set(mounted.idle.agent as never, false)).toBe('queued')
      expect(projection.active).toBe(true)

      await proseTurn(mounted.host, mounted.idle)

      // 误提醒就是缺陷 A 的另一半：未决选择必须压过投影。
      expect(mounted.idle.steered).toHaveLength(0)
    } finally {
      mounted.close()
    }
  })

  it('does not spend the streak on a turn whose plan state is not true yet', async () => {
    const session = fakeSession()
    const idle = fakeIdleAgent(session)
    const agents = new Map<string, unknown>([[REMINDER_SESSION, idle.agent]])
    const host = fakeHost({ agents: { get: (id: string) => agents.get(id) } })
    let state: boolean | undefined
    const off = installPlanModeExitReminder(host.ctx, { isActive: () => state })
    const turn = async (): Promise<void> => {
      await runStream(host, { sessionId: REMINDER_SESSION }, PROSE_STOP)
      await settleMicrotasks()
      idle.goIdle()
      await settleMicrotasks()
    }
    try {
      await turn()
      expect(idle.steered).toHaveLength(0)

      state = false
      await turn()
      expect(idle.steered).toHaveLength(0)

      state = true
      await turn()
      expect(idle.steered).toHaveLength(1)

      // cap 仍然是 1：连续第二次不再提醒。
      await turn()
      expect(idle.steered).toHaveLength(1)
    } finally {
      off?.()
    }
  })
})
