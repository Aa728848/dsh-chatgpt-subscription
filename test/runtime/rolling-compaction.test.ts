import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createTestSession, mountTestSessionData } from './_helpers/create-test-session.ts'
import { CompactionHandoff } from '../../src/host/runtime/compaction/handoff.ts'
import { checkpointData } from '../../src/host/runtime/compaction/task-evidence.ts'
import { readCompactedText } from '../../src/host/runtime/compaction/history.ts'
import { createCacheWarmupResultTool } from '../../src/host/runtime/cache-warmup/result-tool.ts'
import { installCompactionPolicyGuard } from '../../src/host/runtime/guards/compaction-policy-guard.ts'
import { StepCompaction } from '../../src/host/runtime/compaction/step-compaction.ts'
import { RollingCompaction, rollingCacheBudget } from '../../src/host/runtime/guards/rolling-compaction.ts'
import { RuntimeMeterCollector } from '../../src/host/runtime/meter/collector.ts'
import { buildContextBreakdownResponse } from '../../src/host/runtime/meter/context-breakdown.ts'
import {
  installCompactionPrompt, SHIPPED_INSTRUCTION_OPENING_V2, type PromptStreamListener, type PromptStreamOptions,
} from '../../src/host/infra/hub/compaction-prompt.ts'

const route = { provider: 'kimi-code', model: 'k3' }
const warm = { state: 'warm', reason: 'within-ttl' } as const
const usage = (provider: string) => ({
  provider, sessionId: 'example', inputTokens: 12_000, cacheReadTokens: 160_000, outputTokens: 8, totalTokens: 172_000, at: 100,
})

describe('rolling cache eligibility', () => {
  it.each(['kimi-code', 'minimax-code', 'step-code', 'volcengine-ark', 'qianfan-token-plan', 'longcat', 'grok'])(
    'accepts %s only with measured reuse', provider => {
      expect(rollingCacheBudget(provider, undefined, warm, usage(provider))).toBe(160_000)
      expect(rollingCacheBudget(provider, undefined, warm, undefined)).toBeUndefined()
      expect(rollingCacheBudget(provider, undefined, warm, { ...usage(provider), inputTokens: 180_000 })).toBeUndefined()
    },
  )
  it.each(['claude-api', 'claude-subscription', 'codex-chatgpt', 'sub2api', 'relayone', 'qoder', 'unknown'])(
    'keeps %s on its original policy even with a TTL override', provider => {
      expect(rollingCacheBudget(provider, { ttlMs: 600_000 }, warm, usage(provider))).toBeUndefined()
    },
  )
  it('respects cold, expiring, unknown and disabled caches', () => {
    const { provider } = route
    for (const state of ['cold', 'expiring', 'unknown'] as const) {
      expect(rollingCacheBudget(provider, undefined, { ...warm, state }, usage(provider))).toBeUndefined()
    }
    expect(rollingCacheBudget(provider, { staticPrefix: false }, warm, usage(provider))).toBeUndefined()
  })
})

