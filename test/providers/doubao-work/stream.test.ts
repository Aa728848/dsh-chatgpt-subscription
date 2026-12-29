/** Production SSE state-machine coverage for Doubao Work: text, reasoning, usage, tasks and failures. */
import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmError } from '../../../src/host/common/llm-compat.ts'
import {
  assertDoubaoWorkStreamComplete,
  closeDoubaoWorkStream,
  createDoubaoWorkStreamState,
  estimateDoubaoWorkTokens,
  flushDoubaoWorkSse,
  pendingDoubaoWorkHandoffs,
  processDoubaoWorkSseLine,
  takeNextDoubaoWorkHandoff,
} from '../../../src/host/providers/doubao-work/mapper.ts'

type Frame = { event: string; data: unknown }

function sseChunks(state: ReturnType<typeof createDoubaoWorkStreamState>, frames: readonly Frame[]): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const frame of frames) {
    const data = typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data)
    for (const line of [`event: ${frame.event}`, ...data.split('\n').map(value => `data: ${value}`), '']) {
      out.push(...processDoubaoWorkSseLine(line, state))
    }
  }
  return out
}

function block(id: string, type: number, text: string, parent = ''): Record<string, unknown> {
  return { block_id: id, block_type: type, parent_id: parent, content: { text_block: { text } } }
}

function patch(blocks: readonly Record<string, unknown>[], patchType = 1, messageId = 'm-1'): Frame {
  return {
    event: 'STREAM_CHUNK',
    data: {
      message_id: messageId,
      patch_op: [{ patch_object: 1, patch_type: patchType, patch_value: { content_block: blocks } }],
    },
  }
}

const END: Frame = { event: 'SSE_REPLY_END', data: { end_type: 3 } }

