import { describe, expect, it, vi } from 'vitest'
import { createDiscoveryDefinitions } from '../../src/host/runtime/codemode/discovery.ts'
import { createRules } from '../../src/host/runtime/codemode/rules.ts'
import { createTransportDefinition, type CallToolRequest, type CodemodeHost } from '../../src/host/runtime/codemode/transport.ts'
import { createRetention } from '../../src/host/runtime/codemode/retention.ts'
import { apply as applyCodemode } from '../../src/entries/codemode.ts'
import { registerClinePassTools } from '../../src/host/providers/cline-pass/tools.ts'
import { createMinimaxMediaTools, MINIMAX_GENERATE_IMAGE_TOOL_NAME, MINIMAX_LIST_VOICES_TOOL_NAME } from '../../src/host/providers/minimax-code/media-tool.ts'
import { resolveDispatchPreset, resolveReversePreset, TOOL_DOCUMENT_PACKAGE, TOOL_PLUGIN_MANAGER_PACKAGE, TOOL_SCHEDULE_PACKAGE } from '../../src/host/runtime/presets/agent-preset.ts'
import { apply as applyPlanModePipeline } from '../../src/entries/plan-mode-pipeline.ts'
import { PlanModeController } from '../../src/entries/plan-mode.ts'
import { createDispatchLedgerTool } from '../../src/host/runtime/dispatch-ledger/tool.ts'
import { createProgressUpdateTool } from '../../src/host/runtime/progress-updates/tool.ts'
import { createCacheWarmupResultTool } from '../../src/host/runtime/cache-warmup/result-tool.ts'
import { createReverseTool } from '../../src/host/runtime/reverse/tool.ts'
import { derivesFromTool, withToolEnvironment } from '../../src/host/common/tool-environment-compat.ts'
import { cacheWarmupNavigationIntentOf } from '../../src/host/runtime/cache-warmup/retrieval-intent.ts'
import { isRealUserMessage } from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'
import { readSubagentCatalog } from '../../src/client/features/subagent/subagent-card-controller.ts'
import { appendSessionRecord, evaluateSessionState, latestRecordData, type SessionStateDefinitionCompat } from '../../src/host/runtime/session-records.ts'
import { TURN_SETTLEMENT_RECORD } from '../../src/host/runtime/turn-settlement/index.ts'
import { createTestSession, testSessionDataFor } from './_helpers/create-test-session.ts'

