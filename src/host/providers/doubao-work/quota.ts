/** Quota-summary decoding and account-scoped cached reads for Doubao Work. */
import type { DoubaoWorkQuotaDto, DoubaoWorkQuotaWindowDto } from '../../../shared/doubao-work-contracts.ts'
import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { DoubaoWorkClient, type DoubaoWorkFetch } from './client.ts'
import type { DoubaoWorkCredentials } from './token-store.ts'
import type { DoubaoWorkAccountPool } from './account-pool.ts'
import { QUOTA_CACHE_TTL_MS } from './types.ts'
import { doubaoWorkText, type DoubaoWorkMessageKey } from './messages.ts'

interface QuotaSection {
  readonly key: string
  readonly label: string
  readonly incentive: boolean
}

interface QuotaSectionDefinition {
  readonly key: string
  readonly labelKey: DoubaoWorkMessageKey
  readonly incentive: boolean
}

/** The three pools the public implementation reads in display order. */
export const DOUBAO_WORK_QUOTA_SECTIONS: readonly QuotaSection[] = Object.freeze(
  ([
    { key: 'window_limit_section', labelKey: 'quota.section.subscription', incentive: false },
    { key: 'incentive_quota_section', labelKey: 'quota.section.incentive', incentive: true },
    { key: 'enterprise_window_limit_section', labelKey: 'quota.section.enterprise', incentive: false },
  ] satisfies QuotaSectionDefinition[]).map((definition) => Object.freeze({
    key: definition.key,
    incentive: definition.incentive,
    get label(): string { return doubaoWorkText(definition.labelKey) },
  })),
)

interface DoubaoWorkQuotaCacheEntry {
  readonly quota: DoubaoWorkQuotaDto
  readonly storedAt: number
}

const quotaCache = new Map<string, DoubaoWorkQuotaCacheEntry>()

export function getCachedDoubaoWorkQuota(
  accountId: string | undefined,
  now?: number,
): DoubaoWorkQuotaDto | undefined {
  if (accountId === undefined) return undefined
  const entry = quotaCache.get(accountId)
  if (entry === undefined) return undefined
  const current = now ?? Date.now()
  // Runtime reads expire from cache insertion. An explicit clock (used by the
  // quota service and tests) also evaluates the snapshot's own fetchedAt so an
  // already-stale observation cannot be kept alive merely by remembering it.
  const stale = current - entry.storedAt >= QUOTA_CACHE_TTL_MS
    || (now !== undefined && doubaoWorkQuotaIsStale(entry.quota, current))
  if (stale) {
    quotaCache.delete(accountId)
    return undefined
  }
  return entry.quota
}

export function rememberDoubaoWorkQuota(
  accountId: string,
  quota: DoubaoWorkQuotaDto,
  storedAt = Date.now(),
): void {
  quotaCache.set(accountId, { quota, storedAt })
}

export function clearDoubaoWorkQuotaCache(accountId?: string): void {
  if (accountId === undefined) quotaCache.clear()
  else quotaCache.delete(accountId)
}

export function doubaoWorkQuotaIsStale(quota: DoubaoWorkQuotaDto | undefined, now = Date.now()): boolean {
  return quota === undefined || now - quota.fetchedAt >= QUOTA_CACHE_TTL_MS
}

function amount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.replaceAll(',', '').replaceAll(' ', ''))
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return undefined
}

function epochMs(value: unknown): number | null {
  const raw = amount(value)
  if (raw === undefined || raw <= 0) return null
  const ms = raw < 1_000_000_000_000 ? raw * 1000 : raw
  return Number.isFinite(ms) ? ms : null
}

function sectionExhausted(section: Record<string, unknown>): boolean {
  if (section.usage_exhausted === true) return true
  const groups = Array.isArray(section.window_limit_groups) ? section.window_limit_groups : []
  for (const group of groups) {
    if (!isRecord(group)) continue
    const windows = Array.isArray(group.window_limits) ? group.window_limits : []
    for (const window of windows) {
      if (!isRecord(window)) continue
      const used = amount(window.used_amount)
      const total = amount(window.total_amount)
      if (used !== undefined && total !== undefined && total > 0 && used >= total) return true
      const percent = amount(window.used_percent)
      if (percent !== undefined && percent >= 100) return true
    }
  }
  return false
}

function subscriptionLabel(data: Record<string, unknown>, root: Record<string, unknown>): string | null {
  const subscription = isRecord(data.current_subscription) ? data.current_subscription : undefined
  const display = subscription !== undefined && isRecord(subscription.display) ? subscription.display : undefined
  const base = display === undefined ? undefined
    : typeof display.short_name === 'string' && display.short_name.trim() !== '' ? display.short_name.trim()
      : typeof display.product_name === 'string' && display.product_name.trim() !== '' ? display.product_name.trim()
        : undefined
  if (base === undefined) return null
  const gifted = data.is_membership_gift === true || root.is_membership_gift === true
  const alreadyGift = ['赠送', '(gift)', '(подарок)'].some(marker => base.includes(marker))
  return gifted && !alreadyGift ? base + doubaoWorkText('quota.giftSuffix') : base
}

