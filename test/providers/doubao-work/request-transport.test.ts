/** Offline request-builder, header and HTTP-transport contracts for Doubao Work. */
import { describe, expect, it, vi } from 'vitest'
import {
  assertDoubaoWorkControlSuccess,
  classifyDoubaoWorkFailure,
  DoubaoWorkClient,
  doubaoWorkErrorCode,
  doubaoWorkRequestHeaders,
  doubaoWorkRequestUrl,
  doubaoWorkRetryAfterMs,
} from '../../../src/host/providers/doubao-work/client.ts'
import { doubaoWorkModelFromLive, resolveDoubaoWorkModel } from '../../../src/host/providers/doubao-work/model-catalog.ts'
import {
  buildDoubaoWorkRequest,
  DOUBAO_WORK_PROMPT_PREAMBLE,
  DOUBAO_WORK_TOOL_INSTRUCTION,
} from '../../../src/host/providers/doubao-work/mapper.ts'
import {
  BOT_ID, CHAT_AGW_JS_CONV, CHAT_REFERER, CONTROL_AGW_JS_CONV, CONTROL_REFERER,
  DEFAULT_CHAT_USER_AGENT, DEEP_THINK_MODE,
} from '../../../src/host/providers/doubao-work/types.ts'
import type { DoubaoWorkCredentials } from '../../../src/host/providers/doubao-work/token-store.ts'
import {
  createControlledModelFetch,
  type ModelRequestControlOptions,
} from '../../../src/host/common/model-request-control.ts'

const SESSION = 'synthetic-session-value-transport'
const CSRF = 'synthetic-csrf-value-transport'
const FINGERPRINT = 'synthetic-fingerprint-value-transport'
const CREDS: DoubaoWorkCredentials = {
  id: 'account-a', alias: 'Synthetic A',
  cookie: `sessionid=${SESSION}; passport_csrf_token=${CSRF}; s_v_web_id=${FINGERPRINT}; theme=light`,
  deviceId: 'device-a', webId: 'web-a', uid: null, nickname: null,
  createdAt: 1, updatedAt: 2,
}

type BuilderOptions = Parameters<typeof buildDoubaoWorkRequest>[0]

function generate(overrides: Record<string, unknown> = {}): BuilderOptions {
  return {
    model: 'deepseek-v4-1-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...overrides,
  } as unknown as BuilderOptions
}

function sseResponse(text = ''): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

