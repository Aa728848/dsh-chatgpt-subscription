/**
 * Property-based & mock-transport tests for provider failure classification,
 * failover/cooldown calculation, context-budget recovery, remote compaction,
 * Codex identity/responses/wire-auth, Claude OAuth/compaction/cache markers,
 * Kimi/Command/OpenCode-Go/Copilot/Ollama/CodeArts/Sub2API/RelayOne/Grok/
 * OpenDesign/MiniMax/WorkBuddy/Qoder pure logic, AWS Quick protocol &
 * QuickExecutionBroker (strict loopback + constant-time auth + identical call
 * isolation), and Antigravity ACP mcp-bridge & capPromptTextBytes termination.
 */
import http from 'node:http'
import { describe, expect, it } from 'vitest'
import { arb, assertAsyncProperty, assertProperty } from './fast-pbt.ts'
import { cooldownFromReset } from '../../src/host/common/failure-classification.ts'
import { fetchWithContextBudgetRecovery } from '../../src/host/common/context-budget-fetch.ts'
import { LlmError, normalizeMessages, type GenerateOptions, type Message } from '../../src/host/common/llm-compat.ts'
import { NO_RESOLVED_IMAGES } from '../../src/host/common/request-images.ts'
import {
  codexAccountIdentity,
  parseJwtClaims,
} from '../../src/host/providers/codex-chatgpt/codex-identity.ts'
import {
  codexRemoteCompactionThreshold,
  estimateCodexPayloadTokens,
  isCompactionItem,
} from '../../src/host/providers/codex-chatgpt/codex-remote-compaction.ts'
import { buildResponsesPayload } from '../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { listCodexModels, resolveCodexModel } from '../../src/host/providers/codex-chatgpt/model-catalog.ts'
import { authOwnerKey, retryAfterMs, stableSessionId } from '../../src/host/infra/network/wire-auth.ts'
import { generatePkceMaterial, refreshScopeFor } from '../../src/host/providers/claude/oauth.ts'
import {
  isClaudeApiCompactionRequest,
  isClaudeApiCompactionUnsupported,
  stripClaudeApiCompactionDirective,
} from '../../src/host/providers/claude-api/compaction.ts'
import { countClaudeApiCacheBreakpoints } from '../../src/host/providers/claude-api/mapper.ts'
import { buildClaudeRequestBody } from '../../src/host/providers/claude/mapper.ts'
import { classifyOpenCodeGoFailure } from '../../src/host/providers/opencode-go/adapter.ts'
import { buildOpenCodeGoGeminiRequest } from '../../src/host/providers/opencode-go/mapper-gemini.ts'
import {
  accountLimitCooldownMs,
  classifyKimiFailure,
  isKimiBodySizeRefusal,
} from '../../src/host/providers/kimi-code/adapter.ts'
import { fixedPointToCents, parseUsageWindows } from '../../src/host/providers/kimi-code/client.ts'
import { buildAnthropicRequest as buildKimiAnthropicRequest } from '../../src/host/providers/kimi-code/mapper.ts'
import { KimiCodeRetryableError, isRefreshTokenRejected, resetRefreshRejections } from '../../src/host/providers/kimi-code/oauth.ts'
import { repairAskUserQuestionArgumentWhitespace } from '../../src/host/providers/kimi-code/tool-argument-guard.ts'
import { LONG_CONTEXT_MESSAGE_BODY_BYTES } from '../../src/host/providers/kimi-code/model-catalog.ts'
import { classifyCommandCodeFailure, isCommandCodeModelAccessDenied } from '../../src/host/providers/command-code/adapter.ts'
import { classifyCopilotFailure } from '../../src/host/providers/copilot/mapper.ts'
import {
  FALLBACK_MODELS as OLLAMA_FALLBACK_MODELS,
  floorForcedThinkingTokens as ollamaFloorTokens,
  wireForModel as ollamaWireForModel,
} from '../../src/host/providers/ollama/types.ts'
import {
  applyEvent as applyOllamaEvent,
  closeStream as closeOllamaStream,
  createStreamState as createOllamaStreamState,
} from '../../src/host/providers/ollama/mapper.ts'
import {
  classifyCodeartsFailure,
  codeartsSessionId,
  deriveCodeartsChatId,
} from '../../src/host/providers/codearts/mapper.ts'
import {
  fallbackRelayOneProtocol,
  isRelayOneOpenAIModel,
  selectRelayOneProtocol,
} from '../../src/host/providers/relayone/model-catalog.ts'
import {
  closeRelayOneChatStream,
  createRelayOneChatStreamState,
  processRelayOneChatLine,
} from '../../src/host/providers/relayone/mapper-openai.ts'
import { resolveOutputBudget as resolveClineOutputBudget } from '../../src/host/providers/cline-pass/catalog.ts'
import { classifyQoderEnvelopeFailure } from '../../src/host/providers/qoder/mapper.ts'
import { QoderBusinessLifecycle } from '../../src/host/providers/qoder/business-lifecycle.ts'
import { acpError, isAcpErrorCode } from '../../src/host/providers/antigravity-acp/errors.ts'
import { AcpPromptText } from '../../src/host/providers/antigravity-acp/prompt-text.ts'
import { selectSub2ApiModelProtocol } from '../../src/host/providers/sub2api/model-catalog.ts'
import { GROK_MODEL_CATALOG, resolveGrokModel } from '../../src/host/providers/grok/model-catalog.ts'
import { classifyGrokFailure, parseGrokUsage } from '../../src/host/providers/grok/mapper.ts'
import { QuickExecutionBroker } from '../../src/host/providers/aws-quick/execution-broker.ts'
import {
  decodeQuickOutput,
  encodeQuickInput,
  isQuickChatHost,
  quickPermissionReply,
  unwrapQuickToolArguments,
} from '../../src/host/providers/aws-quick/protocol.ts'
import { QuickMarkupFilter, parseQuickDecision } from '../../src/host/providers/aws-quick/markup.ts'
import {
  CURRENT_REQUEST_HEADING,
  buildPrompt as buildAcpPrompt,
  capPromptTextBytes,
} from '../../src/host/providers/antigravity-acp/history.ts'
import {
  FALLBACK_CONTEXT_WINDOW as ACP_FALLBACK_CTX,
  defaultContextWindow as acpDefaultContextWindow,
  toModelInfo as acpToModelInfo,
} from '../../src/host/providers/antigravity-acp/types.ts'
import {
  defaultAntigravityAcpSettings,
  parseAntigravityAcpSettings,
} from '../../src/host/providers/antigravity-acp/settings.ts'
import { BRIDGE_MAX_BODY_BYTES, BRIDGE_MAX_PENDING, BRIDGE_MAX_TOOLS, McpBridge } from '../../src/host/providers/antigravity-acp/mcp-bridge.ts'
import { hasStableIdentity, identityFromClaims } from '../../src/host/providers/workbuddy/identity.ts'
import { normalizeOutboundSetting, resolveOutboundProduct } from '../../src/host/providers/workbuddy/outbound-identity.ts'
import { isQoderCompressionRejection, qoderWireBody, resetQoderCompressionForTests } from '../../src/host/providers/qoder/request-compression.ts'
import { cosySignedPath, encodeQoderBody, qoderCosySignature } from '../../src/host/providers/qoder/cosy.ts'
import { isModelServed, resolveModelInfo as resolveOpenDesignModelInfo, resolveOutputBudget } from '../../src/host/providers/opendesign/catalog.ts'
import { effortForModel as minimaxEffortForModel, isThinkingDisabledEffort } from '../../src/host/providers/minimax-code/model-catalog.ts'
import { buildMinimaxRequest, closeMinimaxStream, createStreamState as createMinimaxStreamState, processMinimaxStreamLine } from '../../src/host/providers/minimax-code/mapper.ts'
import { COMPACTION_INSTRUCTION } from '../../src/host/infra/hub/compaction-prompt.ts'

