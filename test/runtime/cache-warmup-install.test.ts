import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'


const core = vi.hoisted(() => {
  const calls: Array<Record<string, unknown>> = []
  const state = { throwOnProject: false, throwOnConstruct: false, changedOnProject: true }
  const budget = { maxChars: 4000, warmup: false, consecutiveHits: 2, hitRatio: 0.6 }
  /**
   * A crash-shaped message carrying an absolute path, credential-like text and
   * raw tool output must not leak through `error.message` into host logs.
   */  const sensitive = {
    path: 'C:\\Users\\A\\Documents\\secret\\credentials.json',
    token: 'sk-live-SECRET-TOKEN',
    body: 'RAW-FULL-RESULT-BODY',
  }
  const sensitiveMessage =
    'ENOENT: no such file or directory, open ' + sensitive.path
    + ' (' + sensitive.token + ') while rendering ' + sensitive.body
  return { calls, state, budget, sensitive, sensitiveMessage }
})

vi.mock('../../src/host/runtime/cache-warmup/index.ts', () => ({
  // 契约里的默认值：install 只用到 `consecutiveHitsRequired`（预热退出的判定阈值），
  // 但整份默认值都照契约给出来，免得替身比真实导出少一个键就炸在运行期。
  CACHE_WARMUP_DEFAULTS: {
    warmupMaxChars: 1200,
    steadyStateMaxChars: 8000,
    hitRatioThreshold: 0.97,
    consecutiveHitsRequired: 2,
    retainedPrefixMinCachedTokens: 1024,
    retainedPrefixMaxFreshTokens: 256,
    cacheTtlMs: 25 * 60 * 1000,
    maxResultBytes: 8 * 1024 * 1024,
    maxSessionBytes: 64 * 1024 * 1024,
    pageLimitDefault: 64,
    pageLimitMax: 512,
    pageMaxBytesDefault: 16 * 1024,
    pageMaxBytesMax: 25 * 1024,
    maxUsageSessions: 256,
    maxUsageReportsPerSession: 32,
  },
  FileResultReferenceStore: class {
    constructor() {
      if (core.state.throwOnConstruct) {
        throw Object.assign(new Error(core.sensitiveMessage), { code: 'EROOT' })
      }
    }
    async put(): Promise<string> { return 'ref://fake/0' }
    async page(): Promise<unknown> { return { complete: true } }
    async release(): Promise<boolean> { return true }
  },
  cacheWarmupBudget: () => core.budget,
  cacheWarmupSnapshot: () => core.budget,
  projectToolResult: async (input: Record<string, unknown>) => {
    core.calls.push(input)
    if (core.state.throwOnProject) throw new Error(core.sensitiveMessage)
    return {
      content: [{ type: 'text', text: 'PREVIEW' }],
      changed: core.state.changedOnProject,
      metrics: { inputChars: 100, outputChars: 8, omittedChars: 92, strategy: 'preview' },
    }
  },
}))

import {
  CACHE_WARMUP_GUIDANCE,
  CACHE_WARMUP_SECTION_NAME,
  cacheWarmupRouteOf,
  installCacheWarmup,
} from '../../src/host/runtime/cache-warmup/install.ts'
import {
  CACHE_WARMUP_RESULT_TOOL,
  type CacheWarmupCheckpointInput,
  type CacheWarmupCheckpointResult,
} from '../../src/host/runtime/cache-warmup/result-tool.ts'
import { CACHE_WARMUP_DEFAULTS } from '../../src/host/runtime/cache-warmup/index.ts'
import { cacheWarmupErrorLabel } from '../../src/host/runtime/cache-warmup/logging.ts'

type PostExecuteListener = (
  exec: ToolExecution,
  result: Readonly<ToolExecutionResult>,
  next: () => Promise<PostToolDecision>,
) => Promise<PostToolDecision>

let disposers: Array<() => void> = []

let settings: { enabled: boolean, retrievalEnabled?: boolean, providers?: readonly string[] }

const projectionCalls = (): number => core.calls.length

const fullResult = (): Readonly<ToolExecutionResult> => ({
  isError: false,
  content: [{ type: 'text', text: 'FULL-RESULT-BODY' }],
  value: { rows: [1, 2, 3] },
} as unknown as Readonly<ToolExecutionResult>)

const runCodeExec = (provider = 'kimi-code', sessionId: string | undefined = 'sess-1'): ToolExecution => ({
  name: 'run_code',
  arguments: {},
  agent: {
    ...(sessionId === undefined ? {} : { id: sessionId }),
    session: {
      ...(sessionId === undefined ? {} : { header: { id: sessionId } }),
      requestHeader: () => ({ config: { provider } }),
    },
    options: { provider },
  },
} as unknown as ToolExecution)