// Use the real DSH pressure loop and durable session. Only the token prices and upstream stream are synthetic.
async function compact(
  trigger: 'pressure' | 'context-overflow', cached: number | undefined, target = route,
  { window = 220_000, stepTokens = 10_000, reserved = 0, requestMax, rounds = 1, changeTask = false, busy, viaRange = false }: {
    window?: number; stepTokens?: number; reserved?: number; requestMax?: number
    rounds?: number
    changeTask?: boolean
    busy?: 'checkpoint' | 'native' | 'auto' | 'cancel' | 'conservative' | 'fail'
    viaRange?: boolean
  } = {},
) {
  const ctx = new Context()
  const kit = '@deepseek-ai/dsh-agent-loop-testkit'
  const store = '@deepseek-ai/dsh-session-store'
  const data = await mountTestSessionData(ctx)
  if (data) await ctx.plugin((await import(store)).default)
  const session = data
    ? await (await import(kit)).createDetachedSession(ctx, { id: 'rolling-prefix' }) as ReturnType<typeof createTestSession>
    : createTestSession('rolling-prefix')
  session.append('turn/start', { turn: 1 })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('immutable system') }, { surfaceOp: 'append' })
  const config = requestMax === undefined ? target : { ...target, maxTokens: requestMax }
  session.append('request/header', { header: { config }, reason: 'initial' })
  for (let step = 1; step <= 10; step++) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: changeTask && step === 10 ? '新任务：检查设置' : `question ${step}` }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step, stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text: `answer ${step}` }], source: target }),
    }, { surfaceOp: 'append' })
  }
  const messages = () => session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq)!))
  const before = messages()
  let now = 0
  const meter = new RuntimeMeterCollector({ now: () => now })
  const compactedRetained: number[] = []
  const rolling = new RollingCompaction(() => cached, (sessionId, id, input, summary, retained) => {
    compactedRetained.push(retained)
    meter.recordCompaction(sessionId, id, input, summary, retained)
  })
  const requests: PromptStreamOptions[] = []
  const coordinator = new StepCompaction({
    mode: () => busy === 'conservative' ? 'conservative' : 'cooperative',
    softRatio: () => 0.6, blocked: () => false, allowNotice: () => true,
  })
  let accepted = false
  const steps: { messages: unknown[] }[] = []
  let listener!: PromptStreamListener
  installCompactionPrompt({ on: (_, fn) => { listener = fn } }, {
    readPrefix: options => rolling.prefixFor(options),
    readRegionTokens: options => rolling.regionTokensFor(options.sessionId),
    readHandoffNotes: id => id ? coordinator.handoffNotes(id) : undefined,
  })
  ctx.provide('sessionProjections', { register: () => Promise.resolve({ stateOf: () => target }) })
  let measures = 0
  ctx.provide('tokenMeter', {
    measure: () => {
      measures++
      const totalTokens = session.surface.nodes.length * stepTokens
      return {
        totalTokens,
        surfaceTokens: totalTokens,
        nodes: session.surface.nodes.map(seq => ({ seq, tokens: stepTokens, heuristicTokens: stepTokens })),
      }
    },
    estimateMessage: () => 500,
  })
  let lookups = 0
  ctx.provide('llm', {
    resolveModelInfo: async () => {
      if (!inSummarize) lookups++
      return { context: { contextWindow: window }, defaultMaxTokens: reserved }
    },
    stream: (request: PromptStreamOptions) => listener(request, async function* () {
      requests.push(request)
      if (busy === 'fail') throw new Error('synthetic upstream failure')
      yield { type: 'text-delta', index: 0, text: 'checkpoint' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }),
    fileRequestText: () => '',
  })
  const engine = new BasicCompactionEngine(ctx, { auto: !!busy })
  const retainTailEngine = 'retainTail' in (engine.config as unknown as Record<string, unknown>)
  const noOutputDeductionEngine = typeof (engine.config as unknown as Record<string, unknown>)['minSummaryTokens'] === 'number'
  // Newer engines also resolve model info inside summarize() to fit the summary output
  // cap; keep `lookups` measuring pressure-phase lookups and track summary lookups apart.
  let inSummarize = false
  const engineSummarizer = engine as unknown as { summarize: (...args: unknown[]) => unknown }
  const baseSummarize = engineSummarizer.summarize
  engineSummarizer.summarize = async (...args: unknown[]) => {
    inSummarize = true
    try {
      return await baseSummarize.apply(engine, args)
    } finally {
      inSummarize = false
    }
  }
  let regionSpy: ReturnType<typeof vi.spyOn> | undefined
  let recordCommittedSpy: ReturnType<typeof vi.spyOn> | undefined
  if (viaRange) {
    const proto = BasicCompactionEngine.prototype as unknown as {
      compactRange?: (start: number, end: number, agent: never, options?: unknown, signal?: AbortSignal) => Promise<unknown>
      compactRegion(start: number, end: number, agent: never, signal?: AbortSignal): Promise<unknown>
    }
    // Only synthesize the delegating topology when the installed engine lacks compactRange;
    // wrapping a real compactRegion that already delegates to this.compactRange would recurse.
    if (typeof proto.compactRange !== 'function') {
      const nativeRegion = proto.compactRegion
      Object.defineProperty(engine, 'compactRange', {
        configurable: true,
        writable: true,
        value(start: number, end: number, agent: never, _options: unknown, signal?: AbortSignal) {
          return nativeRegion.call(this, start, end, agent, signal)
        },
      })
      Object.defineProperty(engine, 'compactRegion', {
        configurable: true,
        writable: true,
        value: function (
          this: { compactRange: (start: number, end: number, agent: never, options: unknown, signal?: AbortSignal) => unknown },
          start: number,
          end: number,
          agent: never,
          signal?: AbortSignal,
        ) {
          return this.compactRange(start, end, agent, {}, signal)
        },
      })
    }
    regionSpy = vi.spyOn(rolling, 'region')
    recordCommittedSpy = vi.spyOn(
      rolling as unknown as { recordCommitted: (...args: unknown[]) => void },
      'recordCommitted',
    )
  }
  const guard = installCompactionPolicyGuard(busy ? ctx : {}, {
    rolling, handoff: new CompactionHandoff(() => true), contextWindowFor: () => window,
    ...(busy ? { steps: coordinator } : {}),
  })
  try {
    guard.patchEngine(engine)
    const agent = { session, model: { current: () => target }, options: target }
    if (busy) {
      for (const step of [1, 2]) {
        const decision = await ctx.waterfall('agent/pre-step', {
          agent: agent as never, messages: [], turn: 1, step: step + 1, signal: new AbortController().signal, modelSelection: target,
        }, async () => ({ kind: 'enter' as const, messages: [] }))
        if (decision.kind !== 'enter') throw new Error('unexpected rejected step')
        steps.push(decision)
        if (step === 1 && (busy === 'checkpoint' || busy === 'native' || busy === 'cancel')) {
          const input = { agent, sessionId: session.id, arm: true, handoffNotes: 'handoff one' }
          accepted = coordinator.checkpoint(input).armed
          if (busy === 'native') stepTokens = 10_000
          if (busy === 'cancel') coordinator.checkpoint({ ...input, arm: false })
        }
      }
    }
    const result = busy ? null : await engine.compactIfNeeded(agent as never, trigger, new AbortController().signal)
    const prefixes = [messages().findIndex(message => checkpointData(message)?.roll === 1)]
    for (let round = 1; round < rounds; round++) {
      now += 15_000
      while (session.surface.nodes.length < 21) {
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `request ${round}` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        session.append('assistant/message', {
          turn: 1, step: 20 + round, stream: [],
          message: createAssistantMessage({ content: [{ type: 'text', text: `reply ${round}` }], source: target }),
        }, { surfaceOp: 'append' })
      }
      await engine.compactIfNeeded(agent as never, 'pressure', new AbortController().signal)
      prefixes.push(messages().findLastIndex(message => checkpointData(message) !== undefined))
    }
    const stats = buildContextBreakdownResponse({
      listSessions: () => [{ id: session.id }], meterCollector: () => meter,
    }).selected?.compactionStats
    return {
      before, after: messages(), requests, result, lookups, session, prefixes, stats, accepted, steps, measures,
      regionCalls: regionSpy?.mock.calls.length, recordCommittedCalls: recordCommittedSpy?.mock.calls.length,
      compactedRetained, retainTailEngine, noOutputDeductionEngine,
    }
  } finally {
    guard.dispose()
  }
}

