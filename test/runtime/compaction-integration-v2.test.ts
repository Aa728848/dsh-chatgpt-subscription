// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as plugin from '../../src/index.ts'
import * as platformStore from '../../src/host/infra/storage/platform-token-store.ts'
import { MemoryTokenStore } from '../../src/host/infra/storage/token-store.ts'
import * as compactionRouteModule from '../../src/host/runtime/compaction-route/index.ts'
import type { CompactionChunk, CompactionRouteHandle, CompactionStreamOptions } from '../../src/host/runtime/compaction-route/index.ts'
import { recordCacheWarmupUsage, clearCacheWarmupUsage } from '../../src/host/runtime/cache-warmup/usage.ts'
import { CACHE_WARMUP_RESULT_TOOL } from '../../src/host/runtime/cache-warmup/result-tool.ts'
import { CACHE_WARMUP_SECTION_NAME } from '../../src/host/runtime/cache-warmup/install.ts'
import { ModelRequestStore } from '../../src/host/runtime/compact-after-turn/model-requests.ts'
import { COMPACT_AFTER_TURN_PATH } from '../../src/shared/compact-after-turn.ts'
import { PRUNER_SERVICE_NAME } from '../../src/entries/tool-result-pruner.ts'
import { RUNTIME_CONTEXT_BREAKDOWN_PATH } from '../../src/shared/runtime-meter.ts'
import { CLAUDE_API_ROUTE_PREFIX } from '../../src/shared/claude-api-contracts.ts'
import { PREFERENCES_NAMESPACE } from '../../src/shared/preferences.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'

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
  maxOverflowRetries?: number
  summarizationProvider?: string
  summarizationModel?: string
}

interface MemoryScope {
  get(): Record<string, unknown>
  update(patch: Record<string, unknown>): Promise<void>
  watch(callback: (next: Record<string, unknown>, prev: Record<string, unknown>) => void | Promise<void>): () => void
}

function createMemorySettings(initial: Record<string, unknown>) {
  const scopes = new Map<unknown, MemoryScope>()
  return {
    register(registered: unknown, schema: (value: unknown) => Record<string, unknown>): MemoryScope {
      let value = schema(initial)
      const listeners = new Set<(next: Record<string, unknown>, prev: Record<string, unknown>) => void | Promise<void>>()
      const scope: MemoryScope = {
        get: () => value,
        update: async (patch) => {
          const prev = value
          value = schema({ ...value, ...patch })
          for (const listener of listeners) await listener(value, prev)
        },
        watch: (callback) => {
          listeners.add(callback)
          return () => { listeners.delete(callback) }
        },
      }
      scopes.set(registered, scope)
      return scope
    },
    async update(registered: unknown, patch: Record<string, unknown>): Promise<void> {
      await scopes.get(registered)!.update(patch)
    },
  }
}

class FakeEngineV2 {
  config: Record<string, unknown>
  ctx: { get(name: string): unknown }
  compactRegionCalls = 0
  summarizeCalls: Array<{ policy: TestPolicy | undefined; input: unknown; agent: unknown }> = []
  overflowCalls = 0
  streamFn?: (options: CompactionStreamOptions) => AsyncIterable<CompactionChunk>

  constructor(
    private readonly llm: {
      resolveModelInfo: (provider: string, model: string) => unknown
      stream?: (options: CompactionStreamOptions) => AsyncIterable<CompactionChunk>
    },
    config: Record<string, unknown> = {},
  ) {
    this.config = {
      thresholdRatio: 0.9,
      headroomTokens: 32_768,
      retainTail: false,
      retainRatio: 0.16,
      maxTokens: 65_536,
      minSummaryTokens: 16_384,
      maxPressureFailures: 3,
      modelPolicies: [],
      ...config,
    }
    this.ctx = {
      get: (name: string) => {
        if (name === 'llm') return this.llm
        if (name === 'tokenMeter') return this.tokenMeter
        return undefined
      },
    }
  }

  tokenMeter = {
    tokens: 50_000,
    measure: (session: { surface: { nodes: readonly number[] } }) => {
      const count = session.surface.nodes.length || 1
      const per = Math.floor(this.tokenMeter.tokens / count)
      const nodes = session.surface.nodes.map((seq, i) => ({
        seq,
        tokens: i === session.surface.nodes.length - 1 ? this.tokenMeter.tokens - per * (count - 1) : per,
      }))
      return { totalTokens: this.tokenMeter.tokens, nodes }
    },
    estimateMessage: () => 128,
  }

  findPolicy(provider: string, model: string): TestPolicy | undefined {
    return (this.config['modelPolicies'] as TestPolicy[]).find(row => row.provider === provider && row.model === model)
  }

  async compactRegion(_start: number, _end: number, _agent: unknown, _signal?: AbortSignal): Promise<unknown> {
    this.compactRegionCalls += 1
    return null
  }

