import { describe, expect, it } from 'vitest'
import {
  DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
  assertQoderStreamComplete,
  buildQoderChatRequest,
  classifyQoderFailure,
  closeQoderStream,
  createQoderStreamState,
  isQoderPaidConfirmFailure,
  neutralizeQoderIdentityPhrases,
  parseQoderUsage,
  processQoderStreamLine,
  qoderSessionId,
  qoderWireToolCallId,
  resolveQoderThinking,
  type QoderWireRequestOptions,
} from '../../../src/host/providers/qoder/mapper.ts'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'

function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: 'qoder',
    model: 'Lite',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    ...overrides,
  } as GenerateOptions
}

const CTX = { modelKey: 'lite', entry: undefined, cosyVersion: '1.1.72' } as const

describe('buildQoderChatRequest', () => {
  it('信封字段集与 frozen fixture 的形状一致', () => {
    const body = buildQoderChatRequest(
      options({ system: 'be helpful' }),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      CTX,
    )
    expect(body.agent_id).toBe('agent_common')
    expect(body.session_type).toBe('qodercli')
    expect(body.version).toBe('3')
    expect(body.stream).toBe(true)
    expect(body.is_reply).toBe(true)
    expect(body.is_retry).toBe(false)
    expect(body.source).toBe(1)
    expect(body.task_id).toBe('common')
    expect(body.chat_task).toBe('FREE_INPUT')
    expect(body.custom_model).toBeNull()
    // 顶层 system 只保留字段形状；正文只在领头消息里发一份，避免大提示把请求体翻倍。
    expect(body.system).toBe('')
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages[0]).toEqual({ role: 'system', content: 'be helpful' })
    expect(messages[1]).toEqual({ role: 'user', content: '你好' })
    expect(body.model_config).toMatchObject({ key: 'lite', format: 'openai', source: 'system', enable: true })
    const again = buildQoderChatRequest(options(), undefined as never, DEFAULT_QODER_WIRE_REQUEST_OPTIONS, CTX)
    expect(body.request_id).not.toBe(again.request_id)
  })

  it('renders a tool removal so retained declarations are explained', () => {
    const body = buildQoderChatRequest(options({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Start.' }] },
        { role: 'developer', content: [{ type: 'tool-removal', toolName: 'read_file' }, { type: 'text', text: 'Continue.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Next.' }] },
      ],
    }), undefined as never, DEFAULT_QODER_WIRE_REQUEST_OPTIONS, CTX)
    const text = JSON.stringify(body.messages)
    expect(text).toContain('read_file')
    expect(text).toContain('no longer available')
    expect(text).toContain('Continue.')
  })

  it('request_set_id 按用户 turn 稳定，chat_record_id 按请求唯一', () => {
    const firstTurn = options({
      sessionId: 'session-a' as never,
      messages: [{ id: 'user-1', role: 'user', content: [{ type: 'text', text: '第一问' }] }],
    })
    const laterStep = options({
      sessionId: 'session-a' as never,
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: '第一问' }] },
        { role: 'assistant', content: [{ type: 'text', text: '第一步' }] },
        { role: 'user', content: [{ type: 'text', text: '工具结果' }], source: { kind: 'tool', callId: 'call-1' } },
      ],
    })
    const nextTurn = options({
      sessionId: 'session-a' as never,
      messages: [{ id: 'user-2', role: 'user', content: [{ type: 'text', text: '第二问' }] }],
    })
    const otherSession = options({
      sessionId: 'session-b' as never,
      messages: [{ id: 'user-1', role: 'user', content: [{ type: 'text', text: '第一问' }] }],
    })
    const build = (value: GenerateOptions) => buildQoderChatRequest(
      value,
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { ...CTX, sessionId: value.sessionId },
    )
    const a = build(firstTurn)
    const b = build(laterStep)
    const c = build(nextTurn)
    const d = build(otherSession)
    expect(a.request_set_id).toBe(b.request_set_id)
    expect((a.business as { id?: unknown }).id).toBe(a.request_set_id)
    expect(a.chat_record_id).toBe(a.request_id)
    expect(a.chat_record_id).not.toBe(b.chat_record_id)
    expect(c.request_set_id).not.toBe(a.request_set_id)
    expect(d.request_set_id).not.toBe(a.request_set_id)
  })

  it('assistant 有 tool_calls 但没文本时 content 置占位空格（上游会丢 content:null 的消息）', () => {
    const body = buildQoderChatRequest(
      options({
        messages: [
          { role: 'user', content: [{ type: 'text', text: '查一下' }] },
          {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call_1', name: 'search', arguments: '{"q":"x"}' }],
          } as never,
          {
            role: 'user',
            content: [{ type: 'tool-result', toolCallId: 'call_1', content: [{ type: 'text', text: '结果' }] }],
            source: { kind: 'tool', callId: 'call_1' },
          },
        ],
      }),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      CTX,
    )
    const messages = body.messages as Array<Record<string, unknown>>
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: ' ',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }],
    })
    expect(messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '结果' })
  })

  it('tool_call id 收窄到 ^[a-zA-Z0-9_-]{1,64}$', () => {
    expect(qoderWireToolCallId('call_abc-123_XYZ')).toBe('call_abc-123_XYZ')
    expect(qoderWireToolCallId('call|with:chars.生')).toBe('call-with-chars')
    expect(qoderWireToolCallId('x'.repeat(80))).toHaveLength(64)
  })

  it('中和品牌身份句：上游 p1 硬拒绝的触发句不进入出站文本', () => {
    const system = 'You are an AI agent powered by DeepSeek Harness. You are ZCode, and you help. You are Qoder, an assistant.'
    const body = buildQoderChatRequest(
      options({ system }),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      CTX,
    )
    const messages = body.messages as Array<Record<string, unknown>>
    const guarded = String(messages[0]!.content)
    expect(guarded).toContain('powered by DeepSeek Harness .')
    expect(guarded).toContain('You are ZCode ,')
    // 自家品牌豁免，普通 Qoder 请求的前缀缓存不被无谓扰动。
    expect(guarded).toContain('You are Qoder,')
    expect(body.system).toBe('')
    expect(neutralizeQoderIdentityPhrases(guarded)).toBe(guarded)
  })

  it('参数：max_tokens 永远在；temperature 只在调用方给的时候发', () => {
    const withTemp = buildQoderChatRequest(
      options({ temperature: 0.5, maxTokens: 1000 }),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      CTX,
    )
    expect(withTemp.parameters).toEqual({ max_tokens: 1000, temperature: 0.5 })
    const plain = buildQoderChatRequest(options(), undefined as never, DEFAULT_QODER_WIRE_REQUEST_OPTIONS, CTX)
    expect(plain.parameters).toEqual({ max_tokens: 32_000 })
    // DSH 的模型元数据仍可能给 131072：发送前钳到本次解析出的模型预算。
    const oversized = buildQoderChatRequest(
      options({ maxTokens: 131_072 }),
      undefined as never,
      { ...DEFAULT_QODER_WIRE_REQUEST_OPTIONS, defaultMaxTokens: 64_000 },
      CTX,
    )
    expect(oversized.parameters).toEqual({ max_tokens: 64_000 })
    const belowCap = buildQoderChatRequest(
      options({ maxTokens: 48_000 }),
      undefined as never,
      { ...DEFAULT_QODER_WIRE_REQUEST_OPTIONS, defaultMaxTokens: 64_000 },
      CTX,
    )
    expect(belowCap.parameters).toEqual({ max_tokens: 48_000 })
  })

  it('续写覆盖保持首段的 request_set_id 与 business 名称', () => {
    const continuation = options({
      sessionId: 'session-a' as never,
      messages: [
        { id: 'user-1', role: 'user', content: [{ type: 'text', text: '第一问' }] },
        { role: 'assistant', content: [{ type: 'text', text: '未完答案' }] },
        { role: 'user', content: [{ type: 'text', text: '内部续写指令' }] },
      ],
    })
    const first = buildQoderChatRequest(
      options({ sessionId: 'session-a' as never, messages: [continuation.messages[0]!] }),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { ...CTX, sessionId: 'session-a', requestSetId: 'fixed-set', businessName: '第一问' },
    )
    const next = buildQoderChatRequest(
      continuation,
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { ...CTX, sessionId: 'session-a', requestSetId: 'fixed-set', businessName: '第一问' },
    )
    expect(next.request_set_id).toBe('fixed-set')
    expect(first.request_set_id).toBe('fixed-set')
    expect((next.business as { id?: unknown; name?: unknown })).toMatchObject({ id: 'fixed-set', name: '第一问' })
  })
})

