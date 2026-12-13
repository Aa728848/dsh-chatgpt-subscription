import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import {
  CONTROLLED_ROUTE_PROVIDERS,
  createControlledModelFetch,
  isControlledProvider,
  matchesControlledProviderList,
  readModelRequestLimits,
} from '../../src/host/common/model-request-control.ts'
import { resolveTeamPolicyCacheGuardEnabled } from '../../src/host/runtime/guards/team-policy-cache-guard.ts'
import { resolveTimelineCacheGuardEnabled } from '../../src/host/runtime/guards/timeline-cache-guard.ts'
import { installCompactAfterTurn, type CompactAfterTurnController } from '../../src/host/runtime/compact-after-turn/index.ts'
import {
  cacheWarmupBudget,
  cacheWarmupSnapshot,
  cacheWarmupUsageReports,
  recordCacheWarmupUsage,
  resetCacheWarmupForTests,
} from '../../src/host/runtime/cache-warmup/index.ts'
import { installCacheWarmup } from '../../src/host/runtime/cache-warmup/install.ts'
import { fetchWithContextBudgetRecovery } from '../../src/host/common/context-budget-fetch.ts'
import { deriveClaudeApiBetas, buildClaudeApiRequest } from '../../src/host/providers/claude-api/mapper.ts'
import { resolveClaudeApiModel } from '../../src/host/providers/claude-api/model-catalog.ts'
import { defaultClaudeApiSettings } from '../../src/host/providers/claude-api/token-store.ts'
import { CLAUDE_CODE_BETA_EXTENDED_CACHE_TTL } from '../../src/host/providers/_claude-shared/claude-code-first-party.ts'
import { buildClaudeRequestBody } from '../../src/host/providers/claude/mapper.ts'
import { buildResponsesPayload } from '../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { buildChatGptApiRequest } from '../../src/host/providers/chatgpt-api/mapper.ts'
import { resolveChatGptApiModel } from '../../src/host/providers/chatgpt-api/model-catalog.ts'
import { defaultChatGptApiSettings } from '../../src/host/providers/chatgpt-api/token-store.ts'
import {
  buildSub2ApiMessagesRequest,
  closeSub2ApiAnthropicStream,
  createSub2ApiAnthropicStreamState,
  processSub2ApiAnthropicLine,
} from '../../src/host/providers/sub2api/mapper-messages.ts'
import { buildSub2ApiGeminiRequest } from '../../src/host/providers/sub2api/mapper-gemini.ts'
import {
  closeSub2ApiChatStream,
  createSub2ApiChatStreamState,
  processSub2ApiStreamLine,
} from '../../src/host/providers/sub2api/mapper.ts'
import { buildRelayOneAnthropicRequest } from '../../src/host/providers/relayone/mapper-anthropic.ts'
import { applyAtpExplicitCacheMarkers } from '../../src/host/providers/alibaba-token-plan/mapper.ts'
import { classifyCopilotFailure } from '../../src/host/providers/copilot/mapper.ts'
import { CopilotAdapter } from '../../src/host/providers/copilot/adapter.ts'
import { deriveCodeartsChatId } from '../../src/host/providers/codearts/mapper.ts'
import { createQoderTrafficGuardFetch } from '../../src/host/providers/qoder/traffic-guard.ts'
import { CONTEXT_OVERFLOW_CODE } from '../../src/host/common/context-overflow.ts'
import { errorChain } from '../../src/host/providers/_shared/pooled-key-adapter.ts'
import { arb, assertProperty } from '../pbt/fast-pbt.ts'

const TEST_FIRST_PARTY = {
  sessionUuid: 'sess',
  promptUuid: 'prompt-1',
  requestUuid: 'req-1',
  promptIndex: 1,
  turnIndex: 1,
}

