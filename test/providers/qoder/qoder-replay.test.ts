import { describe, expect, it } from 'vitest'
import {
  DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
  buildQoderChatRequest,
  closeQoderStream,
  createQoderReplayDiagnostics,
  createQoderStreamState,
  processQoderStreamLine,
} from '../../../src/host/providers/qoder/mapper.ts'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'

const CTX = { modelKey: 'kmodel_latest', entry: undefined, cosyVersion: '1.1.72' } as const

function options(messages: unknown[], model = 'Kimi-K3'): GenerateOptions {
  return { provider: 'qoder', model, messages } as unknown as GenerateOptions
}

function assistant(replayState: unknown, blocks: unknown[] = [{ type: 'reasoning', text: '上一轮的思考' }, { type: 'text', text: '答案' }]) {
  return {
    role: 'assistant',
    content: blocks,
    ...(replayState === undefined ? {} : { source: { replayState } }),
  }
}

const SAME_ORIGIN = { response: { provider: 'qoder', model: 'kmodel_latest', form: 'plaintext' }, blocks: [{}, null] }

function assistantWireMessage(body: Record<string, unknown>): Record<string, unknown> {
  const messages = body.messages as Array<Record<string, unknown>>
  const found = messages.find((message) => message.role === 'assistant')
  expect(found).toBeDefined()
  return found!
}

function build(messages: unknown[], ctx: Record<string, unknown> = CTX, model = 'Kimi-K3') {
  const replay = createQoderReplayDiagnostics()
  const body = buildQoderChatRequest(
    options(messages, model),
    undefined as never,
    DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
    { ...ctx, replay } as never,
  )
  return { body, replay }
}

describe('推理回放门', () => {
  it('同 provider 同模型：思考照旧回放', () => {
    const { body, replay } = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant(SAME_ORIGIN),
    ])
    const wire = assistantWireMessage(body)
    expect(JSON.stringify(wire)).toContain('上一轮的思考')
    expect(replay).toEqual({ skippedForeignReasoning: 0, skippedUnmarkedReasoning: 0, skippedEmptyReasoning: 0 })
  })

  it('换过模型：前一轮的思考不回放，且计一次跨来源跳过', () => {
    const { body, replay } = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant({ response: { provider: 'qoder', model: 'dmodel', form: 'plaintext' }, blocks: [{}, null] }),
    ])
    expect(JSON.stringify(assistantWireMessage(body))).not.toContain('上一轮的思考')
    expect(replay.skippedForeignReasoning).toBe(1)
  })

  it('没有来源标记的历史消息（旧版本或别的客户端）：不回放', () => {
    const { body, replay } = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant(undefined),
    ])
    expect(JSON.stringify(assistantWireMessage(body))).not.toContain('上一轮的思考')
    expect(replay.skippedForeignReasoning).toBe(1)
  })

  it('推理输出上限留下的仅思考消息，下一次请求仍能回放', () => {
    const { body, replay } = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant(SAME_ORIGIN, [{ type: 'reasoning', text: '被上限截断的思考' }]),
    ])
    const wire = assistantWireMessage(body)
    expect(JSON.stringify(wire)).toContain('被上限截断的思考')
    expect(replay).toEqual({ skippedForeignReasoning: 0, skippedUnmarkedReasoning: 0, skippedEmptyReasoning: 0 })
  })

  it('别的 provider 写的来源标记：不回放', () => {
    const { replay } = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant({ response: { provider: 'longcat', model: 'kmodel_latest' }, blocks: [{}, null] }),
    ])
    expect(replay.skippedForeignReasoning).toBe(1)
  })

  it('空文本的推理块：不回放，也不产生空的 reasoning 字段', () => {
    const { body, replay } = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant(SAME_ORIGIN, [{ type: 'reasoning', text: '   ' }, { type: 'text', text: '答案' }]),
    ])
    const wire = assistantWireMessage(body)
    expect(JSON.stringify(wire)).not.toContain('reasoning')
    expect(replay.skippedEmptyReasoning).toBe(1)
    expect(replay.skippedForeignReasoning).toBe(0)
  })

  it('来源标记里没有这一块的位置：跳过并单独计数', () => {
    const { body, replay } = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      {
        role: 'assistant',
        content: [{ type: 'reasoning', text: '旧的思考' }, { type: 'text', text: '答案' }],
        source: { replayState: { response: { provider: 'qoder', model: 'kmodel_latest' }, blocks: [null, null] } },
      },
    ])
    expect(JSON.stringify(assistantWireMessage(body))).not.toContain('旧的思考')
    expect(replay.skippedUnmarkedReasoning).toBe(1)
    expect(replay.skippedForeignReasoning).toBe(0)
  })

  it('DeepSeek-Flash 可见名与 dfmodel 上行 key 视为同一模型，换到其它模型仍拒绝', () => {
    const seedState = { response: { provider: 'qoder', model: 'DeepSeek-Flash', form: 'full' }, blocks: [{}, null] }
    const same = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant(seedState),
    ], { ...CTX, modelKey: 'dfmodel' })
    expect(JSON.stringify(assistantWireMessage(same.body))).toContain('上一轮的思考')
    expect(same.replay.skippedForeignReasoning).toBe(0)

    const bundledName = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant(seedState),
    ], { ...CTX, modelKey: 'DeepSeek-V4-Flash' })
    expect(JSON.stringify(assistantWireMessage(bundledName.body))).toContain('上一轮的思考')
    expect(bundledName.replay.skippedForeignReasoning).toBe(0)

    const datedState = { response: { provider: 'qoder', model: 'DeepSeek-V4.1-Flash-1214', form: 'full' }, blocks: [{}, null] }
    for (const modelKey of ['DeepSeek-V4.1-Flash-1214', 'dfmodel']) {
      const dated = build([
        { role: 'user', content: [{ type: 'text', text: '继续' }] },
        assistant(datedState),
      ], { ...CTX, modelKey })
      expect(JSON.stringify(assistantWireMessage(dated.body)), modelKey).toContain('上一轮的思考')
      expect(dated.replay.skippedForeignReasoning, modelKey).toBe(0)
    }
    const unknownSnapshot = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant({ ...datedState, response: { ...datedState.response, model: 'DeepSeek-V4.1-Flash-1215' } }),
    ], { ...CTX, modelKey: 'dfmodel' })
    expect(JSON.stringify(assistantWireMessage(unknownSnapshot.body))).not.toContain('上一轮的思考')
    expect(unknownSnapshot.replay.skippedForeignReasoning).toBe(1)

    const other = build([
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      assistant(seedState),
    ], { ...CTX, modelKey: 'qmodel_latest' })
    expect(JSON.stringify(assistantWireMessage(other.body))).not.toContain('上一轮的思考')
    expect(other.replay.skippedForeignReasoning).toBe(1)
  })

  it('示范信封按本次请求的可见 id 放行，换成别的可见 id 或没有示范标记仍拒绝', () => {
    const user = { role: 'user', content: [{ type: 'text', text: '继续' }] }
    const m4 = { ...CTX, modelKey: 'mmodel_latest' }
    const seedState = { response: { kind: 'reasoning-seed', provider: 'qoder', model: 'MiniMax-M4', form: 'full' }, blocks: [{}, null] }

    const same = build([user, assistant(seedState)], m4, 'MiniMax-M4')
    expect(JSON.stringify(assistantWireMessage(same.body))).toContain('上一轮的思考')
    expect(same.replay.skippedForeignReasoning).toBe(0)

    const other = build([user, assistant(seedState)], m4, 'Kimi-K3.1-Pro')
    expect(JSON.stringify(assistantWireMessage(other.body))).not.toContain('上一轮的思考')
    expect(other.replay.skippedForeignReasoning).toBe(1)

    const unmarked = build([user, assistant({ ...seedState, response: { provider: 'qoder', model: 'MiniMax-M4', form: 'full' } })], m4, 'MiniMax-M4')
    expect(JSON.stringify(assistantWireMessage(unmarked.body))).not.toContain('上一轮的思考')
    expect(unmarked.replay.skippedForeignReasoning).toBe(1)
  })
})

