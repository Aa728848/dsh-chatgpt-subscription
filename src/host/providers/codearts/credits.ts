/** CodeArts credit quota parsing and per-account cache. */
import type { PoolAccountQuotaDto } from '../../../shared/account-pool-contracts.ts'
import type { CodeartsCredentials } from './token-store.ts'
import { fetchSignedCodeartsJson } from './http.ts'
import { CODEARTS_SNAP_HOST, CODEARTS_STATISTICS_PATH } from './types.ts'

export interface CodeartsCreditSnapshot {
  planName: string
  total: number
  used: number
  remain: number
  expiring: number
  periodEnd: string | null
  fetchedAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function asString(value: unknown): string { return typeof value === 'string' ? value : '' }
function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}
function metricNamed(raw: unknown, name: string): Record<string, unknown> | undefined {
  if (!Array.isArray(raw)) return undefined
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (asString(item.name) === name) return item
  }
  return undefined
}

/** Undefined means the payload carries no usable credit metrics, not a zero balance. */
export function parseCodeartsCredits(value: unknown): CodeartsCreditSnapshot | undefined {
  if (!isRecord(value) || !Array.isArray(value.metrics)) return undefined
  const metric = metricNamed(value.metrics, 'usageTotalPackageCredit')
  if (metric === undefined) return undefined
  const total = nonNegative(metric.package_credit_amount)
  const used = nonNegative(metric.package_credit_used)
  const remain = nonNegative(metric.package_credit_remain)
  if (total === undefined && used === undefined && remain === undefined) return undefined
  const pkg = isRecord(value.package) ? value.package : {}
  return {
    planName: asString(pkg.package_name_cn) || asString(pkg.package_name_en),
    total: total ?? 0, used: used ?? 0, remain: remain ?? 0,
    expiring: nonNegative(metric.package_credit_expiring_amount) ?? 0,
    periodEnd: asString(value.end_date) || null,
    fetchedAt: Date.now(),
  }
}

export function codeartsCreditQuota(snapshot: CodeartsCreditSnapshot): PoolAccountQuotaDto | undefined {
  if (snapshot.total <= 0) return undefined
  const usedPercent = Math.max(0, Math.min(100, snapshot.used / snapshot.total * 100))
  return {
    windows: [{ label: '积分', usedPercent }],
    fetchedAt: snapshot.fetchedAt,
  }
}

export async function fetchCodeartsCredits(
  credentials: CodeartsCredentials,
  options: { fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<CodeartsCreditSnapshot> {
  const payload = await fetchSignedCodeartsJson(
    credentials, CODEARTS_SNAP_HOST + CODEARTS_STATISTICS_PATH,
    { fetchFn: options.fetchFn, signal: options.signal },
  )
  const snapshot = parseCodeartsCredits(payload)
  if (snapshot === undefined) throw new Error('CodeArts statistics response carries no credit metrics')
  return snapshot
}

const CACHE_TTL_MS = 60_000
const FAILURE_TTL_MS = 15_000
interface CacheEntry { snapshot?: CodeartsCreditSnapshot; error?: string; at: number }
const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<CodeartsCreditSnapshot>>()

export function getCachedCodeartsQuota(accountId: string): PoolAccountQuotaDto | undefined {
  const entry = cache.get(accountId)
  if (entry?.snapshot === undefined) return undefined
  return codeartsCreditQuota(entry.snapshot)
}
export function getCachedCodeartsPlanName(accountId: string): string | undefined {
  const name = cache.get(accountId)?.snapshot?.planName
  return name === undefined || name === '' ? undefined : name
}
export function getCachedCodeartsError(accountId: string): string | undefined { return cache.get(accountId)?.error }

export async function readCodeartsCredits(
  accountId: string, credentials: CodeartsCredentials,
  options: { fetchFn?: typeof fetch; signal?: AbortSignal; force?: boolean } = {},
): Promise<CodeartsCreditSnapshot> {
  const now = Date.now()
  const cached = cache.get(accountId)
  if (options.force !== true && cached !== undefined) {
    const ttl = cached.snapshot === undefined ? FAILURE_TTL_MS : CACHE_TTL_MS
    if (now - cached.at < ttl) {
      if (cached.snapshot !== undefined) return cached.snapshot
      throw new Error(cached.error ?? 'CodeArts quota read recently failed')
    }
  }
  const existing = inflight.get(accountId)
  if (existing !== undefined) return existing
  const pending = fetchCodeartsCredits(credentials, options)
    .then(snapshot => { cache.set(accountId, { snapshot, at: Date.now() }); return snapshot })
    .catch(error => {
      cache.set(accountId, { error: error instanceof Error ? error.message : String(error), at: Date.now() })
      throw error
    })
    .finally(() => { inflight.delete(accountId) })
  inflight.set(accountId, pending)
  return pending
}
export function resetCodeartsCreditCache(): void { cache.clear(); inflight.clear() }

