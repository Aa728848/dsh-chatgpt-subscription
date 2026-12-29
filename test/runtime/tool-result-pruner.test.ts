import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import ToolResultPruner, {
  DEFAULT_SKIP_PROVIDERS,
  DEFAULTS,
  PRUNE_MARKER,
  PRUNER_SERVICE_NAME,
  codePointLength,
  readSessionProvider,
  resolveConfig,
  resolveSkipProviders,
  shouldSkipPruningForSession,
} from '../../src/entries/tool-result-pruner.ts'
import type { ToolResultPruneConfig } from '../../src/entries/tool-result-pruner.ts'
import { installToolResultPrunerGuard } from '../../src/host/runtime/guards/tool-result-pruner-guard.ts'
import {
  DEFAULT_PTC_SDK_CACHE_PROVIDERS,
  KIMI_CODE_PROVIDER,
  MINIMAX_CODE_PROVIDER,
  PTC_SDK_SECTION_NAME,
  installPtcSdkCacheGuard,
} from '../../src/host/runtime/guards/ptc-sdk-cache-guard.ts'

const SMALL: ToolResultPruneConfig = {
  thresholdChars: 50,
  headChars: 4,
  tailChars: 3,
}

const METER_TOKENS = 77

interface ToolResultSpec {
  readonly callId: string
  readonly content: ContentBlock[]
}

interface AppendedEvent {
  readonly type: string
  readonly seq: number
  readonly data: Record<string, unknown>
  readonly options: unknown
}

interface MockSession {
  readonly nodes: number[]
  readonly events: Map<number, { type: string; seq: number; data: Record<string, unknown> }>
  readonly appended: AppendedEvent[]
  readonly reads: number[]
  readonly session: {
    surface: { nodes: number[] }
    requestHeader?: () => { config: { provider: string } }
    provider?: string
    eventAt(seq: number): { type: string; seq: number; data: Record<string, unknown> } | undefined
    deriveEventMessage(event: { data?: unknown }): unknown
    append(type: string, data: unknown, options?: unknown): { seq: number }
  }
}

function applySurfaceOp(nodes: number[], options: unknown, seq: number): void {
  const surfaceOp = (options as { surfaceOp?: { op?: string; startSeq?: number; endSeq?: number } } | undefined)?.surfaceOp
  if (surfaceOp?.op !== 'replace' || typeof surfaceOp.startSeq !== 'number') return
  const start = nodes.indexOf(surfaceOp.startSeq)
  if (start < 0) return
  const endSeq = typeof surfaceOp.endSeq === 'number' ? surfaceOp.endSeq : surfaceOp.startSeq
  let end = start
  while (end + 1 < nodes.length && (nodes[end + 1] as number) <= endSeq) end++
  nodes.splice(start, end - start + 1, seq)
}

function createMockSession(spec: {
  provider?: string
  flatProvider?: string
  results: ToolResultSpec[]
}): MockSession {
  const events = new Map<number, { type: string; seq: number; data: Record<string, unknown> }>()
  const nodes: number[] = []
  const appended: AppendedEvent[] = []
  const reads: number[] = []
  let nextSeq = 1
  for (const result of spec.results) {
    const seq = nextSeq++
    events.set(seq, {
      type: 'tool/result',
      seq,
      data: {
        turn: 1,
        step: 1,
        meta: { source: 'test-fixture' },
        message: {
          role: 'tool',
          content: result.content,
          isError: false,
          toolCallId: result.callId,
          source: { kind: 'tool', callId: result.callId },
        },
      },
    })
    nodes.push(seq)
  }
  const session: MockSession['session'] = {
    surface: { nodes },
    ...(spec.provider === undefined
      ? {}
      : { requestHeader: () => ({ config: { provider: spec.provider as string } }) }),
    ...(spec.flatProvider === undefined ? {} : { provider: spec.flatProvider }),
    eventAt(seq: number) {
      reads.push(seq)
      return events.get(seq)
    },
    deriveEventMessage(event: { data?: unknown }) {
      return (event.data as { message: unknown }).message
    },
    append(type: string, data: unknown, options?: unknown) {
      const seq = nextSeq++
      const record = { type, seq, data: data as Record<string, unknown>, options }
      appended.push(record)
      events.set(seq, { type, seq, data: record.data })
      applySurfaceOp(nodes, options, seq)
      return { seq }
    },
  }
  return { nodes, events, appended, reads, session }
}

function createPruner(config: ToolResultPruneConfig = SMALL): ToolResultPruner {
  const ctx = new Context()
  try {
    ctx.provide('tokenMeter', { estimateMessage: () => METER_TOKENS })
  } catch {
    // 该代不允许在根上下文注册：实现走 "按 0 计" 的回退分支。
  }
  return new ToolResultPruner(ctx, config)
}