describe('Doubao Work request projection', () => {
  it('keeps a plain single user message literal and reserves local output without sending max_tokens', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const plain = buildDoubaoWorkRequest(generate({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }), flash)
    expect(plain.promptText).toBe('hello')
    expect(plain.maxTokens).toBe(32_768)
    const bounded = buildDoubaoWorkRequest(generate({ maxTokens: 100_000 }), flash)
    expect(bounded.maxTokens).toBe(32_768)
    expect(JSON.stringify(bounded.body)).not.toContain('max_tokens')
    expect(buildDoubaoWorkRequest(generate({ maxTokens: 0.9 }), flash).maxTokens).toBe(1)
  })

  it('creates a fresh local conversation on every attempt and leaves server ids empty', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const first = buildDoubaoWorkRequest(generate(), flash, {}, 1_700_000_000_000)
    const second = buildDoubaoWorkRequest(generate(), flash, {}, 1_700_000_000_000)
    expect(first.body.client_meta).toMatchObject({
      conversation_id: '', last_section_id: '', bot_id: BOT_ID, last_message_index: 0, local_permissions: [],
    })
    const firstMeta = first.body.client_meta as Record<string, unknown>
    const secondMeta = second.body.client_meta as Record<string, unknown>
    expect(firstMeta.local_conversation_id).toMatch(/^local_[0-9a-f]{32}$/)
    expect(secondMeta.local_conversation_id).not.toBe(firstMeta.local_conversation_id)
    expect((first.body.messages as Array<Record<string, unknown>>)[0]!.local_message_id)
      .not.toBe((second.body.messages as Array<Record<string, unknown>>)[0]!.local_message_id)
    const option = first.body.option as Record<string, unknown>
    expect(option.create_time_ms).toBe(1_700_000_000_000)
    expect(option.need_create_conversation).toBe(true)
    expect(option.need_deep_think).toBe(DEEP_THINK_MODE)
    expect(option.unique_key).not.toBe((second.body.option as Record<string, unknown>).unique_key)
  })

  it('maps the selected effort to the menu integer and string wire shapes', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const built = buildDoubaoWorkRequest(generate({ reasoningEffort: 'xhigh' }), flash, {
      contextWindowOverrides: { [flash.id]: 1_000_000 },
    })
    const option = built.body.option as Record<string, any>
    expect(built.contextWindow).toBe(1_000_000)
    expect(built.memoryProfileKey).toBe('1m')
    expect(option.model_config.reasoning_effort).toBe(6)
    expect(option.model_config.model_extra_params).toBeUndefined()
    expect(JSON.stringify(built.body)).not.toContain('total_window_size')
    expect(JSON.stringify(built.body)).not.toContain('memory_profile"')
    expect(option.model_config.memory_profile_key).toBe('1m')
    expect(option.conversation_init_ext).toMatchObject({ model_item_key: flash.wireId, mode_id: '3', reasoning_effort: '6' })
    expect(option.aggregate_params.reasoning_effort).toBe('6')
    expect(built.reasoningEffort).toBe('xhigh')

    const at300k = buildDoubaoWorkRequest(generate(), flash, {
      contextWindowOverrides: { [flash.id]: 300_000 }, defaultReasoningEffort: 'medium',
    })
    const option300 = at300k.body.option as Record<string, any>
    expect(option300.model_config.model_extra_params).toBeUndefined()
    expect(option300.model_config.memory_profile_key).toBeUndefined()
    expect(option300.model_config.reasoning_effort).toBe(4)
  })

  it('preserves captured menu extra params and adds only the confirmed explicit 1m profile key', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const captured = doubaoWorkModelFromLive({
      wireId: flash.wireId,
      extra: { memory_profile: 'captured-menu-value', nested: { keep: true } },
    })
    const built = buildDoubaoWorkRequest(generate(), captured, {
      contextWindowOverrides: { [captured.id]: 1_000_000 },
    })
    const option = built.body.option as Record<string, any>
    expect(option.model_config.model_extra_params).toEqual({
      memory_profile: 'captured-menu-value', nested: { keep: true },
    })
    expect(option.model_config.memory_profile_key).toBe('1m')
    expect(JSON.stringify(option.model_config)).not.toContain('1000000')
    expect(JSON.stringify(option.model_config)).not.toContain('total_window_size')
  })

  it('uses the numeric auto wire id for deep-think routing and invents no reasoning level', () => {
    const auto = resolveDoubaoWorkModel('auto')
    const built = buildDoubaoWorkRequest(generate({ reasoningEffort: 'max' }), auto, { defaultReasoningEffort: 'high' })
    const option = built.body.option as Record<string, any>
    expect(option.need_deep_think).toBe(9)
    expect(built.reasoningEffort).toBeUndefined()
    expect(option.model_config.reasoning_effort).toBeUndefined()
    expect(option.conversation_init_ext.reasoning_effort).toBeUndefined()
    expect((built.body.ext as Record<string, unknown>).use_deep_think).toBe('9')
    expect(auto.reasoningEfforts).toEqual([])
  })

  it('flattens system, history, tool results and tool definitions while dropping historical reasoning', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    const built = buildDoubaoWorkRequest(generate({
      system: 'system rules',
      messages: [
        { role: 'developer', content: [{ type: 'text', text: 'developer rules' }] },
        { role: 'user', content: [{ type: 'text', text: 'user question' }] },
        { role: 'assistant', content: [
          { type: 'reasoning', text: 'SYNTHETIC_HISTORY_REASONING_MUST_NOT_BE_SENT' },
          { type: 'text', text: 'visible prior answer' },
          { type: 'tool-call', id: 'call-1', name: 'lookup', arguments: { q: 1 } },
        ] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'tool output' }] }] },
      ],
      tools: [{ name: 'lookup', description: 'Lookup a value', parameters: { type: 'object', properties: { q: { type: 'number' } } } }],
    }), flash)
    expect(built.promptText.startsWith(DOUBAO_WORK_PROMPT_PREAMBLE + '\n' + DOUBAO_WORK_TOOL_INSTRUCTION + '\n')).toBe(true)
    expect(built.promptText).toContain('system rules')
    expect(built.promptText).toContain('developer rules')
    expect(built.promptText).toContain('user question')
    expect(built.promptText).toContain('visible prior answer')
    expect(built.promptText).toContain('name=lookup arguments=')
    expect(built.promptText).toContain('tool output')
    expect(built.promptText).toContain('"tool_choice":"auto"')
    expect(built.promptText).not.toContain('SYNTHETIC_HISTORY_REASONING_MUST_NOT_BE_SENT')
    expect(built.promptText).not.toContain('reasoning_content')
    const messages = built.body.messages as Array<Record<string, unknown>>
    expect(messages).toHaveLength(1)
    expect((messages[0]!.content_block as Array<Record<string, any>>)[0]).toMatchObject({
      block_type: 10_000,
      content: { text_block: { text: built.promptText, icon_url: '', icon_url_dark: '', summary: '' } },
    })
    expect(JSON.stringify(built.body)).not.toContain('reasoning_content')
    expect(JSON.stringify(built.body)).not.toContain('thinking_block')
  })

  it('refuses an empty projection and a single text block beyond the local character safety line', () => {
    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    expect(() => buildDoubaoWorkRequest(generate({ messages: [] }), flash)).toThrow(/缺少可发送/)
    expect(() => buildDoubaoWorkRequest(generate({
      messages: [{ role: 'user', content: [{ type: 'text', text: '   ' }] }],
    }), flash)).toThrow(/缺少可发送/)
    expect(() => buildDoubaoWorkRequest(generate({
      messages: [{ role: 'user', content: [{ type: 'text', text: '字'.repeat(240_001) }] }],
    }), flash))
      .toThrow(/24 万字符/)
  })

  it('applies both the model token budget minus output reservation and rejects image inputs', () => {
    const auto = resolveDoubaoWorkModel('auto')
    const tooLong = '字'.repeat(100_000)
    let budgetError: unknown
    try {
      buildDoubaoWorkRequest(generate({ messages: [{ role: 'user', content: [{ type: 'text', text: tooLong }] }] }), auto)
    } catch (error) { budgetError = error }
    expect(budgetError).toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
    expect((budgetError as Error).message).toContain('95232')

    const flash = resolveDoubaoWorkModel('deepseek-v4-1-flash')
    expect(() => buildDoubaoWorkRequest(generate({
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'synthetic' } }] }],
    }), flash)).toThrow(/图片/)
    expect(() => buildDoubaoWorkRequest(generate({
      messages: [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [
        { type: 'image', source: { type: 'base64', data: 'synthetic' } },
      ] }] }],
    }), flash)).toThrow(/图片/)
  })
})