const codeRunExec = (provider = 'kimi-code', sessionId: string | undefined = 'sess-1'): ToolExecution =>
  ({ ...runCodeExec(provider, sessionId), name: 'code_run' } as unknown as ToolExecution)

const retrievalExec = (name: string, userText: string): ToolExecution => ({
  name,
  arguments: {},
  agent: {
    id: 'sess-1',
    session: {
      header: { id: 'sess-1' },
      requestHeader: () => ({ config: { provider: 'kimi-code' } }),
      events: [{ type: 'user/message', data: { content: [{ type: 'text', text: userText }] } }],
    },
    options: { provider: 'kimi-code' },
  },
} as unknown as ToolExecution)

const fakeStore = {
  put: () => Promise.resolve('ref://fake/0'),
  page: () => Promise.resolve({ complete: true }),
  release: () => Promise.resolve(true),
}

interface FakeHost {
  services: Map<string, unknown>
  tools: Map<string, ToolDefinition>
  sections: Map<string, { name: string, order: number, text: () => string }>
  listeners: Map<string, PostExecuteListener>
  info: string[]
  warnings: string[]
}

function makeHost(options: { tools?: boolean, systemPrompt?: boolean } = {}): { ctx: unknown, host: FakeHost } {
  const host: FakeHost = {
    services: new Map<string, unknown>(),
    tools: new Map<string, ToolDefinition>(),
    sections: new Map<string, { name: string, order: number, text: () => string }>(),
    listeners: new Map<string, PostExecuteListener>(),
    info: [],
    warnings: [],
  }
  if (options.tools !== false) {
    host.services.set('tools', {
      register: (tool: ToolDefinition) => {
        host.tools.set(tool.name, tool)
        return () => { host.tools.delete(tool.name) }
      },
    })
  }
  if (options.systemPrompt !== false) {
    host.services.set('systemPrompt', {
      section: (section: { name: string, order: number, text: () => string }) => {
        host.sections.set(section.name, section)
        return () => { host.sections.delete(section.name) }
      },
    })
  }
  const ctx = {
    effect: (fn: () => unknown) => {
      const disposer = fn()
      disposers.push(disposer as () => void)
      return disposer
    },
    on: (event: string, listener: PostExecuteListener) => {
      host.listeners.set(event, listener)
      return () => { host.listeners.delete(event) }
    },
    get: (key: string) => host.services.get(key),
    logger: {
      info: (message: string) => { host.info.push(message) },
      warn: (message: string) => { host.warnings.push(message) },
    },
  }
  return { ctx, host }
}

function install(options: {
  parallelReads?: () => boolean,
  compactOnModelRequest?: () => boolean,
  tools?: boolean,
  systemPrompt?: boolean,
  store?: 'injected' | 'absent' | 'throwing' | 'default',
  onCheckpoint?: (input: CacheWarmupCheckpointInput) => CacheWarmupCheckpointResult | undefined,
} = {}): {
  host: FakeHost,
  listener: PostExecuteListener,
} {
  const { ctx, host } = makeHost(options)
  const mode = options.store ?? 'injected'
  const dispose = installCacheWarmup(ctx as never, {
    settings: () => settings,
    ...(options.onCheckpoint === undefined ? {} : { onCheckpoint: options.onCheckpoint }),
    ...(options.parallelReads ? { parallelReads: options.parallelReads } : {}),
    ...(options.compactOnModelRequest ? { compactOnModelRequest: options.compactOnModelRequest } : {}),
    ...(mode === 'default' ? {} : {
      store: () => {
        if (mode === 'throwing') {
          throw Object.assign(new Error(core.sensitiveMessage), { code: 'EACCES' })
        }
        return mode === 'absent' ? undefined : fakeStore as never
      },
    }),
  })
  disposers.push(dispose)
  const listener = host.listeners.get('tools/post-execute')
  if (listener === undefined) throw new Error('post-execute listener was not registered')
  return { host, listener }
}

const acceptAll = (decision: PostToolDecision) => () => Promise.resolve(decision)

beforeEach(() => {
  disposers = []
  settings = { enabled: true, retrievalEnabled: false }
  core.calls.length = 0
  core.state.throwOnProject = false
  core.state.throwOnConstruct = false
  core.state.changedOnProject = true
  core.budget.warmup = false
})

afterEach(() => {
  for (const dispose of disposers) {
    try {
      dispose()
    } catch {
    }
  }
  disposers = []
})