describe('buildQoderChatRequest 的 session_id：稳定段按「账号 + 模型」', () => {
  const sessionIdFor = (uid: string | null | undefined, modelKey = 'lite'): string => {
    const body = buildQoderChatRequest(
      options(),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { ...CTX, modelKey, uid, sessionId: 'sess-1' },
    )
    return body.session_id as string
  }

  it('★ 同一个账号 + 同一个模型 → 稳定段相同（缓存亲和）', () => {
    expect(sessionIdFor('u-1')).toBe(sessionIdFor('u-1'))
  })

  it('★ 不同账号 → 稳定段不同：两个账号的对话不能串到同一段会话上', () => {
    const first = sessionIdFor('u-1')
    const second = sessionIdFor('u-2')

    expect(first).not.toBe(second)
    expect(first.split('-').slice(1)).toEqual(second.split('-').slice(1))
  })

  it('同一账号但换了模型 → 稳定段也不同', () => {
    expect(sessionIdFor('u-1', 'lite')).not.toBe(sessionIdFor('u-1', 'qmodel'))
  })

  it('uid 缺失时保持旧兜底：稳定段只由模型决定', () => {
    const legacy = qoderSessionId('', 'lite', 'sess-1')

    expect(sessionIdFor(null)).toBe(legacy)
    expect(sessionIdFor(undefined)).toBe(legacy)
    expect(sessionIdFor('')).toBe(legacy)
  })
})

