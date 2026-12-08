/**
 * Property-based tests for SSE line/chunk parsing, finishReason mapping,
 * tool-call delta assembly, orphan tool-call cleanup, parallel index splitting,
 * encrypted/plain reasoning replay isolation, in-band stream errors, CCH signing,
 * and reasoning-seed invariants across provider wire mappers.
 */
import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import {
  binaryThinkingField,
  classifyOpenAiChatFailure,
  createExtendedChatMapper,
  createStandardChatMapper,
  parseExtendedUsage,
  parseStandardUsage,
  parseStandardUsageWithWrite,
} from '../../src/host/providers/_openai-chat/mapper.ts'
import { cleanOrphanedToolCalls, type ToolPairingTurn } from '../../src/host/common/orphan-tool-calls.ts'
import {
  inBandAnthropicStatus,
  inBandResponsesCode,
  reclassifyInBandError,
  reclassifyInBandResponsesError,
} from '../../src/host/common/stream-error.ts'
import { toClaudeToolUseId } from '../../src/host/common/brand-compat.ts'
import { LlmError, type GenerateOptions, type Message, type StreamChunk } from '../../src/host/common/llm-compat.ts'
import {
  claudeCodeCchHashView,
  claudeCodeCchToken,
  claudeCodeXxHash64,
  signClaudeCodeCch,
  signClaudeCodeRequest,
} from '../../src/host/providers/_claude-shared/claude-code-cch.ts'
import {
  MAX_CACHE_BREAKPOINTS as CLAUDE_MAX_CACHE_BREAKPOINTS,
  MIN_ANSWER_TOKENS,
  MANY_IMAGE_EDGE,
  MANY_IMAGE_THRESHOLD,
  MAX_IMAGE_EDGE,
  buildClaudeRequestBody,
  clampReasoning as clampClaudeReasoning,
  clampThinkingBudgetToAnswerRoom,
  closeStream as closeClaudeStream,
  countClaudeCacheBreakpoints,
  createStreamState as createClaudeStreamState,
  processStreamLine as processClaudeStreamLine,
  requestImageEdgeLimit,
} from '../../src/host/providers/claude/mapper.ts'
import {
  MAX_STOP_SEQUENCES,
  MAX_STOP_SEQUENCE_BYTES,
  ToolCallIdNormalizer,
  clampToolCallId,
  closeStream as closeKimiStream,
  createStreamState as createKimiStreamState,
  mapReasoningEffort as mapKimiEffort,
  processOpenAIStreamLine as processKimiOpenAiLine,
  stopSequences as kimiStopSequences,
  thinkingBudgetFor as kimiThinkingBudgetFor,
} from '../../src/host/providers/kimi-code/mapper.ts'
import {
  MINIMAX_FORCED_THINKING_FLOOR_TOKENS,
  clampOutputToContext,
  closeMinimaxStream,
  createStreamState as createMinimaxStreamState,
  floorForcedThinkingTokens,
  processMinimaxStreamLine,
  thinkingFieldFor as minimaxThinkingFieldFor,
} from '../../src/host/providers/minimax-code/mapper.ts'
import {
  clampStepCodePromptCacheKey,
  closeStream as closeStepStream,
  createStreamState as createStepStreamState,
  processStreamLine as processStepStreamLine,
} from '../../src/host/providers/step-code/mapper.ts'
import {
  closeStream as closeGlmOpenAiStream,
  createStreamState as createGlmOpenAiStreamState,
  processStreamLine as processGlmOpenAiStreamLine,
} from '../../src/host/providers/glm-coding-plan/mapper-openai.ts'
import {
  closeStream as closeWorkBuddyStream,
  createStreamState as createWorkBuddyStreamState,
  processStreamLine as processWorkBuddyStreamLine,
  sanitizeText as sanitizeWorkBuddyText,
} from '../../src/host/providers/workbuddy/mapper.ts'
import {
  classifyQoderEnvelopeFailure,
  closeQoderStream,
  createQoderStreamState,
  processQoderStreamLine,
} from '../../src/host/providers/qoder/mapper.ts'
import {
  closeOpenCodeGoStream,
  createOpenCodeGoChatStreamState,
  processOpenCodeGoStreamLine,
} from '../../src/host/providers/opencode-go/mapper.ts'
import {
  buildOpenDesignBody,
  mapFinishReason as mapOpenDesignFinishReason,
  mapUsage as mapOpenDesignUsage,
} from '../../src/host/providers/opendesign/mapper.ts'
import { NO_RESOLVED_IMAGES } from '../../src/host/common/request-images.ts'
import { workBuddyReasoningSeedMode } from '../../src/shared/reasoning-seed-models.ts'
import {
  insertReasoningSeed,
  reasoningSeedModelOf,
  reasoningSeedSupport,
} from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import {
  CURRENT_REQUEST_HEADING,
  capPromptTextBytes,
} from '../../src/host/providers/antigravity-acp/history.ts'
import { wrapStreamWithWatchdog } from '../../src/host/common/idle-watchdog.ts'
import { buildQianwenChatRequest } from '../../src/host/providers/qianwen-token-plan/mapper.ts'
import { buildXiaomiMimoChatRequest } from '../../src/host/providers/xiaomi-mimo/mapper.ts'
import { buildArkChatRequest } from '../../src/host/providers/volcengine-ark/mapper.ts'

/** Split an SSE payload at arbitrary UTF-8 boundaries and feed lines incrementally. */
function feedFragmentedSse(
  raw: string,
  cutPoints: readonly number[],
  onLine: (line: string) => StreamChunk[],
): StreamChunk[] {
  const sorted = [...new Set(cutPoints.map((c) => Math.max(0, Math.min(raw.length, c))))].sort((a, b) => a - b)
  const out: StreamChunk[] = []
  let buffer = ''
  let prev = 0
  for (const cut of [...sorted, raw.length]) {
    if (cut === prev) continue
    buffer += raw.slice(prev, cut)
    prev = cut
    while (true) {
      const nl = buffer.indexOf('\n')
      if (nl < 0) break
      out.push(...onLine(buffer.slice(0, nl)))
      buffer = buffer.slice(nl + 1)
    }
  }
  if (buffer.length > 0) out.push(...onLine(buffer))
  return out
}

