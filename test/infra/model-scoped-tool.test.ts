import { describe, expect, it, vi } from 'vitest'
import { loadAgentToolRegistry, offerToModels, offerToModelsWhenEnabled } from '../../src/host/common/model-scoped-tool.ts'
import { withoutForeignModelTools } from '../../src/host/common/model-scoped-tools.ts'

const TOOL = { name: 'video_read' }
const serves = (selection: { provider?: string; model?: string }): boolean =>
  selection.provider === 'codex-chatgpt' && selection.model === 'gpt-6.3-astra'

function agent(provider: string, model: string) {
  let selection = { provider, model }
  return {
    model: { current: () => selection },
    select(next: { provider: string; model: string }) { selection = next },
  }
}

function host(options: { include?: boolean } = {}) {
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const disposers: Array<() => void> = []
  const astra = agent('codex-chatgpt', 'gpt-6.3-astra')
  const claude = agent('claude-subscription', 'claude-opus-5-5')
  const byId = new Map<string, unknown>([['session-astra', astra], ['session-claude', claude]])
  const included: unknown[] = []
  const register = vi.fn((_tool: unknown, _options?: unknown) => () => {})
  const ctx = {
    effect: (setup: () => () => void) => { disposers.push(setup()) },
    on: (event: string, listener: (...args: unknown[]) => unknown) => { listeners.set(event, listener) },
    get: (name: string) => (name === 'agents' ? { list: () => [astra, claude], get: (id: string) => byId.get(id) } : undefined),
    tools: {
      register,
      ...(options.include === false ? {} : { include: (registry: unknown) => { included.push(registry); return () => {} } }),
    },
  }
  return { ctx, listeners, disposers, astra, claude, included, register }
}

class FakeRegistry {
  static last: FakeRegistry | undefined
  readonly registered: string[] = []
  readonly sets = new Map<unknown, readonly string[]>()
  constructor() { FakeRegistry.last = this }
  register(tool: { name: string }) { this.registered.push(tool.name); return () => {} }
  set(target: unknown, names: readonly string[]) { this.sets.set(target, names) }
}

describe('offerToModels on DSH 0.3 (per-Agent registry)', () => {
  it('adds the tool only for Agents on a serving model, and follows model changes', () => {
    const h = host()
    expect(offerToModels(h.ctx, TOOL, serves, FakeRegistry, 'test')).toBe('per-agent')
    const registry = FakeRegistry.last!
    expect(registry.registered).toEqual(['video_read'])
    expect(h.included).toEqual([registry])
    expect(h.register).not.toHaveBeenCalled()
    // Existing Agents are set at load.
    expect(registry.sets.get(h.astra)).toEqual(['video_read'])
    expect(registry.sets.get(h.claude)).toEqual([])
    // A model switch in the Session re-evaluates that Agent.
    h.claude.select({ provider: 'codex-chatgpt', model: 'gpt-6.3-astra' })
    h.listeners.get('session/event')!({ id: 'session-claude' }, { type: 'model/selection' })
    expect(registry.sets.get(h.claude)).toEqual(['video_read'])
    // Unrelated events do not.
    h.astra.select({ provider: 'kimi-code', model: 'k3' })
    h.listeners.get('session/event')!({ id: 'session-astra' }, { type: 'message' })
    expect(registry.sets.get(h.astra)).toEqual(['video_read'])
    // A new Agent is set when it is created.
    const fresh = agent('chatgpt-api', 'gpt-6.2-sol')
    h.listeners.get('agent/created')!({ agent: fresh })
    expect(registry.sets.get(fresh)).toEqual([])
  })

  it('stops updating once disposed', () => {
    const h = host()
    offerToModels(h.ctx, TOOL, serves, FakeRegistry, 'test')
    const registry = FakeRegistry.last!
    for (const dispose of h.disposers) dispose()
    const late = agent('codex-chatgpt', 'gpt-6.3-astra')
    h.listeners.get('agent/created')!({ agent: late })
    expect(registry.sets.has(late)).toBe(false)
  })
})

