import { afterEach, describe, expect, it, vi } from 'vitest'
import { adapterHarness, drain, options, sseResponse } from './copilot-adapter-harness.ts'

/**
 * Only this window is shortened. The watchdog itself stays real: shortening the
 * watchdog would prove nothing about whether transport activity resets it.
 */
vi.mock('../../../src/host/common/idle-watchdog.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  STREAM_IDLE_TIMEOUT_MS: 250,
}))

/** Heartbeats must be far shorter than the window, or one slow machine fails a green case. */
const HEARTBEAT_GAP_MS = 40
/** A comment-only frame: the connection is alive, the parser emits nothing. */
const HEARTBEAT = ': ping\n\n'

/**
 * A body that hands out bytes on a real timeline and honours abort.
 *
 * The watchdog only *notifies* through its signal, so a body that ignored abort
 * would leave the silence case hanging instead of proving the timeout fires.
 */
function scheduledBody(
  signal: AbortSignal | null | undefined,
  plan: ReadonlyArray<{ text: string; afterMs: number }>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => {
        stop()
        try { controller.error(new Error('aborted')) } catch { /* already settled */ }
      }, { once: true })
      let index = 0
      const pump = (): void => {
        if (signal?.aborted === true) { stop(); return }
        const next = plan[index]
        index += 1
        if (next === undefined) { controller.close(); return }
        if (next.text !== '') controller.enqueue(encoder.encode(next.text))
        timer = setTimeout(pump, next.afterMs)
      }
      pump()
    },
    cancel() { stop() },
  })
}

function fetchWith(signalHolder?: { signal?: AbortSignal | null }, plan?: ReadonlyArray<{ text: string; afterMs: number }>): typeof fetch {
  return (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => (
    new Response(scheduledBody(init?.signal, plan ?? []), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  )) as typeof fetch
}

afterEach(() => { vi.restoreAllMocks() })

describe('Copilot stream idle watchdog', () => {
  it('survives a heartbeat-only run that produces no chunk for four window widths', async () => {
    // 20 x 40ms = 800ms of pure heartbeats, then one completion: 3.2x the 250ms window.
    const plan = [
      ...Array.from({ length: 20 }, () => ({ text: HEARTBEAT, afterMs: HEARTBEAT_GAP_MS })),
      { text: 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n', afterMs: 0 },
      { text: 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n', afterMs: 0 },
      { text: 'data: [DONE]\n\n', afterMs: 0 },
    ]
    const harness = adapterHarness(fetchWith(undefined, plan))
    expect(await drain(harness.adapter.stream(options()))).toBe('ok')
  })

  it('fails a truly silent stream with the idle-timeout code instead of hanging', async () => {
    // One heartbeat, then nothing: the connection is open and dead.
    const harness = adapterHarness(fetchWith(undefined, [{ text: HEARTBEAT, afterMs: 5_000 }]))
    const failure = await drain(harness.adapter.stream(options())).then(() => null, (error: unknown) => error as { code?: string; message: string })
    expect(failure).not.toBeNull()
    expect(failure?.code).toBe('TIMEOUT')
    expect(failure?.message).toContain('stream idle timeout')
  })
})

describe('Copilot transport carries the line name into its timeout message', () => {
  it('names the line so a support report can be tied to it', async () => {
    const harness = adapterHarness(fetchWith(undefined, [{ text: '', afterMs: 5_000 }]))
    const failure = await drain(harness.adapter.stream(options())).then(() => null, (error: unknown) => error as { message: string })
    expect(failure?.message).toContain('GitHub Copilot')
  })
})