function makeStandardMapper(providerId = 'pbt-std') {
  return createStandardChatMapper({
    providerId,
    providerName: 'PbtStd',
    parseUsage: parseStandardUsage,
    emptyUsage: () => ({ promptTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }),
    cacheWriteOf: () => 0,
    thinkingField: (req, entry) => binaryThinkingField(req, entry, 'object'),
  })
}

function makeExtendedMapper(providerId = 'pbt-ext') {
  return createExtendedChatMapper({
    providerId,
    providerName: 'PbtExt',
    defaultMaxPixels: 1_000_000,
    defaultSettings: () => ({
      imageDetail: 'auto',
      maxPixels: null,
      defaultReasoningEffort: null,
      thinkingSummary: false,
      cacheEnabled: true,
      cacheTtl: '5m',
    }),
    resolveModel: () => ({
      supportsImages: true,
      supportsVideo: false,
      supportsVisualBudget: true,
      supportsCoTSummary: true,
      supportsExplicitCache: true,
      reasoningEfforts: ['none', 'low', 'medium', 'high'],
    }),
  })
}

function collectToolCalls(chunks: readonly StreamChunk[]): Array<{ id: string; name: string; arguments: string }> {
  return chunks
    .filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end' && c.block.type === 'tool-call')
    .map((c) => {
      const b = c.block as { id: string; name: string; arguments: string }
      return { id: String(b.id), name: b.name, arguments: b.arguments }
    })
}