describe('Doubao Work Cookie HTTP transport', () => {
  it('builds a fixed-origin API URL with stable per-account query fields and filters signing parameters', () => {
    const url = new URL(doubaoWorkRequestUrl(CREDS, '/chat/completion', {
      requestId: 'tab-1', queryOverrides: { runtime_version: 'captured', mstoken: 'drop', A_Bogus: 'drop', aid: '582478' },
    }))
    expect(url.origin).toBe('https://www.doubao.com')
    expect(url.pathname).toBe('/chat/completion')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      aid: '582478', runtime_version: 'captured', device_id: 'device-a', web_id: 'web-a', tea_uuid: 'device-a',
      fp: FINGERPRINT, web_tab_id: 'tab-1', pc_version: '2.30.1',
    })
    expect(url.searchParams.has('mstoken')).toBe(false)
    expect(url.searchParams.has('a_bogus')).toBe(false)
    expect(doubaoWorkRequestUrl(CREDS, '/alice/test', { withoutQuery: true })).toBe('https://www.doubao.com/alice/test')
    expect(() => doubaoWorkRequestUrl(CREDS, 'https://evil.invalid/steal')).toThrow(/路径无效/)
    expect(() => doubaoWorkRequestUrl(CREDS, '//evil.invalid/steal')).toThrow(/路径无效/)
  })

  it('sends the raw Cookie and CSRF only in headers and never negotiates custom compression', () => {
    const chat = doubaoWorkRequestHeaders(CREDS, 'chat')
    const control = doubaoWorkRequestHeaders(CREDS, 'control')
    expect(chat).toMatchObject({
      'Content-Type': 'application/json', Accept: 'text/event-stream',
      Referer: CHAT_REFERER, 'User-Agent': DEFAULT_CHAT_USER_AGENT, 'Agw-Js-Conv': CHAT_AGW_JS_CONV,
      Origin: 'https://www.doubao.com', 'X-Tt-Passport-Csrf-Token': CSRF, Cookie: CREDS.cookie,
    })
    expect(control).toMatchObject({
      Accept: 'application/json, text/plain, */*', Referer: CONTROL_REFERER,
      'Agw-Js-Conv': CONTROL_AGW_JS_CONV, 'X-Tt-Passport-Csrf-Token': CSRF, Cookie: CREDS.cookie,
    })
    expect(control.Origin).toBeUndefined()
    for (const headers of [chat, control]) {
      const names = Object.keys(headers).map(name => name.toLowerCase())
      expect(names).not.toContain('accept-encoding')
      expect(names).not.toContain('content-encoding')
      expect(JSON.stringify(headers)).not.toMatch(/gzip|zstd/i)
    }
    const withoutCsrf = doubaoWorkRequestHeaders({ ...CREDS, cookie: 'sessionid=only-session' }, 'chat')
    expect(withoutCsrf['X-Tt-Passport-Csrf-Token']).toBeUndefined()
    expect(withoutCsrf.Cookie).toBe('sessionid=only-session')
    expect(JSON.stringify(chat)).not.toContain('device-a')
  })

  it('passes URL plus init (never a Request), rejects redirects and preserves chat/control JSON bodies', async () => {
    const calls: Array<{ input: unknown; init: RequestInit }> = []
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init: init ?? {} })
      const url = String(input)
      if (url.includes('/chat/completion')) return sseResponse('')
      if (url.includes('/chat/async/chunk_stream')) return sseResponse('')
      return Response.json({ code: 0, data: { marker: 'synthetic' } })
    }) as unknown as typeof fetch
    const client = new DoubaoWorkClient({ fetchFn, randomUUID: () => 'request-fixed-id' })
    await client.openChat(CREDS, { probe: 'chat' })
    await client.openContinuation(CREDS, { taskId: 'task-1' })
    await client.postControl(CREDS, 'quota', { product_line: 'membership' })
    expect(calls).toHaveLength(3)
    for (const call of calls) {
      expect(typeof call.input).toBe('string')
      expect(call.input).not.toBeInstanceOf(Request)
      expect(call.init.method).toBe('POST')
      expect(call.init.redirect).toBe('error')
      const headers = call.init.headers as Record<string, string>
      expect(headers.Cookie).toBe(CREDS.cookie)
      expect(Object.keys(headers).map(name => name.toLowerCase())).not.toContain('accept-encoding')
      expect(String(call.input)).toContain('web_tab_id=request-fixed-id')
    }
    expect(new URL(String(calls[0]!.input)).pathname).toBe('/chat/completion')
    expect(new URL(String(calls[1]!.input)).pathname).toBe('/chat/async/chunk_stream')
    expect(new URL(String(calls[2]!.input)).pathname).toBe('/alice/commerce/sale/subscription/quota/summary/')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ probe: 'chat' })
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      task_id: 'task-1', seq_start: 0, append_scene: 0, ext: {},
    })
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ product_line: 'membership' })
  })

  it('honours caller cancellation without exposing the Cookie in its error', async () => {
    const secret = 'synthetic-secret-cancellation-cookie'
    const cancellable = { ...CREDS, cookie: `sessionid=${secret}` }
    const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) { reject(new Error('synthetic abort ' + secret)); return }
      signal?.addEventListener('abort', () => reject(new Error('synthetic abort ' + secret)), { once: true })
    })) as unknown as typeof fetch
    const client = new DoubaoWorkClient({ fetchFn })
    const controller = new AbortController()
    const pending = client.postControl(cancellable, 'quota', {}, { signal: controller.signal })
    controller.abort()
    let error: unknown
    try { await pending } catch (caught) { error = caught }
    expect(error).toMatchObject({ code: 'ABORTED' })
    expect((error as Error).message).not.toContain(secret)
  })

  it('rejects a successful HTTP status whose body is not an event stream', async () => {
    const fetchFn = (async () => Response.json({ code: 710010702, message: 'upstream prose' })) as unknown as typeof fetch
    const client = new DoubaoWorkClient({ fetchFn })
    await expect(client.openChat(CREDS, {})).rejects.toMatchObject({ code: 'SERVER', failure: { status: 502 } })
  })
})

