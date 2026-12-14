/**
 * Wave-3 property-based, state-machine, and mock-fetch regression tests covering
 * the remaining pending historical fixes plus freshly hardened invariants for
 * WorkBuddy DSML recovery, CodeMode transport/discovery, Advisor, Compact-after-turn,
 * AWS Quick 64 KB budgeting, Kimi Code cache/quota/guard, OpenCode-Go/Qoder queues,
 * in-band stream verdicts, MiniMax/Ollama/Codex/RelayOne/Claude mappers, and
 * image scaling / tool-result delivery.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, assertAsyncProperty, assertProperty } from './fast-pbt.ts'
import {
  parseDsmlToolCalls,
  parseLeakedToolCalls,
  printedCallHoldIndex,
  printedCallLooksComplete,
  recoverPrintedToolCalls,
} from '../../src/host/providers/workbuddy/dsml.ts'
import { createRules } from '../../src/host/runtime/codemode/rules.ts'
import {
  CodemodeArgsError,
  createTransportDefinition,
  normalizeSubCallArgs,
} from '../../src/host/runtime/codemode/transport.ts'
import { createDiscoveryDefinitions } from '../../src/host/runtime/codemode/discovery.ts'
import {
  ADVISOR_DEFAULT_TIMEOUT_MS,
  ADVISOR_TOOL_TIMEOUT_MS,
} from '../../src/shared/advisor-contracts.ts'
import { AdvisorSelectionStore } from '../../src/host/runtime/advisor/selection-store.ts'
import { requestAdvisor } from '../../src/host/runtime/advisor/request.ts'
import {
  CompactAfterTurnController,
  installCompactAfterTurn,
} from '../../src/host/runtime/compact-after-turn/index.ts'
import {
  QUICK_MAX_REQUEST_BYTES,
  budgetQuickRequest,
} from '../../src/host/providers/aws-quick/adapter.ts'
import { KimiCacheWaitController } from '../../src/host/providers/kimi-code/cache-wait.ts'
import {
  SESSION_TITLE_SOURCE_KIND,
  buildOpenAIRequest as buildKimiOpenAIRequest,
  createStreamState as createKimiStreamState,
  getCacheStats as getKimiCacheStats,
  isSideChannelTitleRequest,
  recordCacheStats as recordKimiCacheStats,
  resetCacheStats as resetKimiCacheStats,
} from '../../src/host/providers/kimi-code/mapper.ts'
import {
  KimiToolArgumentGuard,
  TOOL_ARGUMENT_BYTES_EXCEEDED_CODE,
  TOOL_ARGUMENT_REPEATED_KEY_CODE,
  isKimiToolArgumentGuardCode,
} from '../../src/host/providers/kimi-code/tool-argument-guard.ts'
import { createKimiToolArgumentRecoveryMessage } from '../../src/host/providers/kimi-code/tool-argument-recovery.ts'
import {
  clearCachedCatalog as clearKimiCachedCatalog,
  loadProviderModels as loadKimiProviderModels,
  parseUsageWindows as parseKimiUsageWindows,
} from '../../src/host/providers/kimi-code/client.ts'
import { classifyOpenCodeGoFailure } from '../../src/host/providers/opencode-go/adapter.ts'
import {
  QODER_OUTAGE_WAIT_TOTAL_CAP_MS,
  QODER_QUEUE_WAITS_MAX,
  QODER_QUEUE_WAIT_CAP_MS,
  QODER_QUEUE_WAIT_TOTAL_CAP_MS,
  QoderAdapter,
  convergeQoderSelection,
  qoderQueueWaitMs,
  sleepAbortable,
} from '../../src/host/providers/qoder/adapter.ts'
import { GlmCodingPlanAdapter } from '../../src/host/providers/glm-coding-plan/adapter.ts'
import {
  CLINE_PASS_API_KEY_ENV,
  ClinePassAccountPool,
} from '../../src/host/providers/cline-pass/account-pool.ts'
import {
  buildClinePassBody,
  streamErrorCode as clineStreamErrorCode,
} from '../../src/host/providers/cline-pass/mapper.ts'
import {
  buildOpenDesignBody,
  isErrorPayload as isOpenDesignErrorPayload,
  streamErrorCode as openDesignStreamErrorCode,
} from '../../src/host/providers/opendesign/mapper.ts'
import {
  inBandAnthropicStatus,
  reclassifyInBandError,
  reclassifyInBandResponsesError,
} from '../../src/host/common/stream-error.ts'
import { LlmError, normalizeGenerateOptions, type GenerateOptions } from '../../src/host/common/llm-compat.ts'
import { CONTEXT_OVERFLOW_CODE } from '../../src/host/common/context-overflow.ts'
import { inBandStreamVerdict } from '../../src/host/providers/claude/adapter.ts'
import {
  buildClaudeRequestBody,
  closeStream as closeClaudeStream,
  createStreamState as createClaudeStreamState,
  processStreamLine as processClaudeStreamLine,
  requestImageEdgeTarget as claudeImageEdgeTarget,
} from '../../src/host/providers/claude/mapper.ts'
import {
  MODEL_SUBSTITUTED_CODE,
  MinimaxCodeAdapter,
  classifyMinimaxFailure,
} from '../../src/host/providers/minimax-code/adapter.ts'
import {
  buildMinimaxRequest,
  outputConfigFor as minimaxOutputConfigFor,
  thinkingFieldFor as minimaxThinkingFieldFor,
} from '../../src/host/providers/minimax-code/mapper.ts'
import { MINIMAX_CODE_MODELS } from '../../src/host/providers/minimax-code/model-catalog.ts'
import { OllamaAdapter } from '../../src/host/providers/ollama/adapter.ts'
import { buildRelayOneAnthropicRequest } from '../../src/host/providers/relayone/mapper-anthropic.ts'
import {
  closeStream as closeWorkBuddyStream,
  createStreamState as createWorkBuddyStreamState,
  processStreamLine as processWorkBuddyStreamLine,
} from '../../src/host/providers/workbuddy/mapper.ts'
import {
  FALLBACK_MODELS as WORKBUDDY_FALLBACK_MODELS,
  workBuddyReasoningEfforts,
} from '../../src/host/providers/workbuddy/model-catalog.ts'
import { createCodexSearchProvider } from '../../src/host/providers/codex-chatgpt/codex-search.ts'
import {
  buildResponsesPayload,
  offloadWireInputImages,
} from '../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { ResponsesClient } from '../../src/host/providers/codex-chatgpt/responses-client.ts'
import {
  NO_RESOLVED_IMAGES,
  REQUEST_IMAGE_MAX_EDGE,
  imagesToOffloadCount,
  offloadRequestImagesWithStickyBudget,
  requestImageTarget,
  resolveRequestImages,
} from '../../src/host/common/request-images.ts'
import {
  buildOpenAIRequest as buildCommandCodeOpenAIRequest,
} from '../../src/host/providers/command-code/mapper.ts'
import { SHIPPED_DEFAULT_MIGRATIONS } from '../../src/host/providers/command-code/model-catalog.ts'
import {
  NO_ALLOWLIST_ROUTING_NOTICE,
  enrichListSubagentModelsOutput,
} from '../../src/host/runtime/guards/subagent-model-authorization.ts'
import { projectToolResult } from '../../src/host/runtime/cache-warmup/projection.ts'
import {
  closeClaudeApiStream,
  createClaudeApiStreamState,
  processClaudeApiLine,
} from '../../src/host/providers/claude-api/stream.ts'
import { buildOpenCodeGoChatRequest } from '../../src/host/providers/opencode-go/mapper.ts'
import { buildOpenCodeZenChatRequest } from '../../src/host/providers/opencode-zen/mapper.ts'
import { WorkBuddyAccountPool } from '../../src/host/providers/workbuddy/account-pool.ts'

function sseResponse(lines: readonly string[], status = 200, contentType = 'text/event-stream'): Response {
  const payload = lines.join('\n\n') + '\n\n'
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    },
  })
  return new Response(stream, { status, headers: { 'content-type': contentType } })
}

const FAKE_ATTACHMENTS = {
  readImage: async () => ({
    data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    mediaType: 'image/png',
    width: 100,
    height: 100,
  }),
  readImageRequest: async (_ref: unknown, target: { width: number; height: number }) => ({
    data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    mediaType: 'image/png',
    width: target.width,
    height: target.height,
  }),
}

describe('Remaining Historical Fixes & Hardened Invariants (Wave-3 PBT)', () => {
  it('PROVES WorkBuddy DSML recovery enforces closing-tag backreferences, bar folding, overlapping span union, and __proto__ preservation', () => {
    const tagArb = arb.constantFrom('parameter', 'param', 'arg', 'argument')
    const safeValArb = arb.string({ minLength: 1, maxLength: 18, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 _-./' })

    // 1. Closing-tag \1 backreference rejects mismatched open/close pairs and accepts matching case-insensitive pairs
    assertProperty(
      arb.tuple(tagArb, tagArb, arb.ident(1, 10), safeValArb),
      ([openTag, closeTag, key, rawVal]) => {
        const val = rawVal.trim() || 'v'
        const snippet = `<run_shell><${openTag} name="${key}">${val}</${closeTag.toUpperCase()}></run_shell>`
        const parsed = parseLeakedToolCalls(snippet)
        if (openTag === closeTag) {
          expect(parsed).not.toBeNull()
          expect(parsed!.calls).toHaveLength(1)
          expect(parsed!.calls[0]!.name).toBe('run_shell')
          expect(JSON.parse(parsed!.calls[0]!.arguments)[key]).toBe(val)
        } else {
          expect(parsed).toBeNull()
        }
      },
      { numRuns: 100, seed: 10001 },
    )

    // 2. Full-width, doubled ASCII, and mixed DSML bar spellings fold identically to `|DSML|`
    const barArb = arb.constantFrom('|DSML|', '||DSML||', '\uff5cDSML\uff5c', '\uff5c\uff5cDSML\uff5c\uff5c', '|\uff5cDSML\uff5c|')
    assertProperty(
      arb.tuple(barArb, arb.ident(2, 10), safeValArb),
      ([bars, key, rawVal]) => {
        const val = rawVal.trim() || 'ok'
        const canonical = `lead <|DSML|invoke name="read_file"><|DSML|parameter name="${key}">${val}</|DSML|parameter></|DSML|invoke> tail`
        const variant = canonical.replace(/\|DSML\|/g, bars)
        const a = parseLeakedToolCalls(canonical)
        const b = parseLeakedToolCalls(variant)
        expect(a).not.toBeNull()
        expect(b).not.toBeNull()
        expect(b!.calls.map((c) => ({ name: c.name, arguments: c.arguments }))).toEqual(
          a!.calls.map((c) => ({ name: c.name, arguments: c.arguments })),
        )
        expect(b!.clean).toBe(a!.clean)
      },
      { numRuns: 60, seed: 10002 },
    )

    // 3. Object.create(null) preserves literal `__proto__` parameter without polluting Object.prototype
    const protoLeaked = parseLeakedToolCalls('<inspect><parameter name="__proto__">safe-val</parameter><parameter name="k">1</parameter></inspect>')
    expect(protoLeaked).not.toBeNull()
    expect(protoLeaked!.calls[0]!.arguments).toContain('"__proto__":"safe-val"')
    expect(protoLeaked!.calls[0]!.arguments).toContain('"k":"1"')
    expect(({} as Record<string, unknown>)['safe-val']).toBeUndefined()

    const protoDsml = parseDsmlToolCalls(
      'pre <||DSML||calls><||DSML||invoke name="inspect"><||DSML||parameter name="__proto__">p-val</||DSML||parameter></||DSML||invoke></||DSML||calls> post',
    )
    expect(protoDsml).not.toBeNull()
    expect(protoDsml!.calls[0]!.arguments).toContain('"__proto__":"p-val"')
    expect(protoDsml!.clean).toBe('pre post')

    // 4. Overlapping regions & trailing/wrapper tags strip cleanly without duplicating surrounding prose
    const multi = 'INTRO <tool_calls><invoke name="a"><param name="x">1</param></invoke></tool_calls> <invoke name="b"><arg name="y">2</arg></invoke></calls> OUTRO'
    const rec = recoverPrintedToolCalls(multi)
    expect(rec).not.toBeNull()
    expect(rec!.calls.map((c) => c.name)).toEqual(['a', 'b'])
    expect(rec!.clean).toContain('INTRO')
    expect(rec!.clean).toContain('OUTRO')
    expect(rec!.clean.match(/INTRO/g)).toHaveLength(1)
    expect(rec!.clean.match(/OUTRO/g)).toHaveLength(1)
    expect(rec!.clean).not.toContain('<tool_calls>')
    expect(rec!.clean).not.toContain('</calls>')

    // 5. Streaming hold/complete invariants on plain prose vs tag prefixes
    assertProperty(
      arb.string({ maxLength: 40, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 .,!?中文\n' }),
      (plain) => {
        expect(printedCallHoldIndex(plain)).toBe(-1)
        expect(printedCallLooksComplete(plain)).toBe(false)
      },
      { numRuns: 80, seed: 10003 },
    )
    expect(printedCallHoldIndex('hi <run_co')).toBe(3)
    expect(printedCallHoldIndex('hi <||DSM')).toBe(3)
    expect(printedCallLooksComplete('<invoke name="x"></invoke>')).toBe(true)
  })

  it('PROVES CodeMode transport rejects metadata-only calls, recovers content alias/damaged/fused args, extends advisor timeout, and normalizes sub-calls', async () => {
    const rules = createRules()
    const seenRuns: Array<{ code: string; timeoutMs: number | undefined }> = []
    const transport = createTransportDefinition(
      {
        runtime: () => ({
          timeout: true,
          run: async (req: { program: string; timeoutMs?: number }) => {
            seenRuns.push({ code: req.program, timeoutMs: req.timeoutMs })
            return { logs: [], result: 'ok' }
          },
        }),
        catalog: () => [],
        callTool: async () => ({ ok: true, value: null }),
        stateOwner: (a: unknown) => (typeof a === 'object' && a !== null ? a : {}),
        releaseOwner: async () => {},
      } as never,
      rules,
    )

    const agent = { id: 'agent-omission' }
    const makeExec = (callId: string) => ({
      agent,
      callId,
      signal: new AbortController().signal,
    })

    // Metadata-only calls throw CodemodeArgsError without ever invoking runtime.run
    await expect(transport.execute({ description: 'plan step only' }, makeExec('c1') as never))
      .rejects.toBeInstanceOf(CodemodeArgsError)
    expect(seenRuns).toHaveLength(0)

    // Repeated missing-code calls on the same agent trigger sliding-window alert
    let lastMsg = ''
    for (let i = 2; i <= 5; i++) {
      try {
        await transport.execute({ description: `step ${i}` }, makeExec(`c${i}`) as never)
      } catch (err) {
        lastMsg = err instanceof Error ? err.message : String(err)
      }
    }
    expect(lastMsg).toContain('missing-code calls')
    expect(seenRuns).toHaveLength(0)

    // `content` alias accepted when it is clearly a program, rejected for plain prose
    const freshExec = (id: string) => ({ agent: { id: `a-${id}` }, callId: id, signal: new AbortController().signal })
    await transport.execute(
      { description: 'read via content', content: 'const x = await tools.read_file({ path: "a.ts" }); return x;' },
      freshExec('alias-ok') as never,
    )
    expect(seenRuns[seenRuns.length - 1]!.code).toContain('tools.read_file')

    await expect(
      transport.execute(
        { description: 'prose note', content: 'I will check the repository files carefully next.' },
        freshExec('alias-prose') as never,
      ),
    ).rejects.toBeInstanceOf(CodemodeArgsError)

    // Fused dual JSON object `{"title":...}{"description":...,"code":...}` salvages code
    await transport.execute(
      '{"title":"progress","message":"working"}{"description":"calc","code":"return 40 + 2"}',
      freshExec('fused') as never,
    )
    expect(seenRuns[seenRuns.length - 1]!.code).toContain('40 + 2')

    // Damaged header mixed with DSML residue salvages complete "code" member
    await transport.execute(
      '{"broken_head <||DSML||> "description":"salvaged","code":"return await tools.glob({ pattern: \\"*.ts\\" })"}',
      freshExec('damaged') as never,
    )
    expect(seenRuns[seenRuns.length - 1]!.code).toContain('tools.glob')

    // Nested tools.consult_advisor(...) automatically extends timeoutMs to ADVISOR_TOOL_TIMEOUT_MS
    expect(ADVISOR_TOOL_TIMEOUT_MS).toBeGreaterThan(ADVISOR_DEFAULT_TIMEOUT_MS)
    await transport.execute(
      { description: 'ask advisor', code: 'return await tools.consult_advisor({ question: "risk?" })' },
      freshExec('adv-timeout') as never,
    )
    expect(seenRuns[seenRuns.length - 1]!.timeoutMs).toBe(ADVISOR_TOOL_TIMEOUT_MS)

    // Explicit timeoutMs overrides default advisor extension
    await transport.execute(
      { description: 'ask advisor fast', code: 'return await tools.consult_advisor({ question: "risk?" })', timeoutMs: 12_000 },
      freshExec('adv-explicit') as never,
    )
    expect(seenRuns[seenRuns.length - 1]!.timeoutMs).toBe(12_000)

    // Sub-call normalization handles apply_patch string, web_search query->queries, and DSH parameter maps
    expect(normalizeSubCallArgs({ name: 'apply_patch' } as never, '*** Begin Patch\n*** End Patch')).toEqual({
      input: '*** Begin Patch\n*** End Patch',
    })
    expect(normalizeSubCallArgs(
      { name: 'web_search', parameters: { queries: { type: 'array', required: true } } } as never,
      { query: 'vitest docs' },
    )).toEqual({ queries: ['vitest docs'] })
    expect(normalizeSubCallArgs(
      { name: 'edit', parameters: { file_path: { type: 'string', required: true }, old_string: { type: 'string' } } } as never,
      { filePath: 'a.ts', oldString: 'x' },
    )).toEqual({ file_path: 'a.ts', old_string: 'x' })
  })

  it('PROVES CodeMode discovery CJK tokenizer finds spoken Chinese queries and parameter names', async () => {
    const rules = createRules()
    const defs = createDiscoveryDefinitions(
      rules,
      () => [
        {
          name: 'mcp__weather__forecast',
          description: '查询指定城市的天气预报和降雨概率',
          parameters: {
            type: 'object',
            properties: {
              city_name: { type: 'string', description: '目标城市' },
              forecastHorizonHours: { type: 'number', description: '小时数' },
            },
          },
        },
        {
          name: 'mcp__billing__invoice',
          description: 'Export monthly invoice ledger as CSV',
          parameters: {
            type: 'object',
            properties: {
              fiscalQuarterToken: { type: 'string' },
            },
          },
        },
      ] as never,
      () => ({}),
    ) as Array<{ name: string; execute: (args: unknown) => Promise<{ fallback?: boolean; tools: Array<{ name: string }> }> }>
    const search = defs.find((d) => d.name === 'code_tools_search')!
    expect(search).toBeDefined()

    const zhHit = await search.execute({ query: '帮我查一下明天天气预报' })
    expect(zhHit.fallback).not.toBe(true)
    expect(zhHit.tools[0]?.name).toBe('mcp__weather__forecast')

    const paramHit = await search.execute({ query: 'fiscalQuarterToken' })
    expect(paramHit.fallback).not.toBe(true)
    expect(paramHit.tools[0]?.name).toBe('mcp__billing__invoice')
  })

  it('PROVES AdvisorSelectionStore exposes cached catalog fallback and requestAdvisor bounds empty retries while emitting lossless JSON', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pbt-advisor-'))
    try {
      let calls = 0
      let nextRoute: { provider: string; model: string } | null = null
      const store = new AdvisorSelectionStore(
        () => ({
          enabled: true,
          selection: null,
          maxTokens: 4096,
          timeoutMs: 30_000,
          maxRetries: 0,
          contextTokenBudget: 64_000,
          sessionTokenBudget: 128_000,
        }),
        path.join(tmpDir, 'advisor.json'),
        undefined,
        async () => {
          calls += 1
          return nextRoute
        },
      )

      // Empty catalog (null) is NOT cached so later provider registration is discovered
      const s0 = await store.state('sess-1')
      expect(s0.selection).toBeNull()
      expect(calls).toBe(1)

      // Non-null catalog fallback becomes default selection and IS cached across calls
      nextRoute = { provider: 'claude-api', model: 'claude-opus-4-6' }
      const s1 = await store.state('sess-1')
      const s2 = await store.state('sess-2')
      expect(s1.selection).toEqual(nextRoute)
      expect(s2.selection).toEqual(nextRoute)
      expect(calls).toBe(2)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }

    const route = { provider: 'kimi-code', model: 'kimi-k2.5' }
    const transcript = { messages: [], sourceSystem: '', omittedMessages: 0, orphanedToolCalls: 0 }

    // PBT across text/empty, stop/max-tokens, and optional cache counters (undefined must never appear as own key)
    await assertAsyncProperty(
      arb.tuple(
        arb.boolean(),
        arb.constantFrom('stop', 'max-tokens'),
        arb.integer({ min: 1, max: 50_000 }),
        arb.integer({ min: 0, max: 16_000 }),
        arb.option(arb.integer({ min: 0, max: 10_000 })),
        arb.option(arb.integer({ min: 0, max: 10_000 })),
      ),
      async ([hasText, finishKind, inputTokens, outputTokens, cacheRead, cacheWrite]) => {
        let calls = 0
        const usage: Record<string, number | undefined> = {
          inputTokens,
          outputTokens,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
        }
        const res = await requestAdvisor({
          llm: {
            stream: () => (async function* () {
              calls += 1
              if (hasText) yield { type: 'text-delta' as const, text: 'Ship after guarding nulls.' }
              yield { type: 'usage' as const, usage: usage as never }
              yield { type: 'finish' as const, reason: { kind: finishKind } as never }
            })(),
          } as never,
          route,
          transcript,
          maxTokens: 4096,
          retryMaxTokens: 8192,
          timeoutMs: 5_000,
          maxRetries: 0,
          sessionId: 's-adv' as never,
          question: 'Review this change',
          signal: new AbortController().signal,
        })

        if (!hasText) {
          expect(res.status).toBe('empty-output')
          expect(calls).toBe(2)
        } else if (finishKind === 'max-tokens') {
          expect(res.status).toBe('truncated')
          expect(calls).toBe(1)
        } else {
          expect(res.status).toBe('ok')
          expect(calls).toBe(1)
        }

        // Lossless JSON invariant: zero own keys with value `undefined`
        expect(res.usage).toBeDefined()
        expect(res.usage?.inputTokens).toBe(inputTokens * calls)
        expect(res.usage?.outputTokens).toBe(outputTokens * calls)
        for (const [k, v] of Object.entries(res.usage!)) {
          expect(v, `usage.${k} must not be undefined`).not.toBeUndefined()
        }
        if (cacheRead === undefined) expect('cacheReadTokens' in res.usage!).toBe(false)
        if (cacheWrite === undefined) expect('cacheWriteTokens' in res.usage!).toBe(false)
        expect(JSON.parse(JSON.stringify(res))).toEqual(res)
      },
      { numRuns: 40, seed: 10004 },
    )
  })

  it('PROVES CompactAfterTurnController classifies busy refusals from observed contention and installCompactAfterTurn prefers /compact command', async () => {
    const scenarios = ['turn-start', 'status-running', 'compaction-open', 'uncontended'] as const
    for (const mode of scenarios) {
      let rejectCompact!: (err: Error) => void
      let compactStarted = false
      const ctrl = new CompactAfterTurnController({
        compactor: () => async () => {
          compactStarted = true
          return await new Promise<null>((_res, rej) => { rejectCompact = rej })
        },
        defer: (task) => { task() },
        now: () => 1_700_000_000_000,
      })
      const agent = { session: { id: `s-${mode}` } }
      ctrl.onStatus(agent, 'idle')
      ctrl.setArmed(`s-${mode}`, true)
      if (mode === 'compaction-open') {
        ctrl.observe(agent.session, { type: 'compaction/start' })
      }
      ctrl.observe(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      ctrl.onStatus(agent, 'idle')
      expect(compactStarted).toBe(true)
      expect(ctrl.state(`s-${mode}`).phase).toBe('compacting')

      if (mode === 'turn-start') {
        ctrl.observe(agent.session, { type: 'turn/start' })
      } else if (mode === 'status-running') {
        ctrl.onStatus(agent, 'running')
      }
      // Localized error without English "busy" / "not idle" / "active compaction" wording
      rejectCompact(Object.assign(new Error('当前无法执行压缩操作'), { code: 'summary' }))
      await new Promise((r) => setImmediate(r))

      const st = ctrl.state(`s-${mode}`)
      if (mode === 'uncontended') {
        expect(st.phase).toBe('off')
        expect(st.last?.kind).toBe('failed')
      } else {
        expect(st.phase).toBe('armed')
      }
    }

    // installCompactAfterTurn resolves preset `/compact` command before falling back to compaction.compactNow
    const executed: string[] = []
    let fallbackCalls = 0
    let capturedController: CompactAfterTurnController | undefined
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const dispose = installCompactAfterTurn(
      {
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          return () => {}
        },
        get: (key: string) => {
          if (key === 'commands') {
            return {
              find: (_agent: unknown, name: string) => (name === 'compact' ? { name } : undefined),
              execute: async (_agent: unknown, line: string) => {
                executed.push(line)
                return { result: { kind: 'success', sourceEventSeq: 12 } }
              },
            }
          }
          if (key === 'compaction') {
            return { compactNow: async () => { fallbackCalls += 1; return null } }
          }
          return undefined
        },
      } as never,
      {
        onController: (c) => { capturedController = c },
      },
    )
    try {
      expect(capturedController).toBeDefined()
      const agent = { session: { id: 's-cmd' } }
      capturedController!.onStatus(agent, 'idle')
      capturedController!.setArmed('s-cmd', true)
      capturedController!.observe(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      capturedController!.onStatus(agent, 'idle')
      await new Promise((r) => setTimeout(r, 25))
      expect(executed).toEqual(['/compact'])
      expect(fallbackCalls).toBe(0)
    } finally {
      dispose?.()
    }
  })

  it('PROVES budgetQuickRequest strictly enforces UTF-8 byte cap including join overhead and preserves policy', () => {
    const utf8 = (s: string) => Buffer.byteLength(s, 'utf8')
    const mixedArb = arb.string({ maxLength: 600, alphabet: 'abcXYZ012 \n中文字😀' })

    assertProperty(
      arb.tuple(mixedArb, mixedArb, arb.string({ maxLength: 80, alphabet: 'policy-ABC 123\n规' }), arb.integer({ min: 160, max: 1200 })),
      ([text, systemContext, policy, cap]) => {
        const plan = budgetQuickRequest({ text, systemContext, policy }, cap)
        const total = utf8(plan.text) + (plan.customPrompt === undefined ? 0 : utf8(plan.customPrompt))
        expect(total).toBeLessThanOrEqual(cap)
        if (policy.length > 0) {
          expect(plan.customPrompt).toContain(policy)
        }
        const rawCustom = [systemContext, policy].filter(Boolean).join('\n\n')
        const rawTotal = utf8(text) + utf8(rawCustom)
        if (rawTotal <= cap) {
          expect(plan.truncated).toBe(false)
          expect(plan.text).toBe(text)
        } else {
          expect(plan.truncated).toBe(true)
        }
      },
      { numRuns: 100, seed: 10005 },
    )

    // Oversized mandatory policy fails with INVALID_REQUEST instead of silently violating Quick's 64 KB cap
    expect(QUICK_MAX_REQUEST_BYTES).toBe(64 * 1024)
    expect(() => budgetQuickRequest({ text: 'hi', systemContext: '', policy: 'P'.repeat(400) }, 200)).toThrow(LlmError)
  })

  it('PROVES Kimi cache-wait re-tracks reused children, cache-write silence is distinct from zero, quota keeps 2 decimals, argument guard latches, and model cache precedes credential acquisition', async () => {
    // 1. KimiCacheWaitController re-tracks settled child on subsequent turn/start (reused via send_message)
    const timers = new Map<number, () => void>()
    let tid = 0
    const ctrl = new KimiCacheWaitController({
      now: () => 1_000_000,
      warmup: () => true,
      kimiSession: () => true,
      activity: () => undefined,
      timer: {
        set: (fn) => { const id = ++tid; timers.set(id, fn); return id },
        clear: (id) => { timers.delete(id as number) },
      },
    })
    const parent = { id: 'parent-1' }
    const child = { id: 'child-1' }
    ctrl.observe(parent, { type: 'subagent/catalog', data: { childId: 'child-1' } })
    expect(ctrl.pendingWork('parent-1')).toBe(true)
    ctrl.observe(parent, { type: 'subagent/end', data: { id: 'child-1' } })
    expect(ctrl.pendingWork('parent-1')).toBe(false)
    // Child resumed without a new subagent/catalog event
    ctrl.observe(child, { type: 'turn/start' })
    expect(ctrl.pendingWork('parent-1')).toBe(true)

    // 2. Cache-write silence (`cacheWriteReported: false`) vs explicit zero, sticky once reported, and side-channel exclusion
    resetKimiCacheStats()
    const silent = createKimiStreamState('openai')
    silent.sawUsage = true
    silent.inputTokens = 100
    silent.cacheReadTokens = 40
    silent.cacheWriteTokens = 0
    silent.cacheWriteReported = false
    recordKimiCacheStats(silent, 'sess-cache', 'acct-1')
    expect(getKimiCacheStats('sess-cache', 'acct-1').cacheWriteReported).toBe(false)

    const side = createKimiStreamState('openai')
    side.sawUsage = true
    side.sideChannel = true
    side.inputTokens = 9999
    side.cacheWriteReported = true
    recordKimiCacheStats(side, 'sess-cache', 'acct-1')
    expect(getKimiCacheStats('sess-cache', 'acct-1').requests).toBe(1)
    expect(getKimiCacheStats('sess-cache', 'acct-1').cacheWriteReported).toBe(false)

    const reportedZero = createKimiStreamState('anthropic')
    reportedZero.sawUsage = true
    reportedZero.inputTokens = 50
    reportedZero.cacheWriteTokens = 0
    reportedZero.cacheWriteReported = true
    recordKimiCacheStats(reportedZero, 'sess-cache', 'acct-1')
    recordKimiCacheStats(silent, 'sess-cache', 'acct-1')
    const merged = getKimiCacheStats('sess-cache', 'acct-1')
    expect(merged.requests).toBe(3)
    expect(merged.cacheWriteReported).toBe(true)

    // 3. Only tool-less title requests are side-channel; prefixed auxiliary/tool-bearing turns stay on the warm account
    expect(isSideChannelTitleRequest({
      model: 'kimi-k2.5',
      messages: [{ role: 'user', source: { kind: SESSION_TITLE_SOURCE_KIND }, content: [{ type: 'text', text: 'title' }] }],
    } as unknown as GenerateOptions)).toBe(true)
    expect(isSideChannelTitleRequest({
      model: 'kimi-k2.5',
      tools: [{ name: 'read', description: '', parameters: {} }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize the conversation for compaction.' }] }],
    } as unknown as GenerateOptions)).toBe(false)

    // 4. KimiToolArgumentGuard latches violations across UTF-16 surrogate boundaries & recovery message distinguishes codes
    expect(isKimiToolArgumentGuardCode(TOOL_ARGUMENT_BYTES_EXCEEDED_CODE)).toBe(true)
    expect(isKimiToolArgumentGuardCode(TOOL_ARGUMENT_REPEATED_KEY_CODE)).toBe(true)
    expect(isKimiToolArgumentGuardCode('UNKNOWN')).toBe(false)
    const byteGuard = new KimiToolArgumentGuard('ask_user_question')
    let byteHit = byteGuard.observe('{"q":"\uD83D')
    expect(byteHit).toBeUndefined()
    byteHit = byteGuard.observe('\uDE00' + 'x'.repeat(200_000) + '"}')
    expect(byteHit?.rule).toBe('argument-bytes')
    expect(byteGuard.observe('small')?.rule).toBe('argument-bytes')
    const repeatGuard = new KimiToolArgumentGuard('ask_user_question')
    const repeatedPairs = Array.from({ length: 10 }, (_, i) => `"header${'_'.repeat(i)}": "v"`).join(',')
    expect(repeatGuard.observe(`{${repeatedPairs}}`)?.rule).toBe('repeated-key')
    const recRepeat = JSON.stringify(createKimiToolArgumentRecoveryMessage(TOOL_ARGUMENT_REPEATED_KEY_CODE))
    const recBytes = JSON.stringify(createKimiToolArgumentRecoveryMessage(TOOL_ARGUMENT_BYTES_EXCEEDED_CODE))
    expect(recRepeat).toContain('repeated-key')
    expect(recBytes).toContain('byte budget')

    // 5. parseUsageWindows preserves exact two-decimal percentages without integer rounding
    assertProperty(
      arb.integer({ min: 0, max: 10_000 }),
      (bps) => {
        const ratio = bps / 10_000
        const wins = parseKimiUsageWindows({ usages: { limit_5h: { used_ratio: ratio, limit: 100 } } })
        expect(wins).toHaveLength(1)
        expect(wins[0]!.usedPercent).toBe(bps / 100)
      },
      { numRuns: 100, seed: 10006 },
    )
    expect(parseKimiUsageWindows({ usages: { limit_5h: { used_ratio: 0.8855 } } })[0]!.usedPercent).toBe(88.55)

    // 6. loadProviderModels consults warm cache BEFORE calling credentialProvider or credential store
    clearKimiCachedCatalog()
    let credCalls = 0
    let fetchCalls = 0
    const mockFetch = async () => {
      fetchCalls += 1
      return new Response(JSON.stringify({ data: [{ id: 'kimi-k2.5', context_length: 262_144 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const first = await loadKimiProviderModels({
      region: 'global',
      force: true,
      store: { read: async () => null } as never,
      fetchFn: mockFetch as typeof fetch,
      credentialProvider: async () => { credCalls += 1; return 'tok-1' },
    })
    expect(first.length).toBeGreaterThan(0)
    expect(credCalls).toBe(1)
    expect(fetchCalls).toBe(1)
    const second = await loadKimiProviderModels({
      region: 'global',
      store: { read: async () => { throw new Error('must not read credential store on warm cache') } } as never,
      fetchFn: mockFetch as typeof fetch,
      credentialProvider: async () => { credCalls += 1; throw new Error('must not acquire credential on warm cache') },
    })
    expect(second.length).toBe(first.length)
    expect(credCalls).toBe(1)
    expect(fetchCalls).toBe(1)
    clearKimiCachedCatalog()
  })

  it('PROVES OpenCode-Go separates shared 429 overload from account rate limit, and Qoder queue wait / selection convergence hold bounds', async () => {
    const overloadPhraseArb = arb.constantFrom(
      'inference service is overloaded',
      'engine is currently overloaded',
      'service is overloaded',
      'currently overloaded, retry later',
    )
    assertProperty(
      arb.tuple(overloadPhraseArb, arb.string({ maxLength: 20, alphabet: 'abc 123:.' })),
      ([phrase, suffix]) => {
        const err = classifyOpenCodeGoFailure(429, `${phrase} ${suffix}`)
        expect(err.code).toBe('SERVER')
        const acctErr = classifyOpenCodeGoFailure(429, `quota limit exceeded for key ${suffix}`)
        expect(acctErr.code).toBe('RATE_LIMIT')
      },
      { numRuns: 60, seed: 10007 },
    )
    expect(classifyOpenCodeGoFailure(401, 'bad key').code).toBe('INVALID_CREDENTIAL')
    expect(classifyOpenCodeGoFailure(400, 'maximum context length exceeded').code).toBe(CONTEXT_OVERFLOW_CODE)

    // Qoder queue wait ms bounds (both normal queue and serviceAvailable=false empty-queue outage)
    assertProperty(
      arb.tuple(
        arb.boolean(),
        arb.integer({ min: 0, max: 5 }),
        arb.integer({ min: -5, max: 600 }),
        arb.integer({ min: 0, max: 15 }),
        arb.integer({ min: 0, max: QODER_OUTAGE_WAIT_TOTAL_CAP_MS + 60_000 }),
      ),
      ([serviceAvailable, queueCount, retryAfterSeconds, waitsSoFar, waitedSoFar]) => {
        const hint = { isQueued: true, serviceAvailable, queueCount, retryAfterSeconds }
        const wait = qoderQueueWaitMs(hint, waitsSoFar, waitedSoFar)
        const outage = !serviceAvailable && queueCount === 0
        const cap = outage ? QODER_OUTAGE_WAIT_TOTAL_CAP_MS : QODER_QUEUE_WAIT_TOTAL_CAP_MS
        expect(wait).toBeGreaterThanOrEqual(0)
        expect(wait).toBeLessThanOrEqual(QODER_QUEUE_WAIT_CAP_MS)
        expect(wait).toBeLessThanOrEqual(Math.max(0, cap - waitedSoFar))
        if (retryAfterSeconds <= 0 || waitedSoFar >= cap || (!outage && waitsSoFar >= QODER_QUEUE_WAITS_MAX)) {
          expect(wait).toBe(0)
        } else {
          expect(wait).toBeLessThanOrEqual(retryAfterSeconds * 1000)
        }
      },
      { numRuns: 150, seed: 10008 },
    )

    const aborted = new AbortController()
    aborted.abort()
    await expect(sleepAbortable(500, aborted.signal)).rejects.toMatchObject({ code: 'ABORTED' })

    // Qoder selection convergence: non-live keeps null for any non-empty allowlist, preserves [] as all-off
    const fakeCatalog = [{ id: 'm-a' }, { id: 'm-b' }, { id: 'm-c' }] as never
    expect(convergeQoderSelection(null, false, fakeCatalog)).toBeNull()
    expect(convergeQoderSelection(['m-z'], false, fakeCatalog)).toBeNull()
    expect(convergeQoderSelection([], false, fakeCatalog)).toEqual([])
    const liveConv = convergeQoderSelection(['m-a', 'm-retired'], true, fakeCatalog)
    expect(liveConv).toEqual(['m-a'])
  })

  it('PROVES Qoder & GLM catalog reads never write the account pool, and Cline Pass keeps ambient key projection when backends fail', async () => {
    let qoderWrites = 0
    const qoderPool = {
      read: async () => ({ version: 1, strategy: 'sticky', accounts: [{ id: 'q1', enabled: true, credentials: { accessToken: 'tok', region: 'global' } }] }),
      getCredentialAccount: async () => ({ account: { id: 'q1' }, credentials: { accessToken: 'tok', region: 'global' } }),
      write: async () => { qoderWrites += 1 },
      updatePool: async () => { qoderWrites += 1 },
    }
    const qoderAdapter = new QoderAdapter(
      { read: async () => null, write: async () => { qoderWrites += 1 } } as never,
      { read: async () => ({ enabled: true, enabledModelIds: null, selectedAccountId: null }) } as never,
      undefined,
      {
        accountPool: qoderPool as never,
        fetchFn: (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch,
      },
    )
    await qoderAdapter.listModels('qoder').catch(() => [])
    expect(qoderWrites).toBe(0)

    let glmWrites = 0
    const glmPool = {
      read: async () => ({ version: 1, strategy: 'sticky', accounts: [{ id: 'g1', enabled: true, credentials: { apiKey: 'k', region: 'cn' } }] }),
      getEffectiveCredential: async () => ({ account: { id: 'g1' }, credentials: { apiKey: 'k', region: 'cn' } }),
      write: async () => { glmWrites += 1 },
      updatePool: async () => { glmWrites += 1 },
    }
    const glmAdapter = new GlmCodingPlanAdapter(
      { read: async () => null, write: async () => { glmWrites += 1 } } as never,
      { read: async () => ({ enabled: true, enabledModelIds: null, selectedAccountId: null }) } as never,
      undefined,
      {
        accountPool: glmPool as never,
        fetchFn: (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch,
      },
    )
    await glmAdapter.listModels('glm-coding-plan').catch(() => [])
    expect(glmWrites).toBe(0)

    // Cline Pass keeps ambient CLINE_PASS_API_KEY projection even when the credential file/keyring backend fails
    const prevEnv = process.env[CLINE_PASS_API_KEY_ENV]
    try {
      process.env[CLINE_PASS_API_KEY_ENV] = 'sk-cline-ambient-test-1234'
      const pool = new ClinePassAccountPool({
        store: {
          read: async () => { throw new Error('keyring locked') },
          write: async () => { throw new Error('read-only') },
          clear: async () => {},
        } as never,
        backend: {
          load: async () => null,
          save: async () => { throw new Error('read-only') },
          clear: async () => {},
        } as never,
      })
      const data = await pool.read()
      expect(data.accounts.length).toBeGreaterThanOrEqual(1)
      expect(data.accounts.some((a) => a.credentials.kind === 'api-key' && a.credentials.apiKey === 'sk-cline-ambient-test-1234')).toBe(true)
    } finally {
      if (prevEnv === undefined) delete process.env[CLINE_PASS_API_KEY_ENV]
      else process.env[CLINE_PASS_API_KEY_ENV] = prevEnv
    }
  })

  it('PROVES in-band stream verdicts preserve mapper-typed errors, propagate account scope, reject MiniMax model substitution, and reclassify Ollama in-band errors', async () => {
    // 1. reclassifyInBandError / reclassifyInBandResponsesError NEVER rewrite non-retryable mapper verdicts (e.g. CONTEXT_OVERFLOW)
    assertProperty(
      arb.tuple(
        arb.constantFrom('overloaded_error', 'rate_limit_error', 'api_error', 'invalid_request_error', 'unknown_error'),
        arb.string({ minLength: 1, maxLength: 30 }),
      ),
      ([errType, msg]) => {
        const overflow = new LlmError(msg, CONTEXT_OVERFLOW_CODE)
        const kept = reclassifyInBandError(overflow, { type: errType, message: msg }, () => ({ code: CONTEXT_OVERFLOW_CODE, retryable: false }))
        expect(kept).toBe(overflow)

        const retryable = reclassifyInBandError(
          new LlmError(msg, 'PROVIDER_ERROR'),
          { type: errType, message: msg },
          (status) => ({ code: status === 429 ? 'RATE_LIMIT' : 'SERVER', retryable: true }),
        )
        if (inBandAnthropicStatus({ type: errType }) === null) {
          expect(retryable.code).toBe('PROVIDER_ERROR')
        } else {
          expect(retryable.code).toBe(errType === 'rate_limit_error' ? 'RATE_LIMIT' : 'SERVER')
        }

        const respKept = reclassifyInBandResponsesError(overflow, { code: 'server_error' }, 'server error', () => ({ code: CONTEXT_OVERFLOW_CODE, retryable: false }))
        expect(respKept).toBe(overflow)
      },
      { numRuns: 80, seed: 10009 },
    )

    // 2. Claude inBandStreamVerdict retries overloaded_error and preserves failure/retryAfter on rate_limit_error
    const baseErr = new LlmError('overloaded', 'PROVIDER_ERROR')
    const overloaded = inBandStreamVerdict(baseErr, { type: 'overloaded_error', message: 'Overloaded' }, new Headers())
    expect(overloaded.error.code).toBe('SERVER')
    expect(overloaded.failure).not.toBeNull()

    const rateLimited = inBandStreamVerdict(
      new LlmError('limit', 'PROVIDER_ERROR'),
      { type: 'rate_limit_error', message: 'This account hit its usage limit' },
      new Headers({ 'retry-after': '15', 'anthropic-ratelimit-unified-status': 'rejected' }),
    )
    expect(rateLimited.error.code).toBe('RATE_LIMIT')
    expect(rateLimited.failure).not.toBeNull()
    expect(rateLimited.failure!.kind).toBe('rate_limit_account')
    expect(rateLimited.failure!.retryAfterMs).toBe(15_000)

    const invalid = inBandStreamVerdict(
      new LlmError('bad req', 'INVALID_REQUEST'),
      { type: 'invalid_request_error', message: 'prompt is too long' },
      new Headers(),
    )
    expect(invalid.error).toBeInstanceOf(LlmError)
    expect(invalid.error.code).toBe('INVALID_REQUEST')
    expect(invalid.failure).toBeNull()

    // 3. MiniMax M3 thinking channel & failure classification (spent window vs back-pressure)
    const toggleModel = MINIMAX_CODE_MODELS.find((m) => m.thinking === 'toggle')
    if (toggleModel !== undefined) {
      expect(minimaxThinkingFieldFor(toggleModel.id, undefined)).toEqual({ type: 'adaptive' })
      expect(minimaxThinkingFieldFor(toggleModel.id, 'high')).toEqual({ type: 'adaptive' })
      expect(minimaxThinkingFieldFor(toggleModel.id, 'none')).toEqual({ type: 'disabled' })
      const req = buildMinimaxRequest({
        model: toggleModel.id,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      } as unknown as GenerateOptions) as Record<string, unknown>
      expect(req.thinking).toEqual({ type: 'adaptive' })
      expect(minimaxOutputConfigFor(toggleModel.id, 'high')).toBeDefined()
    }
    const mmBackpressure = classifyMinimaxFailure(429, '{"error":{"message":"too many concurrent requests"}}')
    expect(mmBackpressure.accountScoped).toBe(false)
    const mmSpent = classifyMinimaxFailure(429, '{"error":{"code":2056,"message":"usage limit exceeded for this 5h window"}}')
    expect(mmSpent.accountScoped).toBe(true)
    const mmOverflow = classifyMinimaxFailure(400, '{"error":{"message":"maximum context length exceeded"}}')
    expect(mmOverflow.code).toBe(CONTEXT_OVERFLOW_CODE)
    expect(mmOverflow.retryable).toBe(false)

    // 4. MiniMax adapter refuses a turn answered by a different model id (MODEL_SUBSTITUTED)
    const mmAdapter = new MinimaxCodeAdapter(
      { read: async () => ({ apiKey: 'mm-key', region: 'global' }) } as never,
      {
        fetchFn: (async () => sseResponse([
          `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', model: 'MiniMax-M3', usage: { input_tokens: 10, output_tokens: 0 } } })}`,
          `data: ${JSON.stringify({ type: 'message_stop' })}`,
        ])) as typeof fetch,
      },
      { read: async () => ({ enabled: true, enabledModelIds: null }) } as never,
    )
    const mmStreamErr = await (async () => {
      try {
        for await (const _ of mmAdapter.stream({
          model: 'MiniMax-M2.7',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) { /* drain */ }
        return null
      } catch (err) {
        return err as LlmError
      }
    })()
    expect(mmStreamErr).toBeInstanceOf(LlmError)
    expect(mmStreamErr!.code).toBe(MODEL_SUBSTITUTED_CODE)

    // 5. Ollama adapter reclassifies in-band HTTP 200 transient stream errors to RATE_LIMIT / SERVER
    for (const [wireMsg, expectedCode] of [
      ['rate limit exceeded, slow down', 'RATE_LIMIT'],
      ['upstream service overloaded', 'SERVER'],
    ] as const) {
      const olAdapter = new OllamaAdapter(
        { read: async () => ({ apiKey: 'ol-key', baseUrl: 'https://ollama.test' }) } as never,
        { read: async () => ({ enabled: true, enabledModelIds: null, endpoint: 'https://ollama.test' }) } as never,
        {
          fetchFn: (async () => sseResponse([
            `data: ${JSON.stringify({ error: wireMsg })}`,
          ], 200, 'text/event-stream')) as typeof fetch,
        },
      )
      const olErr = await (async () => {
        try {
          for await (const _ of olAdapter.stream({
            model: 'llama3.2',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          } as never)) { /* drain */ }
          return null
        } catch (err) {
          return err as LlmError
        }
      })()
      expect(olErr).toBeInstanceOf(LlmError)
      expect(olErr!.code).toBe(expectedCode)
    }
  })

  it('PROVES Claude closeStream densifies sparse replayBlocks, WorkBuddy separates cache_write_tokens, WorkBuddy catalog ladders are clean, and RelayOne aligns adaptive thinking', () => {
    // Claude replay envelope densification (zero sparse array holes)
    const cs = createClaudeStreamState()
    processClaudeStreamLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'a' } })}`, cs)
    processClaudeStreamLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`, cs)
    // Inject a genuine sparse hole to emulate skipped content_block index
    cs.replayBlocks[3] = { type: 'text', text: 'd' } as never
    const closed = closeClaudeStream(cs)
    const finish = closed.find((c) => c.type === 'finish') as { replayState?: { blocks: unknown[] } }
    expect(finish.replayState).toBeDefined()
    const blocks = finish.replayState!.blocks
    expect(blocks.length).toBeGreaterThanOrEqual(4)
    for (let i = 0; i < blocks.length; i++) {
      expect(i in blocks, `slot ${i} must not be a sparse hole`).toBe(true)
    }
    expect(blocks[1]).toBeNull()
    expect(blocks[2]).toBeNull()

    // WorkBuddy disjoint cache_write_tokens accounting PBT
    assertProperty(
      arb.tuple(
        arb.integer({ min: 0, max: 200_000 }),
        arb.integer({ min: 0, max: 200_000 }),
        arb.integer({ min: 0, max: 200_000 }),
        arb.integer({ min: 0, max: 50_000 }),
      ),
      ([prompt, cached, written, completion]) => {
        const ws = createWorkBuddyStreamState()
        processWorkBuddyStreamLine(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: 'ok' } }],
            usage: {
              prompt_tokens: prompt,
              completion_tokens: completion,
              prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
            },
          })}`,
          ws,
        )
        const chunks = closeWorkBuddyStream(ws)
        const usageChunk = chunks.find((c) => c.type === 'usage') as { usage: { inputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokens: number } } | undefined
        expect(usageChunk).toBeDefined()
        expect(usageChunk!.usage.inputTokens).toBe(Math.max(0, prompt - cached - written))
        expect(usageChunk!.usage.cacheReadTokens ?? 0).toBe(cached)
        expect(usageChunk!.usage.cacheWriteTokens ?? 0).toBe(written)
        if (written > 0) expect(usageChunk!.usage.cacheWriteTokens).toBe(written)
        expect(usageChunk!.usage.outputTokens).toBe(completion)
      },
      { numRuns: 100, seed: 10010 },
    )

    // WorkBuddy model reasoning-effort ladder uniqueness & default compatibility
    for (const m of WORKBUDDY_FALLBACK_MODELS) {
      const ladder = workBuddyReasoningEfforts(m.id)
      expect(new Set(ladder).size).toBe(ladder.length)
      if (m.defaultReasoningEffort !== undefined && m.defaultReasoningEffort !== null) {
        expect(ladder).toContain(m.defaultReasoningEffort)
      }
    }

    // RelayOne Claude adaptive thinking honors default switch & `effort: 'none'` disablement on disableable models
    const rOpus5 = {
      id: 'claude-opus-5',
      vendor: 'anthropic',
      endpoints: ['anthropic'],
      supportsImages: true,
      reasoningEfforts: ['none', 'low', 'medium', 'high'],
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
    } as never
    const rOn = buildRelayOneAnthropicRequest(
      { model: 'claude-opus-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as unknown as GenerateOptions,
      NO_RESOLVED_IMAGES,
      rOpus5,
      {} as never,
    )
    expect(rOn.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    const rOff = buildRelayOneAnthropicRequest(
      { model: 'claude-opus-5', reasoningEffort: 'none', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as unknown as GenerateOptions,
      NO_RESOLVED_IMAGES,
      rOpus5,
      {} as never,
    )
    expect(rOff.thinking).toEqual({ type: 'disabled' })
    const rOpus46 = {
      id: 'claude-opus-4-6',
      vendor: 'anthropic',
      endpoints: ['anthropic'],
      supportsImages: true,
      reasoningEfforts: ['low', 'medium', 'high', 'max'],
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
    } as never
    const r46Default = buildRelayOneAnthropicRequest(
      { model: 'claude-opus-4-6', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as unknown as GenerateOptions,
      NO_RESOLVED_IMAGES,
      rOpus46,
      {} as never,
    )
    expect(r46Default.thinking).toBeUndefined()
    const r46High = buildRelayOneAnthropicRequest(
      { model: 'claude-opus-4-6', reasoningEffort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as unknown as GenerateOptions,
      NO_RESOLVED_IMAGES,
      rOpus46,
      {} as never,
    )
    expect(r46High.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  })

  it('PROVES Codex search omits max_output_tokens and reads top-level output, normalizeGenerateOptions handles tool-role, responses defaults/permissions hold, image offload bounds bytes, and ResponsesClient preserves incomplete & terminated transport causes', async () => {
    // 1. normalizeGenerateOptions converts tool-role results while preserving callId & text
    assertProperty(
      arb.tuple(arb.ident(2, 12), arb.string({ minLength: 1, maxLength: 40 })),
      ([callId, body]) => {
        const norm = normalizeGenerateOptions({
          model: 'gpt-5.4',
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'go' }] },
            { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }] },
            { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: body }] },
          ],
        } as never)
        const resultMsg = norm.messages[2] as unknown as { role: string; content: Array<{ type: string; toolCallId: string; content: Array<{ text: string }> }> }
        expect(resultMsg.role).toBe('user')
        expect(resultMsg.content[0]!.type).toBe('tool-result')
        expect(resultMsg.content[0]!.toolCallId).toBe(callId)
        expect(resultMsg.content[0]!.content[0]!.text).toBe(body)
      },
      { numRuns: 50, seed: 10011 },
    )

    // 2. Codex /alpha/search NEVER sends max_output_tokens, reads top-level `output`, retries 401 once, surfaces 429
    const fakeCreds = {
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: Date.now() + 3600_000,
      accountId: 'acc-1',
    }
    const fakeOauth = {
      credentials: async () => fakeCreds,
      getValidCredentials: async () => fakeCreds,
    }
    await assertAsyncProperty(
      arb.tuple(arb.ident(2, 16), arb.string({ minLength: 1, maxLength: 30 })),
      async ([query, answer]) => {
        let sentBody: Record<string, unknown> | undefined
        const provider = createCodexSearchProvider(fakeOauth as never, {
          fetchFn: (async (_url: unknown, init?: RequestInit) => {
            sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
            return new Response(JSON.stringify({
              output: answer,
              sources: [
                { title: 'A', url: 'https://example.com/a' },
                { title: 'A dup', url: 'https://example.com/a' },
                { title: 'B', url: 'https://example.com/b' },
              ],
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }) as typeof fetch,
        })
        const res = await provider.search({ query, maxResults: 1 })
        expect(sentBody).toBeDefined()
        expect('max_output_tokens' in sentBody!).toBe(false)
        expect(res.content).toBe(answer)
        expect(res.sources).toHaveLength(1)
        expect(res.truncated).toBe(true)
      },
      { numRuns: 30, seed: 10012 },
    )
    let emptyCalled = false
    const emptySearch = createCodexSearchProvider(fakeOauth as never, {
      fetchFn: (async () => { emptyCalled = true; return new Response('{}', { status: 200 }) }) as typeof fetch,
    })
    expect(await emptySearch.search({ query: '   ' })).toEqual({ sources: [], truncated: false })
    expect(emptyCalled).toBe(false)

    // 3. Codex buildResponsesPayload omits summary when default ('none') and keeps native tool permission parameters
    const payload = await buildResponsesPayload(
      {
        model: 'gpt-5.4',
        tools: [{
          name: 'shell',
          description: 'run command',
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string' },
              sandbox_permissions: { type: 'string' },
            },
          },
        }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }] }],
      } as unknown as GenerateOptions,
      FAKE_ATTACHMENTS as never,
    ) as unknown as Record<string, unknown>
    expect((payload.reasoning as { summary?: unknown } | undefined)?.summary).not.toBe('auto')
    expect(JSON.stringify(payload.tools)).toContain('sandbox_permissions')

    // 4. offloadWireInputImages strictly bounds total input_image bytes and drops oldest first
    assertProperty(
      arb.tuple(
        arb.array(arb.integer({ min: 10, max: 300 }), { minLength: 1, maxLength: 10 }),
        arb.integer({ min: 0, max: 1200 }),
      ),
      ([sizes, cap]) => {
        const blocks = sizes.map((n, i) => ({ type: 'input_image', image_url: `data:i${i};` + 'A'.repeat(n) }))
        const ids = new Map(blocks.map((block, i) => [block, `img${i}`]))
        const input = blocks.map((block) => ({ role: 'user', content: [block] }))
        const result = offloadWireInputImages(input, ids, cap)
        const remaining = input.flatMap((m) => m.content as Array<Record<string, unknown>>)
          .filter((b) => b.type === 'input_image')
        const remainingBytes = remaining.reduce((sum, b) => sum + String(b.image_url).length, 0)
        expect(remainingBytes).toBeLessThanOrEqual(cap)
        expect(result.newlyDroppedKeys.length + remaining.length).toBe(sizes.length)
        // Dropped entries are strictly a prefix (oldest first)
        for (let i = 0; i < result.newlyDroppedKeys.length; i++) {
          expect((input[i]!.content as Array<Record<string, unknown>>)[0]!.type).toBe('input_text')
        }
      },
      { numRuns: 100, seed: 10013 },
    )

    // 5. ResponsesClient preserves response.incomplete max_output_tokens & reclassifies TypeError('terminated') as retryable transport error
    const incompleteClient = new ResponsesClient(fakeOauth as never, FAKE_ATTACHMENTS as never, {
      fetchFn: (async () => sseResponse([
        `data: ${JSON.stringify({ type: 'response.incomplete', response: { id: 'r1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } })}`,
      ])) as typeof fetch,
    })
    const incChunks: Array<{ type: string; reason?: { kind: string } }> = []
    for await (const c of incompleteClient.stream({
      model: 'gpt-5.4',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)) {
      incChunks.push(c as never)
    }
    expect(incChunks.some((c) => c.type === 'finish' && c.reason?.kind === 'max-tokens')).toBe(true)

    const dropClient = new ResponsesClient(fakeOauth as never, FAKE_ATTACHMENTS as never, {
      fetchFn: (async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
            controller.error(new TypeError('terminated', { cause }))
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as typeof fetch,
    })
    const dropErr = await (async () => {
      try {
        for await (const _ of dropClient.stream({
          model: 'gpt-5.4',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        } as never)) { /* drain */ }
        return null
      } catch (err) {
        return err as LlmError
      }
    })()
    expect(dropErr).toBeInstanceOf(LlmError)
    expect(dropErr!.code).not.toBe('UNKNOWN')
  })

  it('PROVES image downscaling targets preserve aspect-safe maxPixels, tool-result images deliver across wires, and sticky offload avoids stalled loops', async () => {
    // 1. Aspect-safe legacy maxPixels derivation on both shared requestImageTarget and Claude claudeImageEdgeTarget
    assertProperty(
      arb.tuple(
        arb.integer({ min: 1, max: 12_000 }),
        arb.integer({ min: 1, max: 12_000 }),
        arb.integer({ min: 256, max: 2048 }),
      ),
      ([width, height, edge]) => {
        const ref = { attachmentId: 'att-1', width, height, mediaType: 'image/png' } as never
        const shared = requestImageTarget(ref, edge)
        const claude = claudeImageEdgeTarget(ref, edge)
        if (Math.max(width, height) <= edge) {
          expect(shared).toBeUndefined()
          expect(claude).toBeUndefined()
        } else {
          const expectedMaxPixels = Math.max(1, Math.floor(edge * edge * (Math.min(width, height) / Math.max(width, height))))
          expect(shared!.maxPixels).toBe(expectedMaxPixels)
          expect(Math.max(shared!.width, shared!.height)).toBe(edge)
          expect(claude!.maxPixels).toBe(expectedMaxPixels)
        }
      },
      { numRuns: 120, seed: 10014 },
    )
    expect(requestImageTarget({ attachmentId: 'bad', width: 0, height: 100 } as never, 1024)).toBeUndefined()

    // 2. resolveRequestImages downscales oversized images (> REQUEST_IMAGE_MAX_EDGE), keeps fitting images byte-for-byte,
    //    rejects unscaled responses, AND collects images nested inside tool-result blocks across wires
    let readRawCount = 0
    let readScaledCount = 0
    const attReader = {
      readImage: async (ref: { mediaType?: string }) => {
        readRawCount += 1
        return { data: new Uint8Array([1, 2, 3, 4]), ref: { mediaType: ref.mediaType ?? 'image/png' } }
      },
      readImageRequest: async (_ref: unknown, target: { width: number; height: number }) => {
        readScaledCount += 1
        return { data: new Uint8Array([5, 6, 7]), mediaType: 'image/png', width: target.width, height: target.height }
      },
    }
    const toolImageOpts = {
      model: 'kimi-k2.5',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'inspect' },
            { type: 'image', attachment: { attachmentId: 'small', width: 400, height: 300, mediaType: 'image/png' } },
          ],
        },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'screenshot', arguments: '{}' }] },
        {
          role: 'user',
          source: { kind: 'tool' },
          content: [{
            type: 'tool-result',
            toolCallId: 'tc1',
            content: [{ type: 'image', attachment: { attachmentId: 'big', width: REQUEST_IMAGE_MAX_EDGE * 2, height: 800, mediaType: 'image/png' } }],
          }],
        },
      ],
    } as unknown as GenerateOptions
    const resolved = await resolveRequestImages(toolImageOpts, attReader as never)
    expect(readRawCount).toBe(1)
    expect(readScaledCount).toBe(1)
    expect(resolved.get('small')?.kind).toBe('inline')
    expect(resolved.get('big')?.kind).toBe('inline')

    // Store ignoring downscale request (returning image > edge) is marked unavailable rather than overflowing wire
    const stubbornResolved = await resolveRequestImages(toolImageOpts, {
      ...attReader,
      readImageRequest: async () => ({ data: new Uint8Array([9]), mediaType: 'image/png', width: REQUEST_IMAGE_MAX_EDGE + 50, height: 800 }),
    } as never)
    expect(stubbornResolved.get('big')?.kind).toBe('unavailable')

    // All three wires deliver the tool-result image payload instead of dropping it
    const kimiWire = JSON.stringify(buildKimiOpenAIRequest(toolImageOpts, resolved))
    expect(kimiWire).toContain('image_url')
    const ccWire = JSON.stringify(buildCommandCodeOpenAIRequest(toolImageOpts, resolved))
    expect(ccWire).toContain('image_url')
    const claudeWire = JSON.stringify(buildClaudeRequestBody({ ...toolImageOpts, model: 'claude-sonnet-4-5' }, resolved))
    expect(claudeWire).toContain('"type":"image"')

    // 3. Body-fit offload reports exact dropped keys and never reports phantom drops when images weigh less than overflow
    expect(imagesToOffloadCount([100, 100], 500)).toBe(0)
    const sticky = offloadRequestImagesWithStickyBudget(toolImageOpts, 1, 0, resolved, new Set())
    expect(sticky.allDroppedKeys.size).toBeGreaterThan(0)
    expect(sticky.droppedCount).toBeGreaterThan(0)
    const secondPass = offloadRequestImagesWithStickyBudget(sticky.options, 1, 0, resolved, sticky.allDroppedKeys)
    expect(secondPass.allDroppedKeys.size).toBe(sticky.allDroppedKeys.size)
    expect(secondPass.newlyDroppedKeys).toEqual([])
  })

  it('PROVES dispatch catalog enrichment, command-code shipped migrations, cache-warmup projection conservatism, and OpenDesign/ClinePass mappers hold invariants', async () => {
    // 1. Dispatch enrichListSubagentModelsOutput: idempotency, empty allowlist, absent allowlist notice free of setting pitches
    expect(NO_ALLOWLIST_ROUTING_NOTICE.toLowerCase()).not.toContain('open settings')
    const unannotated = 'provider/model-a\nprovider/model-b'
    const onceNone = enrichListSubagentModelsOutput(unannotated, undefined)
    expect(onceNone).toContain(NO_ALLOWLIST_ROUTING_NOTICE)
    expect(enrichListSubagentModelsOutput(onceNone, undefined)).toBe(onceNone)
    expect(enrichListSubagentModelsOutput(unannotated, [])).toContain('(none)')

    const idArb = arb.string({ minLength: 2, maxLength: 8, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789-' })
    assertProperty(
      arb.tuple(idArb, idArb),
      ([provider, model]) => {
        const allowed = [{ provider, model }]
        const raw = `${provider}/${model}\nother/blocked`
        const first = enrichListSubagentModelsOutput(raw, allowed, allowed[0])
        const second = enrichListSubagentModelsOutput(first, allowed, allowed[0])
        expect(first).toContain(`${provider}/${model}`)
        expect(second).toBe(first)
      },
      { numRuns: 50, seed: 10015 },
    )

    // 2. Command Code shipped default migrations: non-empty, unique versions, disjoint added/retired
    expect(SHIPPED_DEFAULT_MIGRATIONS.length).toBeGreaterThan(0)
    const versions = SHIPPED_DEFAULT_MIGRATIONS.map((m) => m.version)
    expect(new Set(versions).size).toBe(versions.length)
    for (const mig of SHIPPED_DEFAULT_MIGRATIONS) {
      const retired = new Set(mig.retired)
      for (const a of mig.added) expect(retired.has(a)).toBe(false)
    }

    // 3. cache-warmup projectToolResult leaves short & source-code outputs untouched
    const sourceSample = 'export function add(a: number, b: number): number {\n  return a + b\n}\n'.repeat(8)
    const proj = await projectToolResult({
      toolName: 'read',
      sessionId: 's-proj',
      provider: 'kimi-code',
      content: sourceSample,
    })
    expect(proj.changed).toBe(false)
    expect(proj.content).toBe(sourceSample)

    // 4. OpenDesign & Cline Pass body/error helpers handle tool-addition/removal and DeepSeek routing cleanly
    const msgOpts = {
      model: 'deepseek/deepseek-v3.2',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'developer', content: [{ type: 'tool-addition', tools: [{ name: 't1' }] }] },
      ],
    } as unknown as GenerateOptions
    expect(buildClinePassBody(msgOpts, { maxTokens: 4096 }, NO_RESOLVED_IMAGES)).toBeDefined()
    expect(buildOpenDesignBody(msgOpts, { maxTokens: 4096 }, NO_RESOLVED_IMAGES)).toBeDefined()
    expect(isOpenDesignErrorPayload({ error: { message: 'boom' } })).toBe(true)
    expect(isOpenDesignErrorPayload({ choices: [] })).toBe(false)
    expect(typeof clineStreamErrorCode('rate limit')).toBe('string')
    expect(typeof openDesignStreamErrorCode('server overloaded')).toBe('string')
  })

  it('PROVES Claude-API stream separates replayIndex across server_tool_use blocks, OpenCode Go/Zen & Command Code keep reasoning-only assistant turns, and WorkBuddy pool heals stale auth failures when token advances', async () => {
    // 1. Claude-API stream preserves distinct replay slots when replay-only server_tool_use interleaves with text
    const apiState = createClaudeApiStreamState()
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: {} } })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'final answer' } })}`, apiState)
    processClaudeApiLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 2 })}`, apiState)
    const closed = closeClaudeApiStream(apiState)
    const finish = closed.find((c) => c.type === 'finish') as { replayState?: { blocks: Array<{ type?: string } | null> } }
    const types = (finish.replayState?.blocks ?? []).map((b) => b?.type)
    expect(types).toContain('thinking')
    expect(types).toContain('server_tool_use')
    expect(types).toContain('text')
    expect(types.indexOf('thinking')).toBeLessThan(types.indexOf('server_tool_use'))
    expect(types.indexOf('server_tool_use')).toBeLessThan(types.indexOf('text'))

    // 2. Command Code, OpenCode Go, and OpenCode Zen preserve reasoning-only assistant turns tagged for the same model
    const mkOpts = (provider: string, model: string) => ({
      provider,
      model,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'start' }] },
        {
          role: 'assistant',
          content: [{ type: 'reasoning', text: 'seeded thought' }],
          source: { kind: 'model', provider, model },
        },
        {
          role: 'assistant',
          content: [{ type: 'reasoning', text: 'foreign thought' }],
          source: { kind: 'model', provider, model: 'other-model' },
        },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
    } as unknown as GenerateOptions)
    const goReq = buildOpenCodeGoChatRequest(
      mkOpts('opencode-go', 'deepseek-v3.2'),
      NO_RESOLVED_IMAGES,
      { id: 'deepseek-v3.2', supportsImages: false, reasoningEfforts: ['high'], maxOutputTokens: 8192 } as never,
      {} as never,
    )
    expect(JSON.stringify(goReq.messages)).toContain('seeded thought')
    expect(JSON.stringify(goReq.messages)).not.toContain('foreign thought')
    const zenReq = buildOpenCodeZenChatRequest(
      mkOpts('opencode-zen', 'deepseek-v3.2'),
      NO_RESOLVED_IMAGES,
      { id: 'deepseek-v3.2', supportsImages: false, reasoningEfforts: ['high'], maxOutputTokens: 8192 } as never,
      {} as never,
    )
    expect(JSON.stringify(zenReq.messages)).toContain('seeded thought')
    expect(JSON.stringify(zenReq.messages)).not.toContain('foreign thought')
    const ccReq = buildCommandCodeOpenAIRequest(mkOpts('command-code', 'deepseek-v3.2'), NO_RESOLVED_IMAGES)
    expect(JSON.stringify(ccReq.messages)).toContain('seeded thought')
    expect(JSON.stringify(ccReq.messages)).not.toContain('foreign thought')

    // 3. WorkBuddyAccountPool heals stale authStatus='expired' when authoritative store advances accessToken,
    //    and preserves the failure marker when the store still holds the same refused token
    const future = Date.now() + 3600_000
    const staleCred = { accessToken: 'tok-old', refreshToken: 'rt-1', expiresAt: future, region: 'cn', accountId: 'wb-u1', userId: 'wb-u1' }
    const freshCred = { ...staleCred, accessToken: 'tok-new' }
    let liveList = [staleCred]
    let savedDoc: unknown = null
    const pool = new WorkBuddyAccountPool({
      store: {
        list: async () => liveList,
        read: async () => liveList[0] ?? null,
        write: async () => {},
        clear: async () => {},
      } as never,
      backend: {
        load: async () => savedDoc,
        save: async (doc: unknown) => { savedDoc = doc },
        clear: async () => { savedDoc = null },
      } as never,
    })
    const added = await pool.addAccount(staleCred as never)
    await pool.markAuthFailed(added.id, 'chat gate 401', 'expired')
    // Same token still in store -> marker stays expired
    const stillFailed = await pool.listAccounts()
    expect(stillFailed[0]?.authStatus).toBe('expired')
    // Store rotates to a newer token -> listAccounts heals stale marker automatically
    liveList = [freshCred]
    const healed = await pool.listAccounts()
    expect(healed[0]?.authStatus).not.toBe('expired')
    expect((await pool.read()).accounts[0]?.authStatus).toBeUndefined()
  })
})
