import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TIMELINE_CACHE_PROVIDERS,
  TIMELINE_SECTION,
  TIMELINE_TASK_TOOL,
  installTimelineCacheGuard,
  resolveTimelineCacheGuardEnabled,
  timelineGuidanceUpdateText,
} from '../../src/host/runtime/guards/timeline-cache-guard.ts'

type HostListener = (...args: any[]) => any

function scopeOf(provider: string): Record<string, unknown> {
  return { session: { requestHeader: () => ({ config: { provider, model: 'k3' } }) } }
}

function createHost(tools?: unknown): {
  ctx: Record<string, unknown>
  listeners: Map<string, HostListener>
  warnings: string[]
} {
  const listeners = new Map<string, HostListener>()
  const warnings: string[] = []
  const ctx: Record<string, unknown> = {
    get(name: string): unknown {
      return name === 'tools' ? tools : undefined
    },
    on(event: string, listener: HostListener): () => void {
      listeners.set(event, listener)
      return () => {
        listeners.delete(event)
      }
    },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  return { ctx, listeners, warnings }
}

async function assemble(
  listeners: Map<string, HostListener>,
  scope: unknown,
  sections: { name: string; text: string }[],
): Promise<{ sections: { name?: unknown; text?: unknown }[] }> {
  const listener = listeners.get('system-prompt/assemble')
  expect(listener).toBeDefined()
  return await listener!({}, { scope }, async () => ({ sections })) as
    { sections: { name?: unknown; text?: unknown }[] }
}

function planningText(result: { sections: { name?: unknown; text?: unknown }[] }): string {
  const section = result.sections.find(entry => entry.name === TIMELINE_SECTION)
  return typeof section?.text === 'string' ? section.text : ''
}

async function preStep(
  listeners: Map<string, HostListener>,
  agent: unknown,
  messages: unknown[] = [],
): Promise<{ kind?: unknown; messages?: unknown[] }> {
  const listener = listeners.get('agent/pre-step')
  expect(listener).toBeDefined()
  return await listener!({ agent }, async () => ({ kind: 'enter', messages })) as
    { kind?: unknown; messages?: unknown[] }
}

describe('resolveTimelineCacheGuardEnabled', () => {
  it('defaults to on and only an explicit false disables it', () => {
    expect(resolveTimelineCacheGuardEnabled(undefined)).toBe(true)
    expect(resolveTimelineCacheGuardEnabled({})).toBe(true)
    expect(resolveTimelineCacheGuardEnabled({ timelineCacheGuard: true })).toBe(true)
    expect(resolveTimelineCacheGuardEnabled({ timelineCacheGuard: false })).toBe(false)
    let live = true
    expect(resolveTimelineCacheGuardEnabled({ timelineCacheGuard: { get: () => live } })).toBe(true)
    live = false
    expect(resolveTimelineCacheGuardEnabled({ timelineCacheGuard: { get: () => live } })).toBe(false)
  })

  it('protects every line that bills for prefix cache', () => {
    expect([...DEFAULT_TIMELINE_CACHE_PROVIDERS]).toEqual([
      'kimi-code',
      'minimax-code',
      'qianwen-token-plan',
      'glm-coding-plan',
      'step-code',
      'ollama',
      'claude-api',
      'claude',
      'claude-subscription',
      'codex-chatgpt',
      'copilot',
      'volcengine-ark',
      'qianfan-token-plan',
      'longcat',
      'xiaomi-mimo',
      'tencent-tokenhub',
      'alibaba-token-plan',
      'opencode-go',
      'opencode-zen',
      'relayone',
      'command-code',
      'cline-pass',
      'opendesign',
      'workbuddy-subscription',
      'qoder',
      'grok',
      'sub2api',
      'chatgpt-api',
      'codearts',
      'vercel-token-pass',
    ])
    expect([...DEFAULT_TIMELINE_CACHE_PROVIDERS]).not.toContain('doubao-work')
  })
})

describe('installTimelineCacheGuard', () => {
  it('freezes the planning section at the first text it sees', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTimelineCacheGuard(ctx)
    const scope = scopeOf('kimi-code')

    const first = await assemble(listeners, scope, [
      { name: 'other', text: 'stable' },
      { name: TIMELINE_SECTION, text: 'guidance in Chinese' },
    ])
    expect(planningText(first)).toBe('guidance in Chinese')

    // 浏览器上报了另一种语言：段正文变了，但请求头必须还是第一份。
    const second = await assemble(listeners, scope, [
      { name: 'other', text: 'stable' },
      { name: TIMELINE_SECTION, text: 'guidance in English' },
    ])
    expect(planningText(second)).toBe('guidance in Chinese')
    expect(second.sections[0]).toEqual({ name: 'other', text: 'stable' })
    guard.dispose()
  })

  it('delivers the new guidance once, at the tail, instead of dropping it', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTimelineCacheGuard(ctx)
    const scope = scopeOf('kimi-code')

    await assemble(listeners, scope, [{ name: TIMELINE_SECTION, text: 'v1' }])
    await assemble(listeners, scope, [{ name: TIMELINE_SECTION, text: 'v2' }])

    const first = await preStep(listeners, scope)
    expect(first.kind).toBe('enter')
    expect(first.messages).toHaveLength(1)
    const notice = first.messages![0] as { content: { text: string }[], source: { kind: string } }
    expect(notice.source.kind).toBe('timeline-cache-notice')
    expect(notice.content[0]!.text).toBe(timelineGuidanceUpdateText('v2'))

    const second = await preStep(listeners, scope)
    expect(second.messages).toHaveLength(0)
    guard.dispose()
  })

  it('keeps each session on its own frozen copy', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTimelineCacheGuard(ctx)
    const a = scopeOf('kimi-code')
    const b = scopeOf('kimi-code')

    await assemble(listeners, a, [{ name: TIMELINE_SECTION, text: 'session A guidance' }])
    const forB = await assemble(listeners, b, [{ name: TIMELINE_SECTION, text: 'session B guidance' }])
    expect(planningText(forB)).toBe('session B guidance')
    guard.dispose()
  })

  it.each(['unmanaged-provider', 'doubao-work'])('leaves providers outside the list untouched: %s', async (provider) => {
    const { ctx, listeners } = createHost()
    const guard = installTimelineCacheGuard(ctx)
    const scope = scopeOf(provider)

    await assemble(listeners, scope, [{ name: TIMELINE_SECTION, text: 'v1' }])
    const second = await assemble(listeners, scope, [{ name: TIMELINE_SECTION, text: 'v2' }])
    expect(planningText(second)).toBe('v2')
    guard.dispose()
  })

  it('is inert and warns once when no Timeline section ever appears', async () => {
    const { ctx, listeners, warnings } = createHost()
    const guard = installTimelineCacheGuard(ctx)
    await assemble(listeners, scopeOf('kimi-code'), [{ name: 'other', text: 'x' }])
    await assemble(listeners, scopeOf('kimi-code'), [{ name: 'other', text: 'x' }])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(TIMELINE_SECTION)
    guard.dispose()
  })

  it('does nothing at all when disabled', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTimelineCacheGuard(ctx, { enabled: () => false })
    const scope = scopeOf('kimi-code')
    await assemble(listeners, scope, [{ name: TIMELINE_SECTION, text: 'v1' }])
    const second = await assemble(listeners, scope, [{ name: TIMELINE_SECTION, text: 'v2' }])
    expect(planningText(second)).toBe('v2')
    guard.dispose()
  })

  it('freezes the timeline_tasks description so a taskPrompt edit cannot rewrite the tool table', () => {
    let description = 'write tasks with guidance A'
    const definition = {
      name: TIMELINE_TASK_TOOL,
      get description(): string {
        return description
      },
    }
    const tools = {
      definitions: () => [definition],
    }
    const { ctx } = createHost(tools)
    const guard = installTimelineCacheGuard(ctx)
    const list = (scope: unknown): readonly { description?: unknown }[] =>
      (tools.definitions as unknown as (scope?: unknown) => readonly { description?: unknown }[])(
        scope,
      )

    const scope = scopeOf('kimi-code')
    expect(list(scope)[0]!.description).toBe('write tasks with guidance A')

    description = 'write tasks with guidance B'
    expect(list(scope)[0]!.description).toBe('write tasks with guidance A')
    expect(list(scopeOf('unmanaged-provider'))[0]!.description).toBe('write tasks with guidance B')

    guard.dispose()
    expect(list(scope)[0]!.description).toBe('write tasks with guidance B')
  })

  it('restores the tool registry it wrapped when disposed', () => {
    const original = () => [{ name: TIMELINE_TASK_TOOL, description: 'a' }]
    const tools = { definitions: original }
    const { ctx } = createHost(tools)
    const guard = installTimelineCacheGuard(ctx)
    expect(tools.definitions).not.toBe(original)
    guard.dispose()
    expect(tools.definitions).toBe(original)
  })

  it('keeps each scope on its own frozen task description', () => {
    // 两个部署/两个 scope 共用同一个工具注册表时，描述快照必须是 per-scope 的：
    // 进程级单例会让后一个 scope 拿到前一个的文案，表现成「换了提示词却没生效」。
    let description = 'deployment A guidance'
    const definition = {
      name: TIMELINE_TASK_TOOL,
      get description(): string {
        return description
      },
    }
    const tools = { definitions: () => [definition] }
    const { ctx } = createHost(tools)
    const guard = installTimelineCacheGuard(ctx)
    const read = (scope: unknown): unknown =>
      (tools.definitions as unknown as (scope?: unknown) => { description?: unknown }[])(scope)[0]!.description

    const a = scopeOf('kimi-code')
    const b = scopeOf('kimi-code')
    expect(read(a)).toBe('deployment A guidance')

    // 第二个 scope 首次见到的是另一份文案：它应当以那一份为基线，而不是被 A 冻结。
    description = 'deployment B guidance'
    expect(read(b)).toBe('deployment B guidance')

    description = 'deployment A guidance v2'
    expect(read(a)).toBe('deployment A guidance')
    expect(read(b)).toBe('deployment B guidance')
    guard.dispose()
    expect(read(a)).toBe('deployment A guidance v2')
  })

  it('wraps a tool registry that only appears through the injection surface', () => {
    let description = 'guidance A'
    const definition = {
      name: TIMELINE_TASK_TOOL,
      get description(): string {
        return description
      },
    }
    const tools = { definitions: () => [definition] }
    const injected: Array<(scope: unknown) => void> = []
    const ctx: Record<string, unknown> = {
      get: () => undefined,
      on: () => () => undefined,
      logger: { warn: () => undefined },
      inject: (_services: string[], callback: (scope: unknown) => void) => {
        injected.push(callback)
      },
    }
    const guard = installTimelineCacheGuard(ctx)
    expect(injected).toHaveLength(1)

    injected[0]!({ get: (name: string) => (name === 'tools' ? tools : undefined) })
    const scope = scopeOf('kimi-code')
    const read = (): unknown => (tools.definitions as unknown as (scope?: unknown) => { description?: unknown }[])(scope)[0]!.description
    expect(read()).toBe('guidance A')
    description = 'guidance B'
    expect(read()).toBe('guidance A')
    guard.dispose()
    expect(read()).toBe('guidance B')
  })

  it('never throws when the host has no event bus', () => {
    expect(() => installTimelineCacheGuard({}).dispose()).not.toThrow()
  })

  it('passes the pre-step decision through unchanged on reject', async () => {
    const { ctx, listeners } = createHost()
    const guard = installTimelineCacheGuard(ctx)
    const listener = listeners.get('agent/pre-step')!
    const reject = { kind: 'reject' }
    const result = await listener({ agent: {} }, async () => reject)
    expect(result).toBe(reject)
    guard.dispose()
  })

  it('freezes timeline_tasks description in assembly.tools without wrapping getAll() on 0.2.3-alpha.3+', async () => {
    let description = 'task prompt A'
    const rawDef = {
      name: TIMELINE_TASK_TOOL,
      get description(): string { return description },
    }
    const tools = { getAll: () => [rawDef] }
    const { ctx, listeners, warnings } = createHost(tools)
    const guard = installTimelineCacheGuard(ctx)
    expect(warnings).toEqual([])

    const assembleListener = listeners.get('system-prompt/assemble')!
    const scopeA = scopeOf('kimi-code')
    const scopeB = scopeOf('kimi-code')
    const run = async (scope: unknown) => await assembleListener(
      {},
      { scope },
      async () => ({
        sections: [{ name: TIMELINE_SECTION, text: 'plan v1' }],
        tools: [{ name: TIMELINE_TASK_TOOL, description: rawDef.description }, { name: 'read', description: 'Read file' }],
      }),
    ) as { tools: Array<{ name: string; description: string }> }

    expect((await run(scopeA)).tools[0]!.description).toBe('task prompt A')
    description = 'task prompt B'
    expect(tools.getAll()[0]).toBe(rawDef)
    expect((await run(scopeA)).tools[0]!.description).toBe('task prompt A')
    expect((await run(scopeB)).tools[0]!.description).toBe('task prompt B')
    expect((await run(scopeOf('unmanaged-provider'))).tools[0]!.description).toBe('task prompt B')
    guard.dispose()
  })
})