describe('Doubao Work failure classification', () => {
  it('separates login expiry, rate limits, parameter refusals and system errors', () => {
    expect(doubaoWorkErrorCode({ data: { biz_error: { code: 710012001 } } })).toBe(710012001)
    expect(classifyDoubaoWorkFailure(401, { code: 710012001 }).failure).toMatchObject({ code: 'AUTH', status: 401 })
    expect(classifyDoubaoWorkFailure(200, { code: 710012001 }).failure).toMatchObject({ code: 'AUTH' })
    expect(classifyDoubaoWorkFailure(429, {}).failure).toMatchObject({ code: 'RATE_LIMIT', status: 429 })
    expect(classifyDoubaoWorkFailure(400, {}).failure).toMatchObject({ code: 'INVALID_REQUEST', status: 400 })
    expect(classifyDoubaoWorkFailure(200, { code: 710010702 }).failure).toMatchObject({ code: 'SERVER', status: 502 })
    expect(classifyDoubaoWorkFailure(503, {}).failure).toMatchObject({ code: 'SERVER', status: 503 })
    expect(classifyDoubaoWorkFailure(200, { code: 710010202 }).failure).toMatchObject({ code: 'PROVIDER_ERROR' })
  })

  it('does not copy echoed upstream prose or a Cookie into an error message', () => {
    const echoed = 'upstream said ' + SESSION + ' and ' + CSRF
    const failure = classifyDoubaoWorkFailure(401, { code: 710012001, message: echoed, detail: echoed })
    expect(failure.message).not.toContain(SESSION)
    expect(failure.message).not.toContain(CSRF)
    expect(failure.message).not.toContain(echoed)
  })

  it('accepts only successful business envelopes unless code 200 is explicitly allowed', () => {
    expect(assertDoubaoWorkControlSuccess({ code: 0, data: {} })).toMatchObject({ code: 0 })
    expect(assertDoubaoWorkControlSuccess({ code: 200, data: {} }, true)).toMatchObject({ code: 200 })
    expect(() => assertDoubaoWorkControlSuccess({ code: 200, data: {} })).toThrow()
    expect(() => assertDoubaoWorkControlSuccess({ code: 0, success: false, data: { biz_error: { code: 9 } } })).toThrow()
    expect(() => assertDoubaoWorkControlSuccess({ code: 0, error: { message: 'refused' } })).toThrow()
    expect(() => assertDoubaoWorkControlSuccess({ code: 0, data: { success: false } })).toThrow()
  })

  it('parses numeric and HTTP-date Retry-After values and ignores garbage', () => {
    expect(doubaoWorkRetryAfterMs(new Headers({ 'retry-after': '120' }))).toBe(120_000)
    expect(doubaoWorkRetryAfterMs(new Headers({ 'retry-after': 'garbage' }))).toBeUndefined()
    const future = new Date(Date.now() + 30_000).toUTCString()
    const parsed = doubaoWorkRetryAfterMs(new Headers({ 'retry-after': future }))
    expect(parsed).toBeGreaterThanOrEqual(0)
    expect(parsed).toBeLessThanOrEqual(60_000)
    const failure = classifyDoubaoWorkFailure(429, {}, 12_345)
    expect(failure.failure).toMatchObject({ code: 'RATE_LIMIT', providerRetryAfterMs: 12_345 })
    const nested = classifyDoubaoWorkFailure(429, {
      error: { failure: { providerRetryAfterMs: 9_876 } },
    }, 120_000)
    expect(nested.failure).toMatchObject({ code: 'RATE_LIMIT', providerRetryAfterMs: 9_876 })
  })

  it('reads error.failure.providerRetryAfterMs from the actual control response', async () => {
    const fetchFn = (async () => Response.json({
      error: { failure: { providerRetryAfterMs: 8_765 } },
    }, { status: 429 })) as unknown as typeof fetch
    const client = new DoubaoWorkClient({ fetchFn })
    await expect(client.postControl(CREDS, 'quota')).rejects.toMatchObject({
      code: 'RATE_LIMIT', failure: { providerRetryAfterMs: 8_765 },
    })
  })
})