interface FakeHost {
  readonly store: Record<symbol, { name?: string; value?: unknown }>
  readonly listeners: Map<string, Array<{ listener: (...args: unknown[]) => void; options: unknown }>>
  readonly ctx: Record<string, unknown>
  emit(name: string, ...args: unknown[]): void
  listenerCount(name: string): number
}

function createFakeHost(): FakeHost {
  const store: Record<symbol, { name?: string; value?: unknown }> = {}
  const listeners = new Map<string, Array<{ listener: (...args: unknown[]) => void; options: unknown }>>()
  const ctx: Record<string, unknown> = {
    reflect: { store },
    on(name: string, listener: (...args: unknown[]) => void, options: unknown) {
      const bucket = listeners.get(name) ?? []
      bucket.push({ listener, options })
      listeners.set(name, bucket)
      return () => {
        const list = listeners.get(name) ?? []
        const index = list.findIndex(entry => entry.listener === listener)
        if (index >= 0) list.splice(index, 1)
        return true
      }
    },
    off(name: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(name) ?? []
      const index = list.findIndex(entry => entry.listener === listener)
      if (index >= 0) list.splice(index, 1)
    },
    get(name: string) {
      for (const key of Object.getOwnPropertySymbols(store)) {
        const entry = store[key]
        if (entry !== undefined && entry.name === name) return entry.value
      }
      return undefined
    },
    emit(name: string, ...args: unknown[]) {
      for (const entry of [...(listeners.get(name) ?? [])]) entry.listener(...args)
    },
  }
  return {
    store,
    listeners,
    ctx,
    emit(name: string, ...args: unknown[]) {
      const dispatcher = ctx.emit as (event: string, ...rest: unknown[]) => void
      dispatcher(name, ...args)
    },
    listenerCount(name: string) {
      return (listeners.get(name) ?? []).length
    },
  }
}

