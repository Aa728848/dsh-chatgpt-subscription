import type { StreamChunk } from '@deepseek-ai/dsh-llm'

export const KIMI_STREAM_SMOOTHING_DEFAULTS = {
  intervalMs: 30,
  maxBurstDelayMs: 1_200,
  maxDeltaChars: 32,
} as const

export interface KimiStreamSmoothingOptions {
  readonly intervalMs?: number
  readonly maxBurstDelayMs?: number
  /** Maximum UTF-16 code units per emitted visible delta. */
  readonly maxDeltaChars?: number
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly wait?: (ms: number, signal: AbortSignal | undefined) => Promise<void>
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Kimi Code stream aborted', 'AbortError')
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal)
}

function waitAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(abortReason(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function nonNegativeOption(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved < 0) throw new RangeError(`${name} must be a finite non-negative number`)
  return resolved
}

function positiveIntegerOption(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new RangeError(`${name} must be a positive safe integer`)
  return resolved
}

function* splitText(text: string, maxChars: number): Generator<string> {
  if (text.length <= maxChars) {
    yield text
    return
  }
  let part = ''
  let partLength = 0
  for (const character of text) {
    if (part !== '' && partLength + character.length > maxChars) {
      yield part
      part = ''
      partLength = 0
    }
    part += character
    partLength += character.length
  }
  if (part !== '') yield part
}

/** Deployment kill switch; adapter callers can also disable smoothing directly. */
export function resolveKimiStreamSmoothing(
  env: Readonly<Record<string, string | undefined>> = process.env,
): KimiStreamSmoothingOptions | false {
  const value = env.DSH_KIMI_CODE_STREAM_SMOOTHING?.trim().toLowerCase()
  return value === '0' || value === 'false' || value === 'off' || value === 'no' ? false : {}
}

/**
 * Pace only visible deltas that arrive faster than the display cadence. The delay
 * budget prevents a large upstream burst from accumulating unbounded presentation
 * latency; all other chunks retain their original protocol shape and ordering.
 */
export async function* smoothKimiCodeStream(
  source: AsyncIterable<StreamChunk>,
  options: KimiStreamSmoothingOptions = {},
): AsyncGenerator<StreamChunk> {
  const intervalMs = nonNegativeOption(options.intervalMs, KIMI_STREAM_SMOOTHING_DEFAULTS.intervalMs, 'intervalMs')
  const maxBurstDelayMs = nonNegativeOption(
    options.maxBurstDelayMs,
    KIMI_STREAM_SMOOTHING_DEFAULTS.maxBurstDelayMs,
    'maxBurstDelayMs',
  )
  const maxDeltaChars = positiveIntegerOption(
    options.maxDeltaChars,
    KIMI_STREAM_SMOOTHING_DEFAULTS.maxDeltaChars,
    'maxDeltaChars',
  )
  const now = options.now ?? Date.now
  const wait = options.wait ?? waitAbortable
  let lastDisplayAt = Number.NEGATIVE_INFINITY
  let remainingBurstDelayMs = maxBurstDelayMs

  for await (const chunk of source) {
    throwIfAborted(options.signal)
    if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') {
      yield chunk
      continue
    }
    if (chunk.text === '') {
      yield chunk
      continue
    }

    // A wait caused by the smoother must not replenish its own burst budget.
    if (now() - lastDisplayAt >= intervalMs) remainingBurstDelayMs = maxBurstDelayMs

    for (const text of splitText(chunk.text, maxDeltaChars)) {
      throwIfAborted(options.signal)
      const sinceLastDisplayMs = Math.max(0, now() - lastDisplayAt)
      const scheduledWaitMs = Math.max(0, intervalMs - sinceLastDisplayMs)
      const waitMs = Math.min(scheduledWaitMs, remainingBurstDelayMs)
      if (waitMs > 0) {
        await wait(waitMs, options.signal)
        remainingBurstDelayMs -= waitMs
      }
      yield { ...chunk, text }
      lastDisplayAt = now()
    }
  }
}
