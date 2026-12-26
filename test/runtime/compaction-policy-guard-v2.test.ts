import { describe, expect, it, vi } from 'vitest'
import {
  CLAUDE_API_COMPACTION_PROVIDER,
  KIMI_COMPACTION_POLICY_DEFAULTS,
  KIMI_COMPACTION_PROVIDER,
  installCompactionPolicyGuard,
} from '../../src/host/runtime/guards/compaction-policy-guard.ts'

interface TestPolicy {
  provider: string
  model: string
  thresholdRatio?: number
  headroomTokens?: number
  retainTail?: boolean
  retainTokens?: number
  maxTokens?: number
  minSummaryTokens?: number
  maxSummaryOmissions?: number
  maxPressureFailures?: number
  compactionRetries?: number
  maxOverflowRetries?: number
  summarizationProvider?: string
  summarizationModel?: string
}

function mirrorFittedOutputCap(maxTokens: number, contextWindow: number, inputTokens: number): number {
  const room = contextWindow - inputTokens
  return Math.min(maxTokens, Math.floor(room - Math.min(32_768, room / 4)))
}

function assertSpecCompliant(
  config: Record<string, unknown>,
  override: TestPolicy | undefined,
  contextWindow: number,
  reservedCompletionTokens = 0,
): { thresholdTokens: number; summaryTokens: number; retainTokens: number } {
  const thresholdRatio = override?.thresholdRatio ?? (config['thresholdRatio'] as number)
  const headroomTokens = override?.headroomTokens ?? (config['headroomTokens'] as number)
  const maxTokens = override?.maxTokens ?? (config['maxTokens'] as number)
  const minSummaryTokens = override?.minSummaryTokens ?? (config['minSummaryTokens'] as number)
  const retainTail = override?.retainTail ?? (config['retainTail'] === true)
  const pressureBudget = contextWindow - headroomTokens
  expect(pressureBudget).toBeGreaterThan(0)
  const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
  expect(thresholdTokens).toBeGreaterThan(0)
  expect(maxTokens).toBeGreaterThan(0)
  expect(minSummaryTokens).toBeGreaterThan(0)
  expect(minSummaryTokens).toBeLessThanOrEqual(maxTokens)
  const summaryTokens = mirrorFittedOutputCap(maxTokens, contextWindow, thresholdTokens)
  if (!override?.summarizationProvider) {
    expect(summaryTokens).toBeGreaterThanOrEqual(minSummaryTokens)
  }
  let retainTokens = 0
  if (retainTail) {
    retainTokens = override?.retainTokens !== undefined
      ? override.retainTokens
      : Math.floor(Math.max(0, contextWindow - reservedCompletionTokens) * (config['retainRatio'] as number))
    expect(retainTokens).toBeGreaterThanOrEqual(0)
    expect(retainTokens).toBeLessThan(thresholdTokens)
  }
  return { thresholdTokens, summaryTokens, retainTokens }
}