describe('shared model request control boundary', () => {
  it('ignores the removed Doubao-specific request and credential hooks', async () => {
    const base = vi.fn(async () => new Response('ok'))
    const classifier = vi.fn(() => true)
    const identifier = vi.fn(() => 'synthetic-line-specific-credential')
    const withRequestHook: ModelRequestControlOptions = {
      provider: 'doubao-work', limits: { default: 1 },
      // @ts-expect-error shared control must not accept a line-specific request classifier
      isRequest: classifier,
    }
    const withCredentialHook: ModelRequestControlOptions = {
      provider: 'doubao-work', limits: { default: 1 },
      // @ts-expect-error shared control must not accept a line-specific credential bucket
      credentialIdentity: identifier,
    }
    const wrapped = createControlledModelFetch(base, { ...withRequestHook, ...withCredentialHook })
    const first = await wrapped('https://example.test/custom/generation', {
      method: 'POST', headers: { cookie: 'sessionid=synthetic-shared-a' },
    })
    const second = wrapped('https://example.test/custom/generation', {
      method: 'POST', headers: { cookie: 'sessionid=synthetic-shared-b' },
    })
    await first.text()
    await (await second).text()
    expect(classifier).not.toHaveBeenCalled()
    expect(identifier).not.toHaveBeenCalled()
  })

  it('keeps the original generic credential bucket for cookie-only model requests', async () => {
    const base = vi.fn(async () => new Response('ok'))
    const wrapped = createControlledModelFetch(base, { provider: 'doubao-work', limits: { default: 1 } })
    const first = await wrapped('https://example.test/v1/chat/completions', {
      method: 'POST', headers: { cookie: 'sessionid=synthetic-shared-a' },
    })
    const second = wrapped('https://example.test/v1/chat/completions', {
      method: 'POST', headers: { cookie: 'sessionid=synthetic-shared-b' },
    })
    await Promise.resolve()
    expect(base).toHaveBeenCalledTimes(1)
    await first.body!.cancel()
    await (await second).text()
    expect(base).toHaveBeenCalledTimes(2)
  })
})