describe('resolveQoderThinking', () => {
  const effortModel: QoderWireRequestOptions = { reasoning: true, reasoningEfforts: ['low', 'high'], thinkingDisableable: true }
  const toggleModel: QoderWireRequestOptions = { reasoning: true, reasoningEfforts: [], thinkingDisableable: true }
  const plainModel: QoderWireRequestOptions = { reasoning: false, reasoningEfforts: [] }

  it('非推理模型一个思考字段都不发', () => {
    expect(resolveQoderThinking('high', plainModel)).toBeUndefined()
    expect(resolveQoderThinking(undefined, plainModel)).toBeUndefined()
  })

  it('没选档位时显式关思考（不默认让它想）', () => {
    expect(resolveQoderThinking(undefined, effortModel)).toEqual({ enable_thinking: false })
  })

  it('effort 形态：收敛到模型真实梯子后才发 reasoning_effort', () => {
    expect(resolveQoderThinking('medium', effortModel)).toEqual({ enable_thinking: true, reasoning_effort: 'high' })
    expect(resolveQoderThinking('low', effortModel)).toEqual({ enable_thinking: true, reasoning_effort: 'low' })
  })

  it('toggle 形态：只发开关，不发 effort 值', () => {
    expect(resolveQoderThinking('high', toggleModel)).toEqual({ enable_thinking: true })
    expect(resolveQoderThinking('none', toggleModel)).toEqual({ enable_thinking: false })
  })
})

function envelope(inner: unknown, statusCodeValue = 200): string {
  return 'data:' + JSON.stringify({
    headers: { 'Content-Type': ['application/json'] },
    body: typeof inner === 'string' ? inner : JSON.stringify(inner),
    statusCodeValue,
    statusCode: 'OK',
  })
}

