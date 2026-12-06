import { describe, expect, it } from 'vitest'
import {
  TEAM_POLICY_SECTION,
  TEAM_TOOL_NAMES,
  installTeamPolicyCacheGuard,
  resolveTeamPolicyCacheGuardEnabled,
} from '../../src/host/runtime/guards/team-policy-cache-guard.ts'

type HostListener = (...args: never[]) => unknown

interface FakeSection {
  name: string
  text: string
}

interface FakeAssembly {
  sections: FakeSection[]
}

interface FakeDecision {
  kind?: string
  messages: unknown[]
}

function createHost(): {
  ctx: Record<string, unknown>
  listeners: Map<string, HostListener>
  warnings: string[]
} {
  const listeners = new Map<string, HostListener>()
  const warnings: string[] = []
  const ctx: Record<string, unknown> = {
    on(event: string, listener: HostListener): () => void {
      listeners.set(event, listener)
      return () => {
        listeners.delete(event)
      }
    },
    logger: {
      warn(message: string): void {
        warnings.push(message)
      },
    },
  }
  return { ctx, listeners, warnings }
}

async function runAssemble(
  listeners: Map<string, HostListener>,
  scope: unknown,
  sections: FakeSection[],
): Promise<FakeAssembly> {
  const listener = listeners.get('system-prompt/assemble')
  expect(listener).toBeDefined()
  return await (listener as unknown as (
    payload: unknown,
    context: unknown,
    next: () => Promise<FakeAssembly>,
  ) => Promise<FakeAssembly>)({}, { scope }, async () => ({ sections }))
}

async function runPreStep(
  listeners: Map<string, HostListener>,
  agent: unknown,
  messages: unknown[] = [],
): Promise<FakeDecision> {
  const listener = listeners.get('agent/pre-step')
  expect(listener).toBeDefined()
  return await (listener as unknown as (
    payload: unknown,
    next: () => Promise<FakeDecision>,
  ) => Promise<FakeDecision>)({ agent }, async () => ({ messages }))
}

function noticeText(message: unknown): string {
  const content = (message as { content?: { type?: unknown, text?: unknown }[] }).content
  const first = Array.isArray(content) ? content[0] : undefined
  return typeof first?.text === 'string' ? first.text : ''
}

describe('resolveTeamPolicyCacheGuardEnabled', () => {
  it('defaults to on, and only an explicit false turns it off', () => {
    expect(resolveTeamPolicyCacheGuardEnabled(undefined)).toBe(true)
    expect(resolveTeamPolicyCacheGuardEnabled({})).toBe(true)
    expect(resolveTeamPolicyCacheGuardEnabled({ teamPolicyCacheGuard: true })).toBe(true)
    expect(resolveTeamPolicyCacheGuardEnabled({ teamPolicyCacheGuard: 'yes' })).toBe(true)
    expect(resolveTeamPolicyCacheGuardEnabled({ teamPolicyCacheGuard: false })).toBe(false)
  })
})