  async compactIfNeeded(agent: unknown, trigger: string, signal?: AbortSignal): Promise<unknown> {
    if (trigger === 'context-overflow') {
      this.overflowCalls += 1
      return null
    }
    const header = (agent as { session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } } })
      ?.session?.requestHeader?.()
    if (header?.config?.provider && header?.config?.model && !signal?.aborted) {
      await this.llm.resolveModelInfo(header.config.provider, header.config.model)
    }
    return null
  }

  async summarize(input: { messages?: unknown[] }, agent: unknown, _signal?: AbortSignal): Promise<unknown> {
    const header = (agent as { session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } } })
      ?.session?.requestHeader?.()
    const provider = header?.config?.provider ?? ''
    const model = header?.config?.model ?? ''
    const policy = this.findPolicy(provider, model)
    this.summarizeCalls.push({ policy, input, agent })
    const targetProvider = policy?.summarizationProvider ?? provider
    const targetModel = policy?.summarizationModel ?? model
    const sessionId = (agent as { session?: { id?: string } })?.session?.id
    if (this.llm.stream) {
      const iterable = this.llm.stream({
        purpose: 'compaction',
        provider: targetProvider,
        model: targetModel,
        ...(sessionId ? { sessionId } : {}),
      })
      for await (const _chunk of iterable) {
        // Consume stream chunks to completion.
      }
    }
    return { llmStreamCall: true, summary: [{ type: 'text', text: 'summary ok' }] }
  }
}

function makeSession(options: {
  id: string
  provider: string
  model: string
  maxTokens?: number
  ctx?: unknown
  events?: Array<Record<string, unknown>>
}) {
  const defaultEvents = options.events ?? [
    { type: 'user/message', seq: 1, time: 1000, data: { message: { role: 'user', content: [{ type: 'text', text: 'first task' }] } } },
    { type: 'assistant/message', seq: 2, time: 1001, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] }, source: { provider: options.provider, model: options.model } } },
    { type: 'user/message', seq: 3, time: 1002, data: { message: { role: 'user', content: [{ type: 'text', text: 'continue' }] } } },
    { type: 'assistant/message', seq: 4, time: 1003, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'done step' }] }, source: { provider: options.provider, model: options.model } } },
  ]
  const bySeq = new Map(defaultEvents.map(event => [event['seq'] as number, event]))
  return {
    id: options.id,
    header: { id: options.id, title: 'integration', updatedAt: 2000 },
    ...(options.ctx === undefined ? {} : { ctx: options.ctx }),
    events: defaultEvents,
    surface: {
      nodes: defaultEvents.map(event => event['seq'] as number),
      replaceGeneration: 1,
    },
    requestHeader: () => ({
      config: {
        provider: options.provider,
        model: options.model,
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      },
    }),
    eventAt: (seq: number) => bySeq.get(seq),
    deriveEventMessage: (event: Record<string, unknown>) => {
      const data = event['data'] as { message?: unknown } | undefined
      return data?.message ?? null
    },
    append: () => ({ seq: 99 }),
  }
}

async function invokeRoute(route: WebRoute, init: { method: string; url: string; headers?: Record<string, string>; body?: unknown }) {
  const reqStream = init.body === undefined
    ? Readable.from([])
    : Readable.from([Buffer.from(JSON.stringify(init.body), 'utf8')])
  const req = Object.assign(reqStream, {
    method: init.method,
    url: init.url,
    headers: init.headers ?? {},
  }) as unknown as IncomingMessage
  let statusCode = 200
  const chunks: Buffer[] = []
  const resHeaders = new Map<string, string>()
  const res = {
    setHeader(name: string, value: string) { resHeaders.set(name.toLowerCase(), value) },
    writeHead(code: number, headers?: Record<string, string>) {
      statusCode = code
      if (headers) {
        for (const [key, value] of Object.entries(headers)) resHeaders.set(key.toLowerCase(), value)
      }
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
    },
  } as unknown as ServerResponse
  await route.handler(req, res)
  const raw = Buffer.concat(chunks).toString('utf8')
  return { statusCode, headers: resHeaders, raw, json: raw ? JSON.parse(raw) as unknown : undefined }
}