describe('processQoderStreamLine（信封 SSE）', () => {
  it('复用同一个 index 0 但 id 不同的第二次调用拆成两个块', () => {
    const state = createQoderStreamState()
    const out: unknown[] = []
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_00_a', function: { name: 'progress_update', arguments: '{"title":"x"}' } }] } }],
    }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_01_b', function: { name: 'code_run', arguments: '{"code":"1"}' } }] } }],
    }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
    }), state)) out.push(chunk)

    const blocks = out
      .filter((chunk) => (chunk as { type: string }).type === 'block-end')
      .map((chunk) => (chunk as { block: Record<string, unknown> }).block)
      .filter((block) => block.type === 'tool-call')
    expect(blocks).toEqual([
      { type: 'tool-call', id: 'call_00_a', name: 'progress_update', arguments: '{"title":"x"}' },
      { type: 'tool-call', id: 'call_01_b', name: 'code_run', arguments: '{"code":"1"}' },
    ])
  })

  it('参数先到、name 后到：等 name 到了才发 block-start，不写空名调用', () => {
    const state = createQoderStreamState()
    const out: unknown[] = []
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"message":"hi"' } }] } }],
    }), state)) out.push(chunk)
    // name 还没到：参数只能先缓存，不能先开一个空名调用。
    expect(out.filter((chunk) => (chunk as { type: string }).type === 'block-start')).toHaveLength(0)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'progress_update', arguments: '}' } }] } }],
    }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
    }), state)) out.push(chunk)

    const blocks = out
      .filter((chunk) => (chunk as { type: string }).type === 'block-end')
      .map((chunk) => (chunk as { block: Record<string, unknown> }).block)
      .filter((block) => block.type === 'tool-call')
    expect(blocks).toEqual([
      { type: 'tool-call', id: 'call_1', name: 'progress_update', arguments: '{"message":"hi"}' },
    ])
  })

  it('name 一直缺失：丢弃调用，不把空 name 写进会话', () => {
    const state = createQoderStreamState()
    const out: unknown[] = []
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"message":"hi"}' } }] } }],
    }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
    }), state)) out.push(chunk)
    const blocks = out
      .filter((chunk) => (chunk as { type: string }).type === 'block-end')
      .map((chunk) => (chunk as { block: Record<string, unknown> }).block)
      .filter((block) => block.type === 'tool-call')
    expect(blocks).toEqual([])
  })

  it('content / reasoning / tool_calls / usage / finish 全链路', () => {
    const state = createQoderStreamState()
    const out: unknown[] = []
    for (const chunk of processQoderStreamLine(envelope({ choices: [{ delta: { reasoning_content: '想一想' } }] }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({ choices: [{ delta: { content: '答' } }] }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"p"' } }] } }],
    }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"/a"}' } }] } }],
    }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope('[DONE]'), state)) out.push(chunk)

    const types = out.map((chunk) => (chunk as { type: string }).type)
    expect(types).toContain('reasoning-delta')
    expect(types).toContain('text-delta')
    expect(types).toContain('tool-call-delta')
    const usage = out.find((chunk) => (chunk as { type: string }).type === 'usage') as {
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number }
    }
    // prompt 100 含缓存读入 40：互斥计数后输入是 60。
    expect(usage.usage).toMatchObject({ inputTokens: 60, outputTokens: 20, cacheReadTokens: 40 })
    const finish = out.find((chunk) => (chunk as { type: string }).type === 'finish') as { reason: { kind: string } }
    expect(finish.reason.kind).toBe('tool-calls')
    expect(state.done).toBe(true)
    assertQoderStreamComplete(state)
  })

  it('裸 data:[DONE] 与 event:finish 同样结束', () => {
    const a = createQoderStreamState()
    processQoderStreamLine(envelope({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }), a)
    const chunks = processQoderStreamLine('data:[DONE]', a)
    expect(a.done).toBe(true)
    expect(chunks.some((chunk) => chunk.type === 'finish')).toBe(true)

    const b = createQoderStreamState()
    processQoderStreamLine(envelope({ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }), b)
    processQoderStreamLine('event:finish', b)
    expect(b.done).toBe(true)
    assertQoderStreamComplete(b)
  })

  it('statusCodeValue != 200 的错误信封按状态分类抛出', () => {
    const state = createQoderStreamState()
    expect(() => processQoderStreamLine(envelope('{"message":"Login expired","code":"105"}', 401), state))
      .toThrowError(/rejected the credential/)
    try {
      processQoderStreamLine(envelope('{"message":"Login expired","code":"105"}', 401), createQoderStreamState())
    } catch (error) {
      expect((error as { code?: string }).code).toBe('AUTH')
    }
  })

  it('内层 error 对象也上浮为错误', () => {
    const state = createQoderStreamState()
    expect(() => processQoderStreamLine(envelope({ error: { message: 'boom' } }), state))
      .toThrowError(/boom/)
  })

  it('没有终止事件的流是被截断的回复', () => {
    const state = createQoderStreamState()
    processQoderStreamLine(envelope({ choices: [{ delta: { content: '半句' } }] }), state)
    expect(() => assertQoderStreamComplete(state)).toThrowError(/terminal event/)
    const chunks = closeQoderStream(state)
    expect(chunks.some((chunk) => chunk.type === 'finish')).toBe(true)
  })
})