function createFakeHost() {
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const ctx = {
    on(event: string, listener: (...args: unknown[]) => unknown) {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
  }
  return { ctx, listeners }
}

function createEngine(options: {
  config?: Record<string, unknown>
  modelPolicies?: TestPolicy[]
  resolveModelInfo?: (provider: string, model: string) => unknown
  onSummarize?: (engine: FakeEngineV2, input: unknown, agent: unknown, signal?: AbortSignal) => unknown
  onCompactIfNeeded?: (agent: unknown, trigger: string, signal?: AbortSignal) => unknown
} = {}) {
  const llm = {
    resolveModelInfo: options.resolveModelInfo ?? (async () => ({ context: { contextWindow: 200_000 } })),
  }
  return new FakeEngineV2(llm, options)
}

class FakeEngineV2 {
  config: Record<string, unknown>
  ctx: { get(name: string): unknown }
  summarizedPolicies: Array<TestPolicy | undefined> = []
  calls: string[] = []

  constructor(
    readonly llm: { resolveModelInfo: (provider: string, model: string) => unknown },
    private readonly hooks: {
      config?: Record<string, unknown>
      modelPolicies?: TestPolicy[]
      onSummarize?: (engine: FakeEngineV2, input: unknown, agent: unknown, signal?: AbortSignal) => unknown
      onCompactIfNeeded?: (agent: unknown, trigger: string, signal?: AbortSignal) => unknown
    },
  ) {
    this.config = {
      thresholdRatio: 0.9,
      headroomTokens: 32_768,
      retainTail: false,
      retainRatio: 0.16,
      maxTokens: 65_536,
      minSummaryTokens: 16_384,
      modelPolicies: hooks.modelPolicies ?? [],
      ...(hooks.config ?? {}),
    }
    this.ctx = {
      get: (name: string) => name === 'llm' ? this.llm : undefined,
    }
  }

  findPolicy(provider: string, model: string): TestPolicy | undefined {
    const policies = this.config['modelPolicies'] as TestPolicy[]
    return policies.find(row => row.provider === provider && row.model === model)
  }

  async compactIfNeeded(agent: unknown, trigger = 'pressure', signal?: AbortSignal): Promise<unknown> {
    this.calls.push(`compactIfNeeded:${trigger}`)
    if (this.hooks.onCompactIfNeeded) return this.hooks.onCompactIfNeeded(agent, trigger, signal)
    return { compacted: true }
  }

  async compactPressure(): Promise<unknown> {
    return null
  }

  async compactNow(): Promise<unknown> {
    return null
  }

  async compact(): Promise<unknown> {
    return null
  }

  async summarize(input: unknown, agent: unknown, signal?: AbortSignal): Promise<unknown> {
    this.calls.push('summarize')
    if (this.hooks.onSummarize) return this.hooks.onSummarize(this, input, agent, signal)
    return { summary: 'ok' }
  }
}

describe('compaction-policy-guard v2 upgrades', () => {
  it('replaces obsolete compactionRetries on v2 engines while preserving KIMI_COMPACTION_POLICY_DEFAULTS and explicit precedence', () => {
    const explicit: TestPolicy = { provider: KIMI_COMPACTION_PROVIDER, model: 'kimi-for-coding', retainTokens: 1234 }
    const v2Engine = createEngine({ modelPolicies: [explicit] })
    const v2Guard = installCompactionPolicyGuard(createFakeHost().ctx)
    v2Guard.patchEngine(v2Engine)

    const k3 = v2Engine.findPolicy(KIMI_COMPACTION_PROVIDER, 'k3')
    expect(k3).toBeDefined()
    expect('compactionRetries' in k3!).toBe(false)
    expect(k3?.maxPressureFailures).toBe(3)
    expect(k3?.maxSummaryOmissions).toBe(3)
    expect(k3?.maxOverflowRetries).toBe(1)
    expect(KIMI_COMPACTION_POLICY_DEFAULTS.compactionRetries).toBe(1)

    // Explicit user policy wins and synthetic defaults never enter modelPolicies array.
    expect(v2Engine.findPolicy(KIMI_COMPACTION_PROVIDER, 'kimi-for-coding')).toBe(explicit)
    const policies = v2Engine.config['modelPolicies'] as TestPolicy[]
    expect(policies.some(row => row.model === 'k3')).toBe(false)
    v2Guard.dispose()

    // Legacy engine (no minSummaryTokens) keeps compactionRetries.
    const legacyEngine = createEngine({ config: { minSummaryTokens: undefined, retainTail: undefined } })
    const legacyGuard = installCompactionPolicyGuard(createFakeHost().ctx)
    legacyGuard.patchEngine(legacyEngine)
    expect(legacyEngine.findPolicy(KIMI_COMPACTION_PROVIDER, 'k3')?.compactionRetries).toBe(1)
    legacyGuard.dispose()
  })

  it('synthesizes retainTail: true for claude-api only when enabled on v2 engines', async () => {
    let enabled = false
    const engine = createEngine({
      resolveModelInfo: async () => ({ context: { contextWindow: 200_000 } }),
    })
    const guard = installCompactionPolicyGuard(createFakeHost().ctx, {
      isClaudeApiServerCompactionEnabled: () => enabled,
    })
    guard.patchEngine(engine)
    await engine.llm.resolveModelInfo(CLAUDE_API_COMPACTION_PROVIDER, 'claude-opus-5-5')

    expect(engine.findPolicy(CLAUDE_API_COMPACTION_PROVIDER, 'claude-opus-5-5')).toBeUndefined()
    enabled = true
    const policy = engine.findPolicy(CLAUDE_API_COMPACTION_PROVIDER, 'claude-opus-5-5')
    expect(policy).toEqual({
      provider: CLAUDE_API_COMPACTION_PROVIDER,
      model: 'claude-opus-5-5',
      retainTail: true,
    })
    const policies = engine.config['modelPolicies'] as TestPolicy[]
    expect(policies.some(row => row.provider === CLAUDE_API_COMPACTION_PROVIDER)).toBe(false)
    guard.dispose()

    // Legacy engine without boolean retainTail does not synthesize retainTail.
    const legacy = createEngine({ config: { retainTail: undefined, minSummaryTokens: undefined } })
    const legacyGuard = installCompactionPolicyGuard(createFakeHost().ctx, {
      isClaudeApiServerCompactionEnabled: () => true,
    })
    legacyGuard.patchEngine(legacy)
    await legacy.llm.resolveModelInfo(CLAUDE_API_COMPACTION_PROVIDER, 'claude-opus-5-5')
    expect(legacy.findPolicy(CLAUDE_API_COMPACTION_PROVIDER, 'claude-opus-5-5')).toBeUndefined()
    legacyGuard.dispose()
  })

  it('raises thresholdRatio to 0.95 with compliant headroom for remote compaction routes', async () => {
    const engine = createEngine({
      resolveModelInfo: async (_p, model) => ({
        context: { contextWindow: model === 'gpt-6-1m' ? 1_000_000 : 272_000 },
      }),
    })
    const guard = installCompactionPolicyGuard(createFakeHost().ctx, {
      isRemoteCompactionRoute: (provider) => provider === 'codex-chatgpt' || provider === 'relayone' || provider === 'sub2api',
    })
    guard.patchEngine(engine)
    await engine.llm.resolveModelInfo('codex-chatgpt', 'gpt-6-272k')
    await engine.llm.resolveModelInfo('relayone', 'gpt-6-1m')
    await engine.llm.resolveModelInfo('sub2api', 'gpt-6-272k')
    await engine.llm.resolveModelInfo('openai', 'gpt-5')

    const codex = engine.findPolicy('codex-chatgpt', 'gpt-6-272k')
    expect(codex?.thresholdRatio).toBe(0.95)
    const codexSpec = assertSpecCompliant(engine.config, codex, 272_000)
    expect(codexSpec.thresholdTokens).toBeGreaterThan(272_000 * 0.9)

    const relay = engine.findPolicy('relayone', 'gpt-6-1m')
    expect(relay?.thresholdRatio).toBe(0.95)
    const relaySpec = assertSpecCompliant(engine.config, relay, 1_000_000)
    expect(relaySpec.thresholdTokens).toBe(950_000)

    const sub = engine.findPolicy('sub2api', 'gpt-6-272k')
    expect(sub?.thresholdRatio).toBe(0.95)
    assertSpecCompliant(engine.config, sub, 272_000)

    expect(engine.findPolicy('openai', 'gpt-5')).toBeUndefined()
    guard.dispose()
  })

  it('passes cold summarization target only when target window is observed and falls back once on non-abort failure', async () => {
    let attempt = 0
    const engine = createEngine({
      resolveModelInfo: async (_p, model) => ({
        context: { contextWindow: model === 'cheap-small' ? 128_000 : 200_000 },
      }),
      onSummarize: async (eng) => {
        attempt += 1
        const policy = eng.findPolicy('qoder', 'qoder-main')
        eng.summarizedPolicies.push(policy)
        if (attempt === 1) throw new Error('target transient failure')
        return { summary: 'recovered on origin' }
      },
    })
    const resolveCold = vi.fn(() => ({ provider: 'minimax-code', model: 'cheap-small' }))
    const guard = installCompactionPolicyGuard(createFakeHost().ctx, {
      resolveColdSummarizationTarget: resolveCold,
    })
    guard.patchEngine(engine)

    const agent = {
      session: { id: 'sess-cold', requestHeader: () => ({ config: { provider: 'qoder', model: 'qoder-main' } }) },
    }
    const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }

    // Target window not observed yet -> no injection.
    expect(engine.findPolicy('qoder', 'qoder-main')).toBeUndefined()
    attempt = 2 // skip throw for pre-check
    await engine.summarize(input, agent)
    expect(engine.summarizedPolicies[0]).toBeUndefined()

    // Now observe target window -> injected on attempt 1, fails, cleared and retried on origin.
    await engine.llm.resolveModelInfo('minimax-code', 'cheap-small')
    engine.summarizedPolicies.length = 0
    attempt = 0
    const result = await engine.summarize(input, agent)
    expect(result).toEqual({ summary: 'recovered on origin' })
    expect(engine.summarizedPolicies).toHaveLength(2)
    expect(engine.summarizedPolicies[0]).toMatchObject({
      provider: 'qoder',
      model: 'qoder-main',
      summarizationProvider: 'minimax-code',
      summarizationModel: 'cheap-small',
    })
    expect(engine.summarizedPolicies[1]).toBeUndefined()

    // Outside summarize scope, cold target is not injected.
    expect(engine.findPolicy('qoder', 'qoder-main')).toBeUndefined()

    // Aborted signal must not retry.
    engine.summarizedPolicies.length = 0
    attempt = 0
    const aborted = { aborted: true } as AbortSignal
    await expect(engine.summarize(input, agent, aborted)).rejects.toThrow('target transient failure')
    expect(engine.summarizedPolicies).toHaveLength(1)
    guard.dispose()
  })

  it('runs overflowLosslessPrune before native context-overflow recovery, swallowing errors and respecting abort', async () => {
    const events: string[] = []
    const engine = createEngine({
      onCompactIfNeeded: async (_agent, trigger) => {
        events.push(`native:${trigger}`)
        return { compacted: true }
      },
    })
    const prune = vi.fn(async () => {
      events.push('prune')
      throw new Error('disk full')
    })
    const guard = installCompactionPolicyGuard(createFakeHost().ctx, {
      overflowLosslessPrune: prune,
    })
    guard.patchEngine(engine)

    const agent = { session: { id: 's-overflow' } }
    await engine.compactIfNeeded(agent, 'pressure', { aborted: false } as AbortSignal)
    expect(events).toEqual(['native:pressure'])

    events.length = 0
    await engine.compactIfNeeded(agent, 'context-overflow', { aborted: false } as AbortSignal)
    expect(events).toEqual(['prune', 'native:context-overflow'])

    // Abort flipped during prune stops native recovery.
    events.length = 0
    const liveSignal = { aborted: false }
    const abortingEngine = createEngine({
      onCompactIfNeeded: async () => {
        events.push('native')
        return { compacted: true }
      },
    })
    const abortingGuard = installCompactionPolicyGuard(createFakeHost().ctx, {
      overflowLosslessPrune: async () => {
        events.push('prune')
        liveSignal.aborted = true
      },
    })
    abortingGuard.patchEngine(abortingEngine)
    expect(await abortingEngine.compactIfNeeded(agent, 'context-overflow', liveSignal as AbortSignal)).toBeNull()
    expect(events).toEqual(['prune'])

    // Already aborted skips both.
    events.length = 0
    expect(await abortingEngine.compactIfNeeded(agent, 'context-overflow', { aborted: true } as AbortSignal)).toBeNull()
    expect(events).toEqual([])
    guard.dispose()
    abortingGuard.dispose()
  })

  it('auto-synthesizes resolveCompactSpec-compliant policies for small windows even without rolling', async () => {
    const windows: Record<string, number> = {
      'm-32k': 32_768,
      'm-64k': 65_536,
      'm-16k': 16_384,
      'm-4k': 4_096,
      'm-2k': 2_048,
      'm-tiny': 2,
      'm-ok': 200_000,
    }
    const engine = createEngine({
      config: { headroomTokens: 32_768, minSummaryTokens: 28_000, retainTail: true, retainRatio: 0.16 },
      resolveModelInfo: async (_p, model) => ({ context: { contextWindow: windows[model] ?? 200_000 } }),
    })
    const originalResolve = engine.llm.resolveModelInfo
    const guard = installCompactionPolicyGuard(createFakeHost().ctx)
    guard.patchEngine(engine)

    for (const model of Object.keys(windows)) {
      await engine.llm.resolveModelInfo('custom-line', model)
    }

    for (const model of ['m-32k', 'm-64k', 'm-16k', 'm-4k', 'm-2k'] as const) {
      const policy = engine.findPolicy('custom-line', model)
      expect(policy, model).toBeDefined()
      assertSpecCompliant(engine.config, policy, windows[model]!)
    }

    // Extreme 2-token window cannot satisfy positive minSummaryTokens, so nothing invalid is synthesized.
    expect(engine.findPolicy('custom-line', 'm-tiny')).toBeUndefined()

    // Healthy 200K model with 28K minSummaryTokens triggers (fitted=24,576 < 28,000) only when failing default spec.
    const okEngine = createEngine({
      resolveModelInfo: async () => ({ context: { contextWindow: 200_000 } }),
    })
    const okGuard = installCompactionPolicyGuard(createFakeHost().ctx)
    okGuard.patchEngine(okEngine)
    await okEngine.llm.resolveModelInfo('custom-line', 'm-ok')
    expect(okEngine.findPolicy('custom-line', 'm-ok')).toBeUndefined()

    // Bound cache at 256 entries.
    const lruEngine = createEngine({
      resolveModelInfo: async () => ({ context: { contextWindow: 32_000 } }),
    })
    const lruGuard = installCompactionPolicyGuard(createFakeHost().ctx)
    lruGuard.patchEngine(lruEngine)
    for (let i = 0; i < 260; i += 1) {
      await lruEngine.llm.resolveModelInfo('custom-line', `small-${i}`)
    }
    expect(lruEngine.findPolicy('custom-line', 'small-0')).toBeUndefined()
    expect(lruEngine.findPolicy('custom-line', 'small-259')).toBeDefined()

    guard.dispose()
    okGuard.dispose()
    lruGuard.dispose()
    expect(engine.llm.resolveModelInfo).toBe(originalResolve)
  })
})
