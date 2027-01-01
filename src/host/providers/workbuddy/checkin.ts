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
import { refreshCredentials } from './client.ts'
import { isCredentialStopError, isIntlDomain } from './types.ts'
import { workBuddyAccountId, type FileCredentialStore, type WorkBuddyCredentials } from './token-store.ts'
import {
  DEFAULT_OUTBOUND_SETTING,
  DESKTOP_VERSION_CN,
  DESKTOP_VERSION_INTL,
  type WorkBuddyOutboundProduct,
} from './outbound-identity.ts'

export { CHECKIN_ATTEMPT_CAP, CHECKIN_INACTIVE_RECHECK_MS, CHECKIN_TICK_MS, localDateString }

/** Primary check-in endpoints on both regions: official desktops call the /v2 meter paths. */
export const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
export const CHECKIN_PATH = '/v2/billing/meter/daily-checkin'
/** Pre-/v2 spellings kept only as HTTP 404 fallbacks for older gateways. */
const LEGACY_CHECKIN_STATUS_PATH = '/billing/meter/checkin-activity-status'
const LEGACY_CHECKIN_PATH = '/billing/meter/daily-checkin'

export const CHECKIN_TIMEOUT_MS = 20_000
/** Random pause bounds between consecutive accounts in one pass to avoid pool burst rate-limits. */
export const CHECKIN_JITTER_MIN_MS = 2_000
export const CHECKIN_JITTER_MAX_MS = 5_000

/** Chromium / Electron runtime versions bundled by the 5.13.x desktop builds on check-in calls. */
const CHECKIN_CHROME_VERSION = '138.0.7204.251'
const CHECKIN_ELECTRON_VERSION = '37.10.3'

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
  return lower.includes('already') || message.includes('已签') || message.includes('今日已')
}

/** Upstream business codes for an already-claimed day: numeric 1001, or 10001 with already wording. */
function isAlreadySignedEnvelope(body: Record<string, unknown> | null): boolean {
  if (body === null) return false
  if (body.code === 1001) return true
  const message = typeof body.msg === 'string' ? body.msg : (typeof body.message === 'string' ? body.message : '')
  if (body.code === 10001 && /already|已签|今日已|今天已/i.test(message)) return true
  return false
}

/** Security check refusals stand until the next calendar day; hammering them only deepens the flag. */
function isSecurityBlockMessage(message: string): boolean {
  return /blocked for security|安全原因|安全拦截|安全验证|存在风险/i.test(message)
}

/** Never carry an echoed bearer or JWT into logs or persisted state. */
function redactTokens(text: string, accessToken: string): string {
  const withoutToken = accessToken !== '' ? text.split(accessToken).join('[redacted]') : text
  return withoutToken.replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, '[redacted]')
}

/**
 * Header set for check-in calls on both regions. From 5.12.0 the desktop sends its Electron
 * browser UA here (once for CN's WorkBuddy brand, WorkBuddyAI + workbuddy-ai on International)
 * together with the SaaS product headers — not the chat sidecar UA and no Origin/Accept-Language.
 */