const tempHomes: string[] = []
const activeContexts: Context[] = []
const trackedSessions: string[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose()
  }
  while (trackedSessions.length > 0) {
    clearCacheWarmupUsage(trackedSessions.pop()!)
  }
  while (tempHomes.length > 0) {
    rmSync(tempHomes.pop()!, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

interface HarnessOptions {
  savedModelRequests?: Record<string, boolean>
  initialPreferences?: Record<string, unknown>
  modelWindows?: Record<string, { contextWindow: number; defaultMaxTokens?: number }>
  engineConfig?: Record<string, unknown>
  rootPruner?: { pruneSessionLossless: ReturnType<typeof vi.fn> }
  sessions?: Array<ReturnType<typeof makeSession>>
  pluginConfig?: Record<string, unknown>
  streamBehavior?: (options: CompactionStreamOptions) => AsyncIterable<CompactionChunk>
}

async function mountIntegrationHarness(options: HarnessOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-compact-int-'))
  tempHomes.push(home)
  vi.stubEnv('DSH_HOME', home)
  if (options.savedModelRequests) {
    const store = new ModelRequestStore(() => true, () => undefined)
    for (const [id, enabled] of Object.entries(options.savedModelRequests)) await store.update(id, enabled)
  }
  vi.spyOn(platformStore, 'createPlatformTokenStore').mockReturnValue(new MemoryTokenStore())
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))

  const routes = new Map<string, WebRoute>()
  const settings = createMemorySettings({
    ...(options.initialPreferences ?? {}),
  })
  const sessions = options.sessions ?? []
  const sessionMap = new Map(sessions.map(session => [session.id, session]))

  const modelWindows = new Map<string, { contextWindow: number; defaultMaxTokens?: number }>(
    Object.entries(options.modelWindows ?? {}),
  )

  const ctx = new Context()
  activeContexts.push(ctx)

  let directRouteHandle: CompactionRouteHandle | undefined
  const originalInstallRoute = compactionRouteModule.installCompactionRoute
  vi.spyOn(compactionRouteModule, 'installCompactionRoute').mockImplementation((routeCtx, deps) => {
    const handle = originalInstallRoute(routeCtx, deps)
    directRouteHandle = handle
    return handle
  })

  const runStreamWaterfall = (streamOptions: CompactionStreamOptions): AsyncIterable<CompactionChunk> => {
    const fallback = (): AsyncIterable<CompactionChunk> => {
      if (options.streamBehavior) return options.streamBehavior(streamOptions)
      return (async function* () {
        yield { type: 'text', delta: 'ok' } as unknown as CompactionChunk
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    return (ctx as unknown as {
      waterfall(event: string, opts: CompactionStreamOptions, next: () => AsyncIterable<CompactionChunk>): AsyncIterable<CompactionChunk>
    }).waterfall('llm/stream', streamOptions, fallback)
  }

  const llm = {
    registerAdapter: () => () => undefined,
    listModels: async () => [],
    resolveModelInfo: async (provider: string, model: string) => {
      const entry = modelWindows.get(`${provider}/${model}`) ?? { contextWindow: 200_000, defaultMaxTokens: 32_768 }
      return {
        provider,
        id: model,
        context: { contextWindow: entry.contextWindow },
        ...(entry.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: entry.defaultMaxTokens }),
      }
    },
    stream: (streamOptions: CompactionStreamOptions) => runStreamWaterfall(streamOptions),
  }

  const engine = new FakeEngineV2(llm, options.engineConfig)
  ctx.provide('webServer', {
    host: '127.0.0.1',
    port: 3000,
    register: (route: WebRoute) => {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  })
  ctx.provide('llm', llm)
  ctx.provide('attachments', {})
  const sections = new Map<string, (context: unknown) => string>()
  ctx.provide('systemPrompt', {
    section: ({ name, text }: { name: string; text: (context: unknown) => string }) => {
      sections.set(name, text)
      return () => { sections.delete(name) }
    },
  })
  const tools = new Map<string, ToolDefinition>()
  ctx.provide('tools', {
    register: (tool: ToolDefinition) => {
      tools.set(tool.name, tool)
      return () => { tools.delete(tool.name) }
    },
    guard: () => () => undefined,
  })
  ctx.provide('settings', settings)
  ctx.provide('sessions', {
    list: () => [...sessionMap.values()],
    get: (id: string) => sessionMap.get(id),
  })
  const compactNow = vi.fn(async () => ({ sourceEventSeq: 1 }))
  ctx.provide('compaction', { engine, compactNow })
  if (options.rootPruner) {
    ctx.provide(PRUNER_SERVICE_NAME, options.rootPruner)
  }
  await ctx.plugin(Loader).await()

  const fiber = ctx.plugin(plugin, {
    syncAgentPresets: false,
    noAnswerResume: false,
    mediaTools: false,
    advisorFeatureEnabled: false,
    compactDecisionMode: 'cooperative',
    ...(options.pluginConfig ?? {}),
  })
  await fiber.await()

  // Trigger guard scanning & patching of engine on first pre-step.
  const emitPreStep = async (session: ReturnType<typeof makeSession>, step = 1, signal = new AbortController().signal) => {
    const agent = { id: session.id, session, ctx }
    return await (ctx as unknown as {
      waterfall(event: string, payload: unknown, next: () => unknown): Promise<unknown>
    }).waterfall('agent/pre-step', {
      agent,
      signal,
      turn: 1,
      step,
      modelSelection: session.requestHeader().config,
      messages: [],
    }, async () => {
      await engine.compactIfNeeded(agent, 'pressure', signal)
      return { kind: 'continue', messages: [] }
    })
  }

  const emitSessionEvent = (session: unknown, event: Record<string, unknown>) => {
    ;(ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', session, event)
  }

  const updatePreferences = async (patch: Record<string, unknown>) => {
    await settings.update(PREFERENCES_NAMESPACE as SettingsNamespace, patch)
  }

  return {
    ctx,
    sections,
    setModelRequests: (enabled: boolean) => updateVolatile((fiber.effectiveConfig as plugin.Config).compactOnModelRequest!, createVolatile(enabled)),
    tools,
    compactNow,
    engine,
    llm,
    routes,
    settings,
    sessionMap,
    emitPreStep,
    emitSessionEvent,
    updatePreferences,
    routeHandle: () => directRouteHandle,
    runStreamWaterfall,
  }
}

describe('compaction v2 plugin entry integrations', () => {
  it('locks an early prompt to the global default but applies the restored choice to later tool calls', async () => {
    const loading = Promise.withResolvers<void>()
    const hydrate = ModelRequestStore.prototype.hydrate
    const startup = vi.spyOn(ModelRequestStore.prototype, 'hydrate').mockImplementationOnce(async function (this: ModelRequestStore) {
      await loading.promise
      await hydrate.call(this)
    })
    const session = makeSession({ id: 'early', provider: 'kimi-code', model: 'k3' })
    const h = await mountIntegrationHarness({ sessions: [session], savedModelRequests: { early: false } })
    const prompt = () => h.sections.get(CACHE_WARMUP_SECTION_NAME)!({ scope: { session } })
    expect(prompt()).toContain('checkpoint')
    loading.resolve()
    await startup.mock.results[0]?.value
    expect(prompt()).toContain('checkpoint')
    const tool = h.tools.get(CACHE_WARMUP_RESULT_TOOL)!
    await expect(tool.execute({ action: 'checkpoint' }, { agent: { session } } as never))
      .resolves.toMatchObject({ error: { code: 'CHECKPOINT_DISABLED' } })
  })

  it('uses each conversation’s choice for requests, notices and the first prompt without cancelling pending work', async () => {
    const startup = vi.spyOn(ModelRequestStore.prototype, 'hydrate')
    const session = (id: string) => makeSession({ id, provider: 'kimi-code', model: 'k3' })
    const off = session('off'), on = session('on'), fresh = session('fresh'), child = session('child')
    Object.assign(child.header, { parentSession: off.id })
    const h = await mountIntegrationHarness({ sessions: [off, on, fresh, child], savedModelRequests: { off: false },
      pluginConfig: { scaffoldingMode: 'full', runtimeMeter: 'always' } })
    const prompt = (target: typeof off) => h.sections.get(CACHE_WARMUP_SECTION_NAME)!({ scope: { session: target } })
    const checkpoint = (target: typeof off) => h.tools.get(CACHE_WARMUP_RESULT_TOOL)!.execute({ action: 'checkpoint' }, { agent: { session: target } } as never)
    const route = h.routes.get(COMPACT_AFTER_TURN_PATH)!
    const choose = async (target: typeof off, enabled: boolean) => {
      const res = await invokeRoute(route, {
        method: 'POST', url: route.path, body: { sessionId: target.id, compactOnModelRequest: enabled },
        headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
      })
      expect(res.json).toMatchObject({ ok: true, value: { modelRequests: { enabled, source: 'session' } } })
    }
    await startup.mock.results[0]?.value
    expect(prompt(off)).not.toContain('checkpoint')
    expect(prompt(fresh)).toContain('checkpoint')
    await expect(checkpoint(off)).resolves.toMatchObject({ error: { code: 'CHECKPOINT_DISABLED' } })
    await expect(checkpoint(child)).resolves.toMatchObject({ error: { code: 'CHECKPOINT_DISABLED' } })
    const inherited = await invokeRoute(route, { method: 'GET', url: `${route.path}?session=child` })
    expect(inherited.json).toMatchObject({ value: { modelRequests: { enabled: false, source: 'ancestor' } } })
    await choose(on, true)
    h.setModelRequests(false)
    expect(prompt(on)).toContain('checkpoint')
    expect(prompt(fresh)).toContain('checkpoint')
    await expect(checkpoint(fresh)).resolves.toMatchObject({ error: { code: 'CHECKPOINT_DISABLED' } })
    h.engine.tokenMeter.tokens = 145_000
    expect(JSON.stringify(await h.emitPreStep(on, 2))).toContain('next_safe_step')
    h.setModelRequests(true)
    expect(JSON.stringify(await h.emitPreStep(off, 2))).not.toContain('next_safe_step')
    await expect(checkpoint(fresh)).resolves.toMatchObject({ armed: true })
    h.setModelRequests(false)
    await expect(checkpoint(on)).resolves.toMatchObject({ armed: true })
    await choose(on, false)
    expect(prompt(on)).toContain('checkpoint')
    await expect(checkpoint(on)).resolves.toMatchObject({ error: { code: 'CHECKPOINT_DISABLED' } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      for (const target of [off, on]) {
        h.emitSessionEvent(target, { type: 'turn/end' })
        const agent = { session: target, ctx: h.ctx }
        ;(h.ctx as unknown as { emit(name: string, payload: unknown): void }).emit('agent/status', { agent, status: 'idle' })
        await vi.advanceTimersByTimeAsync(5)
        expect(h.compactNow).toHaveBeenCalledTimes(target === off ? 0 : 1)
      }
    } finally { vi.useRealTimers() }
  })

  it('gates model checkpoints live without disarming manual turn-end compaction', async () => {
    const session = makeSession({ id: 's-checkpoint', provider: 'kimi-code', model: 'k3' })
    const h = await mountIntegrationHarness({ sessions: [session], pluginConfig: { compactDecisionMode: 'conservative' } })
    const agent = { session, ctx: h.ctx }
    const tool = h.tools.get(CACHE_WARMUP_RESULT_TOOL)!
    const checkpoint = (options: Record<string, unknown> = {}) => tool.execute({ action: 'checkpoint', ...options }, { agent } as never)
    const finishTurn = async () => {
      h.emitSessionEvent(session, { type: 'turn/end' })
      ;(h.ctx as unknown as { emit(name: string, payload: unknown): void }).emit('agent/status', { agent, status: 'idle' })
      await vi.advanceTimersByTimeAsync(5)
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await expect(checkpoint()).resolves.toMatchObject({ armed: true })
      await finishTurn()
      expect(h.compactNow).toHaveBeenCalledTimes(1)

      await expect(checkpoint({ timing: 'turn_end' })).resolves.toMatchObject({ armed: true })
      h.setModelRequests(false)
      const cancelled = await checkpoint({ armCompaction: false })
      expect(cancelled).toMatchObject({ armed: false })
      expect(cancelled).not.toHaveProperty('reason')
      for (const options of [{}, { timing: 'turn_end' }, { timing: 'next_safe_step' }]) {
        const args = { action: 'checkpoint', ...options, handoffNotes: 'do not store' }
        const value = await checkpoint(args)
        expect(value).toMatchObject({ ok: false, error: { code: 'CHECKPOINT_DISABLED' } })
        const rendered = tool.output.render(args as never, value as never)
        expect(rendered).toMatchObject([{ text: expect.stringMatching(/refused.*settings.*scheduled nothing/i) }])
      }
      await finishTurn()
      expect(h.compactNow).toHaveBeenCalledTimes(1)

      const manual = await invokeRoute(h.routes.get(COMPACT_AFTER_TURN_PATH)!, {
        method: 'POST', url: COMPACT_AFTER_TURN_PATH, body: { sessionId: session.id, armed: true },
        headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
      })
      expect(manual.json).toMatchObject({ ok: true, value: { phase: 'armed' } })
      await expect(checkpoint()).resolves.toMatchObject({ ok: false })
      await finishTurn()
      expect(h.compactNow).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses checkpoint notices and requests but keeps hard pressure protection', async () => {
    const session = makeSession({ id: 's-notice', provider: 'kimi-code', model: 'k3' })
    const h = await mountIntegrationHarness({ sessions: [session], pluginConfig: {
      scaffoldingMode: 'full', runtimeMeter: 'always', compactOnModelRequest: false,
    } })
    h.engine.tokenMeter.tokens = 145_000
    const decision = JSON.stringify(await h.emitPreStep(session, 2))
    expect(decision).toContain('runtime-meter')
    expect(decision).not.toContain('next_safe_step')
    const tool = h.tools.get(CACHE_WARMUP_RESULT_TOOL)!
    const request = () => tool.execute({ action: 'checkpoint', timing: 'next_safe_step' }, { agent: { session } } as never)
    await expect(request()).resolves.toMatchObject({ ok: false, error: { code: 'CHECKPOINT_DISABLED' } })
    h.setModelRequests(true)
    expect(JSON.stringify(await h.emitPreStep(session, 3))).toContain('next_safe_step')
    await expect(request()).resolves.toMatchObject({ armed: true })
    h.setModelRequests(false)
    const cancel = await tool.execute({ action: 'checkpoint', timing: 'next_safe_step', armCompaction: false }, { agent: { session } } as never)
    expect(cancel).not.toHaveProperty('reason')
    await h.emitPreStep(session, 4)
    expect(h.engine.compactRegionCalls).toBe(0)
    h.engine.tokenMeter.tokens = 165_000
    await h.emitPreStep(session, 5)
    expect(h.engine.compactRegionCalls).toBe(1)
  })

  it('syncs host compaction/end failures into StepCompaction cooldown and clears on success', async () => {
    const harness = await mountIntegrationHarness({
      modelWindows: {
        'kimi-code/k3': { contextWindow: 200_000, defaultMaxTokens: 32_768 },
      },
      engineConfig: {
        thresholdRatio: 0.9,
        headroomTokens: 32_768,
        retainTail: false,
        maxPressureFailures: 3,
      },
    })
    const session = makeSession({ id: 's-fail-sync', provider: 'kimi-code', model: 'k3' })
    harness.sessionMap.set(session.id, session)
    harness.engine.tokenMeter.tokens = 165_000 // > hard watermark (0.95 * 167,232 = 158,870)

    // First pre-step patches engine via guard.
    await harness.emitPreStep(session, 1)
    expect(harness.engine.compactRegionCalls).toBe(1)

    // Simulate 3 consecutive compaction/end errors for the same route -> paused even past hard growth cooldown.
    for (let i = 0; i < 3; i += 1) {
      harness.emitSessionEvent(session, { type: 'compaction/end', data: { error: 'summary failed' } })
    }
    harness.engine.tokenMeter.tokens = 172_000
    await harness.emitPreStep(session, 2)
    expect(harness.engine.compactRegionCalls).toBe(1)

    // Successful compaction/end clears failure counter -> resumes immediately.
    harness.emitSessionEvent(session, { type: 'compaction/end', data: { summary: 'ok' } })
    harness.engine.tokenMeter.tokens = 172_000
    await harness.emitPreStep(session, 3)
    expect(harness.engine.compactRegionCalls).toBe(2)
  })

  it('allows StepCompaction compression on Responses server-managed routes while preserving provider priority', async () => {
    vi.stubEnv('DSH_CODEX_REMOTE_COMPACTION', '1')
    const harness = await mountIntegrationHarness({
      modelWindows: {
        'codex-chatgpt/gpt-5.4': { contextWindow: 272_000, defaultMaxTokens: 65_536 },
      },
    })
    const session = makeSession({ id: 's-codex-remote', provider: 'codex-chatgpt', model: 'gpt-5.4' })
    harness.sessionMap.set(session.id, session)
    harness.engine.tokenMeter.tokens = 250_000

    await harness.emitPreStep(session, 1)
    expect(harness.engine.compactRegionCalls).toBe(1)

    await harness.llm.resolveModelInfo('codex-chatgpt', 'gpt-5.4')
    const policy = harness.engine.findPolicy('codex-chatgpt', 'gpt-5.4')
    expect(policy?.thresholdRatio).toBe(0.95)
    // Synthetic policies must not be pushed into the raw array.
    const rawSome = Array.prototype.some.call(
      harness.engine.config['modelPolicies'],
      (row: TestPolicy) => row.provider === 'codex-chatgpt',
    )
    expect(rawSome).toBe(false)

    // When remote compaction is disabled, high-threshold policy is no longer synthesized.
    vi.stubEnv('DSH_CODEX_REMOTE_COMPACTION', '0')
    expect(harness.engine.findPolicy('codex-chatgpt', 'gpt-5.4')).toBeUndefined()
  })

  it('tracks claude-api serverCompaction preference synchronously across settings updates', async () => {
    const harness = await mountIntegrationHarness({
      modelWindows: {
        'claude-api/claude-sonnet-4-6': { contextWindow: 200_000, defaultMaxTokens: 32_768 },
      },
    })
    const session = makeSession({ id: 's-claude-api', provider: 'claude-api', model: 'claude-sonnet-4-6' })
    await harness.emitPreStep(session, 1)
    await harness.llm.resolveModelInfo('claude-api', 'claude-sonnet-4-6')

    // Defaults to true -> synthesizes retainTail: true on v2 engines.
    expect(harness.engine.findPolicy('claude-api', 'claude-sonnet-4-6')?.retainTail).toBe(true)

    const settingsRoute = harness.routes.get(CLAUDE_API_ROUTE_PREFIX)
    expect(settingsRoute).toBeDefined()

    const disableRes = await invokeRoute(settingsRoute!, {
      method: 'POST',
      url: `${CLAUDE_API_ROUTE_PREFIX}/settings`,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'content-type': 'application/json',
      },
      body: { serverCompaction: false },
    })
    expect(disableRes.statusCode).toBe(200)
    expect(harness.engine.findPolicy('claude-api', 'claude-sonnet-4-6')).toBeUndefined()

    const enableRes = await invokeRoute(settingsRoute!, {
      method: 'POST',
      url: `${CLAUDE_API_ROUTE_PREFIX}/settings`,
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        'content-type': 'application/json',
      },
      body: { serverCompaction: true },
    })
    expect(enableRes.statusCode).toBe(200)
    expect(harness.engine.findPolicy('claude-api', 'claude-sonnet-4-6')?.retainTail).toBe(true)
  })

  it('routes cold summarization targets directly, prevents two-hop chains, and skips warm cache', async () => {
    const streamCalls: Array<{ provider?: string; model?: string }> = []
    let remainingSub2ApiFailures = 0
    const harness = await mountIntegrationHarness({
      initialPreferences: {
        compactionRoutes: {
          'minimax-code': { provider: 'sub2api', model: 'gpt-5.4' },
        },
      },
      modelWindows: {
        'minimax-code/MiniMax-M2': { contextWindow: 200_000, defaultMaxTokens: 32_768 },
        'sub2api/gpt-5.4': { contextWindow: 272_000, defaultMaxTokens: 65_536 },
        'kimi-code/k3': { contextWindow: 200_000, defaultMaxTokens: 32_768 },
      },
      streamBehavior: (opts) => {
        streamCalls.push({ provider: opts.provider, model: opts.model })
        if (remainingSub2ApiFailures > 0 && opts.provider === 'sub2api') {
          remainingSub2ApiFailures -= 1
          return (async function* () {
            throw new Error('upstream cold target error')
          })()
        }
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    })

    const patchSession = makeSession({ id: 's-patch-engine', provider: 'minimax-code', model: 'MiniMax-M2' })
    const warmSessionId = 's-warm-origin'
    const coldSessionId = 's-cold-origin'
    const expiredSessionId = 's-expired-origin'
    trackedSessions.push(warmSessionId, coldSessionId, expiredSessionId)
    const warmSession = makeSession({ id: warmSessionId, provider: 'minimax-code', model: 'MiniMax-M2' })
    const coldSession = makeSession({ id: coldSessionId, provider: 'minimax-code', model: 'MiniMax-M2' })
    const expiredSession = makeSession({ id: expiredSessionId, provider: 'minimax-code', model: 'MiniMax-M2' })

    // Patch engine with a separate session and observe target window.
    await harness.emitPreStep(patchSession, 1)
    await harness.llm.resolveModelInfo('sub2api', 'gpt-5.4')
    await harness.llm.resolveModelInfo('minimax-code', 'MiniMax-M2')

    // 1. Warm origin session skips direct cold injection.
    recordCacheWarmupUsage({
      sessionId: warmSessionId,
      provider: 'minimax-code',
      model: 'MiniMax-M2',
      inputTokens: 1000,
      cacheReadTokens: 20_000,
      outputTokens: 100,
      totalTokens: 21_100,
      at: Date.now(),
    })
    await harness.engine.summarize({ messages: [] }, { id: warmSessionId, session: warmSession })
    expect(harness.engine.summarizeCalls[0]?.policy?.summarizationProvider).toBeUndefined()

    // 2. Cold origin session injects target and notes direct route on clean finish.
    streamCalls.length = 0
    await harness.engine.summarize({ messages: [] }, { id: coldSessionId, session: coldSession })
    expect(harness.engine.summarizeCalls[1]?.policy).toMatchObject({
      summarizationProvider: 'sub2api',
      summarizationModel: 'gpt-5.4',
    })
    expect(streamCalls).toEqual([{ provider: 'sub2api', model: 'gpt-5.4' }])
    expect(harness.routeHandle()?.status()).toMatchObject({
      kind: 'routed',
      provider: 'sub2api',
      model: 'gpt-5.4',
      imagesProjected: false,
    })

    // 2b. Expired-TTL session (even after a pre-step meter sample) injects direct cold target.
    await harness.emitPreStep(expiredSession, 1)
    recordCacheWarmupUsage({
      sessionId: expiredSessionId,
      provider: 'minimax-code',
      model: 'MiniMax-M2',
      inputTokens: 1000,
      cacheReadTokens: 20_000,
      outputTokens: 100,
      totalTokens: 21_100,
      at: Date.now() - 2 * 60 * 60_000,
    })
    await harness.engine.summarize({ messages: [] }, { id: expiredSessionId, session: expiredSession })
    expect(harness.engine.summarizeCalls[2]?.policy).toMatchObject({
      summarizationProvider: 'sub2api',
      summarizationModel: 'gpt-5.4',
    })

    // 3. Two-hop target chain (kimi-code -> minimax-code -> sub2api) does NOT inject direct target.
    await harness.updatePreferences({
      compactionRoute: { provider: 'minimax-code', model: 'MiniMax-M2' },
      compactionRoutes: { 'minimax-code': { provider: 'sub2api', model: 'gpt-5.4' } },
    })
    const chainedSession = makeSession({ id: 's-chain-cold', provider: 'kimi-code', model: 'k3' })
    await harness.engine.summarize({ messages: [] }, { id: chainedSession.id, session: chainedSession })
    expect(harness.engine.summarizeCalls[3]?.policy?.summarizationProvider).toBeUndefined()

    // 4. When cold target keeps failing, guard retries origin without injection and route records fell-back.
    await harness.updatePreferences({
      compactionRoute: null,
      compactionRoutes: { 'minimax-code': { provider: 'sub2api', model: 'gpt-5.4' } },
    })
    const retrySession = makeSession({ id: 's-retry-cold', provider: 'minimax-code', model: 'MiniMax-M2' })
    streamCalls.length = 0
    remainingSub2ApiFailures = 2
    await harness.engine.summarize({ messages: [] }, { id: retrySession.id, session: retrySession })
    expect(harness.engine.summarizeCalls.at(-2)?.policy?.summarizationProvider).toBe('sub2api')
    expect(harness.engine.summarizeCalls.at(-1)?.policy?.summarizationProvider).toBeUndefined()
    expect(streamCalls.at(-1)).toEqual({ provider: 'minimax-code', model: 'MiniMax-M2' })
    expect(harness.routeHandle()?.status()).toMatchObject({
      kind: 'fell-back',
      provider: 'minimax-code',
      model: 'MiniMax-M2',
      reason: 'upstream cold target error',
    })
  })

  it('prunes losslessly before context-overflow recovery except on thinking-signature protected providers', async () => {
    const rootPrune = vi.fn(async () => ({ pruned: [], charsRemoved: 0 }))
    const scopedPrune = vi.fn(async () => ({ pruned: [], charsRemoved: 0 }))
    const harness = await mountIntegrationHarness({
      rootPruner: { pruneSessionLossless: rootPrune },
    })

    const probe = makeSession({ id: 's-probe', provider: 'kimi-code', model: 'k3' })
    await harness.emitPreStep(probe, 1)

    for (const protectedProvider of ['claude-api', 'claude-subscription', 'claude', 'anthropic']) {
      const session = makeSession({ id: `s-${protectedProvider}`, provider: protectedProvider, model: 'claude-sonnet-4-6' })
      await harness.engine.compactIfNeeded({ id: session.id, session }, 'context-overflow', new AbortController().signal)
    }
    for (const missingProvider of ['', '   ']) {
      const session = makeSession({ id: `s-missing-${missingProvider.length}`, provider: missingProvider, model: 'unknown' })
      await harness.engine.compactIfNeeded({ id: session.id, session }, 'context-overflow', new AbortController().signal)
    }
    expect(rootPrune).not.toHaveBeenCalled()
    expect(scopedPrune).not.toHaveBeenCalled()

    // Unprotected provider uses root pruner with bypassProviderSkip and refStore.
    const rootSession = makeSession({ id: 's-kimi-overflow', provider: 'kimi-code', model: 'k3' })
    await harness.engine.compactIfNeeded({ id: rootSession.id, session: rootSession }, 'context-overflow', new AbortController().signal)
    expect(rootPrune).toHaveBeenCalledTimes(1)
    expect(rootPrune).toHaveBeenCalledWith(
      rootSession,
      expect.objectContaining({
        bypassProviderSkip: true,
        refStore: expect.objectContaining({ put: expect.any(Function) }),
      }),
    )

    // Session-scoped pruner takes precedence over root pruner.
    const scopedCtx = { get: (name: string) => name === PRUNER_SERVICE_NAME ? { pruneSessionLossless: scopedPrune } : undefined }
    const scopedSession = makeSession({ id: 's-scoped-overflow', provider: 'deepseek', model: 'deepseek-chat', ctx: scopedCtx })
    await harness.engine.compactIfNeeded({ id: scopedSession.id, session: scopedSession }, 'context-overflow', new AbortController().signal)
    expect(scopedPrune).toHaveBeenCalledTimes(1)
    expect(rootPrune).toHaveBeenCalledTimes(1)
  })

  it('wires minSafeOutputTokens in StepCompaction and maxSoftTokens in context-breakdown route', async () => {
    const bigSession = makeSession({
      id: 's-big-frontier',
      provider: 'claude-api',
      model: 'claude-opus-5-5',
      maxTokens: 64_000,
      events: [
        {
          type: 'user/message',
          seq: 1,
          time: 1000,
          data: { message: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(1_056_000) }] } },
        },
      ],
    })
    const harness = await mountIntegrationHarness({
      sessions: [bigSession],
      modelWindows: {
        'kimi-code/k3': { contextWindow: 200_000, defaultMaxTokens: 32_768 },
        'claude-api/claude-opus-5-5': { contextWindow: 1_000_000, defaultMaxTokens: 64_000 },
      },
      engineConfig: {
        thresholdRatio: 0.99,
        headroomTokens: 8_192,
        retainTail: false,
        maxTokens: 65_536,
        minSummaryTokens: 16_384,
      },
    })

    // Warm readCachedModelLimits for kimi-code/k3 (200K, reserved=32,768 -> minSafeOutputTokens=24,576 -> hardCap=175,424).
    const stepSession = makeSession({ id: 's-safe-output', provider: 'kimi-code', model: 'k3' })
    harness.engine.tokenMeter.tokens = 100_000
    await harness.emitPreStep(stepSession, 1)
    await new Promise(resolve => setImmediate(resolve))
    // Now cache is warm; rawHard = 0.95 * 191,808 = 182,217. tokens = 176,000 hits safe output clamp (175,424).
    harness.engine.tokenMeter.tokens = 176_000
    await harness.emitPreStep(stepSession, 2)
    expect(harness.engine.compactRegionCalls).toBe(1)

    // Trigger context-breakdown route for 1M frontier session (~330K tokens > 320K maxSoftTokens, < 585K ratio soft).
    const breakdownRoute = harness.routes.get(RUNTIME_CONTEXT_BREAKDOWN_PATH)
    expect(breakdownRoute).toBeDefined()
    const first = await invokeRoute(breakdownRoute!, {
      method: 'GET',
      url: `${RUNTIME_CONTEXT_BREAKDOWN_PATH}?sessionId=${bigSession.id}`,
    })
    expect(first.statusCode).toBe(200)
    await new Promise(resolve => setImmediate(resolve))
    const second = await invokeRoute(breakdownRoute!, {
      method: 'GET',
      url: `${RUNTIME_CONTEXT_BREAKDOWN_PATH}?sessionId=${bigSession.id}`,
    })
    expect(second.statusCode).toBe(200)
    const body = second.json as {
      ok: boolean
      value: { selected?: { summary: { watermarkStatus?: string; estimatedContextTokens: number } } }
    }
    expect(body.ok).toBe(true)
    expect(body.value.selected?.summary.estimatedContextTokens).toBe(330_000)
    expect(body.value.selected?.summary.watermarkStatus).toBe('soft-milestone')
  })
})