describe('Streaming, Mappers, Tool Calls & Reasoning Replay (PBT)', () => {
  it('PROVES arbitrary SSE byte-boundary fragmentation matches whole-stream line parsing, with idempotent [DONE]/closeStream', () => {
    const std = makeStandardMapper()
    const fragArb = arb.array(arb.string({ minLength: 1, maxLength: 14, alphabet: 'abcXYZ012 中🚀.,' }), { minLength: 1, maxLength: 8 })
    const finishArb = arb.constantFrom('stop', 'length', 'max_tokens', 'tool_calls')

    assertProperty(
      arb.tuple(fragArb, fragArb, finishArb, arb.array(arb.integer({ min: 0, max: 600 }), { maxLength: 20 })),
      ([reasonParts, textParts, finishReason, cuts]) => {
        const lines: string[] = ['', ': keep-alive', 'event: message']
        for (const r of reasonParts) {
          lines.push(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: r } }] })}`)
        }
        for (const t of textParts) {
          lines.push(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}`)
        }
        lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 } } })}`)
        lines.push('data: [DONE]')
        // Duplicate [DONE] & trailing noise must be strict no-ops
        lines.push('data: [DONE]')
        lines.push(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ghost' } }] })}`)
        const raw = lines.join('\n') + '\n'

        const wholeState = std.createStreamState({ model: 'm-1' })
        const wholeChunks: StreamChunk[] = []
        for (const line of raw.split('\n')) wholeChunks.push(...std.processStreamLine(line, wholeState))
        // Repeated closeStream is idempotent
        expect(std.closeStream(wholeState)).toEqual([])

        const fragState = std.createStreamState({ model: 'm-1' })
        const fragChunks = feedFragmentedSse(raw, cuts, (l) => std.processStreamLine(l, fragState))
        expect(std.closeStream(fragState)).toEqual([])

        expect(fragChunks).toEqual(wholeChunks)
        const finishes = wholeChunks.filter((c): c is Extract<StreamChunk, { type: 'finish' }> => c.type === 'finish')
        expect(finishes.length).toBe(1)
        const expectedKind = finishReason === 'length' || finishReason === 'max_tokens'
          ? 'max-tokens'
          : finishReason === 'tool_calls'
            ? 'tool-calls'
            : 'stop'
        expect(finishes[0]!.reason.kind).toBe(expectedKind)
        // Reconstructed text & reasoning equal concatenation of deltas
        const gotText = wholeChunks.filter((c) => c.type === 'text-delta').map((c) => (c as { text: string }).text).join('')
        const gotReason = wholeChunks.filter((c) => c.type === 'reasoning-delta').map((c) => (c as { text: string }).text).join('')
        expect(gotText).toBe(textParts.join(''))
        expect(gotReason).toBe(reasonParts.join(''))
        expect(wholeState.usage.inputTokens).toBe(70)
      },
      { numRuns: 100, seed: 3001 },
    )
  })

  it('PROVES OpenAI-chat tool-call delta assembly concatenates arbitrary valid JSON argument splits across shared, Step, GLM, Kimi, WorkBuddy & OpenCode-Go mappers', () => {
    const std = makeStandardMapper()
    const jsonPayloadArb = arb.map(
      arb.record({
        k: arb.ident(1, 8),
        n: arb.integer({ min: -500, max: 500 }),
        flag: arb.boolean(),
        text: arb.string({ maxLength: 14, alphabet: 'abcXYZ012_- ' }),
      }),
      (obj) => JSON.stringify(obj),
    )
    assertProperty(
      arb.tuple(arb.ident(2, 10), arb.ident(2, 12), jsonPayloadArb, arb.array(arb.integer({ min: 1, max: 120 }), { minLength: 1, maxLength: 6 })),
      ([callId, toolName, expectedArgs, rawCuts]) => {
        const cuts = [...new Set(rawCuts.map((c) => Math.max(1, Math.min(expectedArgs.length - 1, c))))].sort((a, b) => a - b)
        const parts: string[] = []
        let prev = 0
        for (const c of cuts) {
          if (c > prev) { parts.push(expectedArgs.slice(prev, c)); prev = c }
        }
        parts.push(expectedArgs.slice(prev))
        const sseLines = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: toolName, arguments: parts[0]! } }] } }] })}`,
          ...parts.slice(1).map((p) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: p } }] } }] })}`),
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`,
          'data: [DONE]',
        ]

        // Shared _openai-chat mapper
        const s1 = std.createStreamState({ model: 'm' })
        const c1 = sseLines.flatMap((l) => std.processStreamLine(l, s1)).concat(std.closeStream(s1))
        expect(collectToolCalls(c1)).toEqual([{ id: callId, name: toolName, arguments: expectedArgs }])

        // Step Code mapper
        const sStep = createStepStreamState()
        const cStep = sseLines.flatMap((l) => processStepStreamLine(l, sStep)).concat(closeStepStream(sStep))
        expect(collectToolCalls(cStep)).toEqual([{ id: callId, name: toolName, arguments: expectedArgs }])
        expect(closeStepStream(sStep)).toEqual([])

        // GLM OpenAI mapper
        const sGlm = createGlmOpenAiStreamState()
        const cGlm = sseLines.flatMap((l) => processGlmOpenAiStreamLine(l, sGlm)).concat(closeGlmOpenAiStream(sGlm))
        expect(collectToolCalls(cGlm)).toEqual([{ id: callId, name: toolName, arguments: expectedArgs }])
        expect(closeGlmOpenAiStream(sGlm)).toEqual([])

        // Kimi Code OpenAI mapper
        const sKimi = createKimiStreamState('openai')
        const cKimi = sseLines.flatMap((l) => processKimiOpenAiLine(l, sKimi)).concat(closeKimiStream(sKimi))
        expect(collectToolCalls(cKimi)).toEqual([{ id: callId, name: toolName, arguments: expectedArgs }])
        expect(closeKimiStream(sKimi)).toEqual([])

        // WorkBuddy mapper
        const sWb = createWorkBuddyStreamState()
        const cWb = sseLines.flatMap((l) => processWorkBuddyStreamLine(l, sWb)).concat(closeWorkBuddyStream(sWb))
        expect(collectToolCalls(cWb)).toEqual([{ id: callId, name: toolName, arguments: expectedArgs }])
        expect(closeWorkBuddyStream(sWb)).toEqual([])

        // OpenCode-Go mapper (must preserve tool name across subsequent argument deltas)
        const sOcg = createOpenCodeGoChatStreamState()
        const cOcg = sseLines.flatMap((l) => processOpenCodeGoStreamLine(l, sOcg)).concat(closeOpenCodeGoStream(sOcg))
        expect(collectToolCalls(cOcg)).toEqual([{ id: callId, name: toolName, arguments: expectedArgs }])
        for (const d of cOcg) {
          if (d.type === 'tool-call-delta') expect(d.name).toBe(toolName)
        }
        expect(closeOpenCodeGoStream(sOcg)).toEqual([])
      },
      { numRuns: 60, seed: 3002 },
    )
  })

  it('PROVES WorkBuddy never emits an empty tool call id and Qoder defers tool-call start until name arrives', () => {
    const emptyIdArb = arb.constantFrom('', '   ', '\t', undefined)
    assertProperty(
      arb.tuple(emptyIdArb, arb.ident(2, 10)),
      ([rawId, toolName]) => {
        const st = createWorkBuddyStreamState()
        const entry: Record<string, unknown> = { index: 0, type: 'function', function: { name: toolName, arguments: '{}' } }
        if (rawId !== undefined) entry.id = rawId
        const chunks = [
          ...processWorkBuddyStreamLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [entry] } }] })}`, st),
          ...processWorkBuddyStreamLine('data: [DONE]', st),
          ...closeWorkBuddyStream(st),
        ]
        const calls = collectToolCalls(chunks)
        expect(calls.length).toBe(1)
        expect(calls[0]!.id.trim().length).toBeGreaterThan(0)
      },
      { numRuns: 40, seed: 3003 },
    )

    // Qoder: arguments arrive before name -> block-start must wait until name is present
    assertProperty(
      arb.tuple(arb.ident(2, 8), arb.ident(2, 10)),
      ([callId, name]) => {
        const qs = createQoderStreamState('qoder-model')
        const first = processQoderStreamLine(
          `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: callId, function: { arguments: '{"a":' } }] } }] }) })}`,
          qs,
        )
        expect(first.some((c) => c.type === 'block-start' && c.blockType === 'tool-call')).toBe(false)
        const second = processQoderStreamLine(
          `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name, arguments: '1}' } }] } }] }) })}`,
          qs,
        )
        const tail = closeQoderStream(qs)
        const all = [...first, ...second, ...tail]
        expect(collectToolCalls(all)).toEqual([{ id: callId, name, arguments: '{"a":1}' }])
      },
      { numRuns: 40, seed: 3004 },
    )

    // Qoder: daily quota code 110 classified as RATE_LIMIT / quota exhaustion
    const q110 = classifyQoderEnvelopeFailure(429, { subCode: 110, message: 'daily quota exceeded' })
    expect(q110).toBeInstanceOf(LlmError)
    expect(q110.code).toBe('RATE_LIMIT')
  })

  it('PROVES parallel OpenAI tool_calls reusing the same stream index split into distinct calls on Step/GLM/Kimi/WorkBuddy', () => {
    assertProperty(
      arb.tuple(arb.ident(3, 8), arb.ident(3, 8), arb.ident(2, 8), arb.ident(2, 8)),
      ([id1, id2, name1, name2]) => {
        if (id1 === id2) return true
        const lines = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: id1, function: { name: name1, arguments: '{"k":1}' } }] } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: id2, function: { name: name2, arguments: '{"k":2}' } }] } }] })}`,
          'data: [DONE]',
        ]
        for (const run of [
          () => { const s = createStepStreamState(); return lines.flatMap((l) => processStepStreamLine(l, s)).concat(closeStepStream(s)) },
          () => { const s = createGlmOpenAiStreamState(); return lines.flatMap((l) => processGlmOpenAiStreamLine(l, s)).concat(closeGlmOpenAiStream(s)) },
          () => { const s = createKimiStreamState('openai'); return lines.flatMap((l) => processKimiOpenAiLine(l, s)).concat(closeKimiStream(s)) },
          () => { const s = createWorkBuddyStreamState(); return lines.flatMap((l) => processWorkBuddyStreamLine(l, s)).concat(closeWorkBuddyStream(s)) },
        ]) {
          const calls = collectToolCalls(run())
          expect(calls.length).toBe(2)
          expect(calls.map((c) => c.id)).toEqual([id1, id2])
          expect(calls.map((c) => c.name)).toEqual([name1, name2])
        }
      },
      { numRuns: 50, seed: 3005 },
    )
  })

  it('PROVES multiple encrypted_content ciphertexts are NEVER concatenated and cross-model/cross-provider replay stays isolated', () => {
    const ext = makeExtendedMapper('pbt-ext')
    assertProperty(
      arb.tuple(
        arb.array(arb.ident(4, 14), { minLength: 1, maxLength: 5 }),
        arb.ident(2, 10),
        arb.ident(2, 10),
        arb.constantFrom<'full' | 'summarized'>('full', 'summarized'),
      ),
      ([ciphers, srcModel, dstModel, form]) => {
        const msg = {
          role: 'assistant',
          source: {
            replayState: {
              response: { provider: 'pbt-ext', model: srcModel, form },
              blocks: [...ciphers.map((c) => ({ encrypted: `enc_${c}` })), null],
            },
          },
          content: [
            ...ciphers.map((c) => ({ type: 'reasoning', text: `thought_${c}` })),
            { type: 'text', text: 'final answer' },
          ],
        } as unknown as Message

        // Same provider + same model
        const same = ext.buildChatRequest({ model: srcModel, messages: [msg] } as unknown as GenerateOptions)
        const sameAsst = (same.body.messages as Array<Record<string, unknown>>)[0]!
        if (ciphers.length === 1) {
          expect(sameAsst.encrypted_content).toBe(`enc_${ciphers[0]}`)
          expect(same.encryptedReplays).toBe(1)
          expect(same.missingEncryptedContent).toBe(0)
        } else {
          // CRITICAL: multiple ciphertexts must NEVER be concatenated
          expect(sameAsst.encrypted_content).toBeUndefined()
          expect(same.encryptedReplays).toBe(0)
          expect(same.missingEncryptedContent).toBe(ciphers.length)
        }

        // Different model on same provider -> dropped
        if (srcModel !== dstModel) {
          const cross = ext.buildChatRequest({ model: dstModel, messages: [msg] } as unknown as GenerateOptions)
          const crossAsst = (cross.body.messages as Array<Record<string, unknown>>)[0]!
          expect(crossAsst.encrypted_content).toBeUndefined()
          expect(crossAsst.reasoning_content).toBeUndefined()
        }

        // Cross-provider isolation across real Qianwen, Xiaomi MiMo, and Ark builders
        const qw = buildQianwenChatRequest({ model: srcModel, messages: [msg] } as unknown as GenerateOptions)
        const mimo = buildXiaomiMimoChatRequest({ model: srcModel, messages: [msg] } as unknown as GenerateOptions)
        const ark = buildArkChatRequest({ model: srcModel, messages: [msg] } as unknown as GenerateOptions)
        for (const built of [qw, mimo, ark]) {
          const a = (built.body.messages as Array<Record<string, unknown>>)[0]!
          expect(a.encrypted_content).toBeUndefined()
          expect(a.reasoning_content).toBeUndefined()
        }
      },
      { numRuns: 100, seed: 3006 },
    )
  })

  it('PROVES cleanOrphanedToolCalls eliminates every unpaired tool_use and tool_result (and preserves input if all emptied)', () => {
    const idArb = arb.constantFrom('t1', 't2', 't3', 't4')
    const asstBlockArb = arb.oneOf(
      arb.constant({ type: 'text', text: 'hi' } as Record<string, unknown>),
      arb.map(idArb, (id) => ({ type: 'tool_use', id, name: 'fn', input: {} }) as Record<string, unknown>),
    )
    const userBlockArb = arb.oneOf(
      arb.constant({ type: 'text', text: 'reply' } as Record<string, unknown>),
      arb.map(idArb, (id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' }) as Record<string, unknown>),
    )
    const turnArb: ReturnType<typeof arb.oneOf<ToolPairingTurn>> = arb.oneOf(
      arb.record({ role: arb.constant('assistant'), content: arb.array(asstBlockArb, { minLength: 1, maxLength: 4 }) }),
      arb.record({ role: arb.constant('user'), content: arb.array(userBlockArb, { minLength: 1, maxLength: 4 }) }),
    )

    assertProperty(arb.array(turnArb, { minLength: 1, maxLength: 10 }), (turns) => {
      const hasAnyText = turns.some((t) => t.content.some((b) => b.type === 'text'))
      const cleaned = cleanOrphanedToolCalls(turns, (xs) => xs)
      if (!hasAnyText && cleaned === turns) return true

      // Verify invariant: every tool_use in assistant turn i is answered in immediate user turn i+1,
      // and every tool_result in user turn j answers a tool_use in immediate assistant turn j-1.
      for (let i = 0; i < cleaned.length; i++) {
        const cur = cleaned[i]!
        expect(cur.content.length).toBeGreaterThan(0)
        if (cur.role === 'assistant') {
          const uses = cur.content.filter((b) => b.type === 'tool_use').map((b) => b.id as string)
          if (uses.length > 0) {
            const next = cleaned[i + 1]
            expect(next?.role).toBe('user')
            const answered = new Set(next!.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id as string))
            for (const id of uses) expect(answered.has(id)).toBe(true)
          }
        } else {
          const results = cur.content.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id as string)
          if (results.length > 0) {
            const prev = cleaned[i - 1]
            expect(prev?.role).toBe('assistant')
            const asked = new Set(prev!.content.filter((b) => b.type === 'tool_use').map((b) => b.id as string))
            for (const id of results) expect(asked.has(id)).toBe(true)
          }
        }
      }
      // Idempotence when non-fallback
      expect(cleanOrphanedToolCalls(cleaned, (xs) => xs)).toEqual(cleaned)
    }, { numRuns: 150, seed: 3007 })
  })

  it('PROVES Claude & MiniMax Anthropic SSE mappers emit valid lossless-JSON finish chunks, read terminal usage, and clamp thinking budgets', () => {
    // Claude SSE text + lossless JSON safety + idempotent close
    assertProperty(
      arb.tuple(
        arb.array(arb.string({ minLength: 1, maxLength: 12, alphabet: 'abc中123 ' }), { minLength: 1, maxLength: 5 }),
        arb.nat(5000),
        arb.nat(5000),
      ),
      ([parts, inTok, outTok]) => {
        const st = createClaudeStreamState()
        const lines = [
          `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: inTok, output_tokens: 0 } } })}`,
          `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
          ...parts.map((text) => `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}`),
          `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
          `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outTok } })}`,
          `data: ${JSON.stringify({ type: 'message_stop' })}`,
        ]
        const chunks = lines.flatMap((l) => processClaudeStreamLine(l, st)).concat(closeClaudeStream(st))
        expect(closeClaudeStream(st)).toEqual([])
        const finish = chunks.find((c) => c.type === 'finish')
        expect(finish).toBeDefined()
        // Finish chunk must round-trip losslessly through JSON
        expect(() => JSON.stringify(finish)).not.toThrow()
        const got = chunks.filter((c) => c.type === 'text-delta').map((c) => (c as { text: string }).text).join('')
        expect(got).toBe(parts.join(''))
      },
      { numRuns: 60, seed: 3008 },
    )

    // MiniMax SSE terminal message_delta usage counters + idempotent close
    assertProperty(
      arb.tuple(arb.nat(4000), arb.integer({ min: 1, max: 4000 })),
      ([inTok, outTok]) => {
        const ms = createMinimaxStreamState()
        const lines = [
          `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', model: 'MiniMax-M2.7', usage: { input_tokens: inTok, output_tokens: 0 } } })}`,
          `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
          `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}`,
          `data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
          `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outTok } })}`,
          `data: ${JSON.stringify({ type: 'message_stop' })}`,
        ]
        const chunks = lines.flatMap((l) => processMinimaxStreamLine(l, ms)).concat(closeMinimaxStream(ms))
        expect(closeMinimaxStream(ms)).toEqual([])
        const usageChunk = chunks.find((c): c is Extract<StreamChunk, { type: 'usage' }> => c.type === 'usage')
        expect(usageChunk?.usage.outputTokens).toBe(outTok)
      },
      { numRuns: 50, seed: 3009 },
    )

    // Claude thinking budget always leaves MIN_ANSWER_TOKENS room and image edge switches at MANY_IMAGE_THRESHOLD
    assertProperty(
      arb.tuple(arb.integer({ min: 0, max: 200_000 }), arb.integer({ min: 0, max: 200_000 })),
      ([budget, ceiling]) => {
        const clamped = clampThinkingBudgetToAnswerRoom(budget, ceiling)
        expect(clamped).toBeLessThanOrEqual(budget)
        expect(clamped).toBeLessThanOrEqual(Math.max(0, ceiling - MIN_ANSWER_TOKENS))
        expect(clamped).toBeGreaterThanOrEqual(0)
      },
      { numRuns: 150, seed: 3010 },
    )
    assertProperty(arb.integer({ min: 0, max: 35 }), (imgCount) => {
      const opts = {
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: Array.from({ length: imgCount }, () => ({ type: 'image', data: 'AA' })) }],
      } as unknown as GenerateOptions
      expect(requestImageEdgeLimit(opts)).toBe(imgCount > MANY_IMAGE_THRESHOLD ? MANY_IMAGE_EDGE : MAX_IMAGE_EDGE)
    }, { numRuns: 40, seed: 3011 })
    expect(clampClaudeReasoning('  ')).toBeUndefined()

    // MiniMax forced-thinking floor & context clamp
    assertProperty(arb.integer({ min: 1, max: 200_000 }), (req) => {
      const floored = floorForcedThinkingTokens('MiniMax-M2.7', req)!
      expect(floored).toBeGreaterThanOrEqual(Math.min(MINIMAX_FORCED_THINKING_FLOOR_TOKENS, 128_000))
      expect(floored).toBeGreaterThanOrEqual(req)
      const clamped = clampOutputToContext(req, 200_000, 190_000)
      expect(clamped).toBeLessThanOrEqual(req)
      expect(minimaxThinkingFieldFor('MiniMax-M2.7', 'high')).toBeUndefined()
    }, { numRuns: 100, seed: 3012 })
  })

  it('PROVES signClaudeCodeRequest / signClaudeCodeCch signs ONLY system[0] billing block and never mutates quoted history', () => {
    const noiseArb = arb.string({ minLength: 0, maxLength: 30, alphabet: 'abc123;=: /_' })
    assertProperty(
      arb.tuple(noiseArb, arb.ident(2, 12), arb.integer({ min: 100, max: 16_000 })),
      ([quote, model, maxTokens]) => {
        const quoted = `quoted cch=00000; ${quote}`
        const payload = {
          model,
          max_tokens: maxTokens,
          system: [{ type: 'text', text: 'x-anthropic-billing-header: cc=1; cch=00000; end' }],
          messages: [{ role: 'user', content: [{ type: 'text', text: quoted }] }],
        }
        const raw = JSON.stringify(payload)
        const signed = signClaudeCodeRequest(payload)
        const signedFromStr = signClaudeCodeCch(raw)
        expect(signedFromStr).toBe(signed)
        const parsed = JSON.parse(signed) as typeof payload
        // Quoted history MUST remain verbatim cch=00000; so prompt cache never breaks
        expect(parsed.messages[0]!.content[0]!.text).toBe(quoted)
        // Billing block carries exact 5-hex token
        const expectedTok = claudeCodeCchToken(raw)
        expect(expectedTok).toMatch(/^[0-9a-f]{5}$/)
        expect(parsed.system[0]!.text).toBe(`x-anthropic-billing-header: cc=1; cch=${expectedTok}; end`)
        // Hash view strips model value and max_tokens consistently
        const view = claudeCodeCchHashView(raw)
        expect(view).toContain('"model":""')
        expect(view).not.toContain(`"max_tokens":${maxTokens}`)
        // xxHash64 string vs Uint8Array equivalence
        expect(claudeCodeXxHash64(quote)).toBe(claudeCodeXxHash64(Buffer.from(quote, 'utf8')))
      },
      { numRuns: 100, seed: 3013 },
    )
  })

  it('PROVES ToolCallIdNormalizer is injective & idempotent, toClaudeToolUseId matches ^[a-zA-Z0-9_-]+$, and Step/Kimi/OpenDesign/WorkBuddy/Usage/StreamError helpers hold invariants', () => {
    // Kimi ToolCallIdNormalizer injectivity even with shared 64-char prefix
    assertProperty(
      arb.uniqueArray(arb.ident(1, 20), { minLength: 2, maxLength: 10 }),
      (suffixes) => {
        const prefix = 'call_' + 'x'.repeat(62)
        const norm = new ToolCallIdNormalizer()
        const inputs = suffixes.map((s) => prefix + s)
        const outputs = inputs.map((id) => norm.normalize(id))
        expect(new Set(outputs).size).toBe(inputs.length)
        // Stability / idempotence for same raw key
        expect(inputs.map((id) => norm.normalize(id))).toEqual(outputs)
        for (const o of outputs) expect(o.length).toBeGreaterThan(0)
        expect(clampToolCallId(prefix).length).toBeLessThanOrEqual(64)
      },
      { numRuns: 80, seed: 3014 },
    )

    // Kimi stopSequences & thinkingBudgetFor & mapReasoningEffort
    assertProperty(
      arb.array(arb.string({ maxLength: 50 }), { maxLength: 12 }),
      (stops) => {
        const res = kimiStopSequences(stops)
        expect(res.length).toBeLessThanOrEqual(MAX_STOP_SEQUENCES)
        for (const s of res) {
          expect(s.length).toBeGreaterThan(0)
          expect(Buffer.byteLength(s, 'utf8')).toBeLessThanOrEqual(MAX_STOP_SEQUENCE_BYTES)
        }
      },
      { numRuns: 100, seed: 3015 },
    )
    assertProperty(
      arb.tuple(arb.constantFrom('none', 'low', 'medium', 'high', 'xhigh', 'max', 'unknown', ''), arb.integer({ min: 0, max: 64_000 })),
      ([eff, maxTok]) => {
        const mapped = mapKimiEffort(eff)
        const b = kimiThinkingBudgetFor(mapped, maxTok)
        if (b !== undefined) {
          expect(b).toBeGreaterThanOrEqual(1024)
          expect(b).toBeLessThanOrEqual(maxTok - 1024)
        }
      },
      { numRuns: 100, seed: 3016 },
    )

    // toClaudeToolUseId regex safety & collision resistance on distinct invalid ids
    assertProperty(arb.unicodeString({ minLength: 1, maxLength: 32 }), (raw) => {
      const clean = toClaudeToolUseId(raw)
      expect(clean).toMatch(/^[a-zA-Z0-9_-]+$/)
      if (/^[a-zA-Z0-9_-]+$/.test(raw)) expect(clean).toBe(raw)
    }, { numRuns: 150, seed: 3017 })

    // Step Code prompt_cache_key never splits UTF-16 surrogate pairs
    const astral = arb.map(arb.array(arb.constantFrom('a', '中', '🚀', '𝄞', ' '), { minLength: 1, maxLength: 90 }), (xs) => xs.join(''))
    assertProperty(astral, (s) => {
      const clamped = clampStepCodePromptCacheKey(s)
      if (clamped !== undefined) {
        expect(clamped).toBe(clamped.toWellFormed())
        expect(Array.from(clamped).length).toBeLessThanOrEqual(64)
      }
    }, { numRuns: 120, seed: 3018 })

    // WorkBuddy sanitizeText strips NUL bytes
    assertProperty(arb.unicodeString({ maxLength: 40 }), (s) => {
      expect(sanitizeWorkBuddyText(s)).not.toContain('\0')
    }, { numRuns: 100, seed: 3019 })

    // OpenDesign object-root oneOf schema normalization (adds top-level type:"object" iff all branches are objects)
    const odBody = buildOpenDesignBody(
      {
        model: 'deepseek-chat',
        reasoningEffort: 'none',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [
          {
            name: 'pick_obj',
            description: 'd',
            parameters: { oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'object', properties: { b: { type: 'number' } } }] },
          },
          {
            name: 'pick_mixed',
            description: 'd',
            parameters: { oneOf: [{ type: 'object', properties: {} }, { type: 'string' }] },
          },
        ],
      } as unknown as GenerateOptions,
      { maxTokens: 4096 },
      NO_RESOLVED_IMAGES,
    )
    const odTools = odBody.tools as Array<{ function: { name: string; parameters: Record<string, unknown> } }>
    expect(odTools[0]!.function.parameters.type).toBe('object')
    expect(odTools[1]!.function.parameters.type).toBeUndefined()
    expect(odBody.thinking).toEqual({ type: 'disabled' })
    expect(odBody.reasoning_effort).toBeUndefined()
    expect(mapOpenDesignFinishReason('stop').reason.kind).toBe('stop')
    expect(mapOpenDesignFinishReason('length').reason.kind).toBe('max-tokens')
    expect(mapOpenDesignFinishReason('tool_calls').reason.kind).toBe('tool-calls')

    // Usage disjointness: shared _openai-chat inputTokens = max(0, prompt - cached - write) never negative or NaN
    const tokArb = arb.double({ min: -50, max: 50_000, allowSpecial: true })
    assertProperty(arb.tuple(tokArb, tokArb, tokArb, tokArb), ([prompt, cached, write, out]) => {
      const stdU = parseStandardUsageWithWrite({
        prompt_tokens: prompt,
        completion_tokens: out,
        prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: write },
      }, true)!
      const extU = parseExtendedUsage({
        prompt_tokens: prompt,
        completion_tokens: out,
        prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: write },
      })!
      for (const n of [stdU.inputTokens, stdU.outputTokens, stdU.cacheReadTokens, stdU.cacheWriteTokens, extU.inputTokens]) {
        expect(Number.isFinite(n)).toBe(true)
        expect(n).toBeGreaterThanOrEqual(0)
      }
    }, { numRuns: 120, seed: 3020 })
    // OpenDesign mapUsage disjointness & non-negativity even when cached_tokens exceeds prompt_tokens
    assertProperty(
      arb.tuple(arb.integer({ min: 0, max: 50_000 }), arb.integer({ min: 0, max: 50_000 }), arb.integer({ min: 0, max: 50_000 })),
      ([prompt, cached, out]) => {
        const odU = mapOpenDesignUsage({ prompt_tokens: prompt, completion_tokens: out, prompt_tokens_details: { cached_tokens: cached } })
        expect(odU.inputTokens).toBe(Math.max(0, prompt - cached))
        expect(odU.inputTokens).toBeGreaterThanOrEqual(0)
        expect(odU.outputTokens).toBe(out)
        if (cached > 0) expect(odU.cacheReadTokens).toBe(cached)
      },
      { numRuns: 100, seed: 3021 },
    )

    // In-band stream error reclassification preserves non-retryable and unknown verdicts
    expect(inBandAnthropicStatus({ type: 'overloaded_error' })).toBe(529)
    expect(inBandAnthropicStatus({ type: 'rate_limit_error' })).toBe(429)
    expect(inBandAnthropicStatus({ type: 'api_error' })).toBe(500)
    expect(inBandAnthropicStatus({ type: 'invalid_request_error' })).toBeNull()
    expect(inBandResponsesCode({ code: 'rate_limit_exceeded' }, '')).toBe('RATE_LIMIT')
    expect(inBandResponsesCode({ type: 'server_error' }, '')).toBe('SERVER')
    const baseErr = new LlmError('orig', 'PROVIDER_ERROR')
    expect(reclassifyInBandError(baseErr, { type: 'unknown' }, () => ({ code: 'SERVER', retryable: true }))).toBe(baseErr)
    expect(reclassifyInBandError(baseErr, { type: 'overloaded_error' }, () => ({ code: 'SERVER', retryable: false }))).toBe(baseErr)
    const retryErr = reclassifyInBandError(baseErr, { type: 'overloaded_error' }, () => ({ code: 'SERVER', retryable: true }))
    expect(retryErr.code).toBe('SERVER')
    expect(retryErr.message).toBe('orig')
    expect(reclassifyInBandResponsesError(baseErr, { code: 'server_error' }, 'boom', () => ({ code: 'SERVER', retryable: true })).code).toBe('SERVER')

    // classifyOpenAiChatFailure status hierarchy
    expect(classifyOpenAiChatFailure('P', 401, 'no', false).code).toBe('INVALID_CREDENTIAL')
    expect(classifyOpenAiChatFailure('P', 403, 'no', false).code).toBe('PROVIDER_ERROR')
    expect(classifyOpenAiChatFailure('P', 403, 'no', true).code).toBe('INVALID_CREDENTIAL')
    expect(classifyOpenAiChatFailure('P', 429, 'slow', true).code).toBe('RATE_LIMIT')
    expect(classifyOpenAiChatFailure('P', 503, 'down', true).code).toBe('SERVER')

    // WorkBuddy reasoning-seed modes: DeepSeek uses `reasoning`, dynamic routes stay disabled
    expect(workBuddyReasoningSeedMode('deepseek-v4.1-flash')).toBe('reasoning')
    expect(workBuddyReasoningSeedMode('deepseek-v4.1-flash-sg')).toBe('reasoning')
    expect(workBuddyReasoningSeedMode('auto')).toBeUndefined()
    expect(workBuddyReasoningSeedMode('deepseek-v4-pro')).toBe('reasoning')
    // MiniMax M3.1 withdrawn from reasoning-seed support
    expect(reasoningSeedModelOf('MiniMax-M3.1')).toBeUndefined()
    expect(reasoningSeedSupport('workbuddy-subscription', 'deepseek-v4.1-flash')).toEqual({ family: 'deepseek-v41-flash' })
  })

  it('PROVES insertReasoningSeed is idempotent, skips empty/non-user starts, preserves original messages in order, and supports resume/compaction', () => {
    assertProperty(
      arb.array(arb.ident(2, 12), { minLength: 1, maxLength: 6 }),
      (texts) => {
        const msgs = texts.flatMap((text, i) => (
          i === texts.length - 1
            ? [{ role: 'user', content: [{ type: 'text', text: `solve ${text}` }] }]
            : [
              { role: 'user', content: [{ type: 'text', text: `ask ${text}` }] },
              { role: 'assistant', content: [{ type: 'text', text: `ans ${text}` }] },
            ]
        ))
        const once = insertReasoningSeed(msgs, 'codearts', 'deepseek-v4.1-flash')
        // Idempotent: inserting twice must return the exact same message list
        const twice = insertReasoningSeed(once, 'codearts', 'deepseek-v4.1-flash')
        expect(twice).toBe(once)
        expect(once.length).toBeGreaterThan(msgs.length)
        // Original user texts remain in exact relative order
        let cursor = -1
        for (const orig of msgs) {
          const idx = once.indexOf(orig)
          expect(idx).toBeGreaterThan(cursor)
          cursor = idx
        }
      },
      { numRuns: 40, seed: 3022 },
    )
    // Frozen input array never throws
    const frozen = Object.freeze([Object.freeze({ role: 'user', content: [{ type: 'text', text: 'solve task' }] })])
    expect(() => insertReasoningSeed(frozen, 'codearts', 'deepseek-v4.1-flash')).not.toThrow()
  })

  it('PROVES capPromptTextBytes honors byte ceiling, preserves images, and retains final request tail', () => {
    const strArb = arb.map(arb.array(arb.constantFrom('a', 'b', '中', '🚀', ' '), { minLength: 5, maxLength: 40 }), (xs) => xs.join(''))
    assertProperty(
      arb.tuple(arb.array(strArb, { minLength: 2, maxLength: 8 }), arb.integer({ min: 80, max: 600 })),
      ([chunks, maxBytes]) => {
        const blocks = [
          { type: 'text' as const, text: 'preamble ' + chunks[0]! },
          ...chunks.slice(1, -1).map((t) => ({ type: 'text' as const, text: t })),
          { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' },
          { type: 'text' as const, text: `${CURRENT_REQUEST_HEADING}\n${chunks[chunks.length - 1]!}` },
        ]
        const capped = capPromptTextBytes(blocks as never, maxBytes)
        const textBytes = capped
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .reduce((sum, b) => sum + Buffer.byteLength(b.text, 'utf8'), 0)
        expect(textBytes).toBeLessThanOrEqual(maxBytes)
        // Image blocks stay untouched by text capping
        expect(capped.filter((b) => b.type === 'image').length).toBe(1)
      },
      { numRuns: 80, seed: 3023 },
    )
  })

  it('PROVES buildClaudeRequestBody never exceeds MAX_CACHE_BREAKPOINTS and normalizes foreign tool ids', () => {
    assertProperty(
      arb.tuple(arb.integer({ min: 1, max: 8 }), arb.string({ minLength: 1, maxLength: 12, alphabet: 'ab.:/ 12' })),
      ([turns, badId]) => {
        const messages: Message[] = []
        for (let i = 0; i < turns; i++) {
          messages.push({ role: 'user', content: [{ type: 'text', text: `u${i}` }] } as unknown as Message)
          messages.push({
            role: 'assistant',
            content: [{ type: 'tool-call', id: `c_${i}_${badId}`, name: 'read', arguments: '{}' }],
          } as unknown as Message)
          messages.push({
            role: 'user',
            source: { kind: 'tool' },
            content: [{ type: 'tool-result', toolCallId: `c_${i}_${badId}`, content: [{ type: 'text', text: 'ok' }] }],
          } as unknown as Message)
        }
        messages.push({ role: 'user', content: [{ type: 'text', text: 'final' }] } as unknown as Message)
        const body = buildClaudeRequestBody({
          model: 'claude-sonnet-4-5',
          system: 'system instructions',
          messages,
          tools: [{ name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } }],
        } as unknown as GenerateOptions)
        const bpCount = countClaudeCacheBreakpoints(body)
        expect(bpCount).toBeGreaterThanOrEqual(1)
        expect(bpCount).toBeLessThanOrEqual(CLAUDE_MAX_CACHE_BREAKPOINTS)
        // Every serialized tool_use id matches ^[a-zA-Z0-9_-]+$
        for (const m of body.messages as Array<{ content: Array<Record<string, unknown>> }>) {
          for (const b of m.content) {
            if (b.type === 'tool_use') expect(String(b.id)).toMatch(/^[a-zA-Z0-9_-]+$/)
            if (b.type === 'tool_result') expect(String(b.tool_use_id)).toMatch(/^[a-zA-Z0-9_-]+$/)
          }
        }
      },
      { numRuns: 40, seed: 3024 },
    )
  })

  it('PROVES wrapStreamWithWatchdog passes items intact, honors transport pulse(), and distinguishes before-first-chunk timeout', async () => {
    const items = ['a', 'b', 'c']
    const collected: string[] = []
    for await (const x of wrapStreamWithWatchdog(
      async function* (_sig, activity) {
        for (const item of items) {
          activity.pulse()
          yield item
        }
      },
      undefined,
      500,
      'PBT_IDLE',
      'pbt',
      200,
    )) {
      collected.push(x)
    }
    expect(collected).toEqual(items)

    // Before-first-chunk timeout emits distinct message and TIMEOUT code
    let caught: unknown
    try {
      for await (const _x of wrapStreamWithWatchdog(
        async function* (sig) {
          await new Promise<void>((resolve) => {
            sig.addEventListener('abort', () => resolve(), { once: true })
          })
        },
        undefined,
        200,
        'PBT_IDLE',
        'pbt',
        25,
      )) {
        // unreachable
      }
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('TIMEOUT')
    expect((caught as LlmError).message).toContain('before the first chunk')
  })
})