function checkinHeaders(credentials: WorkBuddyCredentials): Record<string, string> {
  const intl = isIntlDomain(credentials.domain)
  const version = intl ? DESKTOP_VERSION_INTL : DESKTOP_VERSION_CN
  const brand = intl
    ? `WorkBuddyAI/${version} workbuddy-ai/${version}`
    : `WorkBuddy/${version}`
  const osToken = process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'Windows NT 10.0; Win64; x64'
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) ${brand} Chrome/${CHECKIN_CHROME_VERSION} Electron/${CHECKIN_ELECTRON_VERSION} Safari/537.36`,
    authorization: `Bearer ${credentials.accessToken}`,
    'x-domain': credentials.domain,
    'x-product': 'SaaS',
    'x-ide-type': 'WorkBuddy',
  }
  if (credentials.uid !== undefined && credentials.uid !== '') headers['x-user-id'] = credentials.uid
  if (credentials.enterpriseId !== undefined && credentials.enterpriseId !== '') {
    headers['x-enterprise-id'] = credentials.enterpriseId
    headers['x-tenant-id'] = credentials.enterpriseId
  }
  return headers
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
  /** Persona used only when a near-expiry access token needs renewal; defaults to the line default. */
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
    // Both China and International have daily check-in now. Desktop sign-ins belong to the official
    // client (it has its own check-in popup), so only plugin-owned managed accounts run from here.
    return (await this.store.list()).filter((credentials) => credentials.source !== 'desktop')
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
      const statusTurn = await this.post(ensured, CHECKIN_STATUS_PATH, LEGACY_CHECKIN_STATUS_PATH)
      if (this.stopOnRefusal(ensured.accessToken, entry, statusTurn)) return
      if (isAlreadySignedEnvelope(statusTurn.body)) {
        this.markDone(entry)
        this.logger?.info(`[workbuddy-checkin] ${id} already signed in today`)
        return
      }
      if (this.handleTerminalCode(ensured.accessToken, entry, statusTurn, nowMs)) return

      // Never blind-claim when status cannot be confirmed: International returns non-retryable
      // codes when an activity is closed or an account is not eligible, so writes follow active only.
      const statusBody = statusTurn.body
      if (statusTurn.status < 200 || statusTurn.status >= 300 || statusBody === null || statusBody.code !== 0) {
        this.recordFailure(entry, id, this.describe(statusTurn, ensured.accessToken, 'status check failed'))
        return
      }
      const statusData = isRecord(statusBody.data) ? statusBody.data : {}
      if (readBool(statusData, 'today_checked_in', 'todayCheckedIn') === true) {
        this.markSignedIn(entry, statusData)
        this.logger?.info(`[workbuddy-checkin] ${id} already signed in today`)
        return
      }
      if (readBool(statusData, 'active', 'Active') !== true) {
        this.markInactive(entry, nowMs)
        this.logger?.info(`[workbuddy-checkin] ${id} has no active check-in activity; will re-check later`)
        return
      }
      this.clearInactive(entry)

      const claimTurn = await this.post(ensured, CHECKIN_PATH, LEGACY_CHECKIN_PATH)
      if (this.stopOnRefusal(ensured.accessToken, entry, claimTurn)) return
      const result = claimTurn.body
      if (result !== null && result.code === 0 && claimTurn.status >= 200 && claimTurn.status < 300) {
        this.markSignedIn(entry, isRecord(result.data) ? result.data : {})
        this.logger?.info(`[workbuddy-checkin] ${id} signed in${entry.totalCredits !== undefined ? `; credits ${entry.totalCredits}` : ''}`)
        return
      }
      if (isAlreadySignedEnvelope(result) || isAlreadySignedInMessage(result)) {
        this.markSignedIn(entry, isRecord(result?.data) ? result.data : {})
        this.logger?.info(`[workbuddy-checkin] ${id} already signed in today (upstream confirmed)`)
        return
      }
      if (this.handleTerminalCode(ensured.accessToken, entry, claimTurn, nowMs)) return

      this.recordFailure(entry, id, this.describe(claimTurn, ensured.accessToken, 'check-in rejected'))
    } catch (error) {
      if (isCredentialStopError(error)) {
        this.markStoppedForDay(entry, redactTokens(errorMessage(error), credentials.accessToken))
        return
      }
      this.recordFailure(entry, id, redactTokens(errorMessage(error), credentials.accessToken))
    }
  }

  /** 401/403 and risk-control/security refusals park the account for today without spending its RT. */
  private stopOnRefusal(accessToken: string, entry: CheckinAccountState, response: CheckinPostResult): boolean {
    const body = response.body
    const code = typeof body?.code === 'number' ? body.code : undefined
    const msg = typeof body?.msg === 'string' ? body.msg : (typeof body?.message === 'string' ? body.message : '')
    if (
      response.status === 401 || response.status === 403
      || code === 401 || code === 403 || code === 11140
      || isSecurityBlockMessage(msg)
    ) {
      this.markStoppedForDay(entry, redactTokens(this.describe(response, accessToken, 'refused'), accessToken))
      return true
    }
    return false
  }

  /** Business codes that mean ineligible, closed or unsupported today — never retried on claim. */
  private handleTerminalCode(
    accessToken: string,
    entry: CheckinAccountState,
    response: CheckinPostResult,
    nowMs: number,
  ): boolean {
    const code = response.body?.code
    if (code === 1002 || code === 40901 || code === 41000 || code === 10001) {
      this.markStoppedForDay(entry, redactTokens(this.describe(response, accessToken, 'not eligible or closed'), accessToken))
      return true
    }
    if (code === 1003) {
      this.markInactive(entry, nowMs)
      return true
    }
    return false
  }

  private describe(response: CheckinPostResult, accessToken: string, fallback: string): string {
    const code = typeof response.body?.code === 'number' ? response.body.code : undefined
    const rawMsg = typeof response.body?.msg === 'string' ? response.body.msg : (typeof response.body?.message === 'string' ? response.body.message : '')
    const msg = redactTokens(rawMsg, accessToken).slice(0, 120)
    return `${fallback} (HTTP ${response.status}${code !== undefined ? `, code ${code}` : ''})${msg ? `: ${msg}` : ''}`
  }

  private markSignedIn(entry: CheckinAccountState, data: Record<string, unknown>): void {
    this.markDone(entry)
    const streakDays = readCount(data, 'streak_days', 'streakDays')
    if (streakDays !== undefined) entry.streakDays = streakDays
    // total_credits is cumulative; today_credit is what today gave; credit is the claim's grant.
    const credit = readCount(data, 'total_credits', 'totalCredits')
      ?? readCount(data, 'today_credit', 'credit')
    if (credit !== undefined) entry.totalCredits = credit
  }

  /** Try the official /v2 path first and only fall back to legacy non-/v2 on HTTP 404. */
  private async post(current: WorkBuddyCredentials, primaryPath: string, legacyPath: string): Promise<CheckinPostResult> {
    const first = await this.send(current, primaryPath)
    if (first.status !== 404) return first
    return this.send(current, legacyPath)
  }

  private async send(current: WorkBuddyCredentials, path: string): Promise<CheckinPostResult> {
    const response = await this.fetchFn(`${current.backend}${path}`, {
      method: 'POST',
      headers: checkinHeaders(current),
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