describe('修剪配置', () => {
  it('默认值与官方实现逐字一致，且已深冻结', () => {
    expect(PRUNE_MARKER).toBe('\n\n[... tool result middle pruned ...]\n\n')
    expect(DEFAULTS).toEqual({ thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
    expect(Object.isFrozen(DEFAULTS)).toBe(true)
    expect(DEFAULT_SKIP_PROVIDERS).toEqual([
      'kimi-code',
      'minimax-code',
      'qianwen-token-plan',
      'glm-coding-plan',
      'step-code',
      'ollama',
      'claude-api',
      'claude',
      'claude-subscription',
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
      'grok',
      'sub2api',
      'codearts',
      'qoder',
      'chatgpt-api',
      'vercel-token-pass',
      'anthropic',
      'openai',
      'deepseek',
      'deepseek-account',
      'gemini',
      'google',
      'moonshot',
      'kimi',
      'minimax',
    ])
    expect(Object.isFrozen(DEFAULT_SKIP_PROVIDERS)).toBe(true)
    expect(DEFAULT_SKIP_PROVIDERS).not.toContain('doubao-work')
    expect(PRUNER_SERVICE_NAME).toBe('toolResultPruner')
  })

  it('解析出的部分覆盖会脱离原对象并冻结', () => {
    const raw: ToolResultPruneConfig = { thresholdChars: 100, headChars: 20, tailChars: 10 }
    const resolved = resolveConfig(raw)
    raw.headChars = 1
    expect(resolved).toEqual({ thresholdChars: 100, headChars: 20, tailChars: 10 })
    expect(resolved.headChars).toBe(20)
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(resolveConfig()).toEqual(DEFAULTS)
  })

  it('接受 skipProviders 键，并拒绝任何别的键', () => {
    expect(resolveSkipProviders(['kimi-code']).has('kimi-code')).toBe(true)
    expect(resolveSkipProviders().has('kimi-code')).toBe(true)
    expect(resolveSkipProviders([]).size).toBe(0)
    expect(() => resolveConfig({ skipProviders: ['kimi-code'] })).not.toThrow()
    expect(() => resolveConfig({ threshold: 10 } as unknown as ToolResultPruneConfig))
      .toThrow(/unknown key "threshold"/)
    expect(() => resolveConfig({ skipProvider: ['kimi-code'] } as unknown as ToolResultPruneConfig))
      .toThrow(/unknown key "skipProvider"/)
  })

  it('拒绝非法标量与超出阈值的输出预算', () => {
    const bad: Array<[unknown, RegExp]> = [
      [{ thresholdChars: 0 }, /thresholdChars .* positive integer/],
      [{ thresholdChars: 1.5 }, /thresholdChars .* positive integer/],
      [{ headChars: -1 }, /headChars .* non-negative integer/],
      [{ tailChars: 1.5 }, /tailChars .* non-negative integer/],
      [{ thresholdChars: 50, headChars: 20, tailChars: 20 }, /headChars \+ marker \+ tailChars/],
    ]
    for (const [config, pattern] of bad) {
      expect(() => resolveConfig(config as ToolResultPruneConfig)).toThrow(pattern)
    }
  })
})

describe('内容变换', () => {
  it('按码点计数，代理对只算一个', () => {
    expect(codePointLength('a😀b')).toBe(3)
    expect(codePointLength('😀')).toBe(1)
    expect(codePointLength('')).toBe(0)
  })

  it('只度量文本块，且预算内返回 null', () => {
    const pruner = createPruner()
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'a😀b' },
      { type: 'reasoning', text: 'not measured' },
    ]
    expect(pruner.measureContent(blocks)).toBe(3)
    expect(pruner.pruneContent(blocks)).toBeNull()
  })

  it('保留配置的头部与尾部，且不劈开代理对', () => {
    const pruner = createPruner()
    const pruned = pruner.pruneContent([{ type: 'text', text: '😀'.repeat(60) }])
    expect(pruned).toEqual([{
      type: 'text',
      text: `${'😀'.repeat(4)}${PRUNE_MARKER}${'😀'.repeat(3)}`,
    }])
    expect(pruner.measureContent(pruned ?? [])).toBeLessThanOrEqual(SMALL.thresholdChars as number)
    expect((pruned?.[0] as { text: string }).text).not.toContain('\uFFFD')
  })

  it('保留非文本块与它们的相对顺序', () => {
    const pruner = createPruner()
    const reasoning: ContentBlock = { type: 'reasoning', text: 'private-rich-block' }
    const pruned = pruner.pruneContent([
      { type: 'text', text: 'A'.repeat(40) },
      reasoning,
      { type: 'text', text: 'B'.repeat(30) },
      { type: 'text', text: 'C'.repeat(30) },
    ])
    expect(pruned).toEqual([
      { type: 'text', text: `AAAA${PRUNE_MARKER}` },
      reasoning,
      { type: 'text', text: 'CCC' },
    ])
    expect(pruner.measureContent(pruned ?? [])).toBeLessThanOrEqual(SMALL.thresholdChars as number)
  })

  it('零头零尾也能收敛到只剩标记', () => {
    const pruner = createPruner({
      thresholdChars: codePointLength(PRUNE_MARKER),
      headChars: 0,
      tailChars: 0,
    })
    const pruned = pruner.pruneContent([{ type: 'text', text: 'x'.repeat(100) }])
    expect(pruned).toEqual([{ type: 'text', text: PRUNE_MARKER }])
    expect(pruner.measureContent(pruned ?? [])).toBe(pruner.config.thresholdChars)
  })

  it('pruneContent 单次 limits 覆盖配置预算且不修改实例配置', () => {
    const pruner = createPruner({ thresholdChars: 1_000, headChars: 100, tailChars: 100 })
    const blocks: ContentBlock[] = [{ type: 'text', text: `${'a'.repeat(150)}${'b'.repeat(150)}` }]

    expect(pruner.pruneContent(blocks)).toBeNull()
    expect(pruner.pruneContent(blocks, { thresholdChars: 200, headChars: 20, tailChars: 10 }))
      .toEqual([{ type: 'text', text: `${'a'.repeat(20)}${PRUNE_MARKER}${'b'.repeat(10)}` }])
    expect(pruner.config).toEqual({ thresholdChars: 1_000, headChars: 100, tailChars: 100 })
    expect(Object.isFrozen(pruner.config)).toBe(true)

    const small = createPruner()
    const shortBlocks: ContentBlock[] = [{ type: 'text', text: 'c'.repeat(80) }]
    expect(small.pruneContent(shortBlocks)).not.toBeNull()
    const wider = small.pruneContent(shortBlocks, { thresholdChars: 60, headChars: 10, tailChars: 10 })
    expect(wider).toEqual([{ type: 'text', text: `${'c'.repeat(10)}${PRUNE_MARKER}${'c'.repeat(10)}` }])
  })

  it('pruneContent 拒绝非法 limits 并沿用插件配置的报错', () => {
    const pruner = createPruner()
    const blocks: ContentBlock[] = [{ type: 'text', text: 'x'.repeat(300) }]
    expect(() => pruner.pruneContent(blocks, { thresholdChars: 100, headChars: 80, tailChars: 80 }))
      .toThrow('ToolResultPruneConfig: headChars + marker + tailChars (199) must be at most thresholdChars (100)')
    expect(() => pruner.pruneContent(blocks, { thresholdChars: 0, headChars: 0, tailChars: 0 }))
      .toThrow(/thresholdChars .* positive integer/)
    expect(() => pruner.pruneContent(blocks, { thresholdChars: 200, headChars: -1, tailChars: 10 }))
      .toThrow(/headChars .* non-negative integer/)
    expect(() => pruner.pruneContent(blocks, { thresholdChars: 200, headChars: 10, tailChars: 1.5 }))
      .toThrow(/tailChars .* non-negative integer/)
    expect(() => pruner.pruneContent(blocks, {
      thresholdChars: 200, headChars: 10, tailChars: 10, extra: true,
    } as never)).toThrow(/unknown key "extra"/)

    expect(pruner.config).toEqual(SMALL)
    expect(pruner.pruneContent(blocks)).toEqual([{
      type: 'text',
      text: `${'x'.repeat(4)}${PRUNE_MARKER}${'x'.repeat(3)}`,
    }])
  })

  it('单次 limits 调用后 pruneSession 与无损接口仍使用实例默认配置', async () => {
    const pruner = createPruner({ ...SMALL, skipProviders: [] })
    const blocks: ContentBlock[] = [{ type: 'text', text: 'z'.repeat(200) }]
    const custom = pruner.pruneContent(blocks, { thresholdChars: 150, headChars: 50, tailChars: 50 })
    expect(custom).toEqual([{ type: 'text', text: `${'z'.repeat(50)}${PRUNE_MARKER}${'z'.repeat(50)}` }])
    expect(pruner.pruneContent(blocks, undefined)).toEqual(pruner.pruneContent(blocks))

    const mock = createMockSession({
      provider: 'unmanaged-provider',
      results: [{ callId: 'call-after-limits', content: blocks }],
    })
    const result = pruner.pruneSession(mock.session)
    expect(result.pruned).toHaveLength(1)
    expect(result.pruned[0]?.charsAfter).toBe(4 + codePointLength(PRUNE_MARKER) + 3)

    const losslessMock = createMockSession({
      provider: 'unmanaged-provider',
      results: [{ callId: 'call-lossless', content: blocks }],
    })
    const lossless = await pruner.pruneSessionLossless(losslessMock.session)
    expect(lossless.pruned).toHaveLength(1)
    expect(lossless.pruned[0]?.charsAfter).toBe(4 + codePointLength(PRUNE_MARKER) + 3)
  })
})

