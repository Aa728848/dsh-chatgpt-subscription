import { Context, Service } from '@deepseek-ai/cordis'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  KIMI_CODE_PROVIDER,
  PTC_SDK_SECTION_NAME,
  installPtcSdkCacheGuard,
  readScopeProvider,
} from '../../src/host/runtime/guards/ptc-sdk-cache-guard.ts'
import { installPlanModeCacheGuard } from '../../src/host/runtime/guards/plan-mode-cache-guard.ts'
import { readScopeSelection, scopeToolToModels } from '../../src/host/common/model-scoped-tools.ts'
import {
  COMPACTION_SERVICE_NAME,
  KIMI_CODE_MODELS,
  KIMI_COMPACTION_POLICY_DEFAULTS,
  KIMI_COMPACTION_PROVIDER,
  KIMI_LONG_CONTEXT_RETAIN_TOKENS,
  KIMI_LONG_CONTEXT_WINDOW_THRESHOLD,
  MINIMAX_COMPACTION_POLICY_DEFAULTS,
  MINIMAX_COMPACTION_V2_HEADROOM_TOKENS,
  installCompactionPolicyGuard,
} from '../../src/host/runtime/guards/compaction-policy-guard.ts'
import { RollingCompaction } from '../../src/host/runtime/guards/rolling-compaction.ts'
import { resolvedKimiContextWindow } from '../../src/host/providers/kimi-code/client.ts'
import {
  noteRelayOneRemoteCompactionResult,
  resetRelayOneRemoteCompaction,
} from '../../src/host/providers/relayone/remote-compaction.ts'
import { kimiCodeModelDef } from '../../src/host/providers/kimi-code/model-catalog.ts'
import {
  COMPACTION_INSTRUCTION,
  SHIPPED_INSTRUCTION_OPENING,
} from '../../src/host/infra/hub/compaction-prompt.ts'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'
import {
  buildRequest,
  closeStream,
  createStreamState,
  getCacheStats,
  getLastDriftCause,
  resetCacheStats,
} from '../../src/host/providers/kimi-code/mapper.ts'

interface FakeTool {
  name: string
}

interface FakeToolSet {
  admitted: readonly string[]
}

class FakeTools {
  readonly entries: FakeTool[]

  constructor(entries: FakeTool[]) {
    this.entries = entries
  }

  definitions(_scope?: unknown, toolSet?: unknown): readonly FakeTool[] {
    if (toolSet === undefined) return [...this.entries]
    const admitted = (toolSet as FakeToolSet).admitted
    return this.entries.filter(entry => admitted.includes(entry.name))
  }

  executable(name: string, _scope?: unknown, toolSet?: unknown): FakeTool | undefined {
    if (toolSet === undefined) return this.entries.find(entry => entry.name === name)
    const admitted = (toolSet as FakeToolSet).admitted
    return this.entries.find(entry => entry.name === name && admitted.includes(entry.name))
  }
}

function createScope(
  provider: string,
  model = 'kimi-for-coding',
  options: { readonly withOptions?: boolean } = {},
): Record<string, unknown> {
  const scope: Record<string, unknown> = {
    session: {
      requestHeader: () => ({ config: { provider, model } }),
    },
  }
  if (options.withOptions !== false) {
    scope['options'] = { provider, model }
  }
  return scope
}

type HostListener = (...args: any[]) => any

function createHost(tools: unknown): {
  ctx: Record<string, unknown>
  listeners: Map<string, HostListener>
} {
  const listeners = new Map<string, HostListener>()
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
    inject(): void {
    },
  }
  return { ctx, listeners }
}

async function runAssemble(
  listeners: Map<string, HostListener>,
  scope: unknown,
  next: () => Promise<unknown>,
): Promise<{ sections: { name?: unknown; text?: unknown }[] }> {
  const listener = listeners.get('system-prompt/assemble')
  expect(listener).toBeDefined()
  const result = await listener!({}, { scope }, next)
  return result as { sections: { name?: unknown; text?: unknown }[] }
}

function sdkTextOf(assembly: { sections: { name?: unknown; text?: unknown }[] }): string {
  const section = assembly.sections.find(entry => entry.name === PTC_SDK_SECTION_NAME)
  return typeof section?.text === 'string' ? section.text : ''
}

describe('readScopeProvider', () => {
  it('reads the provider from the request header snapshot', () => {
    expect(readScopeProvider(createScope('kimi-code'))).toBe('kimi-code')
  })

  it('reads the provider from the agent options on the first step, before any header exists', () => {
    // The first step of a session has no logged request header yet. If the
    // guard cannot recognise the protected provider there, that step's tool
    // table differs from every later step and the cached prefix is rebuilt.
    const scope = {
      session: { requestHeader: () => undefined },
      options: { provider: KIMI_CODE_PROVIDER, model: 'kimi-for-coding' },
    }
    expect(readScopeProvider(scope)).toBe(KIMI_CODE_PROVIDER)
  })

  it('falls through to the agent options when the request header throws', () => {
    const scope = {
      session: { requestHeader: () => { throw new Error('no header yet') } },
      options: { provider: KIMI_CODE_PROVIDER },
    }
    expect(readScopeProvider(scope)).toBe(KIMI_CODE_PROVIDER)
  })

  it('reads the provider from the agent model selection when no header exists yet', () => {
    // The harness's AgentModel.current() answers with the durable selection
    // first (pending ?? lastUsed) and only falls back to the agent options
    // (packages/core/agent/src/model-selection.ts). On the first step there is
    // no request header at all, so this is the only place that still knows
    // which provider the session is on.
    const scope = {
      model: { current: () => ({ provider: KIMI_CODE_PROVIDER, model: 'kimi-for-coding' }) },
    }
    expect(readScopeProvider(scope)).toBe(KIMI_CODE_PROVIDER)
  })

  it('prefers the recorded model selection over the agent options', () => {
    const scope = {
      model: { current: () => ({ provider: KIMI_CODE_PROVIDER, model: 'kimi-for-coding' }) },
      options: { provider: 'codex-chatgpt' },
    }
    expect(readScopeProvider(scope)).toBe(KIMI_CODE_PROVIDER)
  })

  it('degrades safely when the model selection read throws', () => {
    const exploding = {
      model: { current: () => { throw new Error('selection unavailable') } },
    }
    expect(readScopeProvider(exploding)).toBeUndefined()
    // A failed read must not swallow the sources behind it.
    const withOptions = {
      model: { current: () => { throw new Error('selection unavailable') } },
      options: { provider: 'codex-chatgpt' },
    }
    expect(readScopeProvider(withOptions)).toBe('codex-chatgpt')
  })

  it('falls back to the agent options when there is no session', () => {
    expect(readScopeProvider({ options: { provider: 'codex-chatgpt' } })).toBe('codex-chatgpt')
  })

  it('falls back to a bare provider field', () => {
    expect(readScopeProvider({ provider: 'kimi-code' })).toBe('kimi-code')
  })

  it('returns undefined for junk and for a throwing request header', () => {
    expect(readScopeProvider(undefined)).toBeUndefined()
    expect(readScopeProvider('kimi-code')).toBeUndefined()
    expect(readScopeProvider({ session: { requestHeader: () => { throw new Error('no header') } } }))
      .toBeUndefined()
    expect(readScopeProvider({ options: { provider: '' } })).toBeUndefined()
  })
})