describe('parseQoderUsage', () => {
  it('缓存读入按字段优先级链读取（details.cached_tokens → 顶层 cached_tokens → prompt_cache_hit_tokens）', () => {
    expect(parseQoderUsage({
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 5 },
    })).toMatchObject({ inputTokens: 65, cacheReadTokens: 30, cacheWriteTokens: 5 })
    expect(parseQoderUsage({ prompt_tokens: 100, completion_tokens: 10, cached_tokens: 70 }))
      .toMatchObject({ inputTokens: 30, cacheReadTokens: 70 })
    expect(parseQoderUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 50 }))
      .toMatchObject({ inputTokens: 50, cacheReadTokens: 50 })
    // 都没报：0 表示「上游没报」，不是「一定没命中」。
    expect(parseQoderUsage({ prompt_tokens: 100, completion_tokens: 10 }))
      .toMatchObject({ inputTokens: 100, cacheReadTokens: 0 })
    expect(parseQoderUsage('nope')).toBeUndefined()
  })
})

describe('classifyQoderFailure', () => {
  it('401/403 → AUTH；429 → RATE_LIMIT；5xx → SERVER；业务码 103/105 各归各位', () => {
    expect(classifyQoderFailure(401, '').code).toBe('AUTH')
    expect(classifyQoderFailure(403, '').code).toBe('AUTH')
    expect(classifyQoderFailure(429, '').code).toBe('RATE_LIMIT')
    expect(classifyQoderFailure(500, '').code).toBe('SERVER')
    expect(classifyQoderFailure(404, '').code).toBe('NOT_FOUND')
    expect(classifyQoderFailure(400, '{"code":"105","message":"Login expired"}').code).toBe('AUTH')
    // code 103（重复 request_id）不是可安全自动重试的状态。
    expect(classifyQoderFailure(400, '{"code":"103"}').code).toBe('PROVIDER_ERROR')
  })

  it('上游排队（403 + RESOURCE_LIMIT）归 SERVER：凭据是好的，别说成「API 密钥无效」', () => {
    const detail = JSON.stringify({
      code: 10605,
      subCode: 'RESOURCE_LIMIT',
      modelKey: 'dfmodel',
      queueCount: 3239,
      retryAfterSeconds: 30,
      serviceAvailable: false,
    })
    const failure = classifyQoderFailure(403, detail)
    expect(failure.code).toBe('SERVER')
    expect(failure.message).toContain('排队')
    expect(failure.message).toContain('3239')
    expect(failure.message).toContain('不需要重新登录')
    expect(failure.failure.providerRetryAfterMs).toBe(30_000)
  })

  it('额度用尽（403 + code 112 / pricingUrl）归 QUOTA：与排队是两条不同的路', () => {
    const failure = classifyQoderFailure(403, JSON.stringify({
      code: 112,
      message: 'quota exceeded',
      pricingUrl: 'https://qoder.com/pricing?client=qoder',
    }))
    expect(failure.code).toBe('QUOTA')
    expect(failure.message).toContain('额度已用尽')
    expect(failure.message).toContain('https://qoder.com/pricing?client=qoder')
  })

  it('每日额度用尽（403 + code 110）归 QUOTA：账号仍然有效，不能提示重新登录', () => {
    const failure = classifyQoderFailure(403, JSON.stringify({
      code: 110,
      message: 'Billing daily count exceeded',
    }))
    expect(failure.code).toBe('QUOTA')
    expect(failure.message).toContain('额度已用尽')
    expect(failure.message).toContain('code 110')
    expect(failure.message).not.toContain('重新登录')
    expect(failure.message).not.toContain('Sign the account in again')
  })

  it('每日额度用尽并要求使用积分（403 + code 146）归 QUOTA：标记为可自动确认，不提示重新登录', () => {
    const failure = classifyQoderFailure(403, JSON.stringify({
      code: 146,
      message: 'Daily allowance exhausted. Confirm to continue at 0.8 times the normal model price using credits.',
      confirmationExpiresAt: 1796745600000,
      modelKey: 'mmodel_latest',
      product: 'app',
      subCode: 'MODEL_PAID_CONFIRM_REQUIRED',
    }))
    expect(failure.code).toBe('QUOTA')
    expect(isQoderPaidConfirmFailure(failure)).toBe(true)
    expect(failure.message).toContain('自动确认使用积分')
    expect(failure.message).toContain('MODEL_PAID_CONFIRM_REQUIRED')
    expect(failure.message).toContain('不需要重新登录')
    expect(failure.message).not.toContain('Sign the account in again')
  })

  it('同族的 147（专属资源包余额不足）也归 QUOTA，不误判成凭据失效', () => {
    const failure = classifyQoderFailure(403, JSON.stringify({
      code: 147,
      message: 'Dedicated resource package balance is low',
      modelKey: 'qfmodel',
      product: 'app',
      subCode: 'MODEL_PAID_CONFIRM_REQUIRED',
    }))
    expect(failure.code).toBe('QUOTA')
    expect(isQoderPaidConfirmFailure(failure)).toBe(true)
    expect(failure.message).toContain('MODEL_PAID_CONFIRM_REQUIRED')
    expect(failure.message).not.toContain('Sign the account in again')
  })

  it('认不出原因的 403 仍然是 AUTH（保守：凭据被拒是上游最常见的那一种）', () => {
    expect(classifyQoderFailure(403, '{"message":"forbidden"}').code).toBe('AUTH')
  })

  it('403 明确说当前模型暂时不可用时归 SERVER：账号有额度，不能提示重新登录', () => {
    const failure = classifyQoderFailure(403, JSON.stringify({
      code: 403,
      message: 'The current model is temporarily unavailable. Please try again later.',
      requestId: 'req-model-unavailable',
    }))
    expect(failure.code).toBe('SERVER')
    expect(failure.message).toContain('当前模型暂时不可用')
    expect(failure.message).toContain('不需要重新登录')
    expect(failure.message).not.toContain('Sign the account in again')
    expect(failure.failure.providerRetryAfterMs).toBeUndefined()
  })

  it('中文「模型暂不可用」的 403 同样按容量失败处理，且不吞掉真正的 forbidden', () => {
    const failure = classifyQoderFailure(403, JSON.stringify({
      code: 403,
      message: '当前模型暂不可用，请稍后重试',
    }))
    expect(failure.code).toBe('SERVER')
    expect(failure.message).toContain('当前模型暂时不可用')
    expect(classifyQoderFailure(403, '{"message":"forbidden"}').code).toBe('AUTH')
  })

  it('429 的含义不被排队事实改写，除非上游点名 RESOURCE_LIMIT', () => {
    // 弱信号（只有排队人数）：429 仍然是「这个账号被限流」，号池照旧冷却与轮转。
    expect(classifyQoderFailure(429, JSON.stringify({ queueCount: 12 })).code).toBe('RATE_LIMIT')
    // 点了名：上游说的是「没容量」，不是「这个账号被限流」。
    expect(classifyQoderFailure(429, JSON.stringify({ subCode: 'RESOURCE_LIMIT' })).code).toBe('SERVER')
  })
})