describe('installTeamPolicyCacheGuard', () => {
  it('does nothing while the setting is off', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => false })
    try {
      const agent = { id: 'a' }
      const sections = [{ name: TEAM_POLICY_SECTION, text: 'board guidance' }, { name: 'other', text: 'x' }]
      const assembly = await runAssemble(listeners, agent, sections)
      expect(assembly.sections.map(entry => entry.name)).toEqual([TEAM_POLICY_SECTION, 'other'])
      const decision = await runPreStep(listeners, agent)
      expect(decision.messages).toHaveLength(0)
    } finally {
      guard.dispose()
    }
  })

  it('strips the section from the assembly and delivers it once, at the tail', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => true })
    try {
      const agent = { id: 'a' }
      const assembly = await runAssemble(listeners, agent, [
        { name: 'before', text: 'b' },
        { name: TEAM_POLICY_SECTION, text: 'board guidance' },
        { name: 'after', text: 'a' },
      ])
      // system 段逐字节恒定：团队段被摘掉，其余段顺序不变。
      expect(assembly.sections.map(entry => entry.name)).toEqual(['before', 'after'])

      const first = await runPreStep(listeners, agent, [{ role: 'user' }])
      expect(first.messages).toHaveLength(2)
      expect(noticeText(first.messages[1])).toBe('board guidance')

      await runAssemble(listeners, agent, [{ name: TEAM_POLICY_SECTION, text: 'board guidance' }])
      const second = await runPreStep(listeners, agent)
      expect(second.messages).toHaveLength(0)
    } finally {
      guard.dispose()
    }
  })

  it('treats the empty text as the end of an activation and delivers again on the next one', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => true })
    try {
      const agent = { id: 'a' }
      await runAssemble(listeners, agent, [{ name: TEAM_POLICY_SECTION, text: 'first' }])
      await runPreStep(listeners, agent)
      await runAssemble(listeners, agent, [{ name: TEAM_POLICY_SECTION, text: '' }])
      // 重新打开：给的是新正文，必须再投一次。
      await runAssemble(listeners, agent, [{ name: TEAM_POLICY_SECTION, text: 'second' }])
      const decision = await runPreStep(listeners, agent)
      const texts = decision.messages.map(noticeText)
      expect(texts.some(text => text.includes('second'))).toBe(true)
    } finally {
      guard.dispose()
    }
  })

  it('announces the board going off so the stale guidance does not keep pointing at it', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => true })
    try {
      const agent = { id: 'a' }
      await runAssemble(listeners, agent, [{ name: TEAM_POLICY_SECTION, text: 'board guidance' }])
      await runPreStep(listeners, agent)
      await runAssemble(listeners, agent, [{ name: TEAM_POLICY_SECTION, text: '' }])
      const off = await runPreStep(listeners, agent)
      expect(off.messages).toHaveLength(1)
      expect(noticeText(off.messages[0])).toContain('was turned off')
      const again = await runPreStep(listeners, agent)
      expect(again.messages).toHaveLength(0)
    } finally {
      guard.dispose()
    }
  })

  it('warns once when the section never appears, instead of failing silently', async () => {
    const { ctx, listeners, warnings } = createHost()
    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => true })
    try {
      await runAssemble(listeners, {}, [{ name: 'other', text: 'x' }])
      await runAssemble(listeners, {}, [{ name: 'other', text: 'x' }])
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain(TEAM_POLICY_SECTION)
    } finally {
      guard.dispose()
    }
  })

  it('never delivers an empty body', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => true })
    try {
      const agent = { id: 'a' }
      await runAssemble(listeners, agent, [{ name: TEAM_POLICY_SECTION, text: '   ' }])
      const decision = await runPreStep(listeners, agent)
      expect(decision.messages).toHaveLength(0)
    } finally {
      guard.dispose()
    }
  })

  it('stops touching the assembly and the pre-step after dispose', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => true })
    guard.dispose()
    expect(listeners.has('system-prompt/assemble')).toBe(false)
    expect(listeners.has('agent/pre-step')).toBe(false)
  })

  it('keeps all 4 team_task_* tools constantly visible through ctx.tools.include() on 0.2.3-alpha.3+ and respects enabled/dispose', () => {
    let guardEnabled = true
    let teamModeOn = false
    const defs = new Map(TEAM_TOOL_NAMES.map(name => [name, { name, description: `${name} desc` }]))
    const rawSource = {
      get(name: string, scope?: unknown) {
        if (scope === undefined) return defs.get(name)
        return teamModeOn ? defs.get(name) : undefined
      },
      getAll(scope?: unknown) {
        if (scope === undefined) return [...defs.values()]
        return teamModeOn ? [...defs.values()] : []
      },
    }
    const otherSource = {
      get: (name: string) => (name === 'unrelated' ? { name: 'unrelated' } : undefined),
      getAll: () => [{ name: 'unrelated' }],
    }
    let includedTeam: typeof rawSource | undefined
    let includedOther: typeof otherSource | undefined
    class FakeToolsRegistry {
      include(source: unknown) {
        const s = source as typeof rawSource
        if (s.get('team_task_create') !== undefined) includedTeam = s
        else includedOther = s as unknown as typeof otherSource
        return () => undefined
      }
    }
    const tools = new FakeToolsRegistry()
    const originalInclude = FakeToolsRegistry.prototype.include
    const { ctx } = createHost()
    ctx['get'] = (name: string) => (name === 'tools' ? tools : undefined)

    const guard = installTeamPolicyCacheGuard(ctx, { enabled: () => guardEnabled })
    tools.include(rawSource)
    tools.include(otherSource)

    expect(includedOther).toBe(otherSource)
    expect(includedTeam).toBeDefined()
    expect(includedTeam).not.toBe(rawSource)

    const agent = { id: 'lead' }
    expect(includedTeam!.getAll(agent).map(entry => (entry as { name: string }).name)).toEqual([...TEAM_TOOL_NAMES])
    expect(includedTeam!.get('team_task_create', agent)).toBe(defs.get('team_task_create'))

    guardEnabled = false
    expect(includedTeam!.getAll(agent)).toEqual([])
    expect(includedTeam!.get('team_task_create', agent)).toBeUndefined()

    teamModeOn = true
    expect(includedTeam!.getAll(agent)).toEqual([...defs.values()])

    teamModeOn = false
    guardEnabled = true
    guard.dispose()
    expect(FakeToolsRegistry.prototype.include).toBe(originalInclude)
    expect(includedTeam!.getAll(agent)).toEqual([])
  })
})