describe('installPtcSdkCacheGuard — tools.definitions', () => {
  it('ignores the step tool set for a protected provider', () => {
    const tools = new FakeTools([{ name: 'a' }, { name: 'b' }])
    const guard = installPtcSdkCacheGuard(createHost(tools).ctx)
    const scope = createScope(KIMI_CODE_PROVIDER)
    const definitions = tools.definitions.bind(tools)
    expect(definitions(scope, { admitted: ['a'] }).map(entry => entry.name)).toEqual(['a', 'b'])
    guard.dispose()
  })

  it('passes the step tool set through for an unprotected provider', () => {
    const tools = new FakeTools([{ name: 'a' }, { name: 'b' }])
    const guard = installPtcSdkCacheGuard(createHost(tools).ctx)
    const scope = createScope('unmanaged-provider')
    const definitions = tools.definitions.bind(tools)
    expect(definitions(scope, { admitted: ['a'] }).map(entry => entry.name)).toEqual(['a'])
    expect(definitions(createScope('codex-chatgpt'), { admitted: ['a'] }).map(entry => entry.name)).toEqual(['a', 'b'])
    guard.dispose()
  })

  it('keeps a model-scoped tool away from models it does not serve, even when the step filter is ignored', () => {
    const tools = new FakeTools([{ name: 'a' }, { name: 'video_read' }])
    const guard = installPtcSdkCacheGuard(createHost(tools).ctx)
    const unscope = scopeToolToModels('video_read', selection => selection.provider === 'codex-chatgpt' && selection.model === 'gpt-6.3-astra')
    const definitions = tools.definitions.bind(tools)
    // A protected line ignores the step filter, so only the model scope can hide it.
    expect(definitions(createScope('claude-subscription', 'claude-opus-5-5'), { admitted: ['a'] }).map(entry => entry.name)).toEqual(['a'])
    expect(definitions(createScope('codex-chatgpt', 'gpt-6.2-astra'), { admitted: ['a'] }).map(entry => entry.name)).toEqual(['a'])
    expect(definitions(createScope('codex-chatgpt', 'gpt-6.3-astra'), { admitted: ['a', 'video_read'] }).map(entry => entry.name)).toEqual(['a', 'video_read'])
    // A host without step admission admits it everywhere; the scope still decides.
    expect(definitions(createScope('unmanaged-provider', 'any'), { admitted: ['a', 'video_read'] }).map(entry => entry.name)).toEqual(['a'])
    // An unreadable scope keeps the host's own answer.
    expect(definitions(undefined).map(entry => entry.name)).toEqual(['a', 'video_read'])
    unscope()
    expect(definitions(createScope('claude-subscription', 'claude-opus-5-5'), { admitted: ['a'] }).map(entry => entry.name)).toEqual(['a', 'video_read'])
    guard.dispose()
  })

  it('reads the live model selection before the logged request header', () => {
    const scope = {
      model: { current: () => ({ provider: 'codex-chatgpt', model: 'gpt-6.3-astra' }) },
      session: { requestHeader: () => ({ config: { provider: 'claude-subscription', model: 'claude-opus-5-5' } }) },
    }
    expect(readScopeSelection(scope)).toEqual({ provider: 'codex-chatgpt', model: 'gpt-6.3-astra' })
    expect(readScopeSelection(createScope('kimi-code'))).toEqual({ provider: 'kimi-code', model: 'kimi-for-coding' })
    expect(readScopeSelection(undefined)).toBeUndefined()
  })

  it('leaves tools.executable enforcing the step admission', () => {
    const tools = new FakeTools([{ name: 'a' }, { name: 'b' }])
    const guard = installPtcSdkCacheGuard(createHost(tools).ctx)
    const scope = createScope(KIMI_CODE_PROVIDER)
    const executable = tools.executable.bind(tools)
    expect(executable('b', scope, { admitted: ['a'] })).toBeUndefined()
    expect(executable('b', scope, { admitted: ['b'] })?.name).toBe('b')
    guard.dispose()
  })

  it('refuses a service that has no definitions method', () => {
    const guard = installPtcSdkCacheGuard(createHost(undefined).ctx)
    expect(guard.wrapToolsService(undefined)).toBe(false)
    expect(guard.wrapToolsService({})).toBe(false)
    expect(guard.wrapToolsService(new FakeTools([]))).toBe(true)
    guard.dispose()
  })

  it('restores the original definitions method on dispose', () => {
    const tools = new FakeTools([{ name: 'a' }])
    const original = tools.definitions
    const guard = installPtcSdkCacheGuard(createHost(tools).ctx)
    expect(tools.definitions).not.toBe(original)
    guard.dispose()
    expect(tools.definitions).toBe(original)
  })

  it('is idempotent for the same tools service', () => {
    const tools = new FakeTools([{ name: 'a' }])
    const guard = installPtcSdkCacheGuard(createHost(tools).ctx)
    expect(guard.wrapToolsService(tools)).toBe(false)
    guard.dispose()
  })
})