async function waitForQueue(queue: readonly unknown[], min = 1): Promise<void> {
  for (let i = 0; i < 200 && queue.length < min; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  expect(queue.length).toBeGreaterThanOrEqual(min)
}

describe('provider optimization audit fixes', () => {
  beforeEach(() => {
    resetCacheWarmupForTests()
  })

  afterEach(() => {
    resetCacheWarmupForTests()
    vi.restoreAllMocks()
  })

  it('recognizes claude-subscription alongside legacy claude key across control lists', () => {
    expect(CONTROLLED_ROUTE_PROVIDERS).toContain('claude-subscription')
    expect(CONTROLLED_ROUTE_PROVIDERS).not.toContain('claude')
    expect(isControlledProvider('claude-subscription')).toBe(true)
    expect(isControlledProvider('claude')).toBe(true)
    expect(isControlledProvider('claude-api')).toBe(true)
    expect(isControlledProvider('codex-chatgpt')).toBe(true)
    expect(isControlledProvider('chatgpt-api')).toBe(true)
    expect(matchesControlledProviderList('claude-subscription', ['claude'])).toBe(true)
    expect(matchesControlledProviderList('claude', ['claude-subscription'])).toBe(true)
    expect(readModelRequestLimits({ DSH_PROVIDER_CONCURRENCY: '{"claude-subscription":3}' }).providers?.claude).toBe(3)
    expect(readModelRequestLimits({ DSH_PROVIDER_CONCURRENCY: '{"claude":2,"claude-subscription":4}' }).providers?.claude).toBe(4)
  })

  it('buckets dynamic-signature qoder and codearts requests by stable identity under DSH_PROVIDER_CONCURRENCY', async () => {
    let active = 0
    let peak = 0
    const releaseQueue: Array<() => void> = []
    const slowFetch: typeof fetch = async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise<void>(resolve => releaseQueue.push(resolve))
      active -= 1
      return new Response(null, { status: 204 })
    }

    const qoderFetch = createControlledModelFetch(slowFetch, { provider: 'qoder', limits: { providers: { qoder: 1 } } })
    const q1 = qoderFetch('https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation', {
      method: 'POST',
      headers: { 'cosy-user': 'u-1', authorization: 'Bearer COSY.aaa.sig1' },
    })
    const q2 = qoderFetch('https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation', {
      method: 'POST',
      headers: { 'cosy-user': 'u-1', authorization: 'Bearer COSY.bbb.sig2' },
    })
    await waitForQueue(releaseQueue, 1)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(peak).toBe(1)
    releaseQueue.shift()?.()
    await q1
    await waitForQueue(releaseQueue, 1)
    releaseQueue.shift()?.()
    await q2

    peak = 0
    const codeartsFetch = createControlledModelFetch(slowFetch, { provider: 'codearts', limits: { providers: { codearts: 1 } } })
    const c1 = codeartsFetch('https://codearts.example/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'SDK-HMAC-SHA256 Access=AK123, SignedHeaders=host, Signature=sig1' },
    })
    const c2 = codeartsFetch('https://codearts.example/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'SDK-HMAC-SHA256 Access=AK123, SignedHeaders=host, Signature=sig2' },
    })
    await waitForQueue(releaseQueue, 1)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(peak).toBe(1)
    releaseQueue.shift()?.()
    await c1
    await waitForQueue(releaseQueue, 1)
    releaseQueue.shift()?.()
    await c2
  })

  it('unwraps volatile getters in teamPolicyCacheGuard and timelineCacheGuard resolvers', () => {
    let team = true
    let timeline = true
    expect(resolveTeamPolicyCacheGuardEnabled({ teamPolicyCacheGuard: { get: () => team } })).toBe(true)
    expect(resolveTimelineCacheGuardEnabled({ timelineCacheGuard: { get: () => timeline } })).toBe(true)
    team = false
    timeline = false
    expect(resolveTeamPolicyCacheGuardEnabled({ teamPolicyCacheGuard: { get: () => team } })).toBe(false)
    expect(resolveTimelineCacheGuardEnabled({ timelineCacheGuard: { get: () => timeline } })).toBe(false)
  })

  it('forwards abortOnSystemInput and pendingInput from installCompactAfterTurn', () => {
    let captured: CompactAfterTurnController | undefined
    const pendingInput = vi.fn(() => false)
    const abortOnSystemInput = vi.fn(() => false)
    const dispose = installCompactAfterTurn(
      { on: () => () => undefined },
      {
        pendingInput,
        abortOnSystemInput,
        onController: controller => { captured = controller },
      },
    )
    expect(captured).toBeDefined()
    const deps = (captured as unknown as { deps?: { pendingInput?: unknown; abortOnSystemInput?: unknown } }).deps
    expect(deps?.pendingInput).toBe(pendingInput)
    expect(deps?.abortOnSystemInput).toBe(abortOnSystemInput)
    dispose?.()
  })

  it('passively records stream usage for adapters that do not report directly, avoids duplicates, and scopes snapshot by provider', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const dispose = installCacheWarmup({
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener as (...args: unknown[]) => unknown)
        listeners.set(event, list)
        return () => undefined
      },
    }, {
      settings: () => ({ enabled: true, retrievalEnabled: true, providers: ['claude-subscription', 'kimi-code'] }),
    })
    const streamListener = listeners.get('llm/stream')?.[0]
    expect(streamListener).toBeDefined()

    const emitStream = async (req: Record<string, unknown>, chunks: unknown[], adapterReports = false) => {
      const iterable = streamListener!(req, () => ({
        async *[Symbol.asyncIterator]() {
          for (const chunk of chunks) yield chunk
          if (adapterReports) {
            recordCacheWarmupUsage({
              sessionId: String(req.sessionId),
              provider: String(req.provider),
              inputTokens: 100,
              cacheReadTokens: 9900,
              outputTokens: 10,
              totalTokens: 10_000,
              at: Date.now(),
            })
          }
        },
      })) as AsyncIterable<unknown>
      for await (const _chunk of iterable) { /* drain */ }
    }

    // Auxiliary request is ignored.
    await emitStream(
      { provider: 'claude-subscription', sessionId: 's-claude', purpose: 'title' },
      [{ type: 'usage', usage: { inputTokens: 10, cacheReadTokens: 9990, outputTokens: 5 } }],
    )
    expect(cacheWarmupUsageReports('s-claude', 'claude-subscription')).toHaveLength(0)

    // Consecutive warm main turns unlock the 8000-char steady-state budget.
    for (let i = 0; i < 3; i += 1) {
      await emitStream(
        { provider: 'claude-subscription', sessionId: 's-claude' },
        [{ type: 'usage', usage: { inputTokens: 50, cacheReadTokens: 9950, outputTokens: 20 } }],
      )
    }
    expect(cacheWarmupBudget('s-claude', Date.now(), undefined, 'claude-subscription').warmup).toBe(false)
    expect(cacheWarmupSnapshot('s-claude', Date.now(), 'claude-subscription').usage.reports).toBe(3)
    expect(cacheWarmupSnapshot('s-claude', Date.now(), 'kimi-code').usage.reports).toBe(0)

    // Adapter-reported stream is never double-recorded.
    await emitStream(
      { provider: 'kimi-code', sessionId: 's-kimi' },
      [{ type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 9900, outputTokens: 10 } }],
      true,
    )
    expect(cacheWarmupUsageReports('s-kimi', 'kimi-code')).toHaveLength(1)
    dispose()
  })

  it('adds extended-cache-ttl beta on claude-api only when final body contains 1h cache_control', () => {
    const entry = resolveClaudeApiModel('claude-sonnet-4-6', [])
    const baseSettings = defaultClaudeApiSettings()
    const body5m = buildClaudeApiRequest(
      { provider: 'claude-api', model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never,
      new Map(),
      { entry, settings: { ...baseSettings, cacheTtl: '5m' }, version: '2.1.100', deviceId: 'dev', sessionUuid: 'sess', firstParty: TEST_FIRST_PARTY },
    )
    const body1h = buildClaudeApiRequest(
      { provider: 'claude-api', model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never,
      new Map(),
      { entry, settings: { ...baseSettings, cacheTtl: '1h' }, version: '2.1.100', deviceId: 'dev', sessionUuid: 'sess', firstParty: TEST_FIRST_PARTY },
    )
    expect(deriveClaudeApiBetas(body5m, entry)).not.toContain(CLAUDE_CODE_BETA_EXTENDED_CACHE_TTL)
    expect(deriveClaudeApiBetas(body1h, entry)).toContain(CLAUDE_CODE_BETA_EXTENDED_CACHE_TTL)
  })

  it('isolates thinking and encrypted reasoning replay between Claude dual lines and ChatGPT dual lines', async () => {
    // claude-api thinking signature must not replay on claude-subscription (and vice versa).
    const fromApi = {
      role: 'assistant',
      source: {
        kind: 'model',
        provider: 'claude-api',
        model: 'claude-sonnet-4-6',
        replayState: {
          response: { provider: 'claude-api', model: 'claude-sonnet-4-6' },
          blocks: [{ type: 'thinking', thinking: 'secret', signature: 'sig-api' }, { type: 'text', text: 'ok' }],
        },
      },
      content: [{ type: 'reasoning', text: 'secret', signature: 'sig-api' }, { type: 'text', text: 'ok' }],
    }
    const subBody = buildClaudeRequestBody({
      provider: 'claude-subscription',
      model: 'claude-sonnet-4-6',
      messages: [fromApi, { role: 'user', content: [{ type: 'text', text: 'next' }] }],
    } as never)
    const subAssistant = (subBody.messages as Array<{ role: string; content: Array<{ type: string }> }>)[0]!
    expect(subAssistant.content.some(b => b.type === 'thinking')).toBe(false)

    const fromSub = {
      role: 'assistant',
      source: {
        kind: 'model',
        provider: 'claude-subscription',
        model: 'claude-sonnet-4-6',
        replayState: {
          response: { provider: 'claude-subscription', model: 'claude-sonnet-4-6' },
          blocks: [{ type: 'thinking', thinking: 'secret', signature: 'sig-sub' }, { type: 'text', text: 'ok' }],
        },
      },
      content: [{ type: 'reasoning', text: 'secret', signature: 'sig-sub' }, { type: 'text', text: 'ok' }],
    }
    const apiEntry = resolveClaudeApiModel('claude-sonnet-4-6', [])
    const apiBody = buildClaudeApiRequest(
      {
        provider: 'claude-api',
        model: 'claude-sonnet-4-6',
        messages: [fromSub, { role: 'user', content: [{ type: 'text', text: 'next' }] }],
      } as never,
      new Map(),
      { entry: apiEntry, settings: defaultClaudeApiSettings(), version: '2.1.100', deviceId: 'dev', sessionUuid: 'sess', firstParty: TEST_FIRST_PARTY },
    )
    const apiAssistant = (apiBody.messages as Array<{ role: string; content: Array<{ type: string }> }>)[0]!
    expect(apiAssistant.content.some(b => b.type === 'thinking')).toBe(false)

    // chatgpt-api encrypted reasoning must not replay on codex-chatgpt, and hidden assistant reasoning must not leak to output_text.
    const fromChatGptApi = {
      role: 'assistant',
      source: {
        kind: 'model',
        provider: 'chatgpt-api',
        model: 'gpt-5.4',
        replayState: {
          response: { provider: 'chatgpt-api', model: 'gpt-5.4', outputItems: [{ type: 'reasoning', encrypted_content: 'enc-api' }] },
        },
      },
      content: [{ type: 'reasoning', text: 'hidden thought' }, { type: 'text', text: 'visible answer' }],
    }
    const codexBody = await buildResponsesPayload({
      provider: 'codex-chatgpt',
      model: 'gpt-5.4',
      messages: [fromChatGptApi, { role: 'user', content: [{ type: 'text', text: 'next' }] }],
    } as never, {} as never)
    expect(JSON.stringify(codexBody.input)).not.toContain('enc-api')

    const gptApiEntry = resolveChatGptApiModel('gpt-5.4', [])
    const gptApiBody = buildChatGptApiRequest(
      {
        provider: 'chatgpt-api',
        model: 'gpt-5.4',
        messages: [
          { role: 'assistant', content: [{ type: 'reasoning', text: 'NEVER_LEAK_THOUGHT' }, { type: 'text', text: 'hello' }] },
          { role: 'user', content: [{ type: 'text', text: 'next' }] },
        ],
      } as never,
      new Map(),
      { entry: gptApiEntry, settings: defaultChatGptApiSettings() },
    )
    const serialized = JSON.stringify(gptApiBody.input)
    expect(serialized).not.toContain('NEVER_LEAK_THOUGHT')
    expect(serialized).toContain('hello')
  })

  it('recomputes body serialization via serializeBody on Anthropic context limit recovery', async () => {
    const bodies: string[] = []
    const wrapped = fetchWithContextBudgetRecovery(
      async (_input, init) => {
        bodies.push(String(init?.body))
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'input length and `max_tokens` exceed context limit: 180000 + 32000 > 200000' } }),
            { status: 400 },
          )
        }
        return new Response('ok', { status: 200 })
      },
      { serializeBody: body => JSON.stringify({ ...body, resigned: true }) },
    )
    const res = await wrapped('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ max_tokens: 32000 }),
    })
    expect(res.status).toBe(200)
    expect(bodies).toHaveLength(2)
    expect(JSON.parse(bodies[1]!)).toEqual({ max_tokens: 18976, resigned: true })
  })

  it('keeps sub2api Anthropic/Gemini replay isolated and preserves tool name on empty delta name', () => {
    const anthState = createSub2ApiAnthropicStreamState()
    const anthChunks = [
      ...processSub2ApiAnthropicLine('data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"t"}}', anthState),
      ...processSub2ApiAnthropicLine('data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-sub2"}}', anthState),
      ...processSub2ApiAnthropicLine('data: {"type":"content_block_stop","index":0}', anthState),
      ...processSub2ApiAnthropicLine('data: {"type":"message_stop"}', anthState),
      ...closeSub2ApiAnthropicStream(anthState),
    ]
    const finish = anthChunks.find(c => c.type === 'finish') as { replayState?: { response?: { provider?: string } } }
    expect(finish?.replayState?.response?.provider).toBe('sub2api')

    const subMsg = {
      role: 'assistant',
      source: { kind: 'model', provider: 'sub2api', model: 'claude-sonnet-4-6', replayState: finish.replayState },
      content: [{ type: 'reasoning', text: 't' }, { type: 'text', text: 'ok' }],
    }
    const subEntry = { id: 'claude-sonnet-4-6', name: 'Claude', vendor: 'anthropic', protocol: 'messages' as const, contextWindow: 200_000, maxOutputTokens: 8192, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null }
    const relayBody = buildRelayOneAnthropicRequest(
      { provider: 'relayone', model: 'claude-sonnet-4-6', messages: [subMsg] } as never,
      new Map(),
      { ...subEntry, kind: 'chat', groups: [], endpoints: [], protocol: 'anthropic', description: null, reasoningEfforts: [], parameterSchema: null },
      { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, imageModel: null, videoModel: null },
    )
    expect(JSON.stringify(relayBody.messages)).not.toContain('sig-sub2')

    const sub2Body = buildSub2ApiMessagesRequest(
      { provider: 'sub2api', model: 'claude-sonnet-4-6', messages: [subMsg] } as never,
      new Map(),
      subEntry,
      { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, imageModel: null },
    )
    expect(JSON.stringify(sub2Body.messages)).toContain('sig-sub2')

    // Sub2API Gemini replays its own thoughtSignature instead of falling back to skip validator.
    const geminiBody = buildSub2ApiGeminiRequest(
      {
        provider: 'sub2api',
        model: 'gemini-3-pro',
        messages: [
          {
            role: 'assistant',
            source: {
              kind: 'model',
              provider: 'sub2api',
              model: 'gemini-3-pro',
              replayState: {
                response: { provider: 'sub2api', protocol: 'gemini', model: 'gemini-3-pro' },
                blocks: [{ type: 'tool-call', thoughtSignature: 'real-gemini-sig' }],
              },
            },
            content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }],
          },
          { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }] },
        ],
      } as never,
      new Map(),
      { id: 'gemini-3-pro', name: 'Gemini', vendor: 'google', protocol: 'chat', contextWindow: 1_000_000, maxOutputTokens: 8192, supportsImages: false, reasoningEfforts: [], defaultReasoningEffort: null },
      { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, imageModel: null },
    )
    expect(JSON.stringify(geminiBody.contents)).toContain('real-gemini-sig')

    // Empty delta fn.name does not erase the first chunk's tool name.
    const chatState = createSub2ApiChatStreamState()
    processSub2ApiStreamLine('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"a\\":"}}]}}]}', chatState)
    processSub2ApiStreamLine('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"","function":{"name":"","arguments":"1}"}}]},"finish_reason":"tool_calls"}]}', chatState)
    const closed = closeSub2ApiChatStream(chatState)
    expect(closed.some(c => c.type === 'block-end' && c.block.type === 'tool-call' && c.block.name === 'read_file')).toBe(true)
  })

  it('promotes string system messages when applying Alibaba Token Plan explicit cache markers', () => {
    const messages = [
      { role: 'system', content: 'S'.repeat(5000) },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ]
    const marked = applyAtpExplicitCacheMarkers(messages as never)
    expect(marked).toBe(2)
    expect(Array.isArray(messages[0]!.content)).toBe(true)
    expect((messages[0]!.content as unknown as Array<{ cache_control?: unknown }>)[0]?.cache_control).toEqual({ type: 'ephemeral' })
  })

  it('does not mark Copilot credentials auth-failed on 429 and detects context overflow', async () => {
    expect(
      classifyCopilotFailure(
        400,
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
      ).code,
    ).toBe(CONTEXT_OVERFLOW_CODE)
    const markAuthFailed = vi.fn(async () => undefined)
    const markCooldown = vi.fn(async () => undefined)
    const adapter = new CopilotAdapter(
      {
        getEffectiveAccount: async () => ({ account: { id: 'a1' }, credentials: { token: 'ghu_1' } }),
        hasAnotherAvailableAccount: async () => false,
        markAuthFailed,
        markCooldown,
      } as never,
      { read: async () => ({ enabled: true, defaultReasoningEffort: null, contextWindowOverrides: {} }) } as never,
      {
        fetchFn: async () => new Response('too many requests', { status: 429, headers: { 'retry-after': '12' } }),
        sessions: { bearerFor: async () => ({ token: 'sess' }) } as never,
      },
    )
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'copilot', model: 'gpt-4o', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never)) {
        /* drain */
      }
    }).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(markAuthFailed).not.toHaveBeenCalled()
    expect(markCooldown).not.toHaveBeenCalled()
  })

  it('prevents Qoder traffic guard from exceeding maxConcurrency across minGapMs waits', async () => {
    let active = 0
    let peak = 0
    const releases: Array<() => void> = []
    const guarded = createQoderTrafficGuardFetch(async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise<void>(resolve => releases.push(resolve))
      active -= 1
      return new Response(null, { status: 204 })
    }, { maxConcurrency: 1, minGapMs: 15, waitMs: 500 })

    const req = () => guarded('https://api3.qoder.sh/model/v1/chat/completions', {
      method: 'POST',
      headers: { 'cosy-user': 'u-race' },
    })
    const p1 = req()
    const p2 = req()
    await waitForQueue(releases, 1)
    await new Promise(resolve => setTimeout(resolve, 35))
    expect(peak).toBe(1)
    releases.shift()?.()
    await p1
    await waitForQueue(releases, 1)
    expect(peak).toBe(1)
    releases.shift()?.()
    await p2
  })

  it('handles circular error causes cleanly and avoids CodeArts chat_id collisions across sessions (PBT)', () => {
    const a = new Error('root') as Error & { cause?: unknown }
    const b = new Error('child', { cause: a })
    a.cause = b
    expect(errorChain(a)).toContain('[circular]')

    assertProperty(
      arb.tuple(
        arb.string({ minLength: 1, maxLength: 24 }),
        arb.string({ minLength: 1, maxLength: 24 }),
        arb.string({ minLength: 1, maxLength: 30 }),
      ),
      ([s1, s2, text]) => {
        if (s1.trim() === '' || s2.trim() === '' || s1.trim() === s2.trim()) return true
        const id1 = deriveCodeartsChatId({ model: 'm', sessionId: s1, messages: [{ role: 'user', content: [{ type: 'text', text }] }] } as never)
        const id2 = deriveCodeartsChatId({ model: 'm', sessionId: s2, messages: [{ role: 'user', content: [{ type: 'text', text }] }] } as never)
        return id1 !== id2
      },
      { seed: 8001, numRuns: 100 },
    )
  })
})