describe('offerToModels on DSH 0.2.2 (step condition)', () => {
  it('registers with a when condition and scopes the declarations to serving models', () => {
    const h = host({ include: false })
    expect(offerToModels(h.ctx, TOOL, serves, undefined, 'test')).toBe('step-condition')
    const [tool, options] = h.register.mock.calls[0]! as [unknown, { when(context: { modelSelection: { provider: string; model: string } }): boolean }]
    expect(tool).toBe(TOOL)
    expect(options.when({ modelSelection: { provider: 'codex-chatgpt', model: 'gpt-6.3-astra' } })).toBe(true)
    expect(options.when({ modelSelection: { provider: 'claude-subscription', model: 'claude-opus-5-5' } })).toBe(false)
    const scope = { model: { current: () => ({ provider: 'claude-subscription', model: 'claude-opus-5-5' }) } }
    expect(withoutForeignModelTools([{ name: 'read' }, { name: 'video_read' }], scope).map(entry => entry.name)).toEqual(['read'])
    for (const dispose of h.disposers) dispose()
    expect(withoutForeignModelTools([{ name: 'video_read' }], scope)).toHaveLength(1)
  })

  it('falls back to the step condition when the tool service cannot include a registry', () => {
    const h = host({ include: false })
    expect(offerToModels(h.ctx, TOOL, serves, FakeRegistry, 'test')).toBe('step-condition')
    for (const dispose of h.disposers) dispose()
  })
})

describe('offerToModelsWhenEnabled', () => {
  const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

  it('offers only after both the line gate and registry lookup succeed', async () => {
    const h = host()
    FakeRegistry.last = undefined
    let allow!: (value: boolean) => void
    const gate = new Promise<boolean>(resolve => { allow = resolve })
    let provide!: (value: typeof FakeRegistry | undefined) => void
    const loading = new Promise<typeof FakeRegistry | undefined>(resolve => { provide = resolve })
    offerToModelsWhenEnabled(h.ctx, TOOL, gate, serves, () => loading, 'test')
    await tick()
    expect(FakeRegistry.last).toBeUndefined()
    allow(true)
    await tick()
    expect(FakeRegistry.last).toBeUndefined()
    provide(FakeRegistry)
    await tick()
    const registry = FakeRegistry.last!
    expect(registry.registered).toEqual(['video_read'])
    expect(registry.sets.get(h.astra)).toEqual(['video_read'])
    expect(registry.sets.get(h.claude)).toEqual([])
    for (const dispose of h.disposers) dispose()
  })

  it('cancels a pending offer when the plugin is disposed', async () => {
    const h = host()
    FakeRegistry.last = undefined
    let allow!: (value: boolean) => void
    const gate = new Promise<boolean>(resolve => { allow = resolve })
    let provide!: (value: typeof FakeRegistry | undefined) => void
    const loading = new Promise<typeof FakeRegistry | undefined>(resolve => { provide = resolve })
    offerToModelsWhenEnabled(h.ctx, TOOL, gate, serves, () => loading, 'test')
    allow(true)
    await tick()
    for (const dispose of h.disposers) dispose()
    provide(FakeRegistry)
    await tick()
    expect(FakeRegistry.last).toBeUndefined()
  })

  it('never loads the registry for a disabled line and reports a rejected gate', async () => {
    const disabled = host()
    const load = vi.fn(async () => FakeRegistry)
    offerToModelsWhenEnabled(disabled.ctx, TOOL, false, serves, load, 'test')
    await tick()
    expect(load).not.toHaveBeenCalled()
    expect(disabled.disposers).toHaveLength(1)

    const failing = host()
    const logger = { warn: vi.fn() }
    Object.assign(failing.ctx, { logger })
    offerToModelsWhenEnabled(failing.ctx, TOOL, Promise.reject(new Error('gate unavailable')), serves, load, 'test')
    await tick()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('gate unavailable'))
    expect(load).not.toHaveBeenCalled()
    for (const dispose of failing.disposers) dispose()
  })
})

describe('loadAgentToolRegistry', () => {
  it('finds the per-Agent registry class of the harness the tests run against', async () => {
    const Registry = await loadAgentToolRegistry()
    expect(typeof Registry).toBe('function')
  })
})