describe('installPtcSdkCacheGuard — system-prompt/assemble', () => {
  it('keeps the tools:sdk text byte-identical across steps', async () => {
    const tools = new FakeTools([{ name: 'a' }, { name: 'b' }])
    const { ctx, listeners } = createHost(tools)
    const guard = installPtcSdkCacheGuard(ctx)
    const scope = createScope(KIMI_CODE_PROVIDER)

    const first = await runAssemble(listeners, scope, async () => ({
      sections: [{
        name: PTC_SDK_SECTION_NAME,
        text: tools.definitions(scope, { admitted: ['a'] }).map(entry => entry.name).join(','),
      }],
    }))
    const second = await runAssemble(listeners, scope, async () => ({
      sections: [{
        name: PTC_SDK_SECTION_NAME,
        text: tools.definitions(scope, { admitted: ['b'] }).map(entry => entry.name).join(','),
      }],
    }))

    expect(sdkTextOf(first)).toBe('a,b')
    expect(sdkTextOf(second)).toBe('a,b')
    guard.dispose()
  })

  it('substitutes the cached text when the assembly fluctuates', async () => {
    const tools = new FakeTools([{ name: 'a' }, { name: 'b' }])
    const { ctx, listeners } = createHost(tools)
    const guard = installPtcSdkCacheGuard(ctx)
    const scope = createScope(KIMI_CODE_PROVIDER)

    await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V1' }],
    }))
    const second = await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V2' }],
    }))

    expect(sdkTextOf(second)).toBe('SDK-V1')
    guard.dispose()
  })

  it('invalidates the cache when the unfiltered tool set changes', async () => {
    const tools = new FakeTools([{ name: 'a' }])
    const { ctx, listeners } = createHost(tools)
    const guard = installPtcSdkCacheGuard(ctx)
    const scope = createScope(KIMI_CODE_PROVIDER)

    await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V1' }],
    }))
    tools.entries.push({ name: 'b' })
    const second = await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V2' }],
    }))

    expect(sdkTextOf(second)).toBe('SDK-V2')
    guard.dispose()
  })

  it('does not cache an empty tools:sdk text', async () => {
    const tools = new FakeTools([{ name: 'a' }])
    const { ctx, listeners } = createHost(tools)
    const guard = installPtcSdkCacheGuard(ctx)
    const scope = createScope(KIMI_CODE_PROVIDER)

    await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: '' }],
    }))
    const second = await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V2' }],
    }))

    expect(sdkTextOf(second)).toBe('SDK-V2')
    guard.dispose()
  })

  it.each(['unmanaged-provider', 'doubao-work'])('leaves an unprotected provider alone: %s', async (provider) => {
    const tools = new FakeTools([{ name: 'a' }, { name: 'b' }])
    const { ctx, listeners } = createHost(tools)
    const guard = installPtcSdkCacheGuard(ctx)
    const scope = createScope(provider)

    await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V1' }],
    }))
    const second = await runAssemble(listeners, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V2' }],
    }))

    expect(sdkTextOf(second)).toBe('SDK-V2')
    guard.dispose()
  })
})

interface Policy {
  provider: string
  model: string
  thresholdRatio?: number
  headroomTokens?: number
  retainTail?: boolean
  retainRatio?: number
  retainTokens?: number
  maxTokens?: number
}

function resolveTargetPolicy(
  config: { modelPolicies: readonly Policy[]; retainTokens?: number; retainRatio?: number },
  target: { provider: string; model: string },
): { override: Policy | undefined; retention: { retainTokens?: number; retainRatio?: number } } {
  const override = config.modelPolicies.find(policy => (
    policy.provider === target.provider && policy.model === target.model
  ))
  const inherited = config.retainTokens === undefined
    ? { retainRatio: config.retainRatio }
    : { retainTokens: config.retainTokens }
  const retention = override?.retainTokens !== undefined
    ? { retainTokens: override.retainTokens }
    : override?.retainRatio !== undefined
      ? { retainRatio: override.retainRatio }
      : inherited
  return { override, retention }
}

class FakeEngine {
  config: {
    thresholdRatio: number
    headroomTokens: number
    retainRatio: number
    retainTokens?: number
    modelPolicies: Policy[]
  }

  summarized: { messages?: readonly { role?: string; content?: readonly { type?: string; text?: string }[] }[] } | undefined

  constructor(modelPolicies: Policy[] = []) {
    this.config = {
      thresholdRatio: 0.8,
      headroomTokens: 65536,
      retainRatio: 0.16,
      modelPolicies,
    }
  }

  async compactIfNeeded(agent: unknown, _trigger?: unknown): Promise<null> {
    void agent
    return null
  }

  async compactNow(agent: unknown): Promise<null> {
    void agent
    return null
  }

  async summarize(input: unknown, _agent?: unknown): Promise<null> {
    this.summarized = input as FakeEngine['summarized']
    return null
  }
}