describe('错误信封里的失败事实（issue #74）', () => {
  function errorEnvelope(body: unknown, statusCodeValue: number, extra: Record<string, unknown> = {}): string {
    return 'data:' + JSON.stringify({
      headers: { 'Content-Type': ['application/json'] },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      statusCodeValue,
      statusCode: 'FORBIDDEN',
      ...extra,
    })
  }

  function catchOf(line: string): { code?: string; message?: string } | undefined {
    try {
      processQoderStreamLine(line, createQoderStreamState())
      return undefined
    } catch (error) {
      return error as { code?: string; message?: string }
    }
  }

  it('body 里的排队事实（403）归 SERVER，而不是 AUTH', () => {
    const caught = catchOf(errorEnvelope({
      code: 10605,
      subCode: 'RESOURCE_LIMIT',
      queueCount: 3239,
      retryAfterSeconds: 30,
      serviceAvailable: false,
    }, 403))
    expect(caught?.code).toBe('SERVER')
    expect(caught?.message).toContain('排队')
  })

  it('事实放在信封外层时也照样认出来', () => {
    const caught = catchOf(errorEnvelope({ message: 'resource limit' }, 403, {
      subCode: 'RESOURCE_LIMIT',
      queueCount: 12,
    }))
    expect(caught?.code).toBe('SERVER')
  })

  it('额度用尽（403 + code 112）归 QUOTA', () => {
    const caught = catchOf(errorEnvelope(
      { code: 112, pricingUrl: 'https://qoder.com/pricing' },
      403,
    ))
    expect(caught?.code).toBe('QUOTA')
  })

  it('真的登录失效（401 + code 105）仍然是 AUTH', () => {
    const caught = catchOf(errorEnvelope({ message: 'Login expired', code: '105' }, 401))
    expect(caught?.code).toBe('AUTH')
  })

  it('上游拼写变体 REOSURCE_LIMIT 及多层 JSON 字符串嵌套也能识别为排队（SERVER）而非 AUTH', () => {
    const typo = catchOf(errorEnvelope({
      code: 403,
      subCode: 'REOSURCE_LIMIT',
    }, 403))
    expect(typo?.code).toBe('SERVER')
    expect(typo?.message).toContain('排队')

    const nested = catchOf(errorEnvelope({
      code: 403,
      message: JSON.stringify({
        code: 10605,
        subCode: 'REOSURCE_LIMIT',
        queueCount: '512',
        retryAfterSeconds: '15',
        serviceAvailable: 'false',
      }),
    }, 403))
    expect(nested?.code).toBe('SERVER')
    expect(nested?.message).toContain('512')

    const inBand200 = catchOf(envelope({
      code: 403,
      error: {
        code: 10605,
        subCode: 'REOSURCE_LIMIT',
        queueCount: 88,
      },
    }, 200))
    expect(inBand200?.code).toBe('SERVER')
    expect(inBand200?.message).toContain('排队')
  })
})