describe('cache warmup host integration', () => {
  it('leaves a non-Kimi session untouched', async () => {
    const { host } = install()
    const decision: PostToolDecision = { kind: 'accept' }
    const listener = host.listeners.get('tools/post-execute') as PostExecuteListener
    const returned = await listener(runCodeExec('openai'), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('projects a value-carrying decision: the canonical value is no longer a gate', async () => {
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', value: { ok: true } }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(projectionCalls()).toBe(1)
    expect(JSON.stringify(returned)).toContain('PREVIEW')
    expect(returned.kind === 'accept' ? returned.value : undefined).toBeUndefined()
  })

  it('keeps decision.value when the core leaves the content alone', async () => {
    core.state.changedOnProject = false
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', value: { ok: true } }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(projectionCalls()).toBe(1)
    expect(returned).toBe(decision)
    expect(returned.kind === 'accept' ? returned.value : undefined).toEqual({ ok: true })
  })

  it('keeps direct retrieval values untouched while the independent switch is off', async () => {
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', value: { path: 'src/a.ts', lines: [] } }
    const returned = await listener(retrievalExec('read', '请定位相关函数'), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('projects a value-carrying retrieval result only for explicit navigation', async () => {
    settings = { enabled: true, retrievalEnabled: true }
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', value: { path: 'src/a.ts', lines: [] } }
    const returned = await listener(retrievalExec('read', '请定位相关函数'), fullResult(), acceptAll(decision))
    expect(JSON.stringify(returned)).toContain('PREVIEW')
    expect(returned.kind === 'accept' ? returned.value : undefined).toBeUndefined()
    expect(core.calls[0]?.navigation).toBe(true)
    const editing = await listener(retrievalExec('read', '请查找并修复这个函数'), fullResult(), acceptAll(decision))
    expect(editing).toBe(decision)
    expect(projectionCalls()).toBe(1)
  })

  it('keeps retrieval projection independent from the legacy log switch', async () => {
    settings = { enabled: false, retrievalEnabled: true }
    const { listener } = install()
    const returned = await listener(retrievalExec('web_fetch', 'list the page sections'), fullResult(), acceptAll({ kind: 'accept', value: { body: {} } }))
    expect(JSON.stringify(returned)).toContain('PREVIEW')
    expect(projectionCalls()).toBe(1)
  })

  it('allows PTC outlines independently and rejects PTC editing intent', async () => {
    settings = { enabled: false, retrievalEnabled: true }
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', content: [{ type: 'text', text: 'NUMBERED-FILE' }] }
    const projected = await listener(retrievalExec('run_code', '请定位并列出函数'), fullResult(), acceptAll(decision))
    expect(JSON.stringify(projected)).toContain('PREVIEW')
    expect(core.calls[0]?.navigation).toBe(true)
    expect(core.calls[0]?.retrievalOnly).toBe(true)
    const editing = await listener(retrievalExec('run_code', '请读取并修复这个文件'), fullResult(), acceptAll(decision))
    expect(editing).toBe(decision)
    expect(projectionCalls()).toBe(1)
  })

  it('enables parallel reads for admitted navigation, keeping exact evidence and ordinary calls intact', async () => {
    settings = { enabled: true, retrievalEnabled: true }
    const { listener } = install()
    const accepted = acceptAll({ kind: 'accept' })
    await listener(retrievalExec('code_run', '请定位并列出函数'), fullResult(), accepted)
    await listener(retrievalExec('run_code', '请读取并修复这个文件'), fullResult(), accepted)
    await listener(retrievalExec('read', '请定位并列出函数'), fullResult(), accepted)
    expect(core.calls.map(call => call.parallelReads)).toEqual([true, undefined, undefined])
  })

  it('respects an explicit parallel read opt-out', async () => {
    settings = { enabled: true, retrievalEnabled: true }
    const disabled = install({ parallelReads: () => false })
    await disabled.listener(retrievalExec('code_run', '请定位并列出函数'), fullResult(), acceptAll({ kind: 'accept' }))
    expect(core.calls).toHaveLength(1)
    expect(core.calls.at(-1)?.parallelReads).toBeUndefined()
  })

  it('admits a value-carrying PTC read for navigation', async () => {
    settings = { enabled: true, retrievalEnabled: true }
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', value: { path: 'src/a.ts', lines: [] } }
    const projected = await listener(retrievalExec('run_code', '请定位并列出函数'), fullResult(), acceptAll(decision))
    expect(JSON.stringify(projected)).toContain('PREVIEW')
    expect(core.calls[0]?.navigation).toBe(true)
    expect(projectionCalls()).toBe(1)
  })

  it('projects a value-carrying run_code even when navigation is false', async () => {
    settings = { enabled: true, retrievalEnabled: true }
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', value: { path: 'src/a.ts', lines: [] } }
    const returned = await listener(retrievalExec('run_code', '请读取并修复这个文件'), fullResult(), acceptAll(decision))
    expect(projectionCalls()).toBe(1)
    expect(core.calls[0]?.navigation).toBe(false)
    expect(JSON.stringify(returned)).toContain('PREVIEW')
  })

  it('still rejects a value-carrying PTC read with editing intent on the retrieval path alone', async () => {
    settings = { enabled: false, retrievalEnabled: true }
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', value: { path: 'src/a.ts', lines: [] } }
    const editing = await listener(retrievalExec('run_code', '请读取并修复这个文件'), fullResult(), acceptAll(decision))
    expect(editing).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('leaves a blocked decision untouched', async () => {
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'block', feedback: [{ type: 'text', text: 'no' }] }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('leaves a tool other than run_code/shell untouched', async () => {
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept' }
    const exec = { ...runCodeExec(), name: 'read' } as ToolExecution
    const returned = await listener(exec, fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('projects standalone shell and job_output tools on Kimi line', async () => {
    const { listener } = install()
    for (const toolName of ['win_bash', 'bash', 'pwsh', 'job_output']) {
      const exec = { ...runCodeExec(), name: toolName } as ToolExecution
      const returned = await listener(exec, fullResult(), acceptAll({ kind: 'accept' }))
      expect(returned.kind).toBe('accept')
      expect(JSON.stringify(returned)).toContain('PREVIEW')
    }
    expect(projectionCalls()).toBe(4)
  })

  it('projects a Kimi code_run result exactly like run_code', async () => {
    const { listener } = install()
    const original: PostToolDecision = { kind: 'accept', content: [{ type: 'text', text: 'ORIGINAL' }] }
    const returned = await listener(codeRunExec(), fullResult(), acceptAll(original))
    expect(projectionCalls()).toBe(1)
    expect((core.calls[0] as { toolName?: string }).toolName).toBe('code_run')
    expect(JSON.stringify(returned)).toContain('PREVIEW')
    expect(JSON.stringify(returned)).not.toContain('ORIGINAL')
  })

  it('passes preserveVerbatim for an explicit review prompt', async () => {
    const { listener } = install()
    const exec = codeRunExec()
    const agent = exec.agent as unknown as { session: { events: unknown[] } }
    agent.session.events = [
      { type: 'user/message', data: { content: [{ type: 'text', text: '请审查并修复这个文件' }] } },
    ]
    await listener(exec, fullResult(), acceptAll({ kind: 'accept' }))
    expect(projectionCalls()).toBe(1)
    expect((core.calls[0] as { preserveVerbatim?: boolean }).preserveVerbatim).toBe(true)
  })

  it('does not set preserveVerbatim for an analysis prompt', async () => {
    const { listener } = install()
    const exec = codeRunExec()
    const agent = exec.agent as unknown as { session: { events: unknown[] } }
    agent.session.events = [
      { type: 'user/message', data: { content: [{ type: 'text', text: '分析这个报告，看看对我们项目的有关设计有没有什么启发' }] } },
    ]
    await listener(exec, fullResult(), acceptAll({ kind: 'accept' }))
    expect(projectionCalls()).toBe(1)
    expect((core.calls[0] as { preserveVerbatim?: boolean }).preserveVerbatim).toBeUndefined()
    expect((core.calls[0] as { navigation?: boolean }).navigation).toBeUndefined()
  })

  it('leaves a code_run result on an excluded provider untouched', async () => {
    settings = { enabled: true, retrievalEnabled: false, providers: ['kimi-code'] }
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept' }
    const returned = await listener(codeRunExec('codex-chatgpt'), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('projects a code_run result on an explicitly admitted provider', async () => {
    settings = { enabled: true, retrievalEnabled: false, providers: ['kimi-code', 'codex-chatgpt'] }
    const { listener } = install()
    const original: PostToolDecision = { kind: 'accept', content: [{ type: 'text', text: 'ORIGINAL' }] }
    const returned = await listener(codeRunExec('codex-chatgpt'), fullResult(), acceptAll(original))
    expect(projectionCalls()).toBe(1)
    expect((core.calls[0] as { provider?: string }).provider).toBe('codex-chatgpt')
    expect(JSON.stringify(returned)).toContain('PREVIEW')
  })

  it('leaves near-miss tool names untouched', async () => {
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept' }
    for (const name of ['code_runner', 'run_code_v2', 'read']) {
      const exec = { ...runCodeExec(), name } as ToolExecution
      expect(await listener(exec, fullResult(), acceptAll(decision)), name).toBe(decision)
    }
    expect(projectionCalls()).toBe(0)
  })

  it('admits code_run on the retrieval-only path', async () => {
    settings = { enabled: false, retrievalEnabled: true }
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept', content: [{ type: 'text', text: 'NUMBERED-FILE' }] }
    const projected = await listener(retrievalExec('code_run', '请定位并列出函数'), fullResult(), acceptAll(decision))
    expect(JSON.stringify(projected)).toContain('PREVIEW')
    expect(core.calls[0]?.navigation).toBe(true)
    expect(core.calls[0]?.retrievalOnly).toBe(true)
    const editing = await listener(retrievalExec('code_run', '请读取并修复这个文件'), fullResult(), acceptAll(decision))
    expect(editing).toBe(decision)
    expect(projectionCalls()).toBe(1)
  })

  it('projects a Kimi run_code result by replacing content only', async () => {
    const { listener } = install()
    const contexts = [{ role: 'user' }] as never
    const original: PostToolDecision = {
      kind: 'accept',
      content: [{ type: 'text', text: 'ORIGINAL' }],
      additionalContexts: contexts,
    }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(original))

    expect(returned.kind).toBe('accept')
    expect(projectionCalls()).toBe(1)
    expect(returned.kind === 'accept' ? returned.value : undefined).toBeUndefined()
    expect(returned.kind === 'accept' ? returned.additionalContexts : undefined).toBe(contexts)
    expect(JSON.stringify(returned)).toContain('PREVIEW')
    expect(JSON.stringify(returned)).not.toContain('ORIGINAL')
    const input = core.calls[0] as { toolName?: string, provider?: string, sessionId?: string, isError?: boolean }
    expect(input.toolName).toBe('run_code')
    expect(input.provider).toBe('kimi-code')
    expect(input.sessionId).toBe('sess-1')
    expect(input.isError).toBe(false)
    expect(JSON.stringify(input)).toContain('ORIGINAL')
  })

  it('falls back to the original content when the decision carries none', async () => {
    const { listener } = install()
    await listener(runCodeExec(), fullResult(), acceptAll({ kind: 'accept' }))
    const input = core.calls[0] as { content?: Array<{ text?: string }> }
    expect(JSON.stringify(input.content)).toContain('FULL-RESULT-BODY')
  })

  it('keeps the original decision when the session cannot be resolved', async () => {
    const { listener } = install()
    const decision: PostToolDecision = { kind: 'accept' }
    const exec = {
      name: 'run_code',
      arguments: {},
      agent: { session: { requestHeader: () => ({ config: { provider: 'kimi-code' } }) } },
    } as unknown as ToolExecution
    const returned = await listener(exec, fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('keeps the original decision when no store is available', async () => {
    const { listener } = install({ store: 'absent' })
    const decision: PostToolDecision = { kind: 'accept' }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(projectionCalls()).toBe(0)
  })

  it('re-reads the setting so disabling only affects later results', async () => {
    const { listener } = install()
    const first: PostToolDecision = { kind: 'accept', content: [{ type: 'text', text: 'ORIGINAL-1' }] }
    const projected = await listener(runCodeExec(), fullResult(), acceptAll(first))
    expect(projectionCalls()).toBe(1)
    expect(JSON.stringify(projected)).toContain('PREVIEW')

    settings = { enabled: false }
    const second: PostToolDecision = { kind: 'accept', content: [{ type: 'text', text: 'ORIGINAL-2' }] }
    const untouched = await listener(runCodeExec(), fullResult(), acceptAll(second))
    expect(untouched).toBe(second)
    expect(projectionCalls()).toBe(1)
    expect(JSON.stringify(projected)).toContain('PREVIEW')

    settings = { enabled: true }
    await listener(runCodeExec(), fullResult(), acceptAll({ kind: 'accept' }))
    expect(projectionCalls()).toBe(2)
  })

  it('survives a throwing projection and keeps the successful result successful', async () => {
    const { host, listener } = install()
    core.state.throwOnProject = true
    const decision: PostToolDecision = { kind: 'accept' }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    expect(host.warnings.some(line => line.includes('cache warmup projection skipped'))).toBe(true)
  })

  it('never writes an exception message into the host log', async () => {
    const { host, listener } = install()
    core.state.throwOnProject = true
    const decision: PostToolDecision = { kind: 'accept' }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    const line = host.warnings.find(entry => entry.includes('cache warmup projection skipped'))
    expect(line).toBeDefined()
    // 只留稳定身份。
    expect(line).toContain('Error')
    expect(line).not.toContain(core.sensitive.path)
    expect(line).not.toContain(core.sensitive.token)
    expect(line).not.toContain(core.sensitive.body)
    expect(line).not.toContain('ENOENT')
  })

  it('logs a stable code instead of the message when the injected store throws', async () => {
    const { host, listener } = install({ store: 'throwing' })
    const decision: PostToolDecision = { kind: 'accept' }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    const line = host.warnings.find(entry => entry.includes('cache warmup store injection failed'))
    expect(line).toBeDefined()
    expect(line).toContain('Error/EACCES')
    expect(line).not.toContain(core.sensitive.path)
    expect(line).not.toContain(core.sensitive.body)
  })

  it('logs a stable code when the store cannot be constructed', async () => {
    core.state.throwOnConstruct = true
    const { host, listener } = install({ store: 'default' })
    const decision: PostToolDecision = { kind: 'accept' }
    const returned = await listener(runCodeExec(), fullResult(), acceptAll(decision))
    expect(returned).toBe(decision)
    const line = host.warnings.find(entry => entry.includes('cache warmup store unavailable'))
    expect(line).toBeDefined()
    expect(line).toContain('Error/EROOT')
    expect(line).not.toContain(core.sensitive.path)
    expect(line).not.toContain(core.sensitive.token)
  })

  it('labels an error by name and code, never by its message', () => {
    expect(cacheWarmupErrorLabel(new Error(core.sensitiveMessage))).toBe('Error')
    expect(cacheWarmupErrorLabel(Object.assign(new Error(core.sensitiveMessage), { code: 'SESSION_MISMATCH' })))
      .toBe('Error/SESSION_MISMATCH')
    expect(cacheWarmupErrorLabel(new RangeError('x'))).toBe('RangeError')
    // 非对象抛出物没有稳定身份：只报 Error，绝不复述那个值本身。
    expect(cacheWarmupErrorLabel(core.sensitiveMessage)).toBe('Error')
    expect(cacheWarmupErrorLabel(undefined)).toBe('Error')
    expect(cacheWarmupErrorLabel({ name: '', code: '' })).toBe('Error')
  })

  it('logs metrics without the raw result text', async () => {
    const { host, listener } = install()
    await listener(runCodeExec(), fullResult(), acceptAll({ kind: 'accept' }))
    const line = host.info.find(entry => entry.includes('[cache-warmup]'))
    expect(line).toBeDefined()
    expect(line).toContain('"event":"projection"')
    expect(line).toContain('"strategy":"preview"')
    expect(line).toContain('"inputChars":100')
    expect(line).not.toContain('FULL-RESULT-BODY')
    expect(line).not.toContain('PREVIEW')
  })

  it('logs the warmup exit once when the window closes', async () => {
    const { host, listener } = install()
    core.budget.warmup = true
    await listener(runCodeExec(), fullResult(), acceptAll({ kind: 'accept' }))
    core.budget.warmup = false
    await listener(runCodeExec(), fullResult(), acceptAll({ kind: 'accept' }))
    const exits = host.info.filter(line => line.includes('"event":"warmup-exit"'))
    expect(exits).toHaveLength(1)
    // 连续命中 2 条 = 核心契约的 consecutiveHitsRequired，算"稳住了"。
    expect(exits[0]).toContain('"reason":"settled"')
    await listener(runCodeExec(), fullResult(), acceptAll({ kind: 'accept' }))
    expect(host.info.filter(line => line.includes('"event":"warmup-exit"'))).toHaveLength(1)
  })

  it('registers the result tool and a static prompt section', async () => {
    const { host } = install()
    expect(host.tools.has(CACHE_WARMUP_RESULT_TOOL)).toBe(true)
    const section = host.sections.get(CACHE_WARMUP_SECTION_NAME)
    expect(section).toBeDefined()
    // 文本恒定：开关怎么改都是同一段（系统提示是缓存前缀，不能中途变字）。
    const text = section?.text() ?? ''
    expect(text).toBe(CACHE_WARMUP_GUIDANCE)
    settings = { enabled: false }
    expect(section?.text()).toBe(text)
    expect(text).toContain('cache_warmup_result')
    expect(text).toContain('next_safe_step')

    const kimiScope = { session: { header: { id: 's-kimi' }, requestHeader: () => ({ config: { provider: 'kimi-code', model: 'k3.1-pro' } }) } }
    const uncontrolledScope = { session: { header: { id: 's-openai' }, requestHeader: () => ({ config: { provider: 'openai', model: 'gpt-5' } }) } }
    const renderWithContext = section?.text as (context?: unknown) => string
    expect(renderWithContext({ scope: kimiScope })).toBe(CACHE_WARMUP_GUIDANCE)
    expect(renderWithContext({ scope: uncontrolledScope })).toBe('')
    expect((section as { retirement?: unknown }).retirement).toContain('cache_warmup_result')
  })

  it('freezes checkpoint guidance on the first eligible render of each session', () => {
    let enabled = true
    const { host } = install({ compactOnModelRequest: () => enabled })
    const text = host.sections.get(CACHE_WARMUP_SECTION_NAME)!.text as (context: unknown) => string
    const render = (session: object) => text({ scope: { session, options: { provider: 'kimi-code' } } })
    const first = {}
    const second = {}
    expect(render(first)).toBe(CACHE_WARMUP_GUIDANCE)
    enabled = false
    expect(render(first)).toBe(CACHE_WARMUP_GUIDANCE)
    const withoutCheckpoint = render(second)
    expect(withoutCheckpoint).toBe(CACHE_WARMUP_GUIDANCE.split('\n').filter(line => !line.includes('checkpoint')).join('\n'))
    enabled = true
    expect(render(second)).toBe(withoutCheckpoint)
    expect(render({})).toBe(CACHE_WARMUP_GUIDANCE)
  })

  it('prefers the request header route over the agent options', () => {
    const route = cacheWarmupRouteOf({
      id: 'agent-1',
      session: { header: { id: 'sess-1' }, requestHeader: () => ({ config: { provider: 'kimi-code' } }) },
      options: { provider: 'openai' },
    })
    expect(route.provider).toBe('kimi-code')
    expect(route.sessionId).toBe('sess-1')
  })

  it('falls back to the agent options when the request header is unusable', () => {
    const noHeader = cacheWarmupRouteOf({
      session: { header: { id: 'sess-1' }, requestHeader: () => undefined },
      options: { provider: 'kimi-code' },
    })
    expect(noHeader.provider).toBe('kimi-code')
    // requestHeader 抛错（会话正在拆除）同样退回 options，而不是把监听器炸掉。
    const throwing = cacheWarmupRouteOf({
      session: { header: { id: 'sess-2' }, requestHeader: () => { throw new Error('torn down') } },
      options: { provider: 'kimi-code' },
    })
    expect(throwing.provider).toBe('kimi-code')
    expect(throwing.sessionId).toBe('sess-2')
    expect(cacheWarmupRouteOf({}).provider).toBeUndefined()
  })

  it('starts quietly when the optional services are absent', async () => {
    const { host } = install({ tools: false, systemPrompt: false })
    expect(host.tools.size).toBe(0)
    expect(host.sections.size).toBe(0)
    expect(host.listeners.has('tools/post-execute')).toBe(true)
  })

  it('degrades quietly when ctx.get throws for an unknown service', async () => {
    const { ctx } = makeHost({ tools: false, systemPrompt: false })
    const throwing = {
      ...(ctx as Record<string, unknown>),
      get: () => { throw new Error('cannot get property without inject') },
    }
    const dispose = installCacheWarmup(throwing as never, {
      settings: () => settings,
      store: () => fakeStore as never,
    })
    expect(typeof dispose).toBe('function')
    disposers.push(dispose)
  })

  it('admits an oversized (>= 20_000 chars) grep dump even when the user prompt is an edit/fix task', async () => {
    settings.retrievalEnabled = true
    const { listener } = install()
    const exec = retrievalExec('grep', '把本项目的所有issues全部解决')
    const hugeGrepText = 'Found 250 of 794 matches\n' + 'packages/client/src/constants.ts:148: export const X = 1\n'.repeat(400)
    expect(hugeGrepText.length).toBeGreaterThanOrEqual(20_000)
    const hugeResult: Readonly<ToolExecutionResult> = {
      isError: false,
      content: [{ type: 'text', text: hugeGrepText }],
    } as unknown as Readonly<ToolExecutionResult>
    const decision = await listener(exec, hugeResult, async () => ({
      kind: 'accept',
      content: hugeResult.content,
    }))
    expect(projectionCalls()).toBe(1)
    expect(core.calls[0]?.navigation).toBe(true)
    expect(decision.kind).toBe('accept')
  })

  it('admits grep/glob above the warmup budget for structured evaluation in edit tasks', async () => {
    settings.retrievalEnabled = true
    const { listener } = install()
    for (const name of ['grep', 'glob']) {
      const exec = retrievalExec(name, '把本项目的所有issues全部解决')
      const text = 'x'.repeat(CACHE_WARMUP_DEFAULTS.warmupMaxChars)
      const result: Readonly<ToolExecutionResult> = {
        isError: false,
        content: [{ type: 'text', text }],
      } as unknown as Readonly<ToolExecutionResult>
      const decision = await listener(exec, result, async () => ({ kind: 'accept', content: result.content }))
      expect(decision.kind).toBe('accept')
    }
    expect(projectionCalls()).toBe(2)
    expect(core.calls.map(call => call.navigation)).toEqual([true, true])

    // 低于最小预热预算时不额外调用核心；高于候选线但仍在当前预算内的结果，
    // The core's verbatim-small rule returns the original result.
    const exec = retrievalExec('grep', '把本项目的所有issues全部解决')
    const text = 'x'.repeat(CACHE_WARMUP_DEFAULTS.warmupMaxChars - 1)
    const result: Readonly<ToolExecutionResult> = {
      isError: false,
      content: [{ type: 'text', text }],
    } as unknown as Readonly<ToolExecutionResult>
    const original: PostToolDecision = { kind: 'accept', content: result.content }
    expect(await listener(exec, result, async () => original)).toBe(original)
    expect(projectionCalls()).toBe(2)
  })

  it('forwards next_safe_step timing and exec.agent through the installed result tool', async () => {
    const inputs: CacheWarmupCheckpointInput[] = []
    const { host } = install({ onCheckpoint: (input) => { inputs.push(input); return { armed: true } } })
    const tool = host.tools.get(CACHE_WARMUP_RESULT_TOOL)
    expect(tool).toBeDefined()
    const exec = runCodeExec()
    const value = await tool!.execute(
      { action: 'checkpoint', timing: 'next_safe_step', handoffNotes: 'keep' },
      exec as never,
    ) as { armed?: boolean, timing?: string }
    expect(value.armed).toBe(true)
    expect(value.timing).toBe('next_safe_step')
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.timing).toBe('next_safe_step')
    expect(inputs[0]?.agent).toBe(exec.agent)
  })

  it('keeps installed checkpoint calls on the legacy path by default', async () => {
    const inputs: CacheWarmupCheckpointInput[] = []
    const { host } = install({ onCheckpoint: (input) => { inputs.push(input); return { armed: true } } })
    const tool = host.tools.get(CACHE_WARMUP_RESULT_TOOL)!
    await tool.execute({ action: 'checkpoint', handoffNotes: 'keep' }, runCodeExec() as never)
    expect(inputs).toHaveLength(1)
    expect(inputs[0]?.handoffNotes).toBe('keep')
    expect(Object.hasOwn(inputs[0] ?? {}, 'timing')).toBe(false)
    expect(Object.hasOwn(inputs[0] ?? {}, 'agent')).toBe(false)
  })
})

describe('general composite-manifest and preserveVerbatim gating', () => {
  it('sets preserveVerbatim only for explicit review prompts, not generic check/test prompts, across Kimi models', async () => {
    const buildExec = (model: string): ToolExecution => ({
      name: 'code_run',
      arguments: {},
      agent: {
        id: 'sess-g',
        session: {
          header: { id: 'sess-g' },
          requestHeader: () => ({ config: { provider: 'kimi-code', model } }),
          events: [{ type: 'user/message', data: { content: [{ type: 'text', text: 'placeholder' }] } }],
        },
        options: { provider: 'kimi-code', model },
      },
    } as unknown as ToolExecution)
    const { listener: sharedListener } = install()
    const runWith = async (model: string, prompt: string) => {
      core.calls.length = 0
      const exec = buildExec(model)
      ;(exec.agent as any).session.events = [{ type: 'user/message', data: { content: [{ type: 'text', text: prompt }] } }]
      await sharedListener(exec, fullResult(), acceptAll({ kind: 'accept' }))
      return core.calls[0] ?? {}
    }
    for (const model of ['k3.2-flash', 'k3.1-pro', 'k3']) {
      const checkCall = await runWith(model, '检查下缓存保护机制')
      expect(checkCall['preserveVerbatim'], model).toBeUndefined()
      expect(checkCall['adaptiveCompositePreview']).toBeUndefined()
      const testCall = await runWith(model, '运行测试验证这个改动')
      expect(testCall['preserveVerbatim'], model).toBeUndefined()
      const reviewCall = await runWith(model, '请审查并核对这份实现')
      expect(reviewCall['preserveVerbatim'], model).toBe(true)
    }
  })
})