describe('installCompactionPolicyGuard', () => {
  it('replaces the engine config with a frozen copy carrying the custom find', () => {
    const engine = new FakeEngine()
    const originalConfig = engine.config
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    expect(guard.patchEngine(engine)).toBe(true)
    expect(engine.config).not.toBe(originalConfig)
    expect(Object.isFrozen(engine.config)).toBe(true)
    expect(Object.isFrozen(engine.config.modelPolicies)).toBe(true)
    guard.dispose()
  })

  it('narrows a seeded Kimi model to the Kimi retention budget tiered by context window', () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    const { override, retention } = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro',
    })
    expect(override).toBeDefined()
    expect(retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    expect(override?.thresholdRatio).toBe(KIMI_COMPACTION_POLICY_DEFAULTS.thresholdRatio)
    expect(override?.headroomTokens).toBe(KIMI_COMPACTION_POLICY_DEFAULTS.headroomTokens)
    expect(override?.maxTokens).toBe(KIMI_COMPACTION_POLICY_DEFAULTS.maxTokens)
    expect(override?.retainRatio).toBeUndefined()

    const longTier = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro-highspeed',
    })
    expect(longTier.retention).toEqual({ retainTokens: KIMI_LONG_CONTEXT_RETAIN_TOKENS })
    guard.dispose()
  })

  it('aligns MiniMax with the official post-output-reservation 95% trigger', () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    const { override } = resolveTargetPolicy(engine.config, {
      provider: 'minimax-code',
      model: 'MiniMax-M3',
    })
    expect(override?.thresholdRatio).toBe(0.95)
    expect(override?.headroomTokens).toBe(0)
    guard.dispose()
  })

  it('keeps every compression trigger in the transaction so its model request can prefer the server', async () => {
    const engine = new FakeEngine()
    const pressure = vi.spyOn(engine, 'compactIfNeeded')
    const manual = vi.spyOn(engine, 'compactNow')
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    const agent = { config: { provider: 'codex-chatgpt', model: 'gpt-6.2-astra' } }
    await engine.compactIfNeeded(agent, 'pressure')
    await engine.compactIfNeeded(agent, 'context-overflow')
    await engine.compactNow(agent)
    expect(pressure).toHaveBeenCalledTimes(2)
    expect(manual).toHaveBeenCalledTimes(1)
    guard.dispose()
  })

  it('covers every pre-seeded Kimi model with 256K vs 1M retention tiers', () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    for (const model of KIMI_CODE_MODELS) {
      const { retention } = resolveTargetPolicy(engine.config, {
        provider: KIMI_COMPACTION_PROVIDER,
        model,
      })
      const declaredWindow = kimiCodeModelDef(model)?.contextWindow ?? 0
      const expected = declaredWindow >= KIMI_LONG_CONTEXT_WINDOW_THRESHOLD
        ? KIMI_LONG_CONTEXT_RETAIN_TOKENS
        : KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens
      expect(retention).toEqual({ retainTokens: expected })
    }
    guard.dispose()
  })

  it('tracks live contextWindowFor dynamically for 1M overrides, catalog updates, folding, and explicit caps', () => {
    let overrides: Record<string, number> = {}
    let liveCatalog: Array<{ id: string; contextWindow: number }> = []
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx, {
      contextWindowFor: (model) => resolvedKimiContextWindow(model, overrides, liveCatalog),
    })
    guard.patchEngine(engine)

    expect(resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro',
    }).retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    expect(resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro-highspeed',
    }).retention).toEqual({ retainTokens: KIMI_LONG_CONTEXT_RETAIN_TOKENS })

    liveCatalog = [{ id: 'k3.1-pro', contextWindow: 1_048_576 }]
    expect(resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro',
    }).retention).toEqual({ retainTokens: KIMI_LONG_CONTEXT_RETAIN_TOKENS })

    overrides = { 'k3.1-pro': 262_144, 'k3': 1_048_576 }
    expect(resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro',
    }).retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    expect(resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3',
    }).retention).toEqual({ retainTokens: KIMI_LONG_CONTEXT_RETAIN_TOKENS })

    vi.stubEnv('DSH_KIMI_CODE_BYTES_PER_TOKEN', '8')
    expect(resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro-highspeed',
    }).retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    vi.unstubAllEnvs()

    // 未知动态模型回退保守 8192
    expect(resolvedKimiContextWindow('kimi-unknown-preview', {}, [])).toBeUndefined()
    guard.dispose()

    const pinnedEngine = new FakeEngine()
    const pinnedGuard = installCompactionPolicyGuard(createHost(undefined).ctx, { retainTokens: 6144 })
    pinnedGuard.patchEngine(pinnedEngine)
    expect(resolveTargetPolicy(pinnedEngine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro-highspeed',
    }).retention).toEqual({ retainTokens: 6144 })
    pinnedGuard.dispose()

    const faultEngine = new FakeEngine()
    const faultGuard = installCompactionPolicyGuard(createHost(undefined).ctx, {
      contextWindowFor: () => {
        throw new Error('boom')
      },
    })
    faultGuard.patchEngine(faultEngine)
    expect(resolveTargetPolicy(faultEngine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro-highspeed',
    }).retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    faultGuard.dispose()
  })

  it('lets an explicit user policy win over the Kimi default', () => {
    const engine = new FakeEngine([
      { provider: KIMI_COMPACTION_PROVIDER, model: 'kimi-for-coding', retainTokens: 999 },
    ])
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    const { override, retention } = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-for-coding',
    })
    expect(override?.retainTokens).toBe(999)
    expect(retention).toEqual({ retainTokens: 999 })
    guard.dispose()
  })

  it('registers a dynamically observed Kimi model', async () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    const scope = createScope(KIMI_COMPACTION_PROVIDER, 'kimi-k2-preview')
    await engine.compactIfNeeded(scope)
    const { override, retention } = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-k2-preview',
    })
    expect(override).toBeDefined()
    expect(retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    guard.dispose()
  })

  it('does not touch a non-Kimi provider', () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    const { override, retention } = resolveTargetPolicy(engine.config, {
      provider: 'codex-chatgpt',
      model: 'gpt-5',
    })
    expect(override).toBeUndefined()
    expect(retention).toEqual({ retainRatio: 0.16 })
    guard.dispose()
  })

  it('replaces the shipped compaction instruction at the summarizer seam', async () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    await engine.summarize({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'earlier context' }] },
        { role: 'user', content: [{ type: 'text', text: `${SHIPPED_INSTRUCTION_OPENING} Do the thing.` }] },
      ],
    }, createScope(KIMI_COMPACTION_PROVIDER))
    const messages = engine.summarized?.messages ?? []
    const last = messages[messages.length - 1]
    expect(last?.content?.[0]?.text).toBe(COMPACTION_INSTRUCTION)
    expect(messages[0]?.content?.[0]?.text).toBe('earlier context')
    guard.dispose()
  })

  it('observes a dynamic Kimi model from summarize input message source after requestHeader switched away', async () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    const scope = createScope('codex-chatgpt', 'gpt-5')
    await engine.summarize({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'earlier answer' }],
          source: { provider: KIMI_COMPACTION_PROVIDER, model: 'kimi-k3-dynamic' },
        },
        {
          role: 'user',
          content: [{ type: 'text', text: `${SHIPPED_INSTRUCTION_OPENING} Do the thing.` }],
        },
      ],
    }, scope)
    const { override, retention } = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-k3-dynamic',
    })
    expect(override).toBeDefined()
    expect(retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    guard.dispose()
  })

  it('observes a dynamic Kimi model from agent.model.current() when session and options are absent', async () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    await engine.compactIfNeeded({
      model: {
        current: () => ({ provider: KIMI_COMPACTION_PROVIDER, model: 'kimi-k3-current' }),
      },
    })
    const { override, retention } = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-k3-current',
    })
    expect(override).toBeDefined()
    expect(retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    guard.dispose()
  })

  it('is idempotent per engine', () => {
    const engine = new FakeEngine()
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    expect(guard.patchEngine(engine)).toBe(true)
    const patchedConfig = engine.config
    expect(guard.patchEngine(engine)).toBe(false)
    expect(engine.config).toBe(patchedConfig)
    guard.dispose()
  })

  it('restores the engine config and methods on dispose', () => {
    const engine = new FakeEngine()
    const originalConfig = engine.config
    const originalSummarize = engine.summarize
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)
    guard.dispose()
    expect(engine.config).toBe(originalConfig)
    expect(engine.summarize).toBe(originalSummarize)
  })

  it('finds the engine through the reflect store', () => {
    const engine = new FakeEngine()
    const { ctx } = createHost(undefined)
    const store: Record<symbol, unknown> = {}
    store[Symbol('compaction')] = { name: COMPACTION_SERVICE_NAME, value: engine }
    ctx['reflect'] = { store }
    const guard = installCompactionPolicyGuard(ctx)
    expect(engine.config).not.toBeUndefined()
    const { retention } = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3',
    })
    expect(retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    guard.dispose()
  })

  it('subscribes to the agent events and rescans the reflect store', () => {
    const engine = new FakeEngine()
    const { ctx, listeners } = createHost(undefined)
    const store: Record<symbol, unknown> = {}
    ctx['reflect'] = { store }
    const guard = installCompactionPolicyGuard(ctx)
    expect(listeners.has('agent/pre-step')).toBe(true)
    expect(listeners.has('agent/request')).toBe(true)
    expect(listeners.has('agent/request-error')).toBe(true)
    expect(listeners.has('agent/request-finish')).toBe(true)
    store[Symbol('compaction')] = { name: COMPACTION_SERVICE_NAME, value: engine }
    listeners.get('agent/pre-step')!({ agent: createScope(KIMI_COMPACTION_PROVIDER) })
    const { retention } = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3',
    })
    expect(retention).toEqual({ retainTokens: KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens })
    guard.dispose()
  })

  it.each([false, true])('adds retainTail:true to Kimi candidates only when engine config declares boolean retainTail (%s)', async (configValue) => {
    const engine = new FakeEngine()
    const withTail = Object.assign(engine.config, { retainTail: configValue })
    engine.config = withTail as typeof engine.config
    const guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    guard.patchEngine(engine)

    const kimi = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-for-coding',
    }).override
    expect(kimi?.retainTail).toBe(true)
    const kimiWindow = kimiCodeModelDef('kimi-for-coding')?.contextWindow ?? 0
    expect(kimi?.retainTokens).toBe(kimiWindow >= KIMI_LONG_CONTEXT_WINDOW_THRESHOLD
      ? KIMI_LONG_CONTEXT_RETAIN_TOKENS
      : KIMI_COMPACTION_POLICY_DEFAULTS.retainTokens)

    const longTier = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'k3.1-pro-highspeed',
    }).override
    expect(longTier?.retainTail).toBe(true)
    expect(longTier?.retainTokens).toBe(KIMI_LONG_CONTEXT_RETAIN_TOKENS)

    const minimax = resolveTargetPolicy(engine.config, {
      provider: 'minimax-code',
      model: 'MiniMax-M3',
    }).override
    expect(minimax?.retainTail).toBeUndefined()

    await engine.compactIfNeeded(createScope(KIMI_COMPACTION_PROVIDER, 'kimi-k2-retain-tail'))
    const observed = resolveTargetPolicy(engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-k2-retain-tail',
    }).override
    expect(observed?.retainTail).toBe(true)

    guard.dispose()
    expect((engine.config as { retainTail?: boolean }).retainTail).toBe(configValue)
  })

  it('omits retainTail on old engine configs and lets explicit user policies win', () => {
    const oldEngine = new FakeEngine()
    const oldGuard = installCompactionPolicyGuard(createHost(undefined).ctx)
    oldGuard.patchEngine(oldEngine)
    const oldOverride = resolveTargetPolicy(oldEngine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-for-coding',
    }).override
    expect(oldOverride).toBeDefined()
    expect('retainTail' in oldOverride!).toBe(false)
    oldGuard.dispose()

    const userPolicy: Policy = {
      provider: KIMI_COMPACTION_PROVIDER, model: 'kimi-for-coding', retainTokens: 999, retainTail: false,
    }
    const explicitEngine = new FakeEngine([userPolicy])
    explicitEngine.config = Object.assign(explicitEngine.config, { retainTail: false }) as typeof explicitEngine.config
    const explicitGuard = installCompactionPolicyGuard(createHost(undefined).ctx)
    explicitGuard.patchEngine(explicitEngine)
    const { override } = resolveTargetPolicy(explicitEngine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-for-coding',
    })
    expect(override).toBe(userPolicy)
    expect(override?.retainTail).toBe(false)
    explicitGuard.dispose()
  })

  it('adds safe headroomTokens for MiniMax and clamps Kimi minSummaryTokens only on minSummaryTokens engines', () => {
    const legacyEngine = new FakeEngine()
    const legacyGuard = installCompactionPolicyGuard(createHost(undefined).ctx)
    legacyGuard.patchEngine(legacyEngine)
    const legacyMiniMax = resolveTargetPolicy(legacyEngine.config, {
      provider: 'minimax-code',
      model: 'MiniMax-M2.7',
    }).override
    expect(legacyMiniMax?.headroomTokens).toBe(MINIMAX_COMPACTION_POLICY_DEFAULTS.headroomTokens)
    expect(legacyMiniMax?.thresholdRatio).toBe(MINIMAX_COMPACTION_POLICY_DEFAULTS.thresholdRatio)
    legacyGuard.dispose()

    const defaultV2Engine = new FakeEngine()
    defaultV2Engine.config = Object.assign(defaultV2Engine.config, {
      retainTail: false,
      minSummaryTokens: 16_384,
    }) as typeof defaultV2Engine.config
    const defaultV2Guard = installCompactionPolicyGuard(createHost(undefined).ctx)
    defaultV2Guard.patchEngine(defaultV2Engine)
    const v2MiniMax = resolveTargetPolicy(defaultV2Engine.config, {
      provider: 'minimax-code',
      model: 'MiniMax-M2.7',
    }).override
    expect(v2MiniMax?.thresholdRatio).toBe(MINIMAX_COMPACTION_POLICY_DEFAULTS.thresholdRatio)
    expect(v2MiniMax?.headroomTokens).toBe(MINIMAX_COMPACTION_V2_HEADROOM_TOKENS)
    const v2Kimi = resolveTargetPolicy(defaultV2Engine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-for-coding',
    }).override as Record<string, unknown> | undefined
    expect(v2Kimi?.['retainTail']).toBe(true)
    expect('minSummaryTokens' in (v2Kimi ?? {})).toBe(false)
    defaultV2Guard.dispose()

    const highMinEngine = new FakeEngine()
    highMinEngine.config = Object.assign(highMinEngine.config, {
      retainTail: false,
      minSummaryTokens: 28_000,
    }) as typeof highMinEngine.config
    const highMinGuard = installCompactionPolicyGuard(createHost(undefined).ctx)
    highMinGuard.patchEngine(highMinEngine)
    const highMiniMax = resolveTargetPolicy(highMinEngine.config, {
      provider: 'minimax-code',
      model: 'MiniMax-M2.7',
    }).override
    expect(highMiniMax?.headroomTokens).toBe(Math.ceil((28_000 * 4) / 3))
    const highKimi = resolveTargetPolicy(highMinEngine.config, {
      provider: KIMI_COMPACTION_PROVIDER,
      model: 'kimi-for-coding',
    }).override as Record<string, unknown> | undefined
    expect(highKimi?.['minSummaryTokens']).toBe(16_384)
    highMinGuard.dispose()

    const explicitMiniMax: Policy = {
      provider: 'minimax-code',
      model: 'MiniMax-M2.7',
      thresholdRatio: 0.9,
      headroomTokens: 1_000,
    }
    const explicitEngine = new FakeEngine([explicitMiniMax])
    explicitEngine.config = Object.assign(explicitEngine.config, {
      retainTail: false,
      minSummaryTokens: 16_384,
    }) as typeof explicitEngine.config
    const explicitGuard = installCompactionPolicyGuard(createHost(undefined).ctx)
    explicitGuard.patchEngine(explicitEngine)
    const resolvedExplicit = resolveTargetPolicy(explicitEngine.config, {
      provider: 'minimax-code',
      model: 'MiniMax-M2.7',
    }).override
    expect(resolvedExplicit).toBe(explicitMiniMax)
    explicitGuard.dispose()
  })

  describe('region entry selection across engine generations', () => {
    function regionFixture(compactionId: string) {
      const session = {
        id: 'region-session',
        surface: { nodes: [1, 2, 3, 4, 5], replaceGeneration: 0 },
        requestHeader: () => ({ config: { provider: KIMI_COMPACTION_PROVIDER, model: 'k3' } }),
        eventAt: (seq: number) => ({
          seq,
          type: 'user/message',
          data: seq === 2 ? { source: { kind: 'compact-checkpoint', compactionId } } : {},
        }),
        deriveEventMessage: (event: { seq: number }) => ({ role: 'user', content: [{ type: 'text', text: `m${event.seq}` }] }),
      }
      const meter = {
        measure: () => ({
          totalTokens: 50_000,
          nodes: session.surface.nodes.map(seq => ({ seq, tokens: 10_000 })),
        }),
        estimateMessage: () => 500,
      }
      return { session, agent: { session }, meter }
    }

    class OldRegionEngine {
      config: Record<string, unknown> = {
        thresholdRatio: 0.8, headroomTokens: 65_536, retainRatio: 0.16, modelPolicies: [],
      }
      ctx: { get(name: string): unknown }
      constructor(meter: unknown) {
        this.ctx = { get: (name) => (name === 'tokenMeter' ? meter : undefined) }
      }
      async compactRegion(_start: number, _end: number, _agent: unknown): Promise<unknown> {
        return { compactionId: 'old-region', summarySeq: 1 }
      }
    }

    class NewRegionEngine {
      config: Record<string, unknown> = {
        thresholdRatio: 0.8, headroomTokens: 32_768, retainTail: false, retainRatio: 0.16, modelPolicies: [],
      }
      ctx: { get(name: string): unknown }
      constructor(meter: unknown) {
        this.ctx = { get: (name) => (name === 'tokenMeter' ? meter : undefined) }
      }
      async compactRange(_start: number, _end: number, _agent: unknown, _options?: unknown): Promise<unknown> {
        return { compactionId: 'new-region', summarySeq: 1 }
      }
      async compactRegion(start: number, end: number, agent: unknown, _signal?: unknown): Promise<unknown> {
        return this.compactRange(start, end, agent, { owner: 'current-turn' })
      }
    }

    it('wraps only compactRegion on an old engine and counts once', async () => {
      const { agent, meter } = regionFixture('old-region')
      const original = OldRegionEngine.prototype.compactRegion
      const record = vi.fn()
      const rolling = new RollingCompaction(() => undefined, record)
      const regionSpy = vi.spyOn(rolling, 'region')
      const recordCommittedSpy = vi.spyOn(
        rolling as unknown as { recordCommitted: (...args: unknown[]) => void },
        'recordCommitted',
      )
      const guard = installCompactionPolicyGuard({}, { rolling })
      try {
        const engine = new OldRegionEngine(meter)
        guard.patchEngine(engine)
        expect(OldRegionEngine.prototype.compactRegion).not.toBe(original)
        await engine.compactRegion(1, 4, agent)
        expect(regionSpy).toHaveBeenCalledTimes(1)
        expect(recordCommittedSpy).toHaveBeenCalledTimes(1)
        expect(record).toHaveBeenCalledTimes(1)
      } finally {
        guard.dispose()
      }
      expect(OldRegionEngine.prototype.compactRegion).toBe(original)
    })

    it('wraps only compactRange on an engine that also has compactRegion and never double counts', async () => {
      const { agent, meter } = regionFixture('new-region')
      const originalRange = NewRegionEngine.prototype.compactRange
      const originalRegion = NewRegionEngine.prototype.compactRegion
      const record = vi.fn()
      const rolling = new RollingCompaction(() => undefined, record)
      const regionSpy = vi.spyOn(rolling, 'region')
      const recordCommittedSpy = vi.spyOn(
        rolling as unknown as { recordCommitted: (...args: unknown[]) => void },
        'recordCommitted',
      )
      const guard = installCompactionPolicyGuard({}, { rolling })
      try {
        const engine = new NewRegionEngine(meter)
        guard.patchEngine(engine)
        expect(NewRegionEngine.prototype.compactRange).not.toBe(originalRange)
        expect(NewRegionEngine.prototype.compactRegion).toBe(originalRegion)

        await engine.compactRegion(1, 4, agent)
        expect(regionSpy).toHaveBeenCalledTimes(1)
        expect(recordCommittedSpy).toHaveBeenCalledTimes(1)
        expect(record).toHaveBeenCalledTimes(1)

        await engine.compactRange(1, 4, agent, {})
        expect(regionSpy).toHaveBeenCalledTimes(2)
        expect(recordCommittedSpy).toHaveBeenCalledTimes(2)
        expect(record).toHaveBeenCalledTimes(2)
      } finally {
        guard.dispose()
      }
      expect(NewRegionEngine.prototype.compactRange).toBe(originalRange)
      expect(NewRegionEngine.prototype.compactRegion).toBe(originalRegion)
    })

    it('leaves both region methods untouched without rolling', () => {
      const originalRange = NewRegionEngine.prototype.compactRange
      const originalRegion = NewRegionEngine.prototype.compactRegion
      const guard = installCompactionPolicyGuard({})
      try {
        const engine = new NewRegionEngine(regionFixture('no-rolling').meter)
        guard.patchEngine(engine)
        expect(NewRegionEngine.prototype.compactRange).toBe(originalRange)
        expect(NewRegionEngine.prototype.compactRegion).toBe(originalRegion)
      } finally {
        guard.dispose()
      }
    })
  })
})

