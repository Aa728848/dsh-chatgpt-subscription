import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { LlmError } from '@deepseek-ai/dsh-llm'

/**
 * Stall deadline inside undici's 300 s HTTP/2 deadline; otherwise transport wins and
 * the turn pays five minutes. Two minutes sits above measured 65 s first-chunk and
 * 6.4 s gaps; headers pulse so prefill is budgeted separately.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

/**
 * Single home for the budget six provider `types.ts` files share; lines with a
 * different budget, such as Ollama, still say so locally.
 */
export const STREAM_IDLE_TIMEOUT_MS = DEFAULT_STREAM_IDLE_TIMEOUT_MS

/**
 * Whether this signal was aborted by a stream idle watchdog rather than by its caller. The watchdog
 * aborts with a reason carrying its code, and that reason survives the `AbortSignal.any` fusion the
 * stream source receives.
 */
export function abortedByIdleTimeout(signal: AbortSignal, code: string = STREAM_IDLE_TIMEOUT_CODE): boolean {
  return signal.aborted && timeoutOf(signal, code) !== undefined
}

/**
 * Activity means transport bytes, not parser output: filtering, buffering and
 * truncation change what is shown, not whether the connection is alive.
 */
export interface StreamActivity {
  pulse(): void
}

export type WatchdogSource<T> = (signal: AbortSignal, activity: StreamActivity) => AsyncIterable<T>

interface WatchdogPhase {
  readonly watchdog: ReturnType<typeof idleWatchdog>
  readonly budgetMs: number
  /** This window covers only before the first value; the timeout message must say so. */
  readonly beforeFirstValue: boolean
}

/**
 * The two windows must be distinguishable in the error text: before first frame
 * means the model is still thinking and may deserve a wider budget; after first
 * frame means the stream stalled and should be retried.
 */
function idleTimeoutError(providerTag: string, phase: WatchdogPhase, cause?: unknown): LlmError {
  const message = phase.beforeFirstValue
    ? `${providerTag} stream idle timeout after ${phase.budgetMs}ms before the first chunk`
    : `${providerTag} stream idle timeout after ${phase.budgetMs}ms`
  return cause === undefined
    ? new LlmError(message, 'TIMEOUT')
    : new LlmError(message, 'TIMEOUT', { cause })
}

/**
 * Reset between chunks and fail with a TIMEOUT LlmError. firstValueTimeoutMs gives
 * prefill a separate window, then timeoutMs resumes; omitting it keeps one window.
 */
export async function* wrapStreamWithWatchdog<T>(
  source: WatchdogSource<T>,
  upstreamSignal: AbortSignal | undefined,
  timeoutMs: number = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  timeoutCode: string = STREAM_IDLE_TIMEOUT_CODE,
  providerTag: string = 'llm',
  firstValueTimeoutMs?: number,
): AsyncIterable<T> {
  const consumer = new AbortController()
  const upstream = upstreamSignal === undefined
    ? consumer.signal
    : AbortSignal.any([upstreamSignal, consumer.signal])
  const phases: WatchdogPhase[] = firstValueTimeoutMs === undefined || firstValueTimeoutMs === timeoutMs
    ? [{ watchdog: idleWatchdog(upstream, timeoutMs, timeoutCode), budgetMs: timeoutMs, beforeFirstValue: false }]
    : [
      {
        watchdog: idleWatchdog(upstream, firstValueTimeoutMs, timeoutCode),
        budgetMs: firstValueTimeoutMs,
        beforeFirstValue: true,
      },
      { watchdog: idleWatchdog(upstream, timeoutMs, timeoutCode), budgetMs: timeoutMs, beforeFirstValue: false },
    ]
  // Fuse both windows' signals into the transport: either deadline must abort.
  // Signals are fixed at source construction, so build both up front.
  const signal = phases.length === 1
    ? phases[0]!.watchdog.signal
    : AbortSignal.any([upstream, ...phases.map((phase) => phase.watchdog.signal)])
  let active = 0
  // A narrower function assigns to a wider signature, so old single-argument
  // callers still compile while lines needing transport activity can receive it.
  const activity: StreamActivity = { pulse: () => { phases[active]!.watchdog.pulse() } }
  const iterator = source(signal, activity)[Symbol.asyncIterator]()
  /** The window that fired; check both, since it may not be the waiting one. */
  const expired = (): WatchdogPhase | undefined =>
    phases.find((phase) => timeoutOf(phase.watchdog.signal, timeoutCode) !== undefined)

  let exhausted = false
  try {
    while (true) {
      const result = await phases[active]!.watchdog.next(iterator)
      const stalled = expired()
      if (stalled !== undefined) throw idleTimeoutError(providerTag, stalled)
      if (result.done) {
        exhausted = true
        return
      }
      if (active === 0 && phases.length > 1) {
        // First value arrived; this window is done and chunk-gap timing takes over.
        phases[0]!.watchdog[Symbol.dispose]()
        active = 1
      }
      yield result.value
    }
  } catch (error) {
    const stalled = expired()
    if (stalled !== undefined) throw idleTimeoutError(providerTag, stalled, error)
    if (upstreamSignal?.aborted) {
      throw new LlmError(`${providerTag} request aborted by caller`, 'ABORTED', { cause: error })
    }
    throw error
  } finally {
    consumer.abort(`${providerTag} stream consumer stopped`)
    if (!exhausted) {
      // An abandoned demand can stay pending forever; awaiting the generator's queued
      // return would re-hang the outcome the deadline just settled.
      void iterator.return?.(undefined).catch(() => {})
    }
    for (const phase of phases) phase.watchdog[Symbol.dispose]()
  }
}