describe('same-turn checkpoints through the DSH pressure hook', () => {
  it('passes pending notes to the native pressure winner without a second summary', async () => {
    const check = await compact('pressure', undefined, route, { busy: 'native', stepTokens: 6000 })
    expect(check.accepted).toBe(true)
    expect(check.requests).toHaveLength(1)
    expect(check.requests[0]?.messages?.at(-1)?.content?.[0]?.text).toContain('handoff one')
  })
  it('commits a model checkpoint between two steps with one ordered scoped handoff', async () => {
    const check = await compact('pressure', undefined, route, { busy: 'checkpoint', stepTokens: 6000 })
    expect(check.accepted).toBe(true)
    expect(check.requests).toHaveLength(1)
    expect(check.lookups).toBe(2)
    expect(check.requests[0]?.messages?.at(-1)?.content?.[0]?.text).toContain('handoff one')
    expect(check.after[0]).toEqual(check.before[0])
    expect(check.after.at(-1)).toEqual(check.before.at(-1))
    expect(check.stats?.count).toBe(1)
  })
  it('acts at 95% on a normal pressure no-op but leaves the native trigger alone', async () => {
    const hard = await compact('pressure', undefined, route, { busy: 'auto', stepTokens: 8500 })
    expect(hard.requests).toHaveLength(1)
    expect(hard.stats?.count).toBe(1)
    const native = await compact('pressure', 180_000, route, { busy: 'auto' })
    expect(native.requests).toHaveLength(1)
    expect(native.stats?.rollingCount).toBe(1)
  })
  it('does not compress on an 80% notice, cancelled request, or conservative mode', async () => {
    for (const busy of ['auto', 'cancel', 'conservative'] as const) {
      const check = await compact('pressure', undefined, route, { busy, stepTokens: busy === 'conservative' ? 8500 : 7400 })
      expect(check.requests).toHaveLength(0)
      if (busy === 'auto') {
        expect(check.measures).toBe(2)
        expect(check.steps[0]?.messages).toHaveLength(1)
        expect(check.steps[1]?.messages).toHaveLength(0)
      }
    }
  })
  it('contains an early summary failure and does not immediately submit it again', async () => {
    const check = await compact('pressure', undefined, route, { busy: 'fail', stepTokens: 8500 })
    expect(check.requests).toHaveLength(1)
    expect(check.after).toEqual(check.before)
    expect(check.stats).toBeUndefined()
  })
})