/**
 * On a real Cordis service, methods bind to the reading scope; wrapping a
 * bound method would register both child scopes at the root and collide. The
 * guard must call the prototype method with the caller receiver.
 */
const SCOPE_KEY = Symbol('dsh-chatgpt-subscription.test.scope')

interface ScopeRegistration {
  name: string
  ctx: unknown
  scope: unknown
}

interface ScopeDefinitionCall {
  ctx: unknown
  scope: unknown
}

class ScopedCordisToolsService extends Service {
  readonly registrations: ScopeRegistration[] = []
  readonly definitionCalls: ScopeDefinitionCall[] = []
  readonly globalNames = new Set<string>()
  readonly scopedNames = new Map<unknown, Set<string>>()

  constructor(ctx: Context, name: string) {
    super(ctx, name)
  }

  register(definition: { name: string }): () => void {
    const scope = (this.ctx as unknown as Record<symbol, unknown>)[SCOPE_KEY]
    this.registrations.push({ name: definition.name, ctx: this.ctx, scope })
    const names = scope === undefined ? this.globalNames : this.scopedNamesOf(scope)
    if (names.has(definition.name)) {
      throw new Error(scope === undefined
        ? `tool "${definition.name}" is already registered (for a per-agent variant, register through that agent's agent.ctx instead)`
        : `tool "${definition.name}" is already registered in this scope`)
    }
    names.add(definition.name)
    return () => { names.delete(definition.name) }
  }