/**
 * 瞬时故障与内容审核的分类边界。
 *
 * 418 是上游的瞬时拒绝，必须落在**可重试**的 SERVER 上——归成 AUTH 会提示用户重新登录，
 * 归成 PROVIDER_ERROR 会让重试策略直接放弃。反过来，内容审核一类的 400 是**确定性**拒绝，
 * 重试只会把同一条请求再送一遍，必须留在不可重试的 PROVIDER_ERROR。
 */
describe('classifyQoderFailure：瞬时故障与确定性拒绝', () => {
  it('418 归 SERVER（可重试），不是 AUTH 也不是 PROVIDER_ERROR', () => {
    const error = classifyQoderFailure(418, '{"code":"teapot"}')
    expect(error.code).toBe('SERVER')
    expect(error.message).toContain('temporarily refusing')
    expect(error.message).not.toContain('Sign the account in again')
  })

  it('内容审核 400 归 PROVIDER_ERROR（不可重试）', () => {
    const error = classifyQoderFailure(400, '{"code":"10200","message":"content policy violation, request rejected"}')
    expect(error.code).toBe('PROVIDER_ERROR')
  })

  it('上下文超限的 400 仍归专用码，不被上面两条吞掉', () => {
    const error = classifyQoderFailure(
      400,
      '{"message":"This model maximum context length is 262144 tokens, however you requested 300000 tokens"}',
    )
    expect(error.code).not.toBe('PROVIDER_ERROR')
    expect(error.code).not.toBe('SERVER')
  })
})