describe('DSH pressure compaction', () => {
  it('passes unrelated lookups through unchanged and restores the shared resolver', () => {
    class Lookup {
      readonly info = Promise.resolve({ context: { contextWindow: 262_144 } })
      resolveModelInfo() { return this.info }
    }
    const original = Lookup.prototype.resolveModelInfo
    const llm = new Lookup()
    const engine = () => ({ ctx: { get: () => llm }, config: { modelPolicies: [] } })
    const guard = installCompactionPolicyGuard({}, { rolling: new RollingCompaction(() => 180_000) })
    try {
      guard.patchEngine(engine())
      const observed = Lookup.prototype.resolveModelInfo
      expect(observed).not.toBe(original)
      guard.patchEngine(engine())
      expect(Lookup.prototype.resolveModelInfo).toBe(observed)
      const other = new Lookup()
      expect(other.resolveModelInfo()).toBe(other.info)
    } finally {
      guard.dispose()
    }
    expect(Lookup.prototype.resolveModelInfo).toBe(original)
  })
  it('replays the same leading messages and replaces only the middle, preserving the active tail', async () => {
    const { before, after, requests, result, stats, retainTailEngine } = await compact('pressure', 180_000)
    expect(requests).toHaveLength(1)
    if (retainTailEngine) {
      // Answered-history selection ends the compacted span at an assistant reply, so with a
      // sub-step retainTokens budget it keeps the whole final Q&A pair (u10 + a10).
      expect(requests[0]!.messages!.slice(0, -1)).toEqual(before.slice(0, -2))
      const instruction = requests[0]!.messages!.at(-1)!.content![0]!.text
      expect(instruction).toContain('last 16')
      expect(instruction).toContain('question 2')
      expect(instruction).toContain('superseded')
      expect(result?.shadowedSeqs).toHaveLength(16)
      expect(after.slice(0, 3)).toEqual(before.slice(0, 3))
      expect(after[3]?.content).toContainEqual({ type: 'text', text: 'checkpoint' })
      expect(after.slice(4)).toEqual(before.slice(-2))
      expect(stats).toEqual({ count: 1, rollingCount: 1, lastInputTokens: 160_000, lastSummaryTokens: 500, lastRetainedTokens: 20_000 })
      return
    }
    expect(requests[0]!.messages!.slice(0, -1)).toEqual(before.slice(0, -1))
    const instruction = requests[0]!.messages!.at(-1)!.content![0]!.text
    expect(instruction).toContain('last 17')
    expect(instruction).toContain('question 2')
    expect(instruction).toContain('superseded')
    expect(result?.shadowedSeqs).toHaveLength(17)
    expect(after.slice(0, 3)).toEqual(before.slice(0, 3))
    expect(after[3]?.content).toContainEqual({ type: 'text', text: 'checkpoint' })
    expect(after.slice(4)).toEqual(before.slice(-1))
    expect(stats).toEqual({ count: 1, rollingCount: 1, lastInputTokens: 170_000, lastSummaryTokens: 500, lastRetainedTokens: 20_000 })
  })
  it.each([
    // Without a request cap the adapter reservation wins. An explicit cap replaces it.
    { window: 262_144, stepTokens: 11_000, reserved: 0, kept: 2, alphaShadowed: 16 },
    { window: 262_144, stepTokens: 11_000, reserved: 90_000, kept: 1, alphaShadowed: 17, v2Shadowed: 16 },
    { window: 262_144, stepTokens: 11_000, reserved: 90_000, requestMax: 10_000, kept: 2, alphaShadowed: 16 },
    { window: 1_048_576, stepTokens: 43_000, reserved: 0, kept: 0, alphaShadowed: 18 },
  ])('sizes retention against the live Kimi pressure spec %j', async ({ kept, alphaShadowed, v2Shadowed, ...limits }) => {
    const { before, after, lookups, requests, result, retainTailEngine, noOutputDeductionEngine } = await compact('pressure', 910_000, route, limits)
    expect(lookups).toBe(1)
    expect(requests).toHaveLength(1)
    if (retainTailEngine) {
      const cpIdx = after.findIndex(item => checkpointData(item) !== undefined)
      expect(cpIdx).toBeGreaterThan(0)
      expect(result?.shadowedSeqs).toHaveLength(noOutputDeductionEngine ? (v2Shadowed ?? alphaShadowed) : alphaShadowed)
      expect(after.slice(0, cpIdx)).toEqual(before.slice(0, cpIdx))
      expect(after.slice(cpIdx + 1)).toEqual(before.slice(-2))
      return
    }
    expect(result?.shadowedSeqs).toHaveLength(19 - kept)
    expect(after.slice(0, kept + 1)).toEqual(before.slice(0, kept + 1))
    expect(after.slice(kept + 2)).toEqual(before.slice(-1))
  })
  it('wraps only compactRange on a delegating engine so rolling.region and recordCommitted run once', async () => {
    const { requests, stats, regionCalls, recordCommittedCalls } = await compact('pressure', 180_000, route, { viaRange: true })
    const baseline = await compact('pressure', 180_000)
    expect(requests).toHaveLength(1)
    expect(regionCalls).toBe(1)
    expect(recordCommittedCalls).toBe(1)
    expect(stats).toEqual(baseline.stats)
    expect(stats).toMatchObject({ count: 1, rollingCount: 1 })
  })
  it('decays the preserved prefix, resets with a deep checkpoint, and starts a fresh cycle', async () => {
    const { requests, prefixes, stats, compactedRetained } = await compact('pressure', 180_000, route, { rounds: 5, stepTokens: 9000 })
    expect(requests).toHaveLength(5)
    expect(prefixes).toEqual([4, 3, 2, 1, 4])
    expect(stats).toMatchObject({ count: 5, rollingCount: 4, lastIntervalMs: 15_000 })
    expect(compactedRetained).toEqual([27_000, 18_000, 9_000, 0, 27_000])
  })
  it('honors an explicit switch to another task without retaining the old goal', async () => {
    const { before, result, stats, after, retainTailEngine } = await compact('pressure', 180_000, route, { changeTask: true })
    expect(stats).toMatchObject({ count: 1, rollingCount: 0, lastRetainedTokens: 0 })
    if (retainTailEngine) {
      expect(result?.shadowedSeqs).toHaveLength(18)
      expect(after.slice(2)).toEqual(before.slice(-2))
      expect(checkpointData(after[1])?.requests).toEqual(['question 8', 'question 9'])
      return
    }
    expect(result?.shadowedSeqs).toHaveLength(19)
    expect(checkpointData(after[1])?.requests).toEqual(['新任务：检查设置'])
  })
  it('replays only the selected visible text through the same-session page tool', async () => {
    const { session, after, retainTailEngine } = await compact('pressure', 180_000)
    const data = checkpointData(after[3])
    expect(data?.requests).toEqual(retainTailEngine ? ['question 8', 'question 9'] : ['question 9', 'question 10'])
    const refId = data?.history
    expect(refId).toBeDefined()
    const exec = { agent: { session } }
    const text = readCompactedText(exec, session.id, refId!)
    expect(text).toContain('question 2')
    expect(text).not.toMatch(/immutable system|answer 1(?:0|\b)/)
    expect(readCompactedText(exec, 'other-session', refId!)).toBeUndefined()
    expect(readCompactedText(exec, session.id, refId! + 'x')).toBeUndefined()
    const incomplete = { id: session.id, seq: session.seq - 1, eventAt: session.eventAt.bind(session), deriveEventMessage: session.deriveEventMessage.bind(session) }
    expect(readCompactedText({ agent: { session: incomplete } }, session.id, refId!)).toBeUndefined()
    let enabled = true
    const tool = createCacheWarmupResultTool({ provider: route.provider, store: () => undefined, historyEnabled: () => enabled,
      routeOf: () => ({ sessionId: session.id, ...route }) })
    const page = await tool.execute({ action: 'page', refId, query: 'answer 9' } as never, exec as never)
    expect(page).toMatchObject({ ok: true, text: expect.stringContaining('answer 9') })
    enabled = false
    const denied = await tool.execute({ action: 'page', refId } as never, exec as never)
    expect(denied).toMatchObject({ ok: false, error: { code: 'HISTORY_UNAVAILABLE' } })
  })
  it('keeps the MiniMax retention policy while reusing the same rolling path', async () => {
    const minimaxRoute = { provider: 'minimax-code', model: 'MiniMax-M2.7' }
    const { before, after, requests, result, retainTailEngine, noOutputDeductionEngine } = await compact('pressure', 180_000, minimaxRoute)
    expect(requests).toHaveLength(1)
    if (retainTailEngine) {
      if (noOutputDeductionEngine) {
        // On 0.4.0-rc.1 (retainTail:false + minSummaryTokens:16,384), 210K inside a 220K window
        // exceeds the summary input budget (198,154), so the engine omits the oldest turn and
        // rolling retention stands down safely.
        expect(result?.shadowedSeqs).toHaveLength(20)
        // Because question 2 starts with a user message, compaction-basic omits question 1 / answer 1
        // without needing OMISSION_NOTE.
        expect(requests[0]!.messages!.slice(0, -1)).toEqual([before[0], ...before.slice(3)])
        const checkpointText = JSON.stringify(after[1]?.content ?? [])
        expect(checkpointText).toContain('recent-messages')
        expect(checkpointText).toContain('question 10')

        // At the real step-pressure boundary (21 * 9,000 = 189,000 >= 187,232), summary headroom
        // satisfies minSummaryTokens and MiniMax reuses the rolling path (28,084 cap -> 3 nodes).
        const bounded = await compact('pressure', 180_000, minimaxRoute, { stepTokens: 9_000 })
        expect(bounded.requests).toHaveLength(1)
        expect(bounded.requests[0]!.messages!.slice(0, -1)).toEqual(bounded.before)
        expect(bounded.result?.shadowedSeqs).toHaveLength(17)
        expect(bounded.after.slice(0, 4)).toEqual(bounded.before.slice(0, 4))
        expect(bounded.after).toHaveLength(5)
        expect(bounded.stats).toMatchObject({ count: 1, rollingCount: 1 })
        const boundedText = JSON.stringify(bounded.after[4]?.content ?? [])
        expect(boundedText).toContain('recent-messages')
        expect(boundedText).toContain('question 10')
        return
      }
      // MiniMax inherits the engine's default retainTail:false (quote recent dialogue inside
      // the checkpoint instead of keeping raw tail messages after it).
      expect(requests[0]!.messages!.slice(0, -1)).toEqual(before)
      expect(result?.shadowedSeqs).toHaveLength(17)
      expect(after.slice(0, 4)).toEqual(before.slice(0, 4))
      expect(after).toHaveLength(5)
      const checkpointText = JSON.stringify(after[4]?.content ?? [])
      expect(checkpointText).toContain('recent-messages')
      expect(checkpointText).toContain('question 10')
      return
    }
    expect(requests[0]!.messages!.slice(0, -1)).toEqual(before.slice(0, -4))
    expect(result?.shadowedSeqs).toHaveLength(13)
    expect(after.slice(0, 4)).toEqual(before.slice(0, 4))
    expect(after.slice(5)).toEqual(before.slice(-4))
  })
  it('compacts MiniMax 200K windows without triggering TargetPressureConfigError', async () => {
    const { requests, result, after, stats } = await compact(
      'pressure',
      180_000,
      { provider: 'minimax-code', model: 'MiniMax-M2.7' },
      { window: 200_000, reserved: 128_000, stepTokens: 10_000 },
    )
    expect(requests).toHaveLength(1)
    expect(result).not.toBeNull()
    expect(stats?.count).toBe(1)
    expect(after.some(item => checkpointData(item) !== undefined)).toBe(true)
  })
  it.each([['pressure', undefined], ['context-overflow', 180_000]] as const)('keeps full reduction on %s with %s cached', async (trigger, cached) => {
    const { before, after, result, retainTailEngine } = await compact(trigger, cached)
    if (retainTailEngine) {
      if (trigger === 'context-overflow') {
        // Context overflow selects with retainTokens 0 and keepUnread false so all answered history becomes one checkpoint.
        expect(result?.shadowedSeqs).toHaveLength(20)
        expect(after).toHaveLength(2)
        expect(after[0]).toEqual(before[0])
        expect(checkpointData(after[1])).toBeDefined()
      } else {
        expect(result?.shadowedSeqs).toHaveLength(18)
        expect(after).toHaveLength(4)
        expect(after[0]).toEqual(before[0])
        expect(after.slice(2)).toEqual(before.slice(-2))
      }
      return
    }
    expect(result?.shadowedSeqs).toHaveLength(19)
    expect(after).toHaveLength(3)
    expect(after[0]).toEqual(before[0])
    expect(after[2]).toEqual(before.at(-1))
  })
})

