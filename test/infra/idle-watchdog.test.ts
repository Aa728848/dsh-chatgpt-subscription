import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { wrapStreamWithWatchdog, type StreamActivity } from '../../src/host/common/idle-watchdog.ts'

const require = createRequire(import.meta.url)
const timeoutVersion = (require('@deepseek-ai/dsh-timeout/package.json') as { version: string }).version
const [timeoutMajor = 0, timeoutMinor = 0, timeoutPatch = 0] = timeoutVersion.split('.').map((part) => Number.parseInt(part, 10))
const supportsDeadlineRace = timeoutMajor > 0
  || timeoutMajor === 0 && (timeoutMinor > 2 || timeoutMinor === 2 && timeoutPatch >= 1)
const itDeadlineRace = supportsDeadlineRace ? it : it.skip

describe('idle-watchdog', () => {
  it('yields all values when stream emits within idle interval', async () => {
    async function* fastStream(): AsyncIterable<string> {
      yield 'hello'
      await new Promise((r) => setTimeout(r, 10))
      yield 'world'
    }

    const collected: string[] = []
    for await (const chunk of wrapStreamWithWatchdog(() => fastStream(), undefined, 200, 'TEST_TIMEOUT', 'test')) {
      collected.push(chunk)
    }

    expect(collected).toEqual(['hello', 'world'])
  })

  it('throws timeout LlmError when chunk delay exceeds idle timeout', async () => {
    async function* slowStream(signal: AbortSignal): AsyncIterable<string> {
      yield 'first'
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 500)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason)
        })
      })
      yield 'second'
    }

    const collected: string[] = []
    let caught: unknown

    try {
      for await (const chunk of wrapStreamWithWatchdog((sig) => slowStream(sig), undefined, 50, 'TEST_TIMEOUT', 'test')) {
        collected.push(chunk)
      }
    } catch (err) {
      caught = err
    }

    expect(collected).toEqual(['first'])
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('TIMEOUT')
    expect((caught as LlmError).message).toContain('stream idle timeout after 50ms')
  })

  it('handles external cancellation correctly', async () => {
    const controller = new AbortController()

    async function* cancellableStream(signal: AbortSignal): AsyncIterable<string> {
      yield 'chunk1'
      if (signal.aborted) throw signal.reason
      await new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason)
        const timer = setTimeout(resolve, 500)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason)
        })
      })
      yield 'chunk2'
    }

    const collected: string[] = []
    let caught: unknown

    try {
      for await (const chunk of wrapStreamWithWatchdog((sig) => cancellableStream(sig), controller.signal, 1000, 'TEST_TIMEOUT', 'test')) {
        collected.push(chunk)
        controller.abort(new Error('User cancelled'))
      }
    } catch (err) {
      caught = err
    }

    expect(collected).toEqual(['chunk1'])
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('ABORTED')
  })
  it('rearms on transport pulses while the source yields nothing, then times out once they stop', async () => {
    // Keep-alives and discarded status frames count as transport activity; otherwise
    // a live connection is misjudged as silent.
    const idleMs = 80
    const pulseWindowMs = 250
    let abortReason: unknown
    let pulses = 0
    let pulseWindowEndedAt: number | undefined
    let abortedAt: number | undefined
    const silentSource = async function* (
      signal: AbortSignal,
      activity: StreamActivity,
    ): AsyncIterable<string> {
      signal.addEventListener('abort', () => {
        abortReason = signal.reason
        abortedAt = Date.now()
      })
      const pulse = setInterval(() => {
        pulses += 1
        activity.pulse()
      }, 25)
      try {
        await new Promise((resolve) => setTimeout(resolve, pulseWindowMs))
      } finally {
        clearInterval(pulse)
        pulseWindowEndedAt = Date.now()
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason)
        })
      })
      yield 'never'
    }

    const collected: string[] = []
    let caught: unknown
    try {
      for await (const chunk of wrapStreamWithWatchdog(silentSource, undefined, idleMs, 'TEST_TIMEOUT', 'test')) {
        collected.push(chunk)
      }
    } catch (err) {
      caught = err
    }

    expect(pulses).toBeGreaterThan(4)
    expect(abortedAt).toBeDefined()
    // Timeout must happen only after pulsing stops; if pulses did not reset the
    // timer, the first idle window would abort the signal.
    expect(abortedAt!).toBeGreaterThanOrEqual(pulseWindowEndedAt!)
    expect(collected).toEqual([])
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('TIMEOUT')
    expect((caught as LlmError).message).toContain(`stream idle timeout after ${idleMs}ms`)
    expect(abortReason).toMatchObject({ code: 'TEST_TIMEOUT', timeoutMs: idleMs })
  })

  it('spends the first-value window on the wait before the first chunk, then the idle one', async () => {
    // Silence before the first chunk is thinking time and uses the first-output
    // window; after the first chunk the shared idle budget applies.
    const idleMs = 60
    const firstValueMs = 400
    async function* thinksThenAnswers(): AsyncIterable<string> {
      await new Promise((resolve) => setTimeout(resolve, 150))
      yield 'first'
      yield 'second'
    }

    const collected: string[] = []
    for await (const chunk of wrapStreamWithWatchdog(
      () => thinksThenAnswers(),
      undefined,
      idleMs,
      'TEST_TIMEOUT',
      'test',
      firstValueMs,
    )) {
      collected.push(chunk)
    }

    expect(collected).toEqual(['first', 'second'])
  })

  it('keeps the idle budget for the gap after the first value even with a long first-value window', async () => {
    async function* stallsAfterFirst(signal: AbortSignal): AsyncIterable<string> {
      yield 'first'
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2_000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason)
        })
      })
      yield 'second'
    }

    const collected: string[] = []
    let caught: unknown
    try {
      for await (const chunk of wrapStreamWithWatchdog(
        (sig) => stallsAfterFirst(sig),
        undefined,
        60,
        'TEST_TIMEOUT',
        'test',
        5_000,
      )) {
        collected.push(chunk)
      }
    } catch (err) {
      caught = err
    }

    expect(collected).toEqual(['first'])
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('TIMEOUT')
    expect((caught as LlmError).message).toContain('stream idle timeout after 60ms')
    expect((caught as LlmError).message).not.toContain('before the first chunk')
  })

  it('names the first-value window when nothing arrives at all', async () => {
    let abortReason: unknown
    async function* neverAnswers(signal: AbortSignal): AsyncIterable<string> {
      signal.addEventListener('abort', () => { abortReason = signal.reason })
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2_000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(signal.reason)
        })
      })
      yield 'never'
    }

    let caught: unknown
    try {
      for await (const _chunk of wrapStreamWithWatchdog(neverAnswers, undefined, 60, 'TEST_TIMEOUT', 'test', 120)) {
      }
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('TIMEOUT')
    expect((caught as LlmError).message).toContain('stream idle timeout after 120ms before the first chunk')
    expect(abortReason).toMatchObject({ code: 'TEST_TIMEOUT', timeoutMs: 120 })
  })

  async function settleWithin(promise: Promise<unknown>, ms: number): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const guard = new Promise<'CLEANUP_HUNG'>((resolve) => {
      timer = setTimeout(() => { resolve('CLEANUP_HUNG') }, ms)
    })
    try {
      return await Promise.race([promise, guard])
    } finally {
      clearTimeout(timer)
    }
  }

  it('does not await a stuck iterator return after a source failure', async () => {
    let returnCalled = false
    const iterator: AsyncIterator<string> = {
      next: () => Promise.reject(new Error('source failed')),
      return: () => {
        returnCalled = true
        return new Promise<IteratorResult<string>>(() => {})
      },
    }
    const source = (): AsyncIterable<string> => ({
      [Symbol.asyncIterator]: () => iterator,
    })
    const run = (async () => {
      try {
        for await (const _chunk of wrapStreamWithWatchdog(source, undefined, 1_000, 'TEST_TIMEOUT', 'test')) {
        }
      } catch (error) {
        return error
      }
    })()

    const outcome = await settleWithin(run, 100)
    expect(returnCalled).toBe(true)
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toBe('source failed')
  })

  itDeadlineRace('settles an abandoned demand without awaiting its queued cleanup', async () => {
    async function* abandoned(_signal: AbortSignal): AsyncIterable<string> {
      yield 'first'
      await new Promise(() => {})
    }
    const collected: string[] = []
    const run = (async () => {
      try {
        for await (const chunk of wrapStreamWithWatchdog(abandoned, undefined, 30, 'TEST_TIMEOUT', 'test')) {
          collected.push(chunk)
        }
      } catch (error) {
        return error
      }
    })()

    const outcome = await settleWithin(run, 250)
    expect(collected).toEqual(['first'])
    expect(outcome).toBeInstanceOf(LlmError)
    expect((outcome as LlmError).code).toBe('TIMEOUT')
  })
})
