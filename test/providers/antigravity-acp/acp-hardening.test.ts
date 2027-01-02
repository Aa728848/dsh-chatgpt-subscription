// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AcpError, type AcpClient, type AcpClientHandlers } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { BRIDGE_MAX_TOOL_BYTES, McpBridge } from '../../../src/host/providers/antigravity-acp/mcp-bridge.ts'
import { defaultAntigravityAcpSettings, type AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import { isBridgeToolCall } from '../../../src/host/providers/antigravity-acp/tool-policy.ts'
import { configureModel } from '../../../src/host/providers/antigravity-acp/turn-engine.ts'
import {
  clearAcpLiveSessions,
  dropAcpLiveSession,
  readAcpLiveTokens,
  trackAcpLiveSession,
} from '../../../src/host/providers/antigravity-acp/live-tokens.ts'
import { RuntimeMeterCollector } from '../../../src/host/runtime/meter/collector.ts'
import { recordCacheWarmupUsage } from '../../../src/host/runtime/cache-warmup/usage.ts'

const TOOL: ToolSchema = {
  name: 'read_file',
  description: 'Read a file.',
  parameters: { type: 'object', properties: {} },
}

interface AcpAdapterTestOptions {
  readonly acpSessionId?: string
  readonly dormantSessionLimit?: number
  readonly failBegin?: boolean
}

function createAdapter(
  behavior: (method: string, handlers: AcpClientHandlers) => unknown,
  options: AcpAdapterTestOptions = {},
) {
  const settings = defaultAntigravityAcpSettings()
  return new AntigravityAcpAdapter({
    settings: { read: async () => settings } as unknown as AntigravityAcpSettingsStore,
    loadCatalog: async () => undefined,
    resolveLaunch: async () => ({ command: 'mock', args: ['acp'] }),
    cwd: () => process.cwd(),
    idleProcessLimit: 0,
    ...(options.dormantSessionLimit === undefined ? {} : { dormantSessionLimit: options.dormantSessionLimit }),
    ...(options.failBegin ? {
      sessionState: {
        readPending: async () => undefined, read: async () => undefined, begin: async () => { throw new Error('begin failed') },
      } as never,
    } : {}),
    spawnClient: (_launch, _cwd, handlers) => ({
      alive: true,
      supportsSessionClose: true,
      supportsSessionResume: false,
      rebind(next: AcpClientHandlers) { handlers = next },
      notify() {},
      dispose: async () => {},
      async request(method: string) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
        if (method === 'session/new') return { sessionId: options.acpSessionId ?? 's1' }
        if (method === 'session/set_config_option' || method === 'session/close') return {}
        return behavior(method, handlers)
      },
    }) as unknown as AcpClient,
  })
}

describe('ACP bridge identity, catalogue and shutdown hardening', () => {
  it('rejects explicit null name while still allowing omitted name via metadata', async () => {
    const bridge = new McpBridge([TOOL])
    try {
      const desc = await bridge.start()
      const rawInput = { ServerName: desc.name, ToolName: TOOL.name }
      expect(isBridgeToolCall({ rawInput }, bridge)).toBe(true)
      expect(isBridgeToolCall({ name: null, rawInput }, bridge)).toBe(false)
    } finally {
      await bridge.close()
    }
  })

  it('wakes pending waitForWork consumers on suspend', async () => {
    const bridge = new McpBridge([TOOL])
    try {
      await bridge.start()
      const waiting = bridge.waitForWork(AbortSignal.timeout(2_000))
      bridge.suspend()
      expect(await waiting).toBe(false)
    } finally {
      await bridge.close()
    }
  })

  it('keeps >256 tools within aggregate budget and rejects duplicate, invalid, or oversized catalogues', async () => {
    const many: ToolSchema[] = Array.from({ length: 280 }, (_, index) => ({
      name: `tool_${index}`,
      description: 'ok',
      parameters: { type: 'object', properties: {} },
    }))
    const bridge = new McpBridge(many)
    try {
      const desc = await bridge.start()
      const response = await fetch(desc.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: desc.headers[0]!.value },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      const payload = (await response.json()) as { result: { tools: unknown[] } }
      expect(payload.result.tools).toHaveLength(280)
    } finally {
      await bridge.close()
    }

    expect(() => new McpBridge([TOOL, TOOL])).toThrow(/duplicate/i)
    expect(() => new McpBridge([{ name: '   ', description: '', parameters: {} }])).toThrow(/Invalid or duplicate/)

    const hugeParam = 'x'.repeat(BRIDGE_MAX_TOOL_BYTES + 1024)
    const oversized: ToolSchema[] = Array.from({ length: 260 }, (_, index) => ({
      name: `big_${index}`,
      description: '',
      parameters: { type: 'object', description: hugeParam },
    }))
    expect(() => new McpBridge(oversized)).toThrow(/catalogue exceeds/)
  })
})