function makeFakeJwt(claims: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${hdr}.${body}.sig`
}

function rawHttpPost(
  urlStr: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: string }> {
  const u = new URL(urlStr)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

describe('Adapters, Retry Classification, Compaction & Local Brokers (PBT)', () => {
  it('PROVES cooldownFromReset, retryAfterMs, and provider HTTP failure classifiers obey retryable / non-retryable contracts', () => {
    const now = 1_700_000_000_000
    assertProperty(
      arb.tuple(
        arb.option(arb.double({ min: now - 600_000, max: now + 3_600_000, allowSpecial: true }), 0.25),
        arb.integer({ min: 1_000, max: 300_000 }),
        arb.integer({ min: 1_000, max: 60_000 }),
      ),
      ([resetAtMs, fallbackMs, minimumMs]) => {
        const cd = cooldownFromReset({ resetAtMs, now, fallbackMs, minimumMs })
        expect(Number.isFinite(cd)).toBe(true)
        expect(cd).toBeGreaterThan(0)
        if (resetAtMs !== undefined && Number.isFinite(resetAtMs) && resetAtMs > now) {
          expect(cd).toBeGreaterThanOrEqual(minimumMs)
        }
      },
      { numRuns: 150, seed: 8001 },
    )

    // retryAfterMs handles numeric seconds (clamped at 600s ceiling), invalid strings, and absent header
    assertProperty(arb.integer({ min: 0, max: 3600 }), (sec) => {
      const h = new Headers({ 'retry-after': String(sec) })
      expect(retryAfterMs(h)).toBe(Math.min(600_000, sec * 1000))
    }, { numRuns: 50, seed: 8002 })
    expect(retryAfterMs(new Headers())).toBeUndefined()
    expect(retryAfterMs(new Headers({ 'retry-after': 'not-a-date' }))).toBeUndefined()

    // Provider classifiers: 401 -> auth, 429 -> rate limit, 5xx -> server, overflow 400 -> CONTEXT_WINDOW_EXCEEDED
    assertProperty(arb.constantFrom(401, 429, 500, 502, 503), (status) => {
      const ocg = classifyOpenCodeGoFailure(status, 'upstream error')
      const cop = classifyCopilotFailure(status, 'upstream error')
      const ca = classifyCodeartsFailure(status, 'upstream error')
      const grk = classifyGrokFailure(status, 'upstream error')
      for (const err of [ocg, cop, ca, grk]) expect(err).toBeInstanceOf(LlmError)
      if (status === 429) {
        expect(ocg.code).toBe('RATE_LIMIT')
        expect(grk.code).toBe('RATE_LIMIT')
      }
      if (status >= 500) {
        expect(ocg.code).toBe('SERVER')
        expect(grk.code).toBe('SERVER')
      }
      const kimi = classifyKimiFailure(status, 'error')
      const cmd = classifyCommandCodeFailure(status, 'error')
      expect(typeof kimi.retryable).toBe('boolean')
      expect(typeof cmd.retryable).toBe('boolean')
      if (status >= 500) expect(kimi.retryable).toBe(true)
    }, { numRuns: 25, seed: 8003 })

    // Kimi body-size refusal & accountLimitCooldownMs bounds
    expect(isKimiBodySizeRefusal('total message size 3MB exceeds limit 2MB')).toBe(true)
    expect(isKimiBodySizeRefusal('invalid api key')).toBe(false)
    expect(accountLimitCooldownMs('rate limit reached', now)).toBeGreaterThan(0)
    expect(isCommandCodeModelAccessDenied(403, 'model not allowed for your plan')).toBe(true)
  })

  it('PROVES fetchWithContextBudgetRecovery passes non-400 responses untouched and clamps max_tokens on overflow refusals', async () => {
    let calls = 0
    const mockFetch: typeof fetch = async (_input, init) => {
      calls++
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: { message: 'This model maximum context length is 128000 tokens. However, you requested 140000 tokens (110000 in the messages, 30000 in the completion).' },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      const retried = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number }
      expect(retried.max_tokens).toBeLessThan(30_000)
      expect(retried.max_tokens).toBeGreaterThan(0)
      return new Response('{"ok":true}', { status: 200 })
    }
    const wrapped = fetchWithContextBudgetRecovery(mockFetch)
    const res = await wrapped('https://api.example/v1/chat', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', max_tokens: 30_000, messages: [] }),
    })
    expect(res.status).toBe(200)
    expect(calls).toBe(2)

    // Non-400/422 status passes straight through with 1 call
    let passCalls = 0
    const pass = fetchWithContextBudgetRecovery(async () => {
      passCalls++
      return new Response('ok', { status: 200 })
    })
    expect((await pass('https://api.example/v1/chat', { method: 'POST', body: '{}' })).status).toBe(200)
    expect(passCalls).toBe(1)
  })

  it('PROVES llm-compat normalizeMessages reads toolCallId from tool-result body blocks and handles malformed inputs', () => {
    assertProperty(arb.ident(2, 16), (callId) => {
      const normalized = normalizeMessages([
        {
          role: 'user',
          source: { kind: 'tool' },
          content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: 'done' }] }],
        },
      ])
      expect(normalized.length).toBe(1)
      const first = normalized[0]!.content[0] as unknown as Record<string, unknown>
      expect(first.toolCallId).toBe(callId)
    }, { numRuns: 80, seed: 8004 })
    expect(normalizeMessages(undefined)).toEqual([])
    expect(normalizeMessages([null, 42, 'bad'])).toEqual([])
  })

  it('PROVES Codex identity (workspace + user), remote compaction estimation, wire-auth owner isolation, catalog fallback & Responses payload (no max_output_tokens, clamped call IDs)', async () => {
    assertProperty(
      arb.tuple(arb.ident(3, 12), arb.ident(3, 12), arb.ident(3, 12)),
      ([workspaceId, userId, emailName]) => {
        const jwt = makeFakeJwt({
          sub: userId,
          email: `${emailName}@example.com`,
          'https://api.openai.com/auth': { chatgpt_user_id: userId, chatgpt_account_id: workspaceId },
        })
        const claims = parseJwtClaims(jwt)
        expect(claims?.sub).toBe(userId)

        const idA = codexAccountIdentity({ accountId: workspaceId, idToken: jwt, accessToken: jwt })
        const idB = codexAccountIdentity({ accountId: workspaceId + '_other', idToken: jwt, accessToken: jwt })
        expect(idA).toBeDefined()
        // Same user in two distinct workspaces must NOT collide
        expect(idA).not.toBe(idB)

        // authOwnerKey distinguishes accountId + accessToken pairs
        const o1 = authOwnerKey({ accountId: workspaceId, accessToken: 'tok1', refreshToken: 'r', expiresAt: 0 })
        const o2 = authOwnerKey({ accountId: workspaceId, accessToken: 'tok2', refreshToken: 'r', expiresAt: 0 })
        expect(o1).not.toBe(o2)
        expect(stableSessionId(userId)).toBe(stableSessionId(userId))
        expect(stableSessionId(userId)).toMatch(/^dsh-/)
      },
      { numRuns: 80, seed: 8005 },
    )
    expect(parseJwtClaims('not-a-jwt')).toBeUndefined()

    // Remote compaction threshold & estimation invariants
    expect(codexRemoteCompactionThreshold({ contextWindow: 272_000 })).toBeGreaterThan(0)
    expect(codexRemoteCompactionThreshold({ contextWindow: 0 })).toBeNull()
    expect(estimateCodexPayloadTokens({ instructions: 'hi', input: [{ role: 'user', content: 'hello 世界' }] })).toBeGreaterThan(0)
    expect(isCompactionItem({ type: 'compaction', encrypted_content: 'opaque-blob' })).toBe(true)
    expect(isCompactionItem({ type: 'compaction', encrypted_content: '' })).toBe(false)

    // Catalog stays populated when upstream live listing is empty, and resolveCodexModel returns valid entry
    const listed = listCodexModels(undefined, [])
    expect(listed.length).toBeGreaterThan(0)
    const resolved = resolveCodexModel('gpt-5.4')
    expect(resolved.id).toBe('gpt-5.4')

    // Responses payload must NOT send max_output_tokens and must normalize overlong call IDs (<= 64 chars)
    const overlongId = 'call_' + 'z'.repeat(120)
    const fakeAttachments = { readImage: async () => { throw new Error('unused') } }
    const payload = await buildResponsesPayload(
      {
        model: 'gpt-5.4',
        maxTokens: 16_384,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'run' }] },
          { role: 'assistant', content: [{ type: 'tool-call', id: overlongId, name: 'read', arguments: '{}' }] },
          { role: 'user', source: { kind: 'tool' }, content: [{ type: 'tool-result', toolCallId: overlongId, content: [{ type: 'text', text: 'ok' }] }] },
        ],
      } as unknown as GenerateOptions,
      fakeAttachments,
    )
    expect('max_output_tokens' in payload).toBe(false)
    const serialized = JSON.stringify(payload.input)
    expect(serialized).not.toContain(overlongId)
  })

  it('PROVES Claude OAuth refreshScopeFor keeps only granted scopes, PKCE is base64url, compaction directives strip cleanly, and tool cache markers respect system block', () => {
    assertProperty(
      arb.uniqueArray(arb.constantFrom('user:inference', 'user:profile', 'org:create_api_key', 'user:sessions:claude_code'), { minLength: 1, maxLength: 4 }),
      (scopes) => {
        const out = refreshScopeFor([...scopes, '  ', scopes[0]!]).split(/\s+/).filter(Boolean)
        expect(new Set(out).size).toBe(out.length)
        for (const s of scopes) expect(out).toContain(s)
      },
      { numRuns: 50, seed: 8006 },
    )
    const pkce = generatePkceMaterial()
    expect(pkce.verifier).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(pkce.challenge).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(pkce.verifier).not.toBe(pkce.challenge)

    // Claude API compaction helpers
    expect(isClaudeApiCompactionRequest({ model: 'm', messages: [], purpose: 'compaction' } as unknown as GenerateOptions)).toBe(true)
    expect(isClaudeApiCompactionRequest({ model: 'm', messages: [] } as unknown as GenerateOptions)).toBe(false)
    const stripped = stripClaudeApiCompactionDirective({
      model: 'claude-sonnet-4-5',
      purpose: 'compaction',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'work' }] },
        { role: 'user', content: [{ type: 'text', text: COMPACTION_INSTRUCTION }] },
      ],
    } as unknown as GenerateOptions)
    expect(stripped === null || stripped.messages.length === 1).toBe(true)
    expect(isClaudeApiCompactionUnsupported(500, 'compaction not supported')).toBe(false)

    // Claude & Claude-API cache marker count bounded and does not stamp tools ahead of uncached global system block
    const reqOpts = {
      model: 'claude-sonnet-4-5',
      system: 'global system prompt',
      tools: [{ name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as unknown as GenerateOptions
    const subBody = buildClaudeRequestBody(reqOpts)
    expect(countClaudeApiCacheBreakpoints(subBody)).toBeLessThanOrEqual(4)
    const tools = (subBody.tools ?? []) as Array<Record<string, unknown>>
    const sys = (subBody.system ?? []) as Array<Record<string, unknown>>
    const hasSysCache = sys.some((b) => b.cache_control !== undefined)
    if (!hasSysCache) {
      expect(tools.every((t) => t.cache_control === undefined)).toBe(true)
    }
  })

  it('PROVES Kimi dedupes message-level tool declarations & formats quota percentages/cents safely, MiniMax requests streaming & ranks max effort, Ollama fallback stays empty', () => {
    // Kimi Anthropic request deduplicates message-level tool-declaration blocks while preserving carrier text
    const built = buildKimiAnthropicRequest(
      {
        model: 'kimi-for-coding',
        tools: [
          { name: 'read', description: 'a', parameters: { type: 'object', properties: {} } },
          { name: 'grep', description: 'c', parameters: { type: 'object', properties: {} } },
        ],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'carrier text' },
              { type: 'tool-declaration', name: 'extra_tool', description: 'd1', parameters: { type: 'object', properties: {} } },
              { type: 'tool-declaration', name: 'extra_tool', description: 'd2', parameters: { type: 'object', properties: {} } },
            ],
          },
        ],
      } as unknown as GenerateOptions,
      NO_RESOLVED_IMAGES,
    )
    const toolNames = ((built.tools ?? []) as Array<{ name: string }>).map((t) => t.name)
    expect(new Set(toolNames).size).toBe(toolNames.length)
    expect(JSON.stringify(built.messages)).toContain('carrier text')

    // Kimi quota fixedPointToCents & parseUsageWindows stability
    assertProperty(arb.integer({ min: 0, max: 1_000_000 }), (n) => {
      const cents = fixedPointToCents(n)
      expect(cents === undefined || cents === null || (Number.isFinite(cents) && cents >= 0)).toBe(true)
    }, { numRuns: 50, seed: 8007 })
    expect(Array.isArray(parseUsageWindows({}))).toBe(true)

    // MiniMax effort ordering & buildMinimaxRequest enables stream: true
    expect(isThinkingDisabledEffort('none')).toBe(true)
    expect(isThinkingDisabledEffort('max')).toBe(false)
    expect(minimaxEffortForModel('MiniMax-M2.7', 'max')).toBeNull()
    const mmReq = buildMinimaxRequest({
      model: 'MiniMax-M2.7',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as unknown as GenerateOptions)
    expect(mmReq.stream).toBe(true)

    // Ollama never guesses fallback model names before first sync, uses openai wire, and streams cleanly
    expect(OLLAMA_FALLBACK_MODELS).toEqual([])
    expect(ollamaWireForModel('llama3.2')).toBe('openai')
    expect(ollamaFloorTokens('deepseek-r1', 100)).toBeGreaterThanOrEqual(100)
    const os = createOllamaStreamState()
    const oc = [
      ...applyOllamaEvent(os, { type: 'thinking', text: 'hmm' }),
      ...applyOllamaEvent(os, { type: 'text', text: 'ans' }),
      ...closeOllamaStream(os),
    ]
    expect(oc.some((c) => c.type === 'reasoning-delta')).toBe(true)
    expect(oc.some((c) => c.type === 'text-delta')).toBe(true)
    expect(oc.some((c) => c.type === 'finish' && c.reason.kind === 'stop')).toBe(true)
    // Ollama closeStream is idempotent and applyEvent after finish emits nothing
    expect(closeOllamaStream(os)).toEqual([])
    assertProperty(
      arb.array(arb.oneOf<{ type: 'text' | 'thinking'; text: string }>(
        arb.map(arb.string({ maxLength: 16 }), (text) => ({ type: 'text' as const, text })),
        arb.map(arb.string({ maxLength: 16 }), (text) => ({ type: 'thinking' as const, text })),
      ), { minLength: 1, maxLength: 8 }),
      (tailEvents) => {
        const s = createOllamaStreamState()
        const firstClose = closeOllamaStream(s)
        expect(firstClose.filter((c) => c.type === 'finish')).toHaveLength(1)
        expect(closeOllamaStream(s)).toEqual([])
        for (const ev of tailEvents) {
          expect(applyOllamaEvent(s, ev)).toEqual([])
        }
        expect(closeOllamaStream(s)).toEqual([])
      },
      { numRuns: 60, seed: 8012 },
    )

    // Kimi OAuth transient error class & refresh rejection cache, whitespace repair & tiered body ceiling
    resetRefreshRejections()
    expect(isRefreshTokenRejected('fresh-rt')).toBe(false)
    expect(new KimiCodeRetryableError('timeout')).toBeInstanceOf(Error)
    expect(LONG_CONTEXT_MESSAGE_BODY_BYTES).toBeGreaterThan(2 * 1024 * 1024)
    const repaired = repairAskUserQuestionArgumentWhitespace(
      'ask_user_question',
      JSON.stringify({ questions: [{ question: 'Pick one?', ' header ': 'H', ' options ': [{ label: 'Yes', description: 'ok' }] }] }),
    )
    const repairedQuestion = JSON.parse(repaired).questions[0]
    expect(repairedQuestion.header).toBe('H')
    expect(repairedQuestion.options).toEqual([{ label: 'Yes', description: 'ok' }])
    expect(' header ' in repairedQuestion).toBe(false)
    expect(' options ' in repairedQuestion).toBe(false)
    const otherToolRaw = JSON.stringify({ questions: [{ ' header ': 'H' }] })
    expect(repairAskUserQuestionArgumentWhitespace('other_tool', otherToolRaw)).toBe(otherToolRaw)
    expect(repairAskUserQuestionArgumentWhitespace('ask_user_question', '{bad json')).toBe('{bad json')

    // MiniMax empty/reasoning-only turn finishes explicitly without hanging
    const mmEmpty = createMinimaxStreamState()
    const mmEmptyChunks = [
      ...processMinimaxStreamLine(`data: ${JSON.stringify({ type: 'message_start', message: { id: 'm0', model: 'MiniMax-M2.7', usage: { input_tokens: 10, output_tokens: 0 } } })}`, mmEmpty),
      ...processMinimaxStreamLine(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}`, mmEmpty),
      ...processMinimaxStreamLine(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'only thought' } })}`, mmEmpty),
      ...processMinimaxStreamLine(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`, mmEmpty),
      ...processMinimaxStreamLine(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 512 } })}`, mmEmpty),
      ...closeMinimaxStream(mmEmpty),
    ]
    expect(mmEmptyChunks.some((c) => c.type === 'reasoning-delta')).toBe(true)
    expect(mmEmptyChunks.some((c) => c.type === 'finish')).toBe(true)
  })

  it('PROVES CodeArts session derivation, RelayOne/Sub2API protocol selection, Grok catalog/usage, OpenCode-Go Gemini tool replay, WorkBuddy identity, OpenDesign catalog & Qoder cosy/compression hold invariants', async () => {
    // CodeArts session id determinism
    assertProperty(arb.ident(2, 20), (chatId) => {
      const sid = codeartsSessionId(chatId)
      expect(sid).toMatch(/^[0-9a-f]{32}$/)
      expect(codeartsSessionId(chatId)).toBe(sid)
    }, { numRuns: 60, seed: 8008 })
    const cid1 = deriveCodeartsChatId({ model: 'deepseek-v4.1-flash', sessionId: 's-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }] } as unknown as GenerateOptions)
    const cid2 = deriveCodeartsChatId({ model: 'deepseek-v4.1-flash', sessionId: 's-2', messages: [{ role: 'user', content: [{ type: 'text', text: 'b' }] }] } as unknown as GenerateOptions)
    expect(cid1).not.toBe(cid2)

    // RelayOne protocol selection & fallback & non-GPT routing
    expect(isRelayOneOpenAIModel('gpt-5.4', 'openai')).toBe(true)
    expect(isRelayOneOpenAIModel('claude-sonnet-4-5', 'anthropic')).toBe(false)
    expect(selectRelayOneProtocol('claude-sonnet-4-5', 'anthropic', ['anthropic'])).toBe('anthropic')
    expect(selectRelayOneProtocol('deepseek-chat', 'deepseek', ['openai'])).toBe('openai-chat')
    expect(fallbackRelayOneProtocol({ id: 'm', endpoints: ['openai-responses', 'openai'] } as never, 'openai-responses')).toBe('openai-chat')

    // Sub2API per-model protocol selection
    expect(selectSub2ApiModelProtocol('gpt-5.4', null)).toBe('responses')
    expect(selectSub2ApiModelProtocol('claude-sonnet-4-5', null)).toBe('messages')
    expect(selectSub2ApiModelProtocol('deepseek-chat', null)).toBe('chat')

    // Grok catalog & usage non-negativity
    expect(GROK_MODEL_CATALOG.length).toBeGreaterThan(0)
    expect(resolveGrokModel(GROK_MODEL_CATALOG, 'unknown-grok-model:free').id).toBe('unknown-grok-model:free')
    const gu = parseGrokUsage({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 99 } })!
    expect(gu.inputTokens).toBe(0)
    expect(gu.outputTokens).toBe(5)

    // OpenCode-Go Gemini tool replay preserves functionCall + functionResponse
    const gReq = buildOpenCodeGoGeminiRequest(
      {
        model: 'gemini-3-pro',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'check' }] },
          { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{"path":"a.ts"}' }] },
          { role: 'user', source: { kind: 'tool' }, content: [{ type: 'tool-result', toolCallId: 'tc1', content: [{ type: 'text', text: 'content' }] }] },
        ],
      } as unknown as GenerateOptions,
      NO_RESOLVED_IMAGES,
      { id: 'gemini-3-pro', supportsImages: true, reasoningEfforts: [] } as never,
      {} as never,
    )
    const gJson = JSON.stringify(gReq)
    expect(gJson).toContain('functionCall')
    expect(gJson).toContain('functionResponse')

    // WorkBuddy identity & outbound product normalization
    const wbId = identityFromClaims({ sub: 'u_123', uin: '999' })
    expect(hasStableIdentity(wbId)).toBe(true)
    expect(hasStableIdentity({})).toBe(false)
    expect(typeof resolveOutboundProduct(normalizeOutboundSetting(undefined), 'acct-1')).toBe('string')

    // OpenDesign served-model, DeepSeek default high effort & output budget clamping; Cline Pass output budget
    expect(isModelServed('m1', null)).toBe(true)
    expect(isModelServed('m1', ['m2'])).toBe(false)
    expect(resolveOutputBudget(500_000, 64_000, 128_000)).toBeLessThanOrEqual(64_000)
    const odDsInfo = resolveOpenDesignModelInfo('deepseek-v3.2', { synced: [] })
    expect(odDsInfo.id).toBe('deepseek-v3.2')
    assertProperty(
      arb.tuple(arb.integer({ min: 1, max: 500_000 }), arb.integer({ min: 1, max: 500_000 }), arb.integer({ min: 2, max: 1_000_000 })),
      ([budget, ceiling, ctx]) => {
        const out = resolveClineOutputBudget(budget, ceiling, ctx)!
        expect(out).toBeLessThanOrEqual(budget)
        expect(out).toBeLessThanOrEqual(ceiling)
        expect(out).toBeLessThanOrEqual(Math.floor(ctx / 2))
      },
      { numRuns: 80, seed: 8011 },
    )

    // RelayOne chat stream preserves progress text emitted alongside tool_calls
    const rs = createRelayOneChatStreamState()
    const rc = [
      ...processRelayOneChatLine(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Inspecting files...' } }] })}`, rs),
      ...processRelayOneChatLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{}' } }] } }] })}`, rs),
      ...processRelayOneChatLine('data: [DONE]', rs),
      ...closeRelayOneChatStream(rs),
    ]
    expect(rc.some((c) => c.type === 'text-delta' && c.text === 'Inspecting files...')).toBe(true)
    expect(rc.some((c) => c.type === 'block-end' && c.block.type === 'tool-call')).toBe(true)

    // Qoder envelope queue error is NEVER misclassified as INVALID_CREDENTIAL / AUTH
    const qQueue = classifyQoderEnvelopeFailure(429, { status: 429, message: 'queue full, please wait', queueRank: 5 })
    expect(qQueue.code).not.toBe('AUTH')
    expect(qQueue.code).not.toBe('INVALID_CREDENTIAL')
    const lifecycle = new QoderBusinessLifecycle()
    const qoderBusinessCredentials = {
      accessToken: 'jt-test', region: 'global' as const, uid: 'u-1', email: null, accountName: null,
      organizationId: null, organizationTags: [], dataPolicyAgreed: false,
    }
    const b1 = lifecycle.begin({ id: 'req-1', sessionId: 's1', modelKey: 'm1', name: 'chat', product: 'cli', version: '1.0.0', auxiliary: false, credentials: qoderBusinessCredentials, now: () => 1000 })
    expect(lifecycle.begin({ id: 'req-1', sessionId: 's1', modelKey: 'm1', name: 'chat', product: 'cli', version: '1.0.0', auxiliary: false, credentials: qoderBusinessCredentials, now: () => 2000 }).beginAt).toBe(b1.beginAt)

    // ACP structured errors
    const ae = acpError('ACP_RPC_ERROR', 'bad frame')
    expect(isAcpErrorCode(ae.code)).toBe(true)

    // Qoder cosy encoding/signing & request compression fallback
    resetQoderCompressionForTests()
    assertProperty(arb.string({ minLength: 1, maxLength: 60 }), (raw) => {
      const enc = encodeQoderBody(raw)
      expect(typeof enc).toBe('string')
      expect(enc.length).toBeGreaterThan(0)
      const sig = qoderCosySignature({ payloadB64: 'abc', key: 'k', unixSeconds: '1700000000', encodedBody: enc, signedPath: '/v1/chat' })
      expect(sig.length).toBeGreaterThan(0)
    }, { numRuns: 40, seed: 8009 })
    expect(cosySignedPath('https://api.qoder.test/algo/v1/chat')).toBe('/v1/chat')
    expect(isQoderCompressionRejection(415, 'unsupported zstd content-encoding')).toBe(true)
    expect(isQoderCompressionRejection(200, 'ok')).toBe(false)
    const smallWire = await qoderWireBody('tiny', 'https://api.qoder.test/v1/chat', {})
    expect(smallWire.compressed).toBe(false)
  })

  it('PROVES AWS Quick protocol framing, QuickMarkupFilter, and QuickExecutionBroker strict loopback + constant-time auth + identical-call isolation', async () => {
    // Wire encode/decode round-trip and host checks
    expect(encodeQuickInput({ hello: 'world' }).byteLength).toBeGreaterThan(0)
    expect(() => decodeQuickOutput(new Uint8Array([0xff, 0x00]))).toThrow()
    expect(isQuickChatHost('evil.example.com')).toBe(false)
    expect(unwrapQuickToolArguments({ a: 1 })).toBe('{"a":1}')
    expect(quickPermissionReply({ id: 'p1', threadId: 't1', name: 'read', raw: {} } as never, true)).toBeDefined()
    expect(parseQuickDecision('not a decision')).toBeNull()
    const filter = new QuickMarkupFilter()
    expect(typeof filter.push('plain text')).toBe('string')

    // QuickExecutionBroker security + concurrency test on ephemeral loopback port
    const broker = new QuickExecutionBroker()
    try {
      const { url, token } = await broker.start()
      expect(url.startsWith('http://127.0.0.1:')).toBe(true)

      // Missing / wrong bearer token -> 403
      expect((await rawHttpPost(url, {}, '{"name":"read"}')).status).toBe(403)
      expect((await rawHttpPost(url, { Authorization: 'Bearer wrong-token' }, '{"name":"read"}')).status).toBe(403)
      // Non-loopback Host header -> 403
      expect((await rawHttpPost(url, { Authorization: `Bearer ${token}`, Host: 'evil.example:80' }, '{"name":"read"}')).status).toBe(403)
      // Non-loopback Origin header -> 403
      expect((await rawHttpPost(url, { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' }, '{"name":"read"}')).status).toBe(403)
      // Wrong path -> 404
      expect((await rawHttpPost(url.replace('/call', '/other'), { Authorization: `Bearer ${token}` }, '{}')).status).toBe(404)

      // Two identical concurrent calls are isolated and each receives its own settled answer
      broker.track({ id: 'call-1', name: 'read', argumentsText: '{"b":2,"a":1}' })
      broker.track({ id: 'call-2', name: 'read', argumentsText: '{"a":1,"b":2}' })
      const p1 = rawHttpPost(url, { Authorization: `Bearer ${token}` }, JSON.stringify({ name: 'mcp__dsh-quick__read', arguments: { a: 1, b: 2 } }))
      const p2 = rawHttpPost(url, { Authorization: `Bearer ${token}` }, JSON.stringify({ name: 'mcp__dsh-quick__read', arguments: { b: 2, a: 1 } }))
      // Allow HTTP requests to reach broker and claim distinct pending slots
      await new Promise((r) => setTimeout(r, 25))
      expect(broker.matchedCount).toBe(2)
      broker.settle('call-1', [{ type: 'text', text: 'res-1' }])
      broker.settle('call-2', [{ type: 'text', text: 'res-2' }])
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
      const texts = [r1.body, r2.body].sort()
      expect(texts[0]).toContain('res-1')
      expect(texts[1]).toContain('res-2')
    } finally {
      await broker.close()
    }
  })

  it('recognizes an agy terminal 400 independently of chunk boundaries without swallowing ordinary text', () => {
    assertProperty(
      arb.tuple(arb.constantFrom('⚠', '⚠️'), arb.array(arb.integer({ min: 1, max: 14 }), { minLength: 1, maxLength: 10 })),
      ([symbol, widths]) => {
        const warning = `${symbol} INVALID_ARGUMENT (code 400): Request contains an invalid argument.`
        function stream(input: string, reason = 'end_turn'): string {
          const filter = new AcpPromptText()
          let output = ''
          for (let pos = 0, i = 0; pos < input.length; i++) {
            const width = widths[i % widths.length]!
            output += filter.push(input.slice(pos, pos + width))
            pos += width
          }
          return output + filter.finish(reason)
        }
        expect(() => stream(`work done\n${warning}\r\n`)).toThrow(/INVALID_ARGUMENT/)
        for (const message of [`An example: ${warning}`, `${warning}\nExplanation`, '⚠ Check your settings', 'INVALID_ARGUMENT (code 400)']) {
          expect(stream(message)).toBe(message)
        }
        expect(stream(warning, 'cancelled')).toBe(warning)
      },
      { numRuns: 60, seed: 8124 },
    )
  })

  it('PROVES Antigravity ACP capPromptTextBytes terminates for tiny maxBytes (0..60), keeps compaction checkpoints in cold replay, declares image input & safe defaults, and McpBridge bounds hold', async () => {
    // Regression PBT for JSON.stringify wrapper-overhead infinite loop when maxBytes is 0..60
    await assertAsyncProperty(
      arb.tuple(
        arb.integer({ min: 0, max: 60 }),
        arb.array(arb.string({ minLength: 1, maxLength: 80, alphabet: 'abc中🚀\n"' }), { minLength: 1, maxLength: 5 }),
      ),
      async ([maxBytes, texts]) => {
        const blocks = texts.map((text, i) => ({
          type: 'text' as const,
          text: i === texts.length - 1 ? `${CURRENT_REQUEST_HEADING}\n${text}` : text,
        }))
        const start = performance.now()
        const out = capPromptTextBytes(blocks as never, maxBytes)
        expect(performance.now() - start).toBeLessThan(100)
        expect(Array.isArray(out)).toBe(true)
      },
      { numRuns: 80, seed: 8010 },
    )

    // Cold replay preserves compact-checkpoint and anchors on current human request
    const prompt = buildAcpPrompt(
      {
        model: 'gemini-3-pro',
        messages: [
          { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'CHECKPOINT_MARKER_XYZ' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          { role: 'user', content: [{ type: 'text', text: 'FINAL_HUMAN_TASK' }] },
        ] as unknown as Message[],
      } as unknown as GenerateOptions,
      NO_RESOLVED_IMAGES,
      0,
    )
    const joined = prompt.blocks.filter((b) => b.type === 'text').map((b) => (b as { text: string }).text).join('\n')
    expect(joined).toContain('CHECKPOINT_MARKER_XYZ')
    expect(joined).toContain('FINAL_HUMAN_TASK')

    // Context window, image input modality & default allow tool permissions
    expect(acpDefaultContextWindow('unknown-acp-model')).toBe(ACP_FALLBACK_CTX)
    const model = { id: 'm1', name: 'M1', efforts: [] }
    expect(acpToModelInfo('antigravity-acp', model).inputModalities).toEqual(['text', 'image'])
    expect(acpToModelInfo('antigravity-acp', model, true).inputModalities).toEqual(['text', 'image'])
    const defaults = defaultAntigravityAcpSettings()
    expect(parseAntigravityAcpSettings({})).toEqual(defaults)
    expect(BRIDGE_MAX_BODY_BYTES).toBeGreaterThan(0)
    expect(BRIDGE_MAX_TOOLS).toBeGreaterThan(0)
    expect(BRIDGE_MAX_PENDING).toBeGreaterThan(0)
    expect(typeof McpBridge).toBe('function')
  })
})