describe('rolling region boundaries', () => {
  function fixture(id: string) {
    // Deliberately non-monotonic seqs: an earlier checkpoint occupies its original surface position.
    const nodes = [91, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(seq => ({ seq, tokens: 5000 }))
    const session = {
      id, surface: { nodes: nodes.map(n => n.seq), replaceGeneration: 0 },
      requestHeader: () => ({ config: route }),
      eventAt: (seq: number) => ({ seq, type: seq === 6 ? 'assistant/message' : seq === 7 || seq === 8 ? 'tool/result' : 'user/message' }),
      deriveEventMessage: ({ seq }: { seq: number }) => seq === 6
        ? { role: 'assistant', content: [{ type: 'tool-call' }, { type: 'tool-call' }] }
        : { role: 'user', content: [{ type: 'text', text: `${id}:${seq}` }] },
    }
    const agent = { session }
    const engine = {
      config: { modelPolicies: [] as object[], summarizationProvider: '', maxTokens: 12_000, thresholdRatio: 0.8, headroomTokens: 0 },
      ctx: { get: () => ({ measure: () => ({ nodes, totalTokens: 120_000 }) }) },
      summarize: () => undefined,
    }
    const request = { sessionId: id, purpose: 'compaction', ...route }
    const args = [91, 13, agent]
    return { session, engine, agent, request, args, nodes }
  }

  it('replays a frozen request once, leaving quoted directives, tools and handoff notes intact', async () => {
    const directive = { role: 'user', content: [{ type: 'text', text: SHIPPED_INSTRUCTION_OPENING_V2 }] }
    const prefix = { role: 'user', content: [{ type: 'text', text: 'retained' }] }
    const request = Object.freeze({ ...route, purpose: 'compaction', tools: [{ name: 'fixed' }], messages: [directive, directive] })
    let listener!: PromptStreamListener
    const seen: PromptStreamOptions[] = []
    const stream = (options: PromptStreamOptions) => listener(options, async function* () {
      seen.push(options)
      yield { type: 'finish' }
    })
    installCompactionPrompt({ on: (_, fn) => { listener = fn }, get: () => ({ stream }) }, {
      readPrefix: () => [prefix], readHandoffNotes: () => 'keep this decision',
    })
    for await (const _ of stream(request)) { /* drain */ }
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ tools: request.tools })
    expect(seen[0]!.messages!.slice(0, -1)).toEqual([prefix, directive])
    expect(seen[0]!.messages!.at(-1)!.content![0]!.text).toContain('keep this decision')
  })

  it('caps an otherwise reusable long-window prefix at 32 Ki tokens', async () => {
    const { engine, agent, request, args, nodes } = fixture('large')
    nodes[0]!.tokens = 32_768
    nodes.at(-1)!.tokens = 420_000
    engine.ctx.get = () => ({ measure: () => ({ nodes, totalTokens: nodes.reduce((n, it) => n + it.tokens, 0) }) })
    const rolling = new RollingCompaction(() => 460_000)
    await rolling.pressure(agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 524_288 } })
      await rolling.region(engine, args, next => {
        expect(next[0]).toBe(3)
        expect(rolling.prefixFor(request)).toHaveLength(1)
        expect(rolling.regionTokensFor(request.sessionId)).toBe(470_000)
      })
    })
  })

  it('does not pin the previous task when only the untouched tail contains an explicit switch', async () => {
    const { engine, agent, session, args } = fixture('new-goal')
    args[1] = 12
    const event = session.eventAt
    session.eventAt = seq => seq === 13
      ? { ...event(seq), data: { role: 'user', source: { kind: 'user' }, content: 'New task: summarize this' } }
      : event(seq)
    const rolling = new RollingCompaction(() => 180_000)
    await rolling.pressure(agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 140_000 } })
      await rolling.region(engine, args, next => expect(next).toBe(args))
    })
  })

  it('does not report partial or failed regions and clears pricing after abort', async () => {
    const { engine, args, session } = fixture('aborted')
    let calls = 0
    const rolling = new RollingCompaction(() => 180_000, () => { calls++ })
    await rolling.region(engine, args, () => ({ summarySeq: 6, compactionId: 'missing' }))
    await expect(rolling.region(engine, args, async () => {
      expect(rolling.regionTokensFor(session.id)).toBe(60_000)
      throw new Error('cancelled')
    })).rejects.toThrow('cancelled')
    expect(rolling.regionTokensFor(session.id)).toBeUndefined()
    expect(calls).toBe(0)
  })

  it('counts valid replacements once, separately by session, without leaking transaction IDs', () => {
    let now = 20_000
    const meter = new RuntimeMeterCollector({ now: () => now, maxSessions: 2 })
    meter.recordCompaction('a', 'private-id', 2000, 200, 0)
    meter.recordCompaction('a', 'private-id', 2000, 200, 0)
    meter.recordCompaction('a', 'bad', 2000, NaN, 10)
    meter.recordCompaction('b', 'other', 3000, 100, 0)
    meter.onCompactionEnd('a')
    now += 10_000
    meter.recordCompaction('a', 'second', 10_000, 800, 9500)
    const stats = meter.compactionStats('a')
    expect(stats).toEqual({ count: 2, rollingCount: 1, lastInputTokens: 10_000, lastSummaryTokens: 800, lastRetainedTokens: 9500, lastIntervalMs: 10_000 })
    expect(meter.compactionStats('b')?.count).toBe(1)
    meter.recordCompaction('c', 'third', 5000, 100, 0)
    expect(meter.compactionStats('b')).toBeUndefined()
    meter.clear()
    expect(meter.compactionStats('a')).toBeUndefined()
  })

  it('backs up before parallel calls and forwards full range on retry', async () => {
    const { engine, agent, request, args } = fixture('balanced')
    // Five entries fit the cap but the fifth opens two parallel calls.
    engine.ctx.get = () => ({ measure: () => ({ nodes: agent.session.surface.nodes.map(seq => ({ seq, tokens: 3300 })), totalTokens: 112_000 }) })
    const rolling = new RollingCompaction(() => 180_000)
    await rolling.pressure(agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 140_000 } })
      await rolling.region(engine, args, ([start, end]) => {
        expect([start, end]).toEqual([6, 13])
        expect(rolling.prefixFor(request)).toHaveLength(4)
        expect(rolling.regionTokensFor(request.sessionId)).toBe(26_400)
        expect(rolling.regionTokensFor('another')).toBeUndefined()
        expect(rolling.prefixFor({ ...request, model: 'different' })).toBeUndefined()
        expect(rolling.prefixFor({ ...request, provider: 'different' })).toBeUndefined()
        expect(rolling.prefixFor({ ...request, sessionId: 'another' })).toBeUndefined()
        expect(rolling.prefixFor({ ...request, purpose: 'title' })).toBeUndefined()
      })
      rolling.region(engine, args, next => expect(next).toBe(args))
    })
    expect(rolling.prefixFor(request)).toBeUndefined()
    expect(rolling.regionTokensFor(request.sessionId)).toBeUndefined()
    rolling.region(engine, args, next => expect(next).toBe(args))
  })

  it('does not mix simultaneous sessions or retain their prefix after rejection', async () => {
    const rolling = new RollingCompaction(() => 180_000)
    await Promise.all(['first', 'second'].map(async id => {
      const { agent, engine, args, request } = fixture(id)
      const task = rolling.pressure(agent, async () => {
        await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 140_000 } })
        return rolling.region(engine, args, async () => {
          await Promise.resolve()
          expect(rolling.prefixFor(request)?.[0]?.content?.[0]?.text).toBe(`${id}:91`)
          throw new Error('cancelled')
        })
      })
      await expect(task).rejects.toThrow('cancelled')
      expect(rolling.prefixFor(request)).toBeUndefined()
    }))
  })

  it.each(['policy', 'redirect', 'replaced', 'unpriced', 'small', 'stale', 'missing meter', 'bad cap',
    'missing info', 'wrong model', 'invalid budget', 'overshoot'])(
    'preserves the host range when %s', async reason => {
      const { session, engine, agent, args, nodes } = fixture('fallback')
      const rolling = new RollingCompaction(() => 180_000)
      await rolling.pressure(agent, async () => {
        if (reason !== 'missing info') {
          await rolling.observeModelInfo(route.provider, reason === 'wrong model' ? 'switched' : route.model, {
            context: { contextWindow: 140_000 }, defaultMaxTokens: reason === 'invalid budget' ? 140_000 : 0,
          })
        }
        if (reason === 'overshoot') engine.config.headroomTokens = 60_000
        if (reason === 'policy') engine.config.modelPolicies.push(route)
        if (reason === 'redirect') engine.config.summarizationProvider = 'other'
        if (reason === 'replaced') session.surface.replaceGeneration++
        if (reason === 'unpriced') nodes[1]!.tokens = NaN
        if (reason === 'small') nodes.forEach(node => { node.tokens = 1500 })
        if (reason === 'stale') session.surface.nodes[2] = 111
        if (reason === 'missing meter') engine.ctx.get = () => { throw new Error('unavailable') }
        if (reason === 'bad cap') engine.config.maxTokens = Infinity
        await rolling.region(engine, args, next => expect(next).toBe(args))
      })
    },
  )

  it('drops rolling retention on v2 engines when summary room or quote-adjusted limit is insufficient', async () => {
    const lowRoom = fixture('v2-low-room')
    Object.assign(lowRoom.engine.config, {
      minSummaryTokens: 16_384, retainTail: false, thresholdRatio: 0.9, headroomTokens: 20_000, maxTokens: 32_768,
    })
    const lowNodes = lowRoom.nodes.map(node => ({ ...node, tokens: 10_000 }))
    // 120K total inside 130K window leaves room=10K -> fitted cap=7.5K < 16,384 minSummaryTokens.
    lowRoom.engine.ctx.get = () => ({ measure: () => ({ nodes: lowNodes, totalTokens: 120_000 }) })
    const rolling = new RollingCompaction(() => 180_000)
    await rolling.pressure(lowRoom.agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 130_000 } })
      await rolling.region(lowRoom.engine, lowRoom.args, next => expect(next).toBe(lowRoom.args))
    })

    // Quote deduction alone shrinks the prefix limit below MIN_SAVING.
    const tightQuote = fixture('v2-tight-quote')
    Object.assign(tightQuote.engine.config, {
      minSummaryTokens: 4_096, retainTail: false, quoteTokens: 32_768, thresholdRatio: 0.9, headroomTokens: 32_768, maxTokens: 175_000,
    })
    const quoteNodes = tightQuote.nodes.map(node => ({ ...node, tokens: 18_500 }))
    // 12 * 18,500 = 222,000 >= threshold 217,232; without quoteTokens limit=34,040, with quoteTokens=32,768 limit=1,272 < 8,192.
    tightQuote.engine.ctx.get = () => ({ measure: () => ({ nodes: quoteNodes, totalTokens: 222_000 }) })
    await rolling.pressure(tightQuote.agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 250_000 } })
      await rolling.region(tightQuote.engine, tightQuote.args, next => expect(next).toBe(tightQuote.args))
    })

    // Same configuration with quoteTokens=0 keeps rolling retention active.
    const noQuote = fixture('v2-no-quote')
    Object.assign(noQuote.engine.config, {
      minSummaryTokens: 4_096, retainTail: false, quoteTokens: 0, thresholdRatio: 0.9, headroomTokens: 32_768, maxTokens: 175_000,
    })
    noQuote.engine.ctx.get = () => ({ measure: () => ({ nodes: quoteNodes, totalTokens: 222_000 }) })
    await rolling.pressure(noQuote.agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 250_000 } })
      await rolling.region(noQuote.engine, noQuote.args, next => {
        expect(next[0]).toBe(3)
        expect(rolling.prefixFor(noQuote.request)).toHaveLength(1)
      })
    })

    // Sufficient summary room and quote-adjusted budget keep rolling retention active.
    const ok = fixture('v2-ok')
    Object.assign(ok.engine.config, {
      minSummaryTokens: 4_096, retainTail: false, quoteTokens: 10_000, thresholdRatio: 0.9, headroomTokens: 20_000, maxTokens: 16_384,
    })
    const okNodes = ok.nodes.map(node => ({ ...node, tokens: 10_000 }))
    ok.engine.ctx.get = () => ({ measure: () => ({ nodes: okNodes, totalTokens: 200_000 }) })
    await rolling.pressure(ok.agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 220_000 } })
      await rolling.region(ok.engine, ok.args, next => {
        expect(next[0]).toBe(4)
        expect(rolling.prefixFor(ok.request)).toHaveLength(2)
      })
    })
  })

  it('refuses to cut across empty truncated assistant replies', async () => {
    const { engine, agent, session, args } = fixture('empty-reply')
    const baseEventAt = session.eventAt
    const baseDerive = session.deriveEventMessage
    session.eventAt = seq => seq === 3
      ? { seq, type: 'assistant/message', data: { message: { content: [] } } }
      : baseEventAt(seq)
    session.deriveEventMessage = (event => (event as { seq?: number }).seq === 3
      ? null
      : baseDerive(event as { seq: number })) as typeof baseDerive
    const rolling = new RollingCompaction(() => 180_000)
    await rolling.pressure(agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 140_000 } })
      await rolling.region(engine, args, next => expect(next).toBe(args))
    })
  })

  it('suppresses prefix replay on shrink retries and omission or prune markers', async () => {
    const rolling = new RollingCompaction(() => 180_000)

    const retry = fixture('retry-attempt')
    await rolling.pressure(retry.agent, async () => {
      await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 140_000 } })
      await rolling.region(retry.engine, retry.args, () => {
        expect(rolling.prefixFor(retry.request)).toHaveLength(3)
        expect(rolling.prefixFor(retry.request)).toBeUndefined()
      })
    })

    for (const marker of ['[... earlier messages omitted ...]', '[... tool result middle pruned ...]']) {
      const marked = fixture(`marker-${marker.length}`)
      await rolling.pressure(marked.agent, async () => {
        await rolling.observeModelInfo(route.provider, route.model, { context: { contextWindow: 140_000 } })
        await rolling.region(marked.engine, marked.args, () => {
          expect(rolling.prefixFor({
            ...marked.request,
            messages: [{ role: 'user', content: [{ type: 'text', text: `before ${marker} after` }] }],
          })).toBeUndefined()
          // Remains suppressed for subsequent calls in the same region.
          expect(rolling.prefixFor(marked.request)).toBeUndefined()
        })
      })
    }
  })
})