describe('ACP model setup classification hardening', () => {
  const failing = (error: unknown) => ({ request: async () => { throw error } }) as unknown as AcpClient
  const codeOf = async (run: Promise<unknown>): Promise<string | undefined> => {
    try {
      await run
      return undefined
    } catch (error) {
      const record = error as { failure?: { code?: string }; code?: string }
      return record.failure?.code ?? record.code
    }
  }

  it('classifies upstream blocks on -32602, extended transport failures and malformed catalogues', async () => {
    const validSession = { configOptions: [{ id: 'model', options: [{ value: 'gemini-a' }] }] }
    const malformedSession = { configOptions: [{ id: 'model', options: [{ value: 'gemini-a' }, { value: null }] }] }

    expect(await codeOf(configureModel(failing(new AcpError('verification required', -32602)), 's1', 'gemini-b', undefined, undefined, validSession)))
      .toBe('ACP_UPSTREAM_BLOCKED')
    expect(await codeOf(configureModel(failing(new AcpError('failed to get load code assist response: EOF', -32602)), 's1', 'gemini-b', undefined, undefined, validSession)))
      .toBe('ACP_MODEL_CATALOG_UNAVAILABLE')
    expect(await codeOf(configureModel(failing(new AcpError('read tcp: connection reset by peer', -32603)), 's1', 'gemini-a', undefined, undefined, validSession)))
      .toBe('ACP_MODEL_CATALOG_UNAVAILABLE')
    expect(await codeOf(configureModel(failing(new AcpError('502 bad gateway', -32603)), 's1', 'gemini-a', undefined, undefined, validSession)))
      .toBe('ACP_MODEL_CATALOG_UNAVAILABLE')
    expect(await codeOf(configureModel(failing(new AcpError('internal error', -32603)), 's1', 'gemini-b', undefined, undefined, malformedSession)))
      .toBe('ACP_MODEL_CATALOG_UNAVAILABLE')
  })
})

