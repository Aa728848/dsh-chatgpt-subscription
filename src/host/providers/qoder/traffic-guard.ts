/**
 * Qoder 生成请求的每账号串行闸门。
 *
 * 上游按账号维护前缀缓存和队列；同一账号并发多个生成请求既容易把队列推深，也会让
 * 两个请求争抢同一段缓存。这里只在**生成路径**上串行：目录、额度等旁路请求不排队。
 *
 * 等待有上限，超时 fail-open（与 qoder2api-hub 的本地整形语义一致）；这不是上游
 * 容量承诺，只是减少自己制造并发的本地保护。
 */
import { createHash } from 'node:crypto'

export interface QoderTrafficGuardOptions {
  /** 每账号同时允许的生成请求数；默认 1。 */
  maxConcurrency?: number
  /** 同一账号两次请求开始之间的最小间隔；默认 400ms。 */
  minGapMs?: number
  /** 排队等待上限；默认 30 秒，超时放行。 */
  waitMs?: number
}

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

function accountKey(headers: ConstructorParameters<typeof Headers>[0] | undefined): string {
  const auth = new Headers(headers).get('authorization')
  return auth === null ? 'anonymous' : createHash('sha256').update(auth).digest('hex').slice(0, 16)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 包一层 fetch：生成请求按账号串行并保持最小间隔，响应体关闭后才释放槽位。
 */
export function createQoderTrafficGuardFetch(
  baseFetch: typeof fetch,
  options: QoderTrafficGuardOptions = {},
): typeof fetch {
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? envNumber('DSH_QODER_MAX_CONCURRENCY', 1)))
  const minGapMs = Math.max(0, options.minGapMs ?? envNumber('DSH_QODER_MIN_GAP_MS', 400))
  const waitMs = Math.max(0, options.waitMs ?? envNumber('DSH_QODER_GUARD_WAIT_MS', 30_000))
  const active = new Map<string, number>()
  const lastStarted = new Map<string, number>()
  const waiters = new Map<string, Array<() => void>>()

  async function acquire(key: string): Promise<() => void> {
    const started = Date.now()
    while ((active.get(key) ?? 0) >= maxConcurrency) {
      const remaining = waitMs - (Date.now() - started)
      if (remaining <= 0) return () => undefined
      await new Promise<void>((resolve) => {
        const queue = waiters.get(key) ?? []
        const timer = setTimeout(() => {
          const index = queue.indexOf(wake)
          if (index >= 0) queue.splice(index, 1)
          resolve()
        }, remaining)
        const wake = (): void => { clearTimeout(timer); resolve() }
        queue.push(wake)
        waiters.set(key, queue)
      })
    }
    const gap = minGapMs - (Date.now() - (lastStarted.get(key) ?? 0))
    if (gap > 0) await delay(gap)
    active.set(key, (active.get(key) ?? 0) + 1)
    lastStarted.set(key, Date.now())
    let released = false
    return () => {
      if (released) return
      released = true
      active.set(key, Math.max(0, (active.get(key) ?? 1) - 1))
      const queue = waiters.get(key)
      const wake = queue?.shift()
      if (wake !== undefined) wake()
    }
  }

  return async function guardedFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
    if (!isGenerationRequest(input, init)) return baseFetch(input, init)
    const release = await acquire(accountKey(init?.headers))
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

