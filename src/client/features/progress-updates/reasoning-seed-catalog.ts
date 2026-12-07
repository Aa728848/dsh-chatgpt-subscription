/** Reads the host's reasoning-seed catalog; validation only, no client-side capability rules. */
import {
  REASONING_SEED_ROUTES_RELATIVE_PATH,
  isReasoningSeedProviderInfo,
  isReasoningSeedRouteOption,
  reasoningSeedTargetKey,
  type ReasoningSeedProviderInfo,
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

/** 旧宿主不返回供应商清单时得到空数组，设置页退回用供应商 id 显示。 */
export function parseReasoningSeedProvidersResponse(body: unknown): ReasoningSeedProviderInfo[] {
  if (typeof body !== 'object' || body === null) return []
  const providers = (body as { providers?: unknown }).providers
  if (!Array.isArray(providers)) return []
  const seen = new Set<string>()
  const out: ReasoningSeedProviderInfo[] = []
  for (const entry of providers) {
    if (!isReasoningSeedProviderInfo(entry)) continue
    const id = entry.id.trim()
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: entry.name.trim() === '' ? id : entry.name.trim(), state: entry.state })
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
  /** 每次响应同步供应商状态，已关闭线路上的已保存路线据此显示真实名称。 */
  readonly onProviders?: (providers: readonly ReasoningSeedProviderInfo[]) => void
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
      options.onProviders?.(parseReasoningSeedProvidersResponse(body))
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

/**
 * 浏览器记住见过的供应商与模型显示名：内置供应商关闭后宿主无法再给出名称，
 * 已保存路线仍按用户熟悉的名称显示。只存名称，不含凭据。
 */
export const REASONING_SEED_NAME_MEMORY_KEY = 'dsh-chatgpt-subscription:reasoning-seed-names'

/** 名称记忆的条目上限，超出时丢弃最早写入的条目。 */
export const REASONING_SEED_NAME_MEMORY_LIMIT = 200

export interface ReasoningSeedNameMemory {
  readonly providers: Readonly<Record<string, string>>
  /** 以 `reasoningSeedTargetKey` 为键。 */
  readonly models: Readonly<Record<string, string>>
}

function nameStorage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined
  } catch {
    // Storage access can throw in sandboxed or privacy-restricted frames.
    return undefined
  }
}

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  for (const [key, name] of Object.entries(value as Record<string, unknown>)) {
    if (typeof name === 'string' && name.trim() !== '') out[key] = name
  }
  return out
}

function trimRecord(record: Record<string, string>): Record<string, string> {
  const entries = Object.entries(record)
  return Object.fromEntries(entries.slice(Math.max(0, entries.length - REASONING_SEED_NAME_MEMORY_LIMIT)))
}

export function readReasoningSeedNames(): ReasoningSeedNameMemory {
  try {
    const raw = nameStorage()?.getItem(REASONING_SEED_NAME_MEMORY_KEY)
    if (raw === null || raw === undefined) return { providers: {}, models: {} }
    const parsed = JSON.parse(raw) as { providers?: unknown; models?: unknown }
    return { providers: stringRecord(parsed.providers), models: stringRecord(parsed.models) }
  } catch {
    return { providers: {}, models: {} }
  }
}

/** 合并本次目录里的名称并写回；写入失败时仍返回合并结果供本次渲染使用。 */
export function rememberReasoningSeedNames(routes: readonly ReasoningSeedRouteOption[]): ReasoningSeedNameMemory {
  const current = readReasoningSeedNames()
  if (routes.length === 0) return current
  const providers: Record<string, string> = { ...current.providers }
  const models: Record<string, string> = { ...current.models }
  for (const route of routes) {
    const provider = route.provider.trim().toLowerCase()
    const key = reasoningSeedTargetKey(route)
    // Re-insert so recently seen names survive trimming.
    delete providers[provider]
    providers[provider] = route.providerName
    delete models[key]
    models[key] = route.modelName
  }
  const next = { providers: trimRecord(providers), models: trimRecord(models) }
  try {
    nameStorage()?.setItem(REASONING_SEED_NAME_MEMORY_KEY, JSON.stringify(next))
  } catch {
    // Quota or privacy mode: the names still serve this render.
  }
  return next
}