describe('ACP adapter image validation, executor failure and post-tool crash safety', () => {
  it('rejects unreadable current-turn user image attachments before starting a session', async () => {
    const adapter = createAdapter(() => ({ stopReason: 'end_turn' }))
    try {
      await expect(async () => {
        for await (const _chunk of adapter.stream({
          sessionId: 'img-check',
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          messages: [{
            role: 'user',
            content: [{ type: 'image', attachment: { attachmentId: 'sha256:missing', mediaType: 'image/png', bytes: 10, width: 1, height: 1 } }],
          }],
        } as never)) {
          // no-op
        }
      }).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    } finally {
      await adapter.dispose()
    }
  })

  it('fails turns that return a raw executor construction warning with ACP_PROFILE_INVALID', async () => {
    const adapter = createAdapter((_method, handlers) => {
      handlers.onSessionUpdate?.('s1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '⚠ failed to construct executor: invalid tool' },
      })
      return { stopReason: 'end_turn' }
    })
    try {
      const chunks: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        sessionId: 'exec-warn',
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) {
        chunks.push(chunk)
      }
      expect(chunks.at(-1)).toMatchObject({
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'ACP_PROFILE_INVALID' } },
      })
    } finally {
      await adapter.dispose()
    }
  })

  it('reports ACP_UNCONFIRMED_TOOL_RESULT when the process exits after tool activity', async () => {
    const adapter = createAdapter((_method, handlers) => new Promise(() => {
      handlers.onSessionUpdate?.('s1', {
        sessionUpdate: 'tool_call',
        toolCallId: 'native-1',
        name: 'run_command',
        kind: 'execute',
      })
      handlers.onExit?.({ code: 1, signal: null })
    }))
    try {
      await expect(async () => {
        for await (const _chunk of adapter.stream({
          sessionId: 'post-tool-exit',
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) {
          // no-op
        }
      }).rejects.toMatchObject({ failure: { code: 'ACP_UNCONFIRMED_TOOL_RESULT' } })
    } finally {
      await adapter.dispose()
    }
  })

  it('never parks a cancelled ACP turn that had native tool activity', async () => {
    let sessions = 0
    const settings = defaultAntigravityAcpSettings()
    const controller = new AbortController()
    const adapter = new AntigravityAcpAdapter({
      settings: { read: async () => settings } as unknown as AntigravityAcpSettingsStore,
      loadCatalog: async () => undefined,
      resolveLaunch: async () => ({ command: 'mock', args: ['acp'] }),
      cwd: () => process.cwd(),
      idleProcessLimit: 0,
      spawnClient: (_launch, _cwd, handlers) => {
        let resolveCancelled: ((value: unknown) => void) | undefined
        return {
          alive: true,
          supportsSessionClose: true,
          supportsSessionResume: false,
          rebind(next: AcpClientHandlers) { handlers = next },
          notify(method: string) {
            if (method === 'session/cancel') resolveCancelled?.({ stopReason: 'cancelled' })
          },
          dispose: async () => {},
          async request(method: string) {
            if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
            if (method === 'session/new') return { sessionId: `s-${++sessions}` }
            if (method === 'session/set_config_option' || method === 'session/close') return {}
            if (sessions === 1) {
              handlers.onSessionUpdate?.('s-1', { sessionUpdate: 'tool_call', toolCallId: 'n1', name: 'run_command', kind: 'execute' })
              queueMicrotask(() => controller.abort())
              return new Promise((resolve) => { resolveCancelled = resolve })
            }
            handlers.onSessionUpdate?.(`s-${sessions}`, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
            return { stopReason: 'end_turn' }
          },
        } as unknown as AcpClient
      },
    })
    try {
      await expect(async () => {
        for await (const _chunk of adapter.stream({
          sessionId: 'cancel-no-park',
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          signal: controller.signal,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
        } as never)) {
          // no-op
        }
      }).rejects.toMatchObject({ code: 'ABORTED' })

      for await (const _chunk of adapter.stream({
        sessionId: 'cancel-no-park',
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'first' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
          { role: 'user', content: [{ type: 'text', text: 'second' }] },
        ],
      } as never)) {
        // no-op
      }
      expect(sessions).toBe(2)
    } finally {
      await adapter.dispose()
    }
  })
})

