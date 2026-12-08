import { createHash } from 'node:crypto'

export interface QoderTrafficGuardOptions {
  maxConcurrency?: number
  minGapMs?: number
  /** 本地等待上限；超时 fail-open，避免把首字耗在本地队列。 */
  waitMs?: number
}

export const QODER_GUARD_DEFAULT_MAX_CONCURRENCY = 2
export const QODER_GUARD_DEFAULT_WAIT_MS = 2_000

const GENERATION_PATHS = ['/algo/api/v2/service/pro/sse/agent_chat_generation', '/model/v1/chat/completions']

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function isGenerationRequest(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): boolean {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const path = (() => { try { return new URL(url).pathname } catch { return url } })()
  if (!GENERATION_PATHS.some((segment) => path.includes(segment))) return false
  return (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase() === 'POST'
}

function accountKey(input: Parameters<typeof fetch>[0], headers: ConstructorParameters<typeof Headers>[0] | undefined): string {
  const uid = new Headers(headers).get('cosy-user')?.trim()
  if (uid) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const host = (() => { try { return new URL(url).host } catch { return '' } })()
    return host + '|' + uid
  }
  const auth = new Headers(headers).get('authorization')
  return auth === null ? 'anonymous' : createHash('sha256').update(auth).digest('hex').slice(0, 16)
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal)
    const onAbort = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createQoderTrafficGuardFetch(
  baseFetch: typeof fetch,
  options: QoderTrafficGuardOptions = {},
): typeof fetch {
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? envNumber('DSH_QODER_MAX_CONCURRENCY', QODER_GUARD_DEFAULT_MAX_CONCURRENCY)))
  const minGapMs = Math.max(0, options.minGapMs ?? envNumber('DSH_QODER_MIN_GAP_MS', 400))
  const waitMs = Math.max(0, options.waitMs ?? envNumber('DSH_QODER_GUARD_WAIT_MS', QODER_GUARD_DEFAULT_WAIT_MS))
  const active = new Map<string, number>()
  const lastStarted = new Map<string, number>()
  const waiters = new Map<string, Array<() => void>>()

  async function acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    const started = Date.now()
    while ((active.get(key) ?? 0) >= maxConcurrency) {
      throwIfAborted(signal)
      const remaining = waitMs - (Date.now() - started)
      if (remaining <= 0) return () => undefined
      await new Promise<void>((resolve, reject) => {
        const queue = waiters.get(key) ?? []
        const cleanup = (): void => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          const index = queue.indexOf(wake)
          if (index >= 0) queue.splice(index, 1)
          if (queue.length === 0) waiters.delete(key)
        }
        const wake = (): void => { cleanup(); resolve() }
        const onAbort = (): void => { cleanup(); reject(signal?.reason ?? new DOMException('Aborted', 'AbortError')) }
        const timer = setTimeout(() => { cleanup(); resolve() }, remaining)
        queue.push(wake)
        waiters.set(key, queue)
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) {
          cleanup()
          throw signal.reason ?? new DOMException('Aborted', 'AbortError')
        }
      })
    }
    throwIfAborted(signal)
    // Reserve the slot before awaiting minGapMs so concurrent callers cannot slip past maxConcurrency.
    active.set(key, (active.get(key) ?? 0) + 1)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      active.set(key, Math.max(0, (active.get(key) ?? 1) - 1))
      const wake = waiters.get(key)?.shift()
      if (wake !== undefined) wake()
    }
    try {
      const gap = minGapMs - (Date.now() - (lastStarted.get(key) ?? 0))
      if (gap > 0) await delay(gap, signal)
      throwIfAborted(signal)
      lastStarted.set(key, Date.now())
    } catch (error) {
      release()
      throw error
    }
    return release
  }

  return async function guardedFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
    if (!isGenerationRequest(input, init)) return baseFetch(input, init)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const release = await acquire(accountKey(input, init?.headers), signal)
    try {
      const response = await baseFetch(input, init)
      if (response.body === null) { release(); return response }
      const reader = response.body.getReader()
      let done = false
      const finish = (): void => { if (!done) { done = true; release() } }
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read()
            if (next.done) { finish(); controller.close() }
            else controller.enqueue(next.value)
          } catch (error) { finish(); controller.error(error) }
        },
        async cancel(reason) { finish(); await reader.cancel(reason) },
      })
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
    } catch (error) {
      release()
      throw error
    }
  } as typeof fetch
}