function envelope(inner: unknown): string {
  return 'data:' + JSON.stringify({
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify(inner),
    statusCodeValue: 200,
    statusCode: 'OK',
  })
}

describe('回放来源的写入', () => {
  it('有推理块时，finish 带上与内容对齐的来源标记', () => {
    const state = createQoderStreamState('kmodel_latest')
    const out: unknown[] = []
    for (const chunk of processQoderStreamLine(envelope({ choices: [{ delta: { reasoning_content: '想一想' } }] }), state)) out.push(chunk)
    for (const chunk of processQoderStreamLine(envelope({ choices: [{ delta: { content: '答' } }] }), state)) out.push(chunk)
    for (const chunk of closeQoderStream(state)) out.push(chunk)
    const finish = out.find((chunk) => (chunk as { type: string }).type === 'finish') as Record<string, unknown>
    expect(finish.replayState).toEqual({
      response: { provider: 'qoder', model: 'kmodel_latest', form: 'plaintext' },
      blocks: [{}, null],
    })
  })

  it('没有推理块时不写来源标记（不写空数组）', () => {
    const state = createQoderStreamState('kmodel_latest')
    for (const chunk of processQoderStreamLine(envelope({ choices: [{ delta: { content: '答' } }] }), state)) void chunk
    const finish = closeQoderStream(state).find((chunk) => (chunk as { type: string }).type === 'finish') as Record<string, unknown>
    expect(finish).not.toHaveProperty('replayState')
  })

  it('不知道上行模型时不写来源标记（宁可跳过，也不写一个会被误匹配的标记）', () => {
    const state = createQoderStreamState()
    for (const chunk of processQoderStreamLine(envelope({ choices: [{ delta: { reasoning_content: '想一想' } }] }), state)) void chunk
    const finish = closeQoderStream(state).find((chunk) => (chunk as { type: string }).type === 'finish') as Record<string, unknown>
    expect(finish).not.toHaveProperty('replayState')
  })
})