describe('ACP best-effort live context token reader', () => {
  const prevRoot = process.env.DSH_ACP_BRAIN_ROOT
  const acpId = '11111111-2222-3333-4444-555555555555'
  let tempRoot: string | undefined

  function writeLiveLog(): string {
    tempRoot = mkdtempSync(join(tmpdir(), 'acp-live-tokens-'))
    process.env.DSH_ACP_BRAIN_ROOT = tempRoot
    const logDir = join(tempRoot, acpId, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const logFile = join(logDir, 'transcript.jsonl')
    writeFileSync(logFile, [
      JSON.stringify({ type: 'OTHER', input_tokens: 999_999 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 10_000, cache_read_tokens: 40_000, created_at: '2026-12-30T10:00:00.000Z' }),
    ].join('\n') + '\n', 'utf8')
    return logFile
  }

  afterEach(() => {
    clearAcpLiveSessions()
    if (prevRoot === undefined) delete process.env.DSH_ACP_BRAIN_ROOT
    else process.env.DSH_ACP_BRAIN_ROOT = prevRoot
    if (tempRoot !== undefined) {
      rmSync(tempRoot, { recursive: true, force: true })
      tempRoot = undefined
    }
  })

  it('reads latest PLANNER_RESPONSE tokens and integrates into RuntimeMeterCollector', () => {
    writeLiveLog()

    trackAcpLiveSession('dsh-sess-1', acpId, 'gemini-4-neon')
    const sample = readAcpLiveTokens('dsh-sess-1', 'gemini-4-neon')
    expect(sample).toMatchObject({
      promptTokens: 50_000,
      inputTokens: 10_000,
      cacheReadTokens: 40_000,
      cacheHitRatio: 0.8,
    })
    expect(readAcpLiveTokens('dsh-sess-1', 'other-model')).toBeUndefined()

    const collector = new RuntimeMeterCollector({
      now: () => Date.parse('2026-12-30T10:00:05.000Z'),
      estimateContextTokens: () => 1_000,
      resolveContextWindow: () => 200_000,
    })
    const agent = {
      session: { id: 'dsh-sess-1', header: { id: 'dsh-sess-1' } },
      options: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    }
    const metered = collector.sampleForPreStep(agent)!.snapshot
    expect(metered.contextTokens).toBe(50_000)
    expect(metered.cacheHitRatio).toBeCloseTo(0.8, 5)

    dropAcpLiveSession('dsh-sess-1')
    expect(readAcpLiveTokens('dsh-sess-1', 'gemini-4-neon')).toBeUndefined()
  })

  it('does not return a cached planner row that predates the compaction reset', () => {
    const logFile = writeLiveLog()
    const resetAt = Date.parse('2026-12-30T10:00:01.000Z')
    utimesSync(logFile, new Date('2026-12-30T10:00:02.000Z'), new Date('2026-12-30T10:00:02.000Z'))
    trackAcpLiveSession('dsh-reset', acpId, 'gemini-4-neon')
    expect(readAcpLiveTokens('dsh-reset', 'gemini-4-neon')?.promptTokens).toBe(50_000)
    expect(readAcpLiveTokens('dsh-reset', 'gemini-4-neon', resetAt)).toBeUndefined()
  })

  it('drops live tracking when prompt setup fails before handoff', async () => {
    writeLiveLog()
    const adapter = createAdapter(() => ({ stopReason: 'end_turn' }), { acpSessionId: acpId, failBegin: true })
    try {
      await expect(async () => {
        for await (const _chunk of adapter.stream({
          sessionId: 'dsh-begin-failure', provider: 'antigravity-acp', model: 'gemini-4-neon',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) {
          // no-op
        }
      }).rejects.toThrow('begin failed')
      expect(readAcpLiveTokens('dsh-begin-failure', 'gemini-4-neon')).toBeUndefined()
    } finally {
      await adapter.dispose()
    }
  })

  it('replaces cumulative ACP prompt usage with the final single-request transcript split only when transcript grew', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'acp-live-settle-'))
    process.env.DSH_ACP_BRAIN_ROOT = tempRoot
    const logDir = join(tempRoot, acpId, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    const logFile = join(logDir, 'transcript.jsonl')

    let turnNumber = 0
    const adapter = createAdapter((method) => {
      if (method !== 'session/prompt') return {}
      turnNumber += 1
      if (turnNumber === 1) {
        const wholeSec = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
        appendFileSync(
          logFile,
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            input_tokens: 2372,
            cache_read_tokens: 430_975,
            created_at: wholeSec,
          }) + '\n',
          'utf8',
        )
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 850_216, outputTokens: 1200, cachedReadTokens: 15_000_000 },
        }
      }
      // Second turn finishes without flushing a new transcript row: stale Turn 1 tokens must not bleed.
      return {
        stopReason: 'end_turn',
        usage: { inputTokens: 9999, outputTokens: 1350 },
      }
    }, { acpSessionId: acpId })

    try {
      const turn1Usage: Extract<StreamChunk, { type: 'usage' }>[] = []
      for await (const chunk of adapter.stream({
        sessionId: 'dsh-acp-settle',
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
      } as never)) {
        if (chunk.type === 'usage') turn1Usage.push(chunk)
      }
      expect(turn1Usage).toHaveLength(1)
      expect(turn1Usage[0]!.usage).toMatchObject({
        inputTokens: 2372,
        cacheReadTokens: 430_975,
        outputTokens: 1200,
      })

      const turn2Usage: Extract<StreamChunk, { type: 'usage' }>[] = []
      for await (const chunk of adapter.stream({
        sessionId: 'dsh-acp-settle',
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { role: 'assistant', content: [{ type: 'text', text: '' }] },
          { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
        ],
      } as never)) {
        if (chunk.type === 'usage') turn2Usage.push(chunk)
      }
      expect(turn2Usage).toHaveLength(1)
      expect(turn2Usage[0]!.usage.inputTokens).toBe(9999)
      expect(turn2Usage[0]!.usage.cacheReadTokens).toBeUndefined()
    } finally {
      await adapter.dispose()
    }
  })

  it('prefers live ACP transcript over cumulative fallback reports and omits fabricated 0% cache', () => {
    writeLiveLog()
    const now = Date.parse('2026-12-30T10:00:05.000Z')
    const sessionId = 'dsh-acp-live-override'
    trackAcpLiveSession(sessionId, acpId, 'gemini-4-neon')
    recordCacheWarmupUsage({
      sessionId,
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      inputTokens: 850_216,
      cacheReadTokens: 0,
      outputTokens: 200,
      totalTokens: 850_416,
      at: now - 100,
    })

    const collector = new RuntimeMeterCollector({
      now: () => now,
      estimateContextTokens: () => 1_000,
      resolveContextWindow: () => 524_288,
    })
    const makeAgent = (projectedTokens?: number) => ({
      session: { id: sessionId, header: { id: sessionId } },
      options: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      ...(projectedTokens === undefined ? {} : {
        ctx: {
          get: (name: string) => name === 'sessionProjections'
            ? { getProjections: () => ({ values: { contextPressure: { projectedTokens, contextWindow: 524_288 } } }) }
            : undefined,
        },
      }),
    })

    const liveSample = collector.sampleForPreStep(makeAgent(579_000))!.snapshot
    expect(liveSample.contextTokens).toBe(50_000)
    expect(liveSample.cacheHitRatio).toBeCloseTo(0.8, 5)

    dropAcpLiveSession(sessionId)
    const fallbackSample = collector.sampleForPreStep(makeAgent(undefined))!.snapshot
    expect(fallbackSample.cacheHitRatio).toBeUndefined()
  })

  it('drops live tracking when a completed turn cannot be parked', async () => {
    writeLiveLog()
    const adapter = createAdapter(() => ({ stopReason: 'end_turn' }), { acpSessionId: acpId, dormantSessionLimit: 0 })
    try {
      for await (const _chunk of adapter.stream({
        sessionId: 'dsh-unparkable', provider: 'antigravity-acp', model: 'gemini-4-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as never)) {
        // no-op
      }
      expect(readAcpLiveTokens('dsh-unparkable', 'gemini-4-neon')).toBeUndefined()
    } finally {
      await adapter.dispose()
    }
  })
})