describe('provider 感知的会话修剪', () => {
  it('kimi-code 会话整场跳过：不读事件、不写事件、表原样', () => {
    const pruner = createPruner()
    const mock = createMockSession({
      provider: 'kimi-code',
      results: [{ callId: 'call-one', content: [{ type: 'text', text: 'x'.repeat(200) }] }],
    })
    const nodesBefore = [...mock.nodes]

    expect(pruner.pruneSession(mock.session)).toEqual({ pruned: [], charsRemoved: 0 })
    expect(mock.reads).toEqual([])
    expect(mock.appended).toEqual([])
    expect(mock.nodes).toEqual(nodesBefore)
  })

  it('扁平 provider 字段同样能识别 kimi-code', () => {
    const pruner = createPruner()
    const mock = createMockSession({
      flatProvider: 'kimi-code',
      results: [{ callId: 'call-flat', content: [{ type: 'text', text: 'y'.repeat(200) }] }],
    })
    expect(pruner.pruneSession(mock.session)).toEqual({ pruned: [], charsRemoved: 0 })
    expect(mock.appended).toEqual([])
  })

  it('minimax-code 会话整场跳过：默认名单里就有它，一次都不改历史', () => {
    const pruner = createPruner()
    const mock = createMockSession({
      provider: 'minimax-code',
      results: [{ callId: 'call-minimax', content: [{ type: 'text', text: 'm'.repeat(200) }] }],
    })
    const nodesBefore = [...mock.nodes]

    expect(pruner.pruneSession(mock.session)).toEqual({ pruned: [], charsRemoved: 0 })
    expect(mock.reads).toEqual([])
    expect(mock.appended).toEqual([])
    expect(mock.nodes).toEqual(nodesBefore)
  })

  it('自定义 skipProviders 覆盖默认名单', () => {
    const pruner = createPruner({ ...SMALL, skipProviders: ['opendesign'] })
    const skipped = createMockSession({
      provider: 'opendesign',
      results: [{ callId: 'call-two', content: [{ type: 'text', text: 'z'.repeat(200) }] }],
    })
    expect(pruner.pruneSession(skipped.session)).toEqual({ pruned: [], charsRemoved: 0 })

    const pruned = createMockSession({
      provider: 'kimi-code',
      results: [{ callId: 'call-three', content: [{ type: 'text', text: 'z'.repeat(200) }] }],
    })
    expect(pruner.pruneSession(pruned.session).pruned).toHaveLength(1)
  })

  it('非缓存 provider 会话做头/中/尾修剪，并紧挨着写计价与替换事件', () => {
    const pruner = createPruner()
    const mock = createMockSession({
      provider: 'unmanaged-provider',
      results: [{ callId: 'call-codex', content: [{ type: 'text', text: 'x'.repeat(200) }] }],
    })
    const originalSeq = mock.nodes[0] as number

    const result = pruner.pruneSession(mock.session)
    expect(result.pruned).toHaveLength(1)
    expect(result.charsRemoved).toBeGreaterThan(0)

    const entry = result.pruned[0]
    expect(entry).toMatchObject({
      originalSeq,
      callId: 'call-codex',
      charsBefore: 200,
    })
    expect(entry?.charsAfter).toBeLessThanOrEqual(SMALL.thresholdChars as number)
    expect(entry?.replacementSeq).toBeGreaterThan(originalSeq)

    expect(mock.appended).toHaveLength(2)
    const metering = mock.appended[0]
    expect(metering?.type).toBe('compaction/prune')
    expect(metering?.data).toMatchObject({
      shadowedRange: { start: originalSeq, end: originalSeq },
      shadowedSeqs: [originalSeq],
      shadowedTokenCount: METER_TOKENS,
    })

    const replacement = mock.appended[1]
    expect(replacement?.type).toBe('tool/result')
    expect(replacement?.options).toEqual({
      surfaceOp: { op: 'replace', startSeq: originalSeq, endSeq: originalSeq },
      sourceEventSeqs: [originalSeq],
    })
    expect(replacement?.data['meta']).toEqual({ source: 'test-fixture' })
    const message = replacement?.data['message'] as {
      content: ContentBlock[]
      source: { callId: string }
    }
    expect(message.source.callId).toBe('call-codex')
    expect(message.content).toEqual([{
      type: 'text',
      text: `${'x'.repeat(4)}${PRUNE_MARKER}${'x'.repeat(3)}`,
    }])
    expect(Object.isFrozen(message)).toBe(true)
    expect(Object.isFrozen(message.content)).toBe(true)
  })

  it.each(['unmanaged-provider', 'custom-no-cache', 'doubao-work'])('%s provider 也会照常修剪', (provider) => {
    const pruner = createPruner()
    const mock = createMockSession({
      provider,
      results: [{
        callId: `call-${provider}`,
        content: [{ type: 'text', text: 'q'.repeat(120) }],
      }],
    })
    expect(pruner.pruneSession(mock.session).pruned).toHaveLength(1)
    expect(mock.appended.map(event => event.type)).toEqual(['compaction/prune', 'tool/result'])
  })

  it.each(['claude', 'claude-subscription', 'claude-api', 'anthropic', 'openai', 'deepseek', 'deepseek-account', 'gemini', 'google', 'moonshot', 'kimi', 'minimax', 'qoder', 'relayone', 'opencode-go', 'command-code', 'cline-pass', 'opendesign', 'workbuddy-subscription'])('%s 的缓存前缀与 thinking 重放保持原样', (provider) => {
    const pruner = createPruner()
    const mock = createMockSession({
      provider,
      results: [{ callId: 'call-' + provider, content: [{ type: 'text', text: 'q'.repeat(120) }] }],
    })
    expect(pruner.pruneSession(mock.session).pruned).toHaveLength(0)
    expect(mock.appended).toHaveLength(0)
  })

  it('跳过短结果，并在第二遍收敛', () => {
    const pruner = createPruner()
    const mock = createMockSession({
      provider: 'unmanaged-provider',
      results: [
        { callId: 'long-a', content: [{ type: 'text', text: 'A'.repeat(100) }] },
        { callId: 'short-b', content: [{ type: 'text', text: 'short' }] },
        { callId: 'long-c', content: [{ type: 'text', text: 'C'.repeat(80) }] },
      ],
    })
    const first = pruner.pruneSession(mock.session)
    expect(first.pruned.map(entry => entry.callId)).toEqual(['long-a', 'long-c'])
    expect(first.charsRemoved).toBe(
      first.pruned.reduce((sum, entry) => sum + entry.charsBefore - entry.charsAfter, 0),
    )
    // 第二遍读到的是替换后的内容：已在预算内，不再改写，也不再省字符。
    const second = pruner.pruneSession(mock.session)
    expect(second.pruned).toHaveLength(0)
    expect(second.charsRemoved).toBe(0)
  })

  it('会话没有 provider 信息时按"不跳过"处理', () => {
    expect(readSessionProvider({})).toBeUndefined()
    expect(readSessionProvider(null)).toBeUndefined()
    expect(shouldSkipPruningForSession({})).toBe(false)
    expect(shouldSkipPruningForSession({ requestHeader: () => ({ config: {} }) })).toBe(false)
    expect(shouldSkipPruningForSession({
      requestHeader: () => {
        throw new Error('gone')
      },
      provider: 'kimi-code',
    })).toBe(true)
  })
})

