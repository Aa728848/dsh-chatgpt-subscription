/**
 * Daily check-in scheduler for the CN-region billing activity. Tokens stay host-side; only the
 * existing credential store writes refreshed tokens back.
 */

import { isRecord } from '../../common/json-utils.ts'
import type {
  WorkBuddyCheckinSettings,
  WorkBuddyCheckinSummary,
} from '../../../shared/workbuddy-contracts.ts'
import {
  asFiniteCount,
  CHECKIN_ATTEMPT_CAP,
  CHECKIN_INACTIVE_RECHECK_MS,
  CHECKIN_TICK_MS,
  DailyCheckinScheduler,
  dailyCheckinStatePath,
  errorMessage,
  localDateString,
  type DailyCheckinAccountState,
  type DailyCheckinBaseOptions,
} from '../_shared/daily-checkin.ts'
import { refreshCredentials, workBuddyHeaders } from './client.ts'
import { isCredentialStopError, isIntlDomain } from './types.ts'
import { DEFAULT_OUTBOUND_SETTING, type WorkBuddyOutboundProduct } from './outbound-identity.ts'
import {
  workBuddyAccountId,
  type FileCredentialStore,
  type WorkBuddyCredentials,
} from './token-store.ts'

export { CHECKIN_ATTEMPT_CAP, CHECKIN_INACTIVE_RECHECK_MS, CHECKIN_TICK_MS, localDateString }

/** Activity status surface; answers whether today is signed in already. */
export const CHECKIN_STATUS_PATH = '/billing/meter/checkin-activity-status'
/** Check-in surface; credits are granted by posting here once a day. */
export const CHECKIN_PATH = '/billing/meter/daily-checkin'
export const CHECKIN_TIMEOUT_MS = 20_000
/** Random pause bounds between consecutive accounts in one pass to avoid pool burst rate-limits. */
export const CHECKIN_JITTER_MIN_MS = 2_000
export const CHECKIN_JITTER_MAX_MS = 5_000

/** State document the scheduler keeps beside the other plugin stores. */
export function checkinStatePath(): string {
  return dailyCheckinStatePath('workbuddy-checkin.json')
}

interface CheckinAccountState extends DailyCheckinAccountState {
  totalCredits?: number
}

/** Read a boolean upstream may emit in snake_case/camelCase or as 0/1 string/number. */
function readBool(data: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = data[key]
    if (typeof value === 'boolean') return value
    if (value === 1 || value === '1' || value === 'true') return true
    if (value === 0 || value === '0' || value === 'false') return false
  }
  return undefined
}