  definitions(_scope?: unknown, toolSet?: unknown): readonly { name: string }[] {
    this.definitionCalls.push({
      ctx: this.ctx,
      scope: (this.ctx as unknown as Record<symbol, unknown>)[SCOPE_KEY],
    })
    const all = [{ name: 'list_subagent_models' }, { name: 'other_tool' }]
    if (toolSet === undefined) return all
    const admitted = (toolSet as { admitted?: readonly string[] }).admitted ?? []
    return all.filter(entry => admitted.includes(entry.name))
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

function cordisToolsOf(ctx: Context): {
  register(definition: { name: string }): unknown
  definitions(scope?: unknown, toolSet?: unknown): readonly { name: string }[]
} {
  return (ctx as unknown as { get(name: string): unknown }).get('tools') as never
}

describe('the cache guards on a real Cordis service', () => {
  it('keeps the calling scope, so two child scopes can register the same tool', () => {
    const root = new Context()
    const tools = new ScopedCordisToolsService(root, 'tools')
    const childA = root.extend({ [SCOPE_KEY]: 'A' })
    const childB = root.extend({ [SCOPE_KEY]: 'B' })

    const planGuard = installPlanModeCacheGuard(root)
    const sdkGuard = installPtcSdkCacheGuard(root)
    try {
      cordisToolsOf(childA).register({ name: 'list_subagent_models' })
      cordisToolsOf(childB).register({ name: 'list_subagent_models' })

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

  it('keeps the scope on tools.definitions and still ignores the step tool set', () => {
    const root = new Context()
    const tools = new ScopedCordisToolsService(root, 'tools')
    const childA = root.extend({ [SCOPE_KEY]: 'A' })

    const planGuard = installPlanModeCacheGuard(root)
    const sdkGuard = installPtcSdkCacheGuard(root)
    try {
      const scope = createScope(KIMI_CODE_PROVIDER)
      const definitions = cordisToolsOf(childA).definitions(scope, { admitted: ['other_tool'] })

      expect(definitions.map(entry => entry.name)).toEqual(['list_subagent_models', 'other_tool'])
      expect(tools.definitionCalls).toHaveLength(1)
      expect(tools.definitionCalls[0].scope).toBe('A')
      expect(Object.getPrototypeOf(tools.definitionCalls[0].ctx)).toBe(childA)
    } finally {
      planGuard.dispose()
      sdkGuard.dispose()
    }
  })
})

async function emitWaterfall(
  listeners: Map<string, HostListener>,
  event: string,
  payload: unknown,
  next: () => Promise<unknown>,
): Promise<unknown> {
  const listener = listeners.get(event)
  if (listener === undefined) throw new Error(`no listener registered for ${event}`)
  return await listener(payload, next)
}

describe('瀑布事件的 next() 转交', () => {
  const ENTER = { kind: 'enter', messages: [] }

  it.each(['agent/pre-step', 'agent/request', 'agent/request-error', 'agent/request-finish'])(
    '压缩策略守卫在 %s 上调用 next() 并原样返回它的结果',
    async (event) => {
      const { ctx, listeners } = createHost(undefined)
      const guard = installCompactionPolicyGuard(ctx)
      let calls = 0
      const result = await emitWaterfall(
        listeners,
        event,
        { agent: { ctx: { reflect: { store: {} } } } },
        async () => {
          calls += 1
          return ENTER
        },
      )
      expect(calls).toBe(1)
      expect(result).toBe(ENTER)
      // `agent-loop` 读的就是 `decision.kind`：拿到 undefined 就是现场那个崩溃。
      expect((result as { kind?: unknown }).kind).toBe('enter')
      guard.dispose()
    },
  )

  it('压缩策略守卫在 agent.ctx 缺席时也照样转交', async () => {
    const { ctx, listeners } = createHost(undefined)
    const guard = installCompactionPolicyGuard(ctx)
    let calls = 0
    const result = await emitWaterfall(listeners, 'agent/pre-step', { agent: {} }, async () => {
      calls += 1
      return ENTER
    })
    expect(calls).toBe(1)
    expect(result).toBe(ENTER)
    guard.dispose()
  })

  it('压缩策略守卫在扫描抛错时也照样转交', async () => {
    const { ctx, listeners } = createHost(undefined)
    const guard = installCompactionPolicyGuard(ctx)
    Object.defineProperty(ctx, 'reflect', {
      configurable: true,
      get() {
        throw new Error('reflect exploded')
      },
    })
    let calls = 0
    const result = await emitWaterfall(
      listeners,
      'agent/pre-step',
      { agent: { ctx: { reflect: { store: {} } } } },
      async () => {
        calls += 1
        return ENTER
      },
    )
    expect(calls).toBe(1)
    expect(result).toBe(ENTER)
    guard.dispose()
  })

  it('计划模式缓存守卫在 agent/pre-step 上也转交 next() 的结果', async () => {
    const { ctx, listeners } = createHost(undefined)
    const guard = installPlanModeCacheGuard(ctx)
    let calls = 0
    const result = await emitWaterfall(listeners, 'agent/pre-step', { agent: {} }, async () => {
      calls += 1
      return ENTER
    })
    expect(calls).toBe(1)
    expect(result).toBe(ENTER)
    guard.dispose()
  })
})

describe('Kimi Code 侧信道标题请求的缓存隔离', () => {
  beforeEach(() => {
    resetCacheStats()
  })

  function titleRequest(sessionId: string): GenerateOptions {
    return {
      model: 'k3',
      sessionId: sessionId as never,
      system: 'Create a concise title for an AI coding-assistant session',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'Generate the session title from this JSON array of human messages: []' }],
        source: { kind: 'dsh-session-title-llm' },
      }],
    } as unknown as GenerateOptions
  }

  it('不会把用量记在被起标题的会话头上', () => {
    const conversation = createStreamState('openai', 'sess-main')
    conversation.sawUsage = true
    conversation.inputTokens = 120
    closeStream(conversation, 'account-1')
    expect(getCacheStats('sess-main').requests).toBe(1)

    const title = createStreamState('openai', 'sess-main', true)
    title.sawUsage = true
    title.inputTokens = 40
    closeStream(title, 'account-1')
    expect(getCacheStats('sess-main').requests).toBe(1)
  })

  it('不改写漂移基线：带前缀的旁路请求（Timeline 报告 / 压缩摘要）既不记因也不换快照', () => {
    const conversation = {
      model: 'k3',
      sessionId: 'sess-drift' as never,
      system: 'the conversation system prompt',
      messages: [],
    } as unknown as GenerateOptions
    buildRequest(conversation, 'openai')
    expect(getLastDriftCause('sess-drift')).toBe('first-request')

    const report = {
      model: 'k3',
      sessionId: 'sess-drift' as never,
      purpose: 'timeline-report',
      system: 'the conversation system prompt',
      messages: [],
    } as unknown as GenerateOptions
    buildRequest(report, 'openai')
    expect(getLastDriftCause('sess-drift')).toBe('first-request')

    // 报告之后的主请求仍是 stable，而不是被报告的「tools」快照带偏。
    buildRequest(conversation, 'openai')
    expect(getLastDriftCause('sess-drift')).toBe('stable')
  })

  it('不会改写被起标题会话的前缀漂移归因', () => {
    const conversation = {
      model: 'k3',
      sessionId: 'sess-main' as never,
      system: 'the conversation system prompt',
      messages: [],
    } as unknown as GenerateOptions
    buildRequest(conversation, 'openai')
    expect(getLastDriftCause('sess-main')).toBe('first-request')
    buildRequest(titleRequest('sess-main'), 'openai')
    expect(getLastDriftCause('sess-main')).toBe('first-request')
  })
})
