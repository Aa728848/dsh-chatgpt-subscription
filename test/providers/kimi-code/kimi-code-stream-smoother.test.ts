import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  resolveKimiStreamSmoothing,
  smoothKimiCodeStream,
} from '../../../src/host/providers/kimi-code/stream-smoother.ts'

function text(text: string, index = 0): StreamChunk {
  return { type: 'text-delta', index, text }
}

function reasoning(text: string, index = 0): StreamChunk {
  return { type: 'reasoning-delta', index, text }
}

async function* burst(chunks: readonly StreamChunk[]): AsyncGenerator<StreamChunk> {
  for (const chunk of chunks) yield chunk
}

function fakeClock() {
  let now = 0
  const waits: number[] = []
  return {
    waits,
    now: () => now,
    advance: (ms: number) => { now += ms },
    wait: async (ms: number) => {
      waits.push(ms)
      now += ms
    },
  }
}

async function collect(
  source: AsyncIterable<StreamChunk>,
  options: Parameters<typeof smoothKimiCodeStream>[1] = {},
): Promise<{ chunks: StreamChunk[]; times: number[] }> {
  const chunks: StreamChunk[] = []
  const times: number[] = []
  const now = options.now ?? Date.now
  for await (const chunk of smoothKimiCodeStream(source, options)) {
    chunks.push(chunk)
    times.push(now())
  }
  return { chunks, times }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Kimi Code stream smoother', () => {
  it('paces a same-tick burst without changing the assembled text', async () => {
    const clock = fakeClock()
    const result = await collect(burst([text('你'), text('好'), text('，'), text('世界')]), {
      intervalMs: 30,
      now: clock.now,
      wait: clock.wait,
    })

    expect(result.chunks.map((chunk) => chunk.type === 'text-delta' ? chunk.text : '')).toEqual(['你', '好', '，', '世界'])
    expect(result.chunks.map((chunk) => chunk.type === 'text-delta' ? chunk.text : '').join('')).toBe('你好，世界')
    expect(result.times).toEqual([0, 30, 60, 90])
    expect(clock.waits).toEqual([30, 30, 30])
  })

  it('adds no wait when upstream already meets the display cadence', async () => {
    const clock = fakeClock()
    async function* natural(): AsyncGenerator<StreamChunk> {
      for (const value of ['a', 'b', 'c']) {
        clock.advance(40)
        yield text(value)
      }
    }

    const result = await collect(natural(), { intervalMs: 30, now: clock.now, wait: clock.wait })

    expect(result.times).toEqual([40, 80, 120])
    expect(clock.waits).toEqual([])
  })

  it('caps a continuous burst delay without letting its own waits replenish the budget', async () => {
    const clock = fakeClock()
    const result = await collect(burst(['a', 'b', 'c', 'd', 'e'].map((value) => text(value))), {
      intervalMs: 30,
      maxBurstDelayMs: 60,
      now: clock.now,
      wait: clock.wait,
    })

    expect(result.times).toEqual([0, 30, 60, 60, 60])
    expect(clock.waits).toEqual([30, 30])
  })

  it('splits large text and reasoning deltas at code-point boundaries', async () => {
    const clock = fakeClock()
    const result = await collect(burst([text('abcd😀efgh', 2), reasoning('推理😀内容', 3)]), {
      intervalMs: 0,
      maxDeltaChars: 4,
      now: clock.now,
      wait: clock.wait,
    })

    expect(result.chunks).toEqual([
      text('abcd', 2),
      text('😀ef', 2),
      text('gh', 2),
      reasoning('推理😀', 3),
      reasoning('内容', 3),
    ])
    expect(result.chunks.every((chunk) =>
      (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && !/[\uD800-\uDBFF]$/.test(chunk.text),
    )).toBe(true)
  })

  it('keeps tool arguments and terminal chunks byte-identical and in order', async () => {
    const chunks: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: ToolCallId('call-1'), name: 'run', argumentsDelta: '{"value":"😀"' },
      { type: 'tool-call-delta', index: 0, id: ToolCallId('call-1'), argumentsDelta: '}' },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const clock = fakeClock()

    const result = await collect(burst(chunks), { now: clock.now, wait: clock.wait })

    expect(result.chunks).toEqual(chunks)
    expect(result.times).toEqual([0, 0, 0, 0, 0])
    expect(clock.waits).toEqual([])
  })

  it('aborts a pending wait, clears its timer and closes the upstream generator', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    let closed = false
    async function* source(): AsyncGenerator<StreamChunk> {
      try {
        yield text('a')
        yield text('b')
        yield text('c')
      } finally {
        closed = true
      }
    }

    const stream = smoothKimiCodeStream(source(), { signal: controller.signal, intervalMs: 1_000 })
    await expect(stream.next()).resolves.toMatchObject({ value: text('a') })
    const pending = stream.next()
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await rejection

    expect(closed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects invalid timing and splitting options', async () => {
    await expect(collect(burst([text('a')]), { intervalMs: Number.NaN })).rejects.toThrow(RangeError)
    await expect(collect(burst([text('a')]), { maxBurstDelayMs: -1 })).rejects.toThrow(RangeError)
    await expect(collect(burst([text('a')]), { maxDeltaChars: 0 })).rejects.toThrow(RangeError)
  })

  it('defaults on for production and honors the deployment kill switch', () => {
    expect(resolveKimiStreamSmoothing({})).toEqual({})
    expect(resolveKimiStreamSmoothing({ DSH_KIMI_CODE_STREAM_SMOOTHING: 'off' })).toBe(false)
    expect(resolveKimiStreamSmoothing({ DSH_KIMI_CODE_STREAM_SMOOTHING: '0' })).toBe(false)
    expect(resolveKimiStreamSmoothing({ DSH_KIMI_CODE_STREAM_SMOOTHING: 'false' })).toBe(false)
    expect(resolveKimiStreamSmoothing({ DSH_KIMI_CODE_STREAM_SMOOTHING: 'on' })).toEqual({})
  })
})