/** Read a count upstream may emit in snake_case/camelCase or as a numeric string. */
function readCount(data: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = data[key]
    const direct = asFiniteCount(value)
    if (direct !== undefined) return direct
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

/** Treat an upstream duplicate-checkin rejection as success so it does not burn the retry cap. */
function isAlreadySignedInMessage(result: Record<string, unknown> | null): boolean {
  if (result === null) return false
  const message = typeof result.msg === 'string' ? result.msg : (typeof result.message === 'string' ? result.message : '')
  const lower = message.toLowerCase()
  return lower.includes('already') || message.includes('已签') || message.includes('今日')
}

/** Security check refusals stand until the next calendar day; hammering them only deepens the flag. */
function isSecurityBlockMessage(message: string): boolean {
  return /blocked for security|安全原因|安全拦截|安全验证|存在风险/i.test(message)
}

interface CheckinPostResult {
  status: number
  body: Record<string, unknown> | null
}

export interface WorkBuddyCheckinServiceOptions extends DailyCheckinBaseOptions {
  /** Live preferences, re-read on every tick so the toggle applies at once. */
  settings: () => WorkBuddyCheckinSettings
  /** Wait between two accounts in one pass; injected so tests run without delays. */
  pause?: (ms: number) => Promise<void>
  /** Jitter source; injected so tests can pin the delay it produced. */
  random?: () => number
  /** Outbound persona check-in presents; defaults to the line's desktop default. */
  product?: (credentials: WorkBuddyCredentials) => WorkBuddyOutboundProduct
}

/** One scheduler per plugin load; the host owns and clears its interval. */
export class WorkBuddyCheckinService extends DailyCheckinScheduler<
  WorkBuddyCredentials,
  CheckinAccountState,
  WorkBuddyCheckinSummary
> {
  private readonly pause: (ms: number) => Promise<void>
  private readonly random: () => number
  private readonly outboundProduct: (credentials: WorkBuddyCredentials) => WorkBuddyOutboundProduct

  constructor(
    private readonly store: FileCredentialStore,
    options: WorkBuddyCheckinServiceOptions,
  ) {
    super(options, {
      logPrefix: 'workbuddy-checkin',
      defaultStatePath: checkinStatePath(),
      stateVersion: 2,
    })
    this.pause = options.pause ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms) }))
    this.random = options.random ?? Math.random
    this.outboundProduct = options.product ?? (() => DEFAULT_OUTBOUND_SETTING)
  }

  protected async listAccounts(): Promise<WorkBuddyCredentials[]> {
    // International deployments have no check-in activity; desktop sign-ins belong to the official
    // client, so only plugin-owned managed credentials are signed in from here.
    return (await this.store.list()).filter(
      (credentials) => !isIntlDomain(credentials.domain) && credentials.source !== 'desktop',
    )
  }

  protected accountId(credentials: WorkBuddyCredentials): string {
    return workBuddyAccountId(credentials)
  }

  protected override parseExtraEntry(raw: Record<string, unknown>, entry: CheckinAccountState): void {
    const totalCredits = asFiniteCount(raw.totalCredits)
    if (totalCredits !== undefined) entry.totalCredits = totalCredits
  }

  protected override recheckDoneOnManual(): boolean { return true }

  protected override async beforeNextAccount(): Promise<void> {
    await this.pause(
      CHECKIN_JITTER_MIN_MS
      + Math.floor(this.random() * (CHECKIN_JITTER_MAX_MS - CHECKIN_JITTER_MIN_MS)),
    )
  }

  protected async checkinAccount(
    credentials: WorkBuddyCredentials,
    id: string,
    entry: CheckinAccountState,
    nowMs: number,
  ): Promise<void> {
    try {
      // ensureFresh shares the process-wide per-account flight and persists the rotated pair.
      const ensured = await this.store.ensureFresh(credentials, (current) =>
        refreshCredentials(current, { fetchFn: this.fetchFn, product: this.outboundProduct(current) }))
      const statusTurn = await this.post(ensured, CHECKIN_STATUS_PATH, this.outboundProduct(ensured))
      if (this.stopOnAuthOrSecurity(entry, statusTurn)) return
      const statusData = isRecord(statusTurn.body?.data) ? statusTurn.body.data : {}
      if (readBool(statusData, 'today_checked_in', 'todayCheckedIn') === true) {
        this.markSignedIn(entry, statusData)
        this.logger?.info(`[workbuddy-checkin] ${id} already signed in today`)
        return
      }
      if (readBool(statusData, 'active', 'Active') === false) {
        this.markInactive(entry, nowMs)
        this.logger?.info(`[workbuddy-checkin] ${id} has no active check-in activity; will re-check later`)
        return
      }
      this.clearInactive(entry)
      const claimTurn = await this.post(ensured, CHECKIN_PATH, this.outboundProduct(ensured))
      if (this.stopOnAuthOrSecurity(entry, claimTurn)) return
      const result = claimTurn.body
      const payload = isRecord(result?.data) ? result.data : {}
      if (result !== null && result.code === 0) {
        this.markSignedIn(entry, payload)
        this.logger?.info(`[workbuddy-checkin] ${id} signed in; total credits ${entry.totalCredits ?? '?'}`)
        return
      }
      if (isAlreadySignedInMessage(result)) {
        this.markSignedIn(entry, payload)
        this.logger?.info(`[workbuddy-checkin] ${id} already signed in today (upstream confirmed)`)
        return
      }
      this.recordFailure(
        entry,
        id,
        `code ${String(result?.code ?? 'no-response')}: ${String(result?.msg ?? 'check-in rejected')}`,
      )
    } catch (error) {
      if (isCredentialStopError(error)) {
        this.markStoppedForDay(entry, errorMessage(error))
        return
      }
      this.recordFailure(entry, id, errorMessage(error))
    }
  }

  /** 401/403 and security refusals park the account for today without ever spending its refresh token. */
  private stopOnAuthOrSecurity(entry: CheckinAccountState, response: CheckinPostResult): boolean {
    const body = response.body
    const code = typeof body?.code === 'number' ? body.code : undefined
    const msg = typeof body?.msg === 'string' ? body.msg : (typeof body?.message === 'string' ? body.message : '')
    if (
      response.status === 401 || response.status === 403
      || code === 401 || code === 403
      || isSecurityBlockMessage(msg)
    ) {
      this.markStoppedForDay(entry, `HTTP ${response.status}${code !== undefined ? ` code ${code}` : ''}${msg ? `: ${msg.slice(0, 120)}` : ''}`)
      return true
    }
    return false
  }

  private markSignedIn(entry: CheckinAccountState, data: Record<string, unknown>): void {
    this.markDone(entry)
    const streakDays = readCount(data, 'streak_days', 'streakDays')
    if (streakDays !== undefined) entry.streakDays = streakDays
    const totalCredits = readCount(data, 'total_credits', 'totalCredits')
    if (totalCredits !== undefined) entry.totalCredits = totalCredits
  }

  private async post(
    current: WorkBuddyCredentials,
    endpoint: string,
    product: WorkBuddyOutboundProduct,
  ): Promise<CheckinPostResult> {
    const response = await this.fetchFn(`${current.backend}${endpoint}`, {
      method: 'POST',
      headers: workBuddyHeaders(current, {}, undefined, { product }),
      body: '{}',
      signal: AbortSignal.timeout(CHECKIN_TIMEOUT_MS),
    })
    const text = await response.text().catch(() => '')
    let parsed: Record<string, unknown> | null = null
    try {
      const value = JSON.parse(text) as unknown
      parsed = isRecord(value) ? value : null
    } catch {
      parsed = null
    }
    return { status: response.status, body: parsed }
  }
}