/**
 * Parse the quota summary without inventing unknown amounts. A window with no
 * usable numeric evidence is omitted; a measured zero remains zero.
 */
export function parseDoubaoWorkQuota(payload: Record<string, unknown>, now = Date.now()): DoubaoWorkQuotaDto {
  const data = isRecord(payload.data) ? payload.data : payload
  const windows: DoubaoWorkQuotaWindowDto[] = []
  const sources: string[] = []
  for (const sectionInfo of DOUBAO_WORK_QUOTA_SECTIONS) {
    const section = data[sectionInfo.key]
    if (!isRecord(section)) continue
    const exhausted = sectionExhausted(section)
    const groups = Array.isArray(section.window_limit_groups) ? section.window_limit_groups : []
    let contributed = false
    for (const group of groups) {
      if (!isRecord(group)) continue
      const featureName = typeof group.feature_group_name === 'string' && group.feature_group_name.trim() !== ''
        ? group.feature_group_name.trim() : sectionInfo.label
      const limits = Array.isArray(group.window_limits) ? group.window_limits : []
      for (const [index, limit] of limits.entries()) {
        if (!isRecord(limit)) continue
        const usedAmount = amount(limit.used_amount) ?? null
        const totalAmount = amount(limit.total_amount) ?? null
        const rawPercent = amount(limit.used_percent)
        const percent = usedAmount !== null && totalAmount !== null && totalAmount > 0
          ? usedAmount / totalAmount * 100
          : rawPercent
        if (percent === undefined) continue
        const usedPercent = Math.max(0, Math.min(100, percent))
        const windowType = limit.window_type
        const label = featureName + (limits.length > 1 && (typeof windowType === 'string' || typeof windowType === 'number')
          ? ' · ' + doubaoWorkText('quota.window', { number: String(windowType) }) : '')
        const duration = amount(limit.window_duration_mins ?? limit.duration_mins)
        windows.push({
          label,
          usedPercent,
          remainingPercent: Math.max(0, 100 - usedPercent),
          usedAmount,
          totalAmount,
          exhausted: exhausted || usedPercent >= 100,
          ...(duration === undefined ? {} : { windowDurationMins: duration }),
          resetsAt: epochMs(limit.end_time),
        })
        contributed = true
      }
    }
    if (contributed) sources.push(sectionInfo.key)
  }
  return {
    windows,
    fetchedAt: now,
    planLabel: subscriptionLabel(data, payload),
    sources,
  }
}

export interface DoubaoWorkQuotaReadOptions {
  readonly client?: DoubaoWorkClient
  readonly fetchFn?: DoubaoWorkFetch
  readonly signal?: AbortSignal
  readonly now?: () => number
}

/** Read one account's quota. The caller owns account routing and persistence. */
export async function readDoubaoWorkQuota(
  credentials: DoubaoWorkCredentials,
  options: DoubaoWorkQuotaReadOptions = {},
): Promise<DoubaoWorkQuotaDto> {
  const client = options.client ?? new DoubaoWorkClient({ ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }) })
  const body = { product_line: 'membership' }
  let payload: Record<string, unknown>
  try {
    payload = await client.postControl(credentials, 'quota', body, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error) {
    if (!(error instanceof LlmError) || error.code === 'AUTH' || error.code === 'ABORTED'
      || error.code === 'TIMEOUT' || error.code === 'RATE_LIMIT') throw error
    payload = await client.postControl(credentials, 'quota', body, {
      bare: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  }
  return parseDoubaoWorkQuota(payload, options.now === undefined ? Date.now() : options.now())
}

export interface DoubaoWorkQuotaServiceOptions {
  readonly pool: DoubaoWorkAccountPool
  readonly client?: DoubaoWorkClient
  readonly fetchFn?: DoubaoWorkFetch
  readonly now?: () => number
}

/** Account-scoped cache and read facade; auxiliary reads never consume a rotation slot. */
export class DoubaoWorkQuotaService {
  private readonly pool: DoubaoWorkAccountPool
  private readonly client: DoubaoWorkClient
  private readonly now: () => number

  constructor(options: DoubaoWorkQuotaServiceOptions) {
    this.pool = options.pool
    this.client = options.client ?? new DoubaoWorkClient({
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    this.now = options.now ?? (() => Date.now())
  }

  cached(accountId?: string): DoubaoWorkQuotaDto | undefined {
    return getCachedDoubaoWorkQuota(accountId, this.now())
  }

  /** Read one explicit account or the card's current active account, then cache it. */
  async refresh(accountId?: string, signal?: AbortSignal): Promise<DoubaoWorkQuotaDto> {
    let id = accountId
    let credentials: DoubaoWorkCredentials
    if (id === undefined) {
      const selected = await this.pool.getCredentialAccount(this.client.fetchFn)
      id = selected.account.id
      credentials = selected.credentials
    } else {
      credentials = await this.pool.getFreshCredential(id, this.client.fetchFn)
    }
    const quota = await readDoubaoWorkQuota(credentials, {
      client: this.client,
      now: this.now,
      ...(signal === undefined ? {} : { signal }),
    })
    rememberDoubaoWorkQuota(id, quota, this.now())
    return quota
  }
}