describe('宿主级跨 preset 守卫', () => {
  it('安装时包装已存在的实例，事件到来时包装新挂的实例', () => {
    const host = createFakeHost()
    const existing = createPruner()
    const existingSpy = vi.spyOn(existing, 'pruneSession')
    host.store[Symbol('first')] = { name: PRUNER_SERVICE_NAME, value: existing }

    const guard = installToolResultPrunerGuard(host.ctx)
    expect(existing.pruneSession).not.toBe(existingSpy)
    expect(guard.wrapPruner(existing)).toBe(false)

    const late = createPruner()
    const lateSpy = vi.spyOn(late, 'pruneSession')
    host.store[Symbol('second')] = { name: PRUNER_SERVICE_NAME, value: late }
    expect(late.pruneSession).toBe(lateSpy)

    host.emit('agent/pre-step', { ctx: { reflect: { store: {} }, get: () => undefined } })
    expect(late.pruneSession).not.toBe(lateSpy)

    const foreignPrune = (): { pruned: never[]; charsRemoved: number } => ({
      pruned: [],
      charsRemoved: 0,
    })
    const foreign = { pruneSession: foreignPrune }
    host.store[Symbol('foreign')] = { name: 'someOtherService', value: foreign }
    host.emit('agent/request-error', { ctx: { reflect: { store: {} } } })
    expect(foreign.pruneSession).toBe(foreignPrune)

    guard.dispose()
  })

  it('一个修剪器都包不上时点名一次，而不是静默空转', () => {
    const host = createFakeHost()
    const warnings: string[] = []
    ;(host.ctx as Record<string, unknown>)['logger'] = { warn: (message: string) => { warnings.push(message) } }
    const guard = installToolResultPrunerGuard(host.ctx)

    host.emit('agent/pre-step', { ctx: { reflect: { store: {} } } })
    host.emit('agent/pre-step', { ctx: { reflect: { store: {} } } })
    expect(warnings).toHaveLength(0)

    host.emit('agent/pre-step', { ctx: { reflect: { store: {} } } })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('pruner guard has wrapped no pruner')

    // 只报一次。
    host.emit('agent/pre-step', { ctx: { reflect: { store: {} } } })
    expect(warnings).toHaveLength(1)
    guard.dispose()
  })

  it('包上实例之后不再点名空转', () => {
    const host = createFakeHost()
    const warnings: string[] = []
    ;(host.ctx as Record<string, unknown>)['logger'] = { warn: (message: string) => { warnings.push(message) } }
    host.store[Symbol('pruner')] = { name: PRUNER_SERVICE_NAME, value: createPruner() }
    const guard = installToolResultPrunerGuard(host.ctx)
    for (let index = 0; index < 5; index += 1) {
      host.emit('agent/pre-step', { ctx: { reflect: { store: {} } } })
    }
    expect(warnings).toHaveLength(0)
    guard.dispose()
  })

  it('kimi-code 与原生 Codex 会话被短路，禁用原生后恢复剪裁', () => {
    const host = createFakeHost()
    const pruner = createPruner()
    const spy = vi.spyOn(pruner, 'pruneSession')
    host.store[Symbol('pruner')] = { name: PRUNER_SERVICE_NAME, value: pruner }
    const guard = installToolResultPrunerGuard(host.ctx)

    const kimi = createMockSession({
      provider: 'kimi-code',
      results: [{ callId: 'kimi-call', content: [{ type: 'text', text: 'k'.repeat(200) }] }],
    })
    expect(pruner.pruneSession(kimi.session)).toEqual({ pruned: [], charsRemoved: 0 })
    expect(spy).not.toHaveBeenCalled()
    expect(kimi.appended).toEqual([])

    const codex = createMockSession({
      provider: 'codex-chatgpt',
      results: [{ callId: 'codex-call', content: [{ type: 'text', text: 'c'.repeat(200) }] }],
    })
    const result = pruner.pruneSession(codex.session)
    expect(result).toEqual({ pruned: [], charsRemoved: 0 })
    expect(spy).not.toHaveBeenCalled()
    expect(codex.appended).toEqual([])

    vi.stubEnv('DSH_CODEX_REMOTE_COMPACTION', '0')
    const fallback = createMockSession({
      provider: 'codex-chatgpt',
      results: [{ callId: 'codex-fallback', content: [{ type: 'text', text: 'c'.repeat(200) }] }],
    })
    const restored = pruner.pruneSession(fallback.session)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(restored.pruned).toHaveLength(1)
    expect(fallback.appended.map(event => event.type)).toEqual(['compaction/prune', 'tool/result'])

    vi.unstubAllEnvs()
    guard.dispose()
  })

  it('minimax-code 会话在宿主级守卫里也被短路', () => {
    const host = createFakeHost()
    const pruner = createPruner()
    const spy = vi.spyOn(pruner, 'pruneSession')
    host.store[Symbol('pruner')] = { name: PRUNER_SERVICE_NAME, value: pruner }
    const guard = installToolResultPrunerGuard(host.ctx)

    const minimax = createMockSession({
      provider: 'minimax-code',
      results: [{ callId: 'minimax-call', content: [{ type: 'text', text: 'm'.repeat(200) }] }],
    })

    expect(pruner.pruneSession(minimax.session)).toEqual({ pruned: [], charsRemoved: 0 })
    expect(spy).not.toHaveBeenCalled()
    expect(minimax.appended).toEqual([])

    guard.dispose()
  })

  it('dispose 还原原方法并摘掉监听器', () => {
    const host = createFakeHost()
    const pruner = createPruner()
    const spy = vi.spyOn(pruner, 'pruneSession')
    host.store[Symbol('pruner')] = { name: PRUNER_SERVICE_NAME, value: pruner }

    const guard = installToolResultPrunerGuard(host.ctx, { skipProviders: ['kimi-code'] })
    expect(host.listenerCount('agent/pre-step')).toBe(1)
    expect(host.listenerCount('agent/request-error')).toBe(1)
    expect(host.listenerCount('agent/request-finish')).toBe(1)
    expect(pruner.pruneSession).not.toBe(spy)

    guard.dispose()
    expect(pruner.pruneSession).toBe(spy)
    expect(host.listenerCount('agent/pre-step')).toBe(0)
    expect(host.listenerCount('agent/request-error')).toBe(0)
    expect(host.listenerCount('agent/request-finish')).toBe(0)

    const latePruner = createPruner()
    const lateSpy = vi.spyOn(latePruner, 'pruneSession')
    host.store[Symbol('late')] = { name: PRUNER_SERVICE_NAME, value: latePruner }
    host.emit('agent/pre-step', { ctx: { reflect: { store: {} } } })
    expect(latePruner.pruneSession).toBe(lateSpy)

    const kimi = createMockSession({
      provider: 'kimi-code',
      results: [{ callId: 'kimi-again', content: [{ type: 'text', text: 'k'.repeat(200) }] }],
    })
    pruner.pruneSession(kimi.session)
    expect(spy).toHaveBeenCalledTimes(1)

    guard.dispose()
    expect(host.listenerCount('agent/pre-step')).toBe(0)
  })

  it('也能从隔离 realm 的 agent.ctx.get 找到实例', () => {
    const host = createFakeHost()
    const guard = installToolResultPrunerGuard(host.ctx, { skipProviders: ['kimi-code'] })

    const isolated = createPruner()
    const isolatedSpy = vi.spyOn(isolated, 'pruneSession')
    const realmStore: Record<symbol, { name?: string; value?: unknown }> = {}
    const agentCtx = {
      reflect: { store: realmStore },
      get(name: string) {
        return name === PRUNER_SERVICE_NAME ? isolated : undefined
      },
    }

    host.emit('agent/pre-step', { ctx: agentCtx })
    expect(isolated.pruneSession).not.toBe(isolatedSpy)

    const kimi = createMockSession({
      provider: 'kimi-code',
      results: [{ callId: 'isolated-kimi', content: [{ type: 'text', text: 'i'.repeat(200) }] }],
    })
    expect(isolated.pruneSession(kimi.session)).toEqual({ pruned: [], charsRemoved: 0 })
    expect(isolatedSpy).not.toHaveBeenCalled()

    guard.dispose()
    expect(isolated.pruneSession).toBe(isolatedSpy)
  })

  it('既能拒绝非修剪器对象，也能在没有 on/get 的宿主上安静地什么都不做', () => {
    const emptyHost = installToolResultPrunerGuard(undefined)
    expect(emptyHost.wrapPruner({})).toBe(false)
    expect(emptyHost.wrapPruner(null)).toBe(false)
    expect(emptyHost.wrapPruner({ pruneSession: 'not-a-function' })).toBe(false)
    emptyHost.dispose()

    const guard = installToolResultPrunerGuard({})
    expect(guard.wrapPruner(createPruner())).toBe(true)
    guard.dispose()
  })
})