describe('DSH 0.2.3-alpha.4 跨代兼容桥接', () => {
  it('appendSessionRecord 可在当前世代真实 Session 上写入 ignorable 插件记录', () => {
    const session = createTestSession('alpha4-record-test')
    const payload = { version: 1, turn: 1, status: 'done', pending: [] }
    expect(appendSessionRecord(session, TURN_SETTLEMENT_RECORD, payload as never)).toBe(true)
    const events = session.snapshotEvents()
    expect(latestRecordData(events, TURN_SETTLEMENT_RECORD)).toEqual(payload)
  })

  it('readSubagentCatalog 优先走 remote.models.catalog() 并避免裸读未注入属性', async () => {
    const modelsCatalog = vi.fn(async () => ({
      ok: true,
      value: { groups: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }], failures: [] },
    }))
    const legacyCatalog = vi.fn(async () => ({
      ok: true,
      value: { groups: [{ id: 'old', name: 'Old', models: [{ id: 'om', name: 'OM' }] }], failures: [] },
    }))
    const newCtx = {
      get(name: string) {
        if (name === 'remote.models') return { catalog: modelsCatalog }
        if (name === 'remote') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'models') throw new Error('cannot get property "remote.models" without inject')
              if (prop === 'session') return { modelCatalog: legacyCatalog }
              return undefined
            },
          })
        }
        return undefined
      },
    }
    const newResult = await readSubagentCatalog(newCtx)
    expect(newResult.ok).toBe(true)
    expect(newResult.groups.map(group => group.provider)).toEqual(['p1'])
    expect(modelsCatalog).toHaveBeenCalledTimes(1)
    expect(legacyCatalog).not.toHaveBeenCalled()

    const legacyCtx = {
      get(name: string) {
        if (name === 'remote') {
          return new Proxy({}, {
            get(_t, prop) {
              if (prop === 'models') throw new Error('cannot get property "remote.models" without inject')
              if (prop === 'session') return { modelCatalog: legacyCatalog }
              return undefined
            },
          })
        }
        return undefined
      },
    }
    const legacyResult = await readSubagentCatalog(legacyCtx)
    expect(legacyResult.ok).toBe(true)
    expect(legacyResult.groups.map(group => group.provider)).toEqual(['old'])
    expect(legacyCatalog).toHaveBeenCalledTimes(1)
  })

  it('retrieval-intent 与 isRealUserMessage 均跳过 session-auto-resume 合成续跑消息', () => {
    const continuation = {
      role: 'user',
      content: [{
        type: 'text',
        text: 'The Harness was restarted while you were working in this session. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped.',
      }],
      source: { kind: 'session-auto-resume' },
    }
    expect(isRealUserMessage(continuation)).toBe(false)
    const agent = {
      session: {
        events: [
          { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '定位 auth token 刷新逻辑在哪里' }], source: { kind: 'user' } } },
          { type: 'user/message', data: continuation },
        ],
      },
    }
    expect(cacheWarmupNavigationIntentOf(agent)).toBe(true)
  })

  it('derivesFromTool 沿 origin 链识别包装后的工具定义且防环', () => {
    const base = { name: 'code_run' }
    const wrapped = { name: 'code_run', origin: base }
    const twice = { name: 'code_run', origin: wrapped }
    const other = { name: 'code_run' }
    const cyclic: Record<string, unknown> = { name: 'loop' }
    cyclic['origin'] = cyclic
    expect(derivesFromTool(base, base)).toBe(true)
    expect(derivesFromTool(wrapped, base)).toBe(true)
    expect(derivesFromTool(twice, base)).toBe(true)
    expect(derivesFromTool(other, base)).toBe(false)
    expect(derivesFromTool(cyclic, base)).toBe(false)

    const tagged = withToolEnvironment({ name: 'sample' }, 'independent') as { name: string; environment?: string; host?: string }
    expect(tagged.environment).toBe('independent')
    expect(tagged.host).toBe('independent')
  })

  it('协调/规划/发现工具声明 environment: independent，code_run 声明 bound 并透传 token/environment', async () => {
    const rules = createRules({})
    const discovery = createDiscoveryDefinitions(rules, () => [], () => [])
    expect(discovery.every(def => (def as { environment?: string }).environment === 'independent')).toBe(true)

    const captured: CallToolRequest[] = []
    const host: CodemodeHost = {
      catalog: () => [{ name: 'read', description: 'read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      runtime: () => ({
        language: 'typescript',
        programFormat: 'function-body',
        async run(request) {
          const ns = request.bindings[0] as { functions: { read: (args: unknown) => Promise<unknown> } }
          await ns.functions.read({ path: 'README.md' })
          return { output: [{ type: 'text', text: 'ok' }] }
        },
      }),
      stateOwner: agent => (agent as object) ?? {},
      releaseOwner: async () => undefined,
      async callTool(request) {
        captured.push(request)
        return { value: { content: 'hi' } }
      },
    }
    const transport = createTransportDefinition(host, rules)
    expect((transport as { environment?: string }).environment).toBe('bound')

    const outerToken = Symbol('outer-token')
    const remoteEnv = { id: 'ssh-dev', cwd: '/srv/app' }
    await transport.execute(
      { code: 'await tools.read({ path: "README.md" })' },
      {
        callId: 'call-1',
        rootCallId: 'root-1',
        signal: new AbortController().signal,
        token: outerToken,
        environment: remoteEnv,
      },
    )
    expect(captured).toHaveLength(1)
    expect(captured[0]?.rootCallId).toBe('root-1')
    expect(captured[0]?.token).toBe(outerToken)
    expect(captured[0]?.environment).toBe(remoteEnv)

    const ledgerTool = createDispatchLedgerTool({ getState: () => undefined, readConfig: () => ({ enabled: true }) } as never)
    expect((ledgerTool as { environment?: string }).environment).toBe('independent')

    const progressTool = createProgressUpdateTool({ isEnabled: () => true })
    expect((progressTool as { environment?: string }).environment).toBe('independent')

    const warmupTool = createCacheWarmupResultTool({
      store: {} as never,
      provider: 'kimi-code',
      routeOf: () => ({}) as never,
    })
    expect((warmupTool as { environment?: string }).environment).toBe('independent')

    const reverseTool = createReverseTool()
    expect((reverseTool as { environment?: string }).environment).toBe('independent')

    const pipelineRegistered: unknown[] = []
    const pipelineTools = {
      register: (def: unknown) => {
        pipelineRegistered.push(def)
        return () => undefined
      },
    }
    applyPlanModePipeline({
      inject: (_deps: unknown, cb: (inner: unknown) => void) => cb({}),
      get: (name: string) => (name === 'tools' ? pipelineTools : name === 'planMode' ? { set: () => 'committed' } : undefined),
      effect: (fn: () => unknown) => fn(),
      logger: { info: () => undefined, warn: () => undefined },
    } as never)
    expect(pipelineRegistered).toHaveLength(2)
    expect(pipelineRegistered.every(def => (def as { environment?: string }).environment === 'independent')).toBe(true)

    const planRegistered: unknown[] = []
    const controller = new PlanModeController({
      tools: {
        register: (def: unknown) => {
          planRegistered.push(def)
          return () => undefined
        },
      },
      sessionProjections: { register: async () => () => undefined },
      on: () => () => undefined,
      get: () => undefined,
      effect: (fn: () => unknown) => fn(),
      logger: { info: () => undefined, warn: () => undefined },
      reflect: { provide: () => undefined },
    } as never, { section: 'PLAN' })
    const exitDef = (controller as unknown as { exitDefinition(): { environment?: string } }).exitDefinition()
    expect(exitDef.environment).toBe('independent')
  })

  it('codemode 的 tools:sdk 系统段在 tool-environment 派生副本（origin 链）下仍正常输出', () => {
    const registered: Array<{ name?: string }> = []
    let sdkSection: { text: (ctx?: unknown) => string } | undefined
    const tools = {
      register: (def: { name?: string }) => {
        registered.push(def)
        return () => undefined
      },
      setRoot: () => () => undefined,
      execute: async () => ({ results: [] }),
      get: () => undefined as unknown,
    }
    const systemPrompt = {
      getSectionOrder: () => 5000,
      section: (def: { text: (ctx?: unknown) => string }) => {
        sdkSection = def
        return () => undefined
      },
    }
    applyCodemode({
      tools,
      systemPrompt,
      get: (name: string) => (name === 'systemPrompt' ? systemPrompt : undefined),
      effect: () => undefined,
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    }, {})

    const transportDef = registered.find(def => def.name === 'code_run')
    expect(transportDef).toBeDefined()
    expect(sdkSection).toBeDefined()

    const derived = { ...transportDef, origin: transportDef }
    const textWithDerivedStep = sdkSection!.text({
      toolStep: {
        declares: (def: unknown) => def === derived,
        declarations: [derived],
      },
    })
    expect(textWithDerivedStep).toContain('code_run')

    const textWithUnrelatedStep = sdkSection!.text({
      toolStep: {
        declares: () => false,
        declarations: [{ name: 'other' }],
      },
    })
    expect(textWithUnrelatedStep).toBe('')
  })

  it('codemode 在真实 ToolExecutionPipeline 下向远端环境子调用传递 parent.token 与 parent.environment', async () => {
    const toolsPkg = '@deepseek-ai/dsh-tools'
    const mod = await import(toolsPkg) as Record<string, unknown>
    const ToolsService = mod['ToolsService'] as (new (ctx: unknown) => unknown) | undefined
    if (typeof ToolsService !== 'function') return
    const { Context } = await import('@deepseek-ai/cordis')
    const root = new Context()
    root.plugin(ToolsService as never, {} as never)
    const tools = root.get('tools') as {
      register(def: unknown): () => void
      setRoot?(reg: unknown): () => void
      setHosts?(reg: unknown): () => void
      setEnvironments?(reg: unknown): () => void
      get(name: string, scope?: object): unknown
      getAll(scope?: object): readonly unknown[]
    } | undefined
    if (tools === undefined || typeof tools.setRoot !== 'function'
      || (typeof tools.setHosts !== 'function' && typeof tools.setEnvironments !== 'function')) return

    let observedParent: unknown
    let observedEnvironment: unknown
    let observedHost: unknown
    tools.register({
      name: 'remote_echo',
      environment: 'bound',
      host: 'bound',
      description: 'echo in remote env',
      parameters: { type: 'object', additionalProperties: false, properties: { value: { type: 'string' } } },
      execute: async (args: { value?: string }, exec: { parent?: unknown; environment?: unknown; host?: unknown }) => {
        observedParent = exec.parent
        observedEnvironment = exec.environment
        observedHost = exec.host
        return { echoed: args.value ?? '' }
      },
    })
    root.provide('ptcRuntime', {
      language: 'typescript',
      programFormat: 'function-body',
      async run(request: { bindings: Array<{ functions: { remote_echo: (args: unknown) => Promise<unknown> } }> }) {
        const res = await request.bindings[0]!.functions.remote_echo({ value: 'ssh-ok' })
        return { output: [{ type: 'text' as const, text: JSON.stringify(res) }] }
      },
    } as never)
    root.provide('systemPrompt', {
      getSectionOrder: () => 5000,
      section: () => () => undefined,
    } as never)

    const pluginCtx = root.extend()
    applyCodemode(pluginCtx, {})

    const remoteEnv = { id: 'ssh-box', cwd: '/workspace/app' }
    const outerToken = Symbol('outer-exec-token')
    const codeRun = tools.get('code_run') as {
      execute(args: unknown, exec: unknown): Promise<{ logs: string[] }>
    }
    const result = await codeRun.execute(
      { code: 'await tools.remote_echo({ value: "ssh-ok" })' },
      {
        callId: 'outer-1',
        rootCallId: 'outer-1',
        signal: new AbortController().signal,
        token: outerToken,
        environment: remoteEnv,
        host: remoteEnv,
      },
    )
    expect(result.logs.join('')).toContain('ssh-ok')
    if (typeof tools.setHosts === 'function') {
      expect(observedParent).toEqual({ token: outerToken, host: remoteEnv })
      expect(observedHost).toEqual(remoteEnv)
    } else {
      expect(observedParent).toEqual({ token: outerToken, environment: remoteEnv })
      expect(observedEnvironment).toEqual(remoteEnv)
    }
  })

  it('cline_pass_* 全部 5 个工具与 minimax_list_voices 声明 environment: independent，本地媒体工具保持默认', () => {
    const clineRegistered: Array<{ name?: string; environment?: string }> = []
    registerClinePassTools({
      tools: {
        register: (def: { name?: string; environment?: string }) => {
          clineRegistered.push(def)
          return () => undefined
        },
      },
    } as never, {
      settings: {} as never,
      accountPool: {} as never,
      store: {} as never,
      engine: {} as never,
      status: async () => ({}) as never,
      serving: () => true,
    })
    expect(clineRegistered).toHaveLength(5)
    expect(clineRegistered.every(def => def.environment === 'independent')).toBe(true)

    const minimaxTools = createMinimaxMediaTools({} as never, { pool: {} as never }) as Array<{ name: string; environment?: string }>
    const voiceTool = minimaxTools.find(tool => tool.name === MINIMAX_LIST_VOICES_TOOL_NAME)
    const imageTool = minimaxTools.find(tool => tool.name === MINIMAX_GENERATE_IMAGE_TOOL_NAME)
    expect(voiceTool?.environment).toBe('independent')
    expect(imageTool?.environment).toBeUndefined()
  })

  it('evaluateSessionState 在真实 Session 与旧代/测试桩上均按增量折叠且截断时自动重算', () => {
    let realApplies = 0
    const countDef: SessionStateDefinitionCompat<'test/count', number> = {
      key: 'test/count',
      init: () => 0,
      apply: (state) => {
        realApplies += 1
        return state + 1
      },
    }
    const session = createTestSession('alpha4-eval-state')
    expect(evaluateSessionState(session, countDef, testSessionDataFor(session))).toBe(0)
    expect(appendSessionRecord(session, TURN_SETTLEMENT_RECORD, { version: 1, turn: 1 } as never)).toBe(true)
    expect(evaluateSessionState(session, countDef, testSessionDataFor(session))).toBe(1)
    expect(realApplies).toBe(1)
    expect(evaluateSessionState(session, countDef, testSessionDataFor(session))).toBe(1)
    expect(realApplies).toBe(1)
    expect(appendSessionRecord(session, TURN_SETTLEMENT_RECORD, { version: 1, turn: 2 } as never)).toBe(true)
    expect(evaluateSessionState(session, countDef, testSessionDataFor(session))).toBe(2)
    expect(realApplies).toBe(2)

    let stubApplies = 0
    const stubDef: SessionStateDefinitionCompat<'test/stub-sum', number> = {
      key: 'test/stub-sum',
      init: () => 0,
      apply: (state, event) => {
        stubApplies += 1
        return state + Number((event as { value?: number }).value ?? 0)
      },
    }
    const stubEvents: Array<{ value: number }> = [{ value: 2 }, { value: 3 }]
    const stubSession = { events: stubEvents }
    expect(evaluateSessionState(stubSession, stubDef)).toBe(5)
    expect(stubApplies).toBe(2)
    expect(evaluateSessionState(stubSession, stubDef)).toBe(5)
    expect(stubApplies).toBe(2)
    stubEvents.push({ value: 4 })
    expect(evaluateSessionState(stubSession, stubDef)).toBe(9)
    expect(stubApplies).toBe(3)
    // 截断/替换历史后必须自动重算，不能返回脏缓存
    stubEvents.length = 1
    expect(evaluateSessionState(stubSession, stubDef)).toBe(2)
    expect(stubApplies).toBe(4)
  })

  it('codemode 在 workspace-root/change 时中止在飞程序、保留触发切换的子调用结果并释放空闲/受影响 owner', async () => {
    const released: object[] = []
    let releaseGate: (() => void) | undefined
    const runtime = {
      language: 'typescript' as const,
      programFormat: 'function-body' as const,
      retainsState: true,
      async release(owner: object) {
        if (releaseGate !== undefined) {
          await new Promise<void>(resolve => {
            const done = releaseGate!
            releaseGate = undefined
            resolve()
            done()
          })
        }
        released.push(owner)
      },
      async run(request: {
        readonly signal?: AbortSignal
        readonly bindings: readonly unknown[]
      }) {
        const ns = request.bindings[0] as { functions: { switch_root: (args: unknown) => Promise<unknown> } }
        const res = await ns.functions.switch_root({ cwd: '/repo-b' })
        if (request.signal?.aborted) {
          return { output: [], error: { kind: 'abort' as const, message: 'aborted' } }
        }
        return { output: [{ type: 'text' as const, text: JSON.stringify(res) }] }
      },
    }
    const retention = createRetention(() => runtime)
    const rules = createRules({})
    const session = { id: 'ws-session-1' }
    const agent = { session }
    let subCallAborted = false
    const deferred: unknown[] = []

    const host: CodemodeHost = {
      catalog: () => [{ name: 'switch_root', description: 'change cwd', parameters: { type: 'object', properties: { cwd: { type: 'string' } } } }],
      runtime: () => runtime,
      stateOwner: a => retention.owner(a),
      releaseOwner: owner => retention.release(owner),
      trackRun: run => retention.trackRun(run),
      runAuthority: async () => ({ sandboxPolicy: { workspaceRoot: '/repo-a' } }),
      async callTool(request) {
        retention.cancelOnModeChange(session, { type: 'workspace-root/change', data: { cwd: '/repo-b' } })
        subCallAborted = request.signal.aborted
        return { value: { switched: true }, additionalContexts: [{ type: 'switched-note', cwd: '/repo-b' }] }
      },
    }
    const transport = createTransportDefinition(host, rules)
    await expect(transport.execute(
      { code: 'await tools.switch_root({ cwd: "/repo-b" })' },
      {
        callId: 'ws-call-1',
        rootCallId: 'ws-call-1',
        agent,
        signal: new AbortController().signal,
        deferContext: msg => deferred.push(msg),
      },
    )).rejects.toThrow(/workspace root changed/i)
    expect(subCallAborted).toBe(false)
    expect(deferred).toEqual([{ type: 'switched-note', cwd: '/repo-b' }])
    expect(released).toEqual([agent])
    expect(retention.isActive(session)).toBe(false)

    const idleOwner = retention.owner(agent)
    expect(idleOwner).toBe(agent)
    let idleDone = false
    releaseGate = () => { idleDone = true }
    retention.cancelOnModeChange(session, { type: 'workspace-root/change', data: { cwd: '/repo-c' } })
    await retention.awaitIdleRelease(agent)
    expect(idleDone).toBe(true)
    expect(released).toHaveLength(2)
  })

  it('codemode 响应 ptc-runtime/state-lost 与 firstLiveSeq > 0，在 agent/pre-step 投递提醒且不重复 reset 注入', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const registered = new Map<string, { name: string; execute?: (args: unknown, exec: unknown) => Promise<unknown> }>()
    let releaseCalls = 0
    let onStateLost: ((loss: { runtime: unknown; owner: unknown }) => void) | undefined
    const runtime = {
      language: 'typescript' as const,
      programFormat: 'function-body' as const,
      retainsState: true,
      async run() {
        return { output: [{ type: 'text', text: 'ok' }] }
      },
      async release(owner: object) {
        releaseCalls += 1
        onStateLost?.({ runtime, owner })
      },
    }
    let providedExecutor: { reset?(agent: unknown): Promise<void> } | undefined
    const tools = {
      register: (def: { name: string; execute?: (args: unknown, exec: unknown) => Promise<unknown> }) => {
        registered.set(def.name, def)
        return () => undefined
      },
      setRoot: (reg: { reset?(agent: unknown): Promise<void> }) => {
        providedExecutor = reg
        return () => undefined
      },
      execute: async () => ({ results: [] }),
      get: (name: string) => registered.get(name),
    }
    applyCodemode({
      tools,
      ptcRuntime: runtime,
      get: (name: string) => (name === 'ptcRuntime' ? runtime : undefined),
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        if (event === 'ptc-runtime/state-lost') onStateLost = fn as typeof onStateLost
        return () => undefined
      },
      effect: () => undefined,
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    }, {})

    const preStep = listeners.get('agent/pre-step')?.[0]
    const sessionEvent = listeners.get('session/event')?.[0]
    expect(preStep).toBeDefined()
    expect(sessionEvent).toBeDefined()

    const seededAgent = { session: { id: 'seeded-1', firstLiveSeq: 3, header: { isSeeded: true } } }
    const nextMock = vi.fn(async () => ({ kind: 'enter', messages: [] }))
    const d1 = await preStep!({ agent: seededAgent }, nextMock) as { kind: string; messages: Array<{ id?: string; content: Array<{ text?: string }> }> }
    expect(nextMock).toHaveBeenCalledTimes(1)
    expect(d1.messages).toHaveLength(1)
    expect(d1.messages[0]?.content[0]?.text).toContain('<system-reminder>')
    expect(d1.messages[0]?.content[0]?.text).toContain('parent session has its own environment')

    sessionEvent!(seededAgent.session, { type: 'user/message', data: { id: d1.messages[0]?.id } })
    const d2 = await preStep!({ agent: seededAgent }, async () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
    expect(d2.messages).toHaveLength(0)

    const inject = vi.fn()
    const liveAgent = { session: { id: 'live-1', firstLiveSeq: 0 }, inject }
    await registered.get('code_run')!.execute!({ code: 'return 1' }, {
      callId: 'c1',
      rootCallId: 'c1',
      agent: liveAgent,
      signal: new AbortController().signal,
    })
    await providedExecutor!.reset!(liveAgent)
    expect(releaseCalls).toBe(1)
    expect(inject).not.toHaveBeenCalled()

    const d3 = await preStep!({ agent: liveAgent }, async () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text?: string }> }> }
    expect(d3.messages).toHaveLength(1)
    expect(d3.messages[0]?.content[0]?.text).toContain('fresh persistent PTC environment')
  })

  it('codemode 常驻空闲释放发出 ptc-runtime/state-lost 并在下一轮 pre-step 投递一次重置提醒', async () => {
    vi.useFakeTimers()
    try {
      const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
      const registered = new Map<string, { name: string; execute?: (args: unknown, exec: unknown) => Promise<unknown> }>()
      const externalLoss: Array<{ owner?: unknown }> = []
      let onStateLostInternal: ((loss: { runtime: unknown; owner: unknown }) => void) | undefined
      const runtime = {
        language: 'typescript' as const,
        programFormat: 'scoped-repl' as const,
        retainsState: true,
        async run() { return { output: [{ type: 'text', text: 'ok' }] } },
        async release() {},
      }
      const tools = {
        register: (def: { name: string; execute?: (args: unknown, exec: unknown) => Promise<unknown> }) => {
          registered.set(def.name, def)
          return () => undefined
        },
        setRoot: () => () => undefined,
        execute: async () => ({ results: [] }),
        get: (name: string) => registered.get(name),
      }
      const ctx = {
        tools,
        ptcRuntime: runtime,
        get: (name: string) => (name === 'ptcRuntime' ? runtime : undefined),
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          if (event === 'ptc-runtime/state-lost') onStateLostInternal = fn as typeof onStateLostInternal
          return () => undefined
        },
        emit: (event: string, data: unknown) => {
          if (event === 'ptc-runtime/state-lost') externalLoss.push(data as { owner?: unknown })
          for (const fn of listeners.get(event) ?? []) fn(data)
        },
        effect: () => undefined,
        logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
      }
      applyCodemode(ctx as never, { retainedIdleTimeoutMs: 1_000 })
      // Register an external host listener after apply so we also verify emitted events reach non-plugin subscribers.
      expect(onStateLostInternal).toBeDefined()

      const preStep = listeners.get('agent/pre-step')?.[0] as ((payload: unknown, next: () => Promise<unknown>) => Promise<{ messages: Array<{ id?: string; content: Array<{ text?: string }> }> }>) | undefined
      const sessionEvent = listeners.get('session/event')?.[0]
      expect(preStep).toBeDefined()
      expect(sessionEvent).toBeDefined()

      const agent = { session: { id: 'idle-loss-live', firstLiveSeq: 0 } }
      await registered.get('code_run')!.execute!({ code: 'const v = 42' }, {
        callId: 'c-idle-loss',
        rootCallId: 'c-idle-loss',
        agent,
        signal: new AbortController().signal,
      })
      await vi.advanceTimersByTimeAsync(1_000)

      const d1 = await preStep!({ agent }, async () => ({ kind: 'enter', messages: [] }))
      expect(d1.messages).toHaveLength(1)
      expect(d1.messages[0]?.content[0]?.text).toContain('<system-reminder>')
      expect(d1.messages[0]?.content[0]?.text).toContain('fresh persistent PTC environment')
      expect(isRealUserMessage(d1.messages[0] as never)).toBe(false)
      expect(externalLoss.some((loss) => loss.owner === agent)).toBe(true)

      sessionEvent!(agent.session, { type: 'user/message', data: { id: d1.messages[0]?.id } })
      const d2 = await preStep!({ agent }, async () => ({ kind: 'enter', messages: [] }))
      expect(d2.messages).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('codemode 在本地子调用（无 environment）下也向真实 ToolExecutionPipeline 传递 parent.token', async () => {
    const toolsPkg = '@deepseek-ai/dsh-tools'
    const mod = await import(toolsPkg) as Record<string, unknown>
    const ToolsService = mod['ToolsService'] as (new (ctx: unknown) => unknown) | undefined
    if (typeof ToolsService !== 'function') return
    const { Context } = await import('@deepseek-ai/cordis')
    const root = new Context()
    root.plugin(ToolsService as never, {} as never)
    const tools = root.get('tools') as {
      register(def: unknown): () => void
      setRoot?(reg: unknown): () => void
      setHosts?(reg: unknown): () => void
      setEnvironments?(reg: unknown): () => void
      get(name: string, scope?: object): unknown
    } | undefined
    if (tools === undefined || typeof tools.setRoot !== 'function') return

    let observedParent: unknown
    tools.register({
      name: 'local_echo',
      description: 'echo locally',
      parameters: { type: 'object', additionalProperties: false, properties: { value: { type: 'string' } } },
      execute: async (args: { value?: string }, exec: { parent?: unknown }) => {
        observedParent = exec.parent
        return { echoed: args.value ?? '' }
      },
    })
    root.provide('ptcRuntime', {
      language: 'typescript',
      programFormat: 'function-body',
      async run(request: { bindings: Array<{ functions: { local_echo: (args: unknown) => Promise<unknown> } }> }) {
        const res = await request.bindings[0]!.functions.local_echo({ value: 'local-ok' })
        return { output: [{ type: 'text' as const, text: JSON.stringify(res) }] }
      },
    } as never)
    root.provide('systemPrompt', {
      getSectionOrder: () => 5000,
      section: () => () => undefined,
    } as never)
    applyCodemode(root.extend(), {})

    const outerToken = Symbol('local-outer-token')
    const codeRun = tools.get('code_run') as { execute(args: unknown, exec: unknown): Promise<{ logs: string[] }> }
    const result = await codeRun.execute(
      { code: 'await tools.local_echo({ value: "local-ok" })' },
      { callId: 'local-1', rootCallId: 'local-1', signal: new AbortController().signal, token: outerToken },
    )
    expect(result.logs.join('')).toContain('local-ok')
    if (typeof tools.setHosts === 'function' || typeof tools.setEnvironments === 'function') {
      expect(observedParent).toEqual({ token: outerToken })
    } else {
      expect(observedParent).toBe(outerToken)
    }
  })

  it('dispatch 与 reverse 预设按包解析过滤可选行、支持 profileContext 与 builtinSkillsDir，且绝不挂载 time-context', () => {
    const missingOptional = (spec: string) =>
      spec !== TOOL_SCHEDULE_PACKAGE && spec !== TOOL_DOCUMENT_PACKAGE && spec !== TOOL_PLUGIN_MANAGER_PACKAGE
    for (const resolveFn of [resolveDispatchPreset, resolveReversePreset]) {
      const stripped = resolveFn(missingOptional)
      expect(stripped.plugins.map(r => r.id)).not.toContain('tool-schedule')
      expect(stripped.plugins.map(r => r.id)).not.toContain('tool-document')
      expect(stripped.plugins.map(r => r.id)).not.toContain('tool-plugin-manager')

      const full = resolveFn(() => true, { hasProfileContext: false, builtinSkillsDir: '/opt/dsh/skills' })
      expect(full.plugins.map(r => r.id)).toContain('tool-schedule')
      expect(full.plugins.map(r => r.id)).toContain('tool-document')
      expect(full.plugins.find(r => r.id === 'tool-plugin-manager')?.disabled).toBe(true)
      const skillDirs = (full.plugins.find(r => r.id === 'skill-filesystem')?.config as { customSkillDirs?: string[] })?.customSkillDirs
      expect(skillDirs?.[0]).toBe('/opt/dsh/skills')
      expect(skillDirs).toHaveLength(resolveFn === resolveReversePreset ? 2 : 1)
      if (resolveFn === resolveReversePreset) expect(skillDirs?.[1]).toMatch(/presets[\\/]reverse[\\/]skills$/)
      const delegation = full.plugins.find(r => r.id === 'delegation')?.config as Array<{ id: string; config?: { interrupt?: boolean } }>
      expect(delegation.find(r => r.id === 'tool-subagent-control')?.config?.interrupt).toBe(false)
      expect(JSON.stringify(full)).not.toContain('time-context')
    }
  })
})
