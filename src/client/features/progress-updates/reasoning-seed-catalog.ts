/** Reads the host's reasoning-seed catalog; validation only, no client-side capability rules. */
import {
  REASONING_SEED_ROUTES_RELATIVE_PATH,
  isReasoningSeedRouteOption,
  reasoningSeedTargetKey,
  type ReasoningSeedRouteOption,
} from '../../../shared/reasoning-seed-models.ts'

/** Bad entries are dropped rather than failing the whole settings page. */
export function parseReasoningSeedRoutesResponse(body: unknown): ReasoningSeedRouteOption[] {
  if (typeof body !== 'object' || body === null) return []
  const routes = (body as { routes?: unknown }).routes
  if (!Array.isArray(routes)) return []
  const seen = new Set<string>()
  const out: ReasoningSeedRouteOption[] = []
  for (const entry of routes) {
    if (!isReasoningSeedRouteOption(entry)) continue
    const key = reasoningSeedTargetKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider: entry.provider,
      providerName: entry.providerName,
      model: entry.model,
      modelName: entry.modelName,
      ...(entry.family === undefined ? {} : { family: entry.family }),
      legacyDefault: entry.legacyDefault,
    })
  }
  return out
}

/** Catalog request cap so a stuck upstream still leaves the loading state. */
export const REASONING_SEED_CATALOG_TIMEOUT_MS = 20_000

/** 目录仍在后台预热时的重试间隔；每次 HTTP 请求本身保持短响应。 */
export const REASONING_SEED_CATALOG_POLL_INTERVAL_MS = 100

function hasPendingCatalog(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const pending = (body as { pending?: unknown }).pending
  return Array.isArray(pending) && pending.length > 0
}

export interface ReasoningSeedCatalogFetchOptions {
  readonly pollIntervalMs?: number
  /** 每次响应都上报当前可用目录，设置页可在慢线路完成前先展示已有路线。 */
  readonly onRoutes?: (routes: readonly ReasoningSeedRouteOption[]) => void
}

export async function fetchReasoningSeedRoutes(
  fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch,
  options: ReasoningSeedCatalogFetchOptions = {},
): Promise<readonly ReasoningSeedRouteOption[]> {
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable')
  const controller = new AbortController()
  let timeout: ReturnType<typeof globalThis.setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = globalThis.setTimeout(() => {
      controller.abort()
      reject(new Error('reasoning seed catalog timed out'))
    }, REASONING_SEED_CATALOG_TIMEOUT_MS)
  })
  const pollIntervalMs = options.pollIntervalMs ?? REASONING_SEED_CATALOG_POLL_INTERVAL_MS
  try {
    for (;;) {
      const response = await Promise.race([
        fetchImpl(REASONING_SEED_ROUTES_RELATIVE_PATH, {
          method: 'GET',
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
          signal: controller.signal,
        }),
        deadline,
      ])
      if (!response.ok) throw new Error(`reasoning seed catalog returned ${response.status}`)
      const body: unknown = await Promise.race([response.json(), deadline])
      const routes = parseReasoningSeedRoutesResponse(body)
      options.onRoutes?.(routes)
      if (!hasPendingCatalog(body)) return routes
      await Promise.race([
        new Promise<void>((resolve) => { globalThis.setTimeout(resolve, pollIntervalMs) }),
        deadline,
      ])
    }
  } finally {
    if (timeout !== undefined) globalThis.clearTimeout(timeout)
  }
}