describe('Doubao Work SSE text, reasoning and usage', () => {
  it('merges snapshots, patches and CHUNK_DELTA without duplicating text or reasoning', () => {
    const state = createDoubaoWorkStreamState({ promptText: 'synthetic prompt' })
    const chunks = sseChunks(state, [
      patch([block('t-1', 10_000, 'Hello')]),
      { event: 'FULL_MSG_NOTIFY', data: { message: { user_type: 2, message_id: 'm-1', content_block: [block('t-1', 10_000, 'Hello')] } } },
      { event: 'FULL_MSG_NOTIFY', data: { message: { user_type: 1, message_id: 'm-1', content_block: [block('ignored', 10_000, 'not an answer')] } } },
      patch([block('r-1', 10_040, 'Think')]),
      patch([block('r-child', 0, 'ing', 'r-1')]),
      patch([block('t-1', 10_000, ' world')]),
      {
        event: 'FULL_MSG_NOTIFY',
        data: { message: { user_type: 2, message_id: 'm-1', content_block: [
          block('t-1', 10_000, 'Hello world'), block('r-1', 10_040, 'Think'), block('r-child', 0, 'ing', 'r-1'),
        ] } },
      },
      {
        event: 'STREAM_MSG_NOTIFY',
        data: { meta: { message_id: 'm-1' }, content: { content_block: [block('t-1', 10_000, 'Hello world')] } },
      },
      {
        event: 'STREAM_CHUNK',
        data: { message_id: 'm-1', patch_op: [{ patch_object: 50, patch_value: {
          ext: { context_window_usage: JSON.stringify({ system_prompt: 5, messages: 7, skills: 0, tools: 1 }) },
        } }] },
      },
      { event: 'CHUNK_DELTA', data: { text: '!' } },
      { event: 'SSE_KE_ACK', data: { ack_client_meta: { conversation_id: 'remote-1' } } },
      END,
    ])
    const final = closeDoubaoWorkStream(state)
    const all = [...chunks, ...final]
    expect(all.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.blockType))
      .toEqual(['text', 'reasoning', 'text'])
    expect(all.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('Hello world!')
    expect(all.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')).toBe('Thinking')
    expect(state.reportedInputTokens).toBe(13)
    const usage = final.find(chunk => chunk.type === 'usage')
    expect(usage).toEqual({
      type: 'usage',
      usage: { inputTokens: 13, outputTokens: 5, totalTokens: 18, reasoningTokens: 2 },
    })
    expect(usage && typeof usage === 'object' && 'usage' in usage ? Object.keys(usage.usage) : []).not.toContain('cachedTokens')
    expect(final.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(state.ended).toBe(true)
    expect(closeDoubaoWorkStream(state)).toEqual([])
    expect(processDoubaoWorkSseLine('data: {"late":true}', state)).toEqual([])
    expect(flushDoubaoWorkSse(state)).toEqual([])
    expect(() => assertDoubaoWorkStreamComplete(state)).not.toThrow()
  })

  it('accepts replacement only when it extends already-visible text and rejects a rewrite or retraction', () => {
    const replacement = createDoubaoWorkStreamState()
    const chunks = sseChunks(replacement, [
      patch([block('t', 10_000, 'A')]),
      patch([block('t', 10_000, 'AB')], 2),
    ])
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('AB')
    expect(() => sseChunks(createDoubaoWorkStreamState(), [
      patch([block('t', 10_000, 'AB')]), patch([block('t', 10_000, 'A')], 2),
    ])).toThrow(/改写了已发送/)
    expect(() => sseChunks(createDoubaoWorkStreamState(), [
      patch([block('t', 10_000, 'AB')]), patch([{ ...block('t', 10_000, ''), patch_type: 3 }], 3),
    ])).toThrow(/撤回了已发送/)
    // Deleting a block that never emitted text is allowed and must not create output.
    const emptyDeletion = createDoubaoWorkStreamState()
    expect(sseChunks(emptyDeletion, [
      patch([{ block_id: 'unused', block_type: 10_000, parent_id: '', patch_type: 3 }], 3),
    ])).toEqual([])
  })

  it('uses the local estimate only when no upstream prompt-side count was reported', () => {
    const state = createDoubaoWorkStreamState({ promptText: '你好abcd' })
    sseChunks(state, [patch([block('t', 10_000, 'answer')]), END])
    const chunks = closeDoubaoWorkStream(state)
    const usage = chunks.find(chunk => chunk.type === 'usage')
    expect(estimateDoubaoWorkTokens('你好abcd')).toBe(3)
    expect(usage).toMatchObject({ usage: { inputTokens: 3 } })
    expect(usage).not.toHaveProperty('usage.cachedTokens')
  })
})

describe('Doubao Work task continuation', () => {
  it('queues only fetch_type=2 tasks, requires completion, and opens them only after end_type=3', () => {
    const state = createDoubaoWorkStreamState()
    const first = sseChunks(state, [
      patch([block('t', 10_000, 'root ')]),
      { event: 'FETCH_STREAM', data: { fetch_type: 1, fetch_key: { task_id: 'ignored-task' } } },
      { event: 'FETCH_STREAM', data: { fetch_type: 2, fetch_key: { task_id: 'task-1' }, append_scene: 5 } },
      { event: 'FETCH_STREAM', data: { fetch_type: 2, fetch_key: { task_id: 'task-1' }, append_scene: 9 } },
    ])
    expect(first.filter(chunk => chunk.type === 'text-delta' && chunk.text === 'root ')).toHaveLength(1)
    expect(state.ended).toBe(false)
    expect(takeNextDoubaoWorkHandoff(state)).toBeUndefined()
    expect(pendingDoubaoWorkHandoffs(state)).toBe(1)
    sseChunks(state, [END])
    expect(() => assertDoubaoWorkStreamComplete(state)).toThrow(/未跟随/)
    expect(takeNextDoubaoWorkHandoff(state)).toEqual({ taskId: 'task-1', appendScene: 5, depth: 0 })
    expect(state.ended).toBe(false)
    expect(pendingDoubaoWorkHandoffs(state)).toBe(0)

    sseChunks(state, [patch([block('t-2', 0, 'continued')]), END])
    const second = closeDoubaoWorkStream(state)
    expect(second.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(takeNextDoubaoWorkHandoff(state)).toBeUndefined()
    expect(() => assertDoubaoWorkStreamComplete(state)).not.toThrow()
  })

  it('turns a nested task answer into reasoning while keeping the current root answer separate', () => {
    const state = createDoubaoWorkStreamState({ promptText: 'prompt' })
    sseChunks(state, [
      patch([block('root', 10_000, 'root')]),
      { event: 'FETCH_STREAM', data: { fetch_type: 2, fetch_key: 'task-outer' } },
      END,
    ])
    expect(takeNextDoubaoWorkHandoff(state)?.taskId).toBe('task-outer')
    sseChunks(state, [
      { event: 'FETCH_STREAM', data: { fetch_type: 2, fetch_key: { task_id: 'task-inner' }, append_scene: 7 } },
      END,
    ])
    expect(takeNextDoubaoWorkHandoff(state)).toEqual({ taskId: 'task-inner', appendScene: 7, depth: 1 })
    sseChunks(state, [
      patch([block('nested-2', 10_000, 'nested text')], 1, 'm-3'),
      { event: 'CHUNK_DELTA', data: { text: ' more' } },
      END,
    ])
    const chunks = closeDoubaoWorkStream(state)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(state.outputReasoning).toBe('nested text more')
    expect(state.outputText).toBe('root')
  })
})

describe('Doubao Work stream failures', () => {
  it('classifies gateway and login-expired SSE errors without echoing upstream prose', () => {
    const error = (() => {
      try {
        sseChunks(createDoubaoWorkStreamState(), [{
          event: 'STREAM_ERROR',
          data: { code: 710012001, message: 'synthetic upstream echo must not appear' },
        }])
      } catch (caught) { return caught }
      return undefined
    })()
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).code).toBe('AUTH')
    expect((error as Error).message).not.toContain('synthetic upstream echo')
    expect(() => sseChunks(createDoubaoWorkStreamState(), [{ event: 'gateway-error', data: {} }]))
      .toThrow(/错误响应/)
    expect(() => sseChunks(createDoubaoWorkStreamState(), [{ event: 'message', data: { error_code: 0, error_details: { has_error: true } } }]))
      .toThrow()
    expect(() => sseChunks(createDoubaoWorkStreamState(), [{ event: 'message', data: { code: 710010702 } }]))
      .toThrow(/710010702/)
  })

  it('rejects malformed JSON, missing end, missing text and unknown block mutations', () => {
    expect(() => sseChunks(createDoubaoWorkStreamState(), [{ event: 'message', data: '{not json' }]))
      .toThrow(/合法 JSON/)
    expect(() => sseChunks(createDoubaoWorkStreamState(), [{ event: 'message', data: [] }])).not.toThrow()
    const noEnd = createDoubaoWorkStreamState()
    sseChunks(noEnd, [patch([block('t', 10_000, 'partial')])])
    expect(() => assertDoubaoWorkStreamComplete(noEnd)).toThrow(/提前结束/)
    expect(() => sseChunks(createDoubaoWorkStreamState(), [{
      event: 'STREAM_MSG_NOTIFY', data: { meta: { message_id: 'm' }, content: { content_block: [{ block_type: 10_000, content: { text_block: { text: 'x' } } }] } },
    }])).toThrow(/缺少标识/)
    expect(() => sseChunks(createDoubaoWorkStreamState(), [
      patch([block('t', 10_000, 'x')]), patch([{ ...block('t', 10_000, 'y'), patch_type: 99 }], 99),
    ])).toThrow(/未知的内容块操作/)
    const noText = createDoubaoWorkStreamState()
    expect(() => closeDoubaoWorkStream(noText)).toThrow(/只有思考或空内容/)
    const reasoningOnly = createDoubaoWorkStreamState()
    sseChunks(reasoningOnly, [patch([block('r', 10_040, 'thinking only')]), END])
    expect(() => closeDoubaoWorkStream(reasoningOnly)).toThrow(/只有思考或空内容/)
  })
})

describe('Doubao Work prompt-bridged tools', () => {
  it('parses only declared tools at close and ends with tool-calls', () => {
    const state = createDoubaoWorkStreamState({ tools: [{ name: 'lookup' }] })
    const reply = JSON.stringify({
      tool_calls: [
        { name: 'lookup', arguments: { q: 1 } },
        { name: 'not-declared', arguments: { q: 2 } },
      ],
    })
    sseChunks(state, [patch([block('t', 10_000, reply)]), END])
    expect(state.pendingText).toBe(reply)
    const chunks = closeDoubaoWorkStream(state)
    const calls = chunks.filter(chunk => chunk.type === 'tool-call-delta')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ name: 'lookup', argumentsDelta: '{"q":1}' })
    expect(chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'tool-calls')).toBe(true)
    expect(JSON.stringify(chunks)).not.toContain('not-declared')
  })

  it('keeps both the envelope content and tool calls when the model emits both', () => {
    const state = createDoubaoWorkStreamState({ tools: [{ name: 'lookup' }] })
    const reply = JSON.stringify({
      content: 'Checking that value.',
      tool_calls: [{ name: 'lookup', arguments: { q: 2 } }],
    })
    sseChunks(state, [patch([block('t', 10_000, reply)]), END])
    const chunks = closeDoubaoWorkStream(state)
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('Checking that value.')
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta')).toHaveLength(1)
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta')[0]).toMatchObject({
      name: 'lookup', argumentsDelta: '{"q":2}',
    })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(JSON.stringify(chunks)).not.toContain('"tool_calls"')
  })

  it('flushes ordinary prose without treating a leading brace as a tool reply when no tools exist', () => {
    const state = createDoubaoWorkStreamState()
    const streamed = sseChunks(state, [patch([block('t', 10_000, '{ordinary prose')]), END])
    const chunks = closeDoubaoWorkStream(state)
    expect([...streamed, ...chunks].filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''))
      .toBe('{ordinary prose')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('flushes pending tool-shaped text as ordinary text when no declared call matches', () => {
    const state = createDoubaoWorkStreamState({ tools: [{ name: 'lookup' }] })
    sseChunks(state, [patch([block('t', 10_000, '{"content":"plain","tool_calls":[{"name":"bad"}]}')]), END])
    const chunks = closeDoubaoWorkStream(state)
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''))
      .toBe('{"content":"plain","tool_calls":[{"name":"bad"}]}')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })
})