async function emitWaterfall(
  host: FakeHost,
  event: string,
  payload: unknown,
  next: () => Promise<unknown>,
): Promise<unknown> {
  const bucket = host.listeners.get(event) ?? []
  const entry = bucket[bucket.length - 1]
  if (entry === undefined) throw new Error(`no listener registered for ${event}`)
  const listener = entry.listener as unknown as (...args: unknown[]) => unknown
  return await listener(payload, next)
}

describe('瀑布事件的 next() 转交', () => {
  const ENTER = { kind: 'enter', messages: [] }

  it.each(['agent/pre-step', 'agent/request', 'agent/request-error', 'agent/request-finish'])(
    '%s 会被调用，并把它的结果原样交回去',
    async (event) => {
      const host = createFakeHost()
      const guard = installToolResultPrunerGuard(host.ctx)
      let calls = 0
      const result = await emitWaterfall(
        host,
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

  it('agent.ctx 缺席时也照样转交', async () => {
    const host = createFakeHost()
    const guard = installToolResultPrunerGuard(host.ctx)
    let calls = 0
    const result = await emitWaterfall(host, 'agent/pre-step', { agent: {} }, async () => {
      calls += 1
      return ENTER
    })
    expect(calls).toBe(1)
    expect(result).toBe(ENTER)
    guard.dispose()
  })

  it('扫描抛错时也照样转交', async () => {
    const host = createFakeHost()
    const guard = installToolResultPrunerGuard(host.ctx)
    Object.defineProperty(host.ctx, 'reflect', {
      configurable: true,
      get() {
        throw new Error('reflect exploded')
      },
    })
    host.ctx['get'] = () => {
      throw new Error('get exploded')
    }
    let calls = 0
    const result = await emitWaterfall(
      host,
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

  it('没有 next 参数时返回 undefined，也不抛错', async () => {
    const host = createFakeHost()
    const guard = installToolResultPrunerGuard(host.ctx)
    const bucket = host.listeners.get('agent/pre-step') ?? []
    const entry = bucket[bucket.length - 1]
    if (entry === undefined) throw new Error('no listener registered for agent/pre-step')
    const listener = entry.listener as unknown as (...args: unknown[]) => unknown
    expect(await listener({ agent: {} })).toBeUndefined()
    guard.dispose()
  })
})

interface FakeToolEntry {
  readonly name: string
}

interface FakeToolSet {
  readonly admitted: readonly string[]
}

interface FakeToolsService {
  definitions(scope?: unknown, toolSet?: unknown): FakeToolEntry[]
}

function createFakeToolsService(entries: FakeToolEntry[]): FakeToolsService {
  return {
    definitions(_scope?: unknown, toolSet?: unknown): FakeToolEntry[] {
      if (toolSet === undefined) return [...entries]
      const admitted = (toolSet as FakeToolSet).admitted ?? []
      return entries.filter(entry => admitted.includes(entry.name))
    },
  }
}

function createProviderScope(provider: string): Record<string, unknown> {
  return {
    session: {
      requestHeader: () => ({ config: { provider } }),
    },
  }
}

async function emitAssemble(
  host: FakeHost,
  scope: unknown,
  next: () => Promise<unknown>,
): Promise<{ sections: { name?: unknown; text?: unknown }[] }> {
  const bucket = host.listeners.get('system-prompt/assemble') ?? []
  const entry = bucket[bucket.length - 1]
  if (entry === undefined) throw new Error('no listener registered for system-prompt/assemble')
  const listener = entry.listener as unknown as (
    assembly: unknown,
    context: unknown,
    next: () => Promise<unknown>,
  ) => Promise<unknown>
  return await listener({}, { scope }, next) as { sections: { name?: unknown; text?: unknown }[] }
}

function sdkTextOf(assembly: { sections: { name?: unknown; text?: unknown }[] }): string {
  const section = assembly.sections.find(entry => entry.name === PTC_SDK_SECTION_NAME)
  return typeof section?.text === 'string' ? section.text : ''
}

describe('PTC SDK 段缓存守卫的默认受保护线路', () => {
  it('默认受保护的 provider 同时包含 kimi-code 与 minimax-code', () => {
    expect(KIMI_CODE_PROVIDER).toBe('kimi-code')
    expect(MINIMAX_CODE_PROVIDER).toBe('minimax-code')
    expect(DEFAULT_PTC_SDK_CACHE_PROVIDERS).toEqual([
      KIMI_CODE_PROVIDER,
      MINIMAX_CODE_PROVIDER,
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
    expect(Object.isFrozen(DEFAULT_PTC_SDK_CACHE_PROVIDERS)).toBe(true)
    expect(DEFAULT_PTC_SDK_CACHE_PROVIDERS).not.toContain('doubao-work')
  })

  it('minimax-code 的 scope 默认就冻结 tools:sdk 段', async () => {
    const tools = createFakeToolsService([{ name: 'a' }, { name: 'b' }])
    const host = createFakeHost()
    host.store[Symbol('tools')] = { name: 'tools', value: tools }
    const guard = installPtcSdkCacheGuard(host.ctx)
    const scope = createProviderScope(MINIMAX_CODE_PROVIDER)

    const first = await emitAssemble(host, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V1' }],
    }))
    const second = await emitAssemble(host, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V2' }],
    }))

    expect(sdkTextOf(first)).toBe('SDK-V1')
    expect(sdkTextOf(second)).toBe('SDK-V1')

    guard.dispose()
  })

  it('minimax-code 默认忽略步骤级 toolSet（可见工具表不随步骤漂移）', () => {
    const tools = createFakeToolsService([{ name: 'a' }, { name: 'b' }])
    const host = createFakeHost()
    host.store[Symbol('tools')] = { name: 'tools', value: tools }
    const guard = installPtcSdkCacheGuard(host.ctx)
    const scope = createProviderScope(MINIMAX_CODE_PROVIDER)

    expect(tools.definitions(scope, { admitted: ['a'] }).map(entry => entry.name))
      .toEqual(['a', 'b'])

    guard.dispose()
  })

  it('未受保护的 provider 仍然按步骤过滤，SDK 段照常改写', async () => {
    const tools = createFakeToolsService([{ name: 'a' }, { name: 'b' }])
    const host = createFakeHost()
    host.store[Symbol('tools')] = { name: 'tools', value: tools }
    const guard = installPtcSdkCacheGuard(host.ctx)
    const scope = createProviderScope('unmanaged-provider')

    await emitAssemble(host, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V1' }],
    }))
    const second = await emitAssemble(host, scope, async () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-V2' }],
    }))

    expect(sdkTextOf(second)).toBe('SDK-V2')

    guard.dispose()
  })
})
