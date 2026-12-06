
import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import type { MinimaxCodeRegion } from '../../../shared/minimax-code-contracts.ts'
import type { MinimaxCodeCheckinSummary } from '../../../shared/minimax-code-contracts.ts'
import type { MinimaxCodeAccountPool, MinimaxCodeAccountSummaryDto } from './account-pool.ts'
import type { MinimaxCodeCredentials } from './token-store.ts'
import {
  checkinAccountIdentity,
  claimSignin,
  currentSigninStreak,
  fetchAccountIdentity,
  fetchSigninPanel,
  MinimaxCodeCheckinHttpError,
  SIGNIN_DAY_CLAIMABLE,
  SIGNIN_DAY_CLAIMED,
  type SigninPanel,
} from './checkin-gateway.ts'

/**
 * Scheduler cadence; idle ticks make no requests because the day state short-circuits them.
 */
export const CHECKIN_TICK_MS = 10 * 60 * 1000
/** Daily retry ceiling for one account after a failed attempt. */
export const CHECKIN_ATTEMPT_CAP = 3
/**
 * Recheck a not-yet-claimable day hourly; it opens on its own schedule.
 */
export const CHECKIN_INACTIVE_RECHECK_MS = 60 * 60 * 1000

/** State document the scheduler keeps beside the other plugin stores. */
export function checkinStatePath(): string {
  return path.join(dshHomeDir(), 'storages', 'minimax-code-checkin.json')
}

/** Local calendar day an instant belongs to; state entries are keyed by it. */
export function localDateString(nowMs: number): string {
  const date = new Date(nowMs)
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** One account's check-in bookkeeping for one local day. */
interface CheckinAccountState {
  date: string
  done: boolean
  attempts: number
  inactive?: boolean
  inactiveAt?: number
  lastError?: string
  streakDays?: number
  claimedPoints?: number
}

interface CheckinIdentityState {
  realUserID: string
  region: MinimaxCodeRegion
  /**
   * Identity of the credential this realUserID was resolved with; an absent value from older state is adopted.
   */
  accountIdentity?: string
}

/**
 * The account changed during one attempt, for example a forced renewal returned another account.
 * Never retried and never recorded as an inactive day; the message carries only non-secret identity keys.
 */
export class MinimaxCodeCheckinAccountMismatchError extends Error {
  constructor(
    readonly accountId: string,
    readonly expectedIdentity: string | undefined,
    readonly actualIdentity: string | undefined,
  ) {
    super(
      `账号不一致：签到条目 pinned 到 ${expectedIdentity ?? '未知账号'}，当前凭据属于 ${actualIdentity ?? '未知账号'}；`
      + `已中止本次签到（account ${accountId}），未领取。`,
    )
    this.name = 'MinimaxCodeCheckinAccountMismatchError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isRegion(value: unknown): value is MinimaxCodeRegion {
  return value === 'cn' || value === 'global'
}

function parseStateEntry(value: unknown): CheckinAccountState | null {
  if (!isRecord(value) || typeof value.date !== 'string') return null
  const entry: CheckinAccountState = {
    date: value.date,
    done: value.done === true,
    attempts: typeof value.attempts === 'number' && Number.isFinite(value.attempts) ? value.attempts : 0,
  }
  if (value.inactive === true) entry.inactive = true
  const inactiveAt = asCount(value.inactiveAt)
  if (inactiveAt !== undefined) entry.inactiveAt = inactiveAt
  if (typeof value.lastError === 'string') entry.lastError = value.lastError
  const streakDays = asCount(value.streakDays)
  if (streakDays !== undefined) entry.streakDays = streakDays
  const claimedPoints = asCount(value.claimedPoints)
  if (claimedPoints !== undefined) entry.claimedPoints = claimedPoints
  return entry
}

/** The slice of the account pool the scheduler uses. */
export type MinimaxCodeCheckinPool = Pick<
  MinimaxCodeAccountPool,
  'listAccounts' | 'getFreshCredential' | 'renewCredential'
>

export interface MinimaxCodeCheckinServiceOptions {
  fetchFn?: typeof fetch
  /** State document path; tests redirect it, production uses {@link checkinStatePath}. */
  statePath?: string
  /** Live preference, re-read on every tick so the toggle applies at once. */
  settings: () => { enabled: boolean }
  /**
   * Resolves after stored preferences load, so startup cannot act on defaults that are about to be replaced.
   */
  ready?: () => Promise<void>
  now?: () => number
  /** `desktop_version` the wire request reports; the plugin version in production. */
  appVersion?: string
  logger?: {
    info(message: string): void
    warn(message: string): void
  }
}

/**
 * Refuse when the credential no longer matches the sign-in this attempt started on.
 * A same-sign-in rotation passes; a different sign-in never self-heals. Absent keys are not compared.
 */
function assertSameAccount(
  accountId: string,
  credentials: MinimaxCodeCredentials,
  pinned: string | undefined,
): void {
  const actual = checkinAccountIdentity(credentials)
  if (pinned === undefined || actual === undefined || pinned === actual) return
  throw new MinimaxCodeCheckinAccountMismatchError(accountId, pinned, actual)
}

/**
 * One scheduler per plugin load; the host owns and clears its interval.
 */
export class MinimaxCodeCheckinService {
  private readonly fetchFn: typeof fetch
  private readonly statePath: string
  private readonly now: () => number
  private readonly logger: MinimaxCodeCheckinServiceOptions['logger']
  private readonly appVersion: string | undefined
  private state: Record<string, CheckinAccountState> = {}
  private identities: Record<string, CheckinIdentityState> = {}
  private loaded = false
  /** Passes waiting to run, in order; `true` marks a manual pass. */
  private readonly queue: boolean[] = []
  /** The drain loop currently working the queue, if any. */
  private draining: Promise<void> | null = null

  private lastRunAt: number | null = null
  /** Memoized preference warmup, so it is awaited once however many passes run. */
  private readyWait: Promise<void> | null = null

  constructor(
    private readonly pool: MinimaxCodeCheckinPool,
    private readonly options: MinimaxCodeCheckinServiceOptions,
  ) {
    this.fetchFn = options.fetchFn ?? fetch
    this.statePath = options.statePath ?? checkinStatePath()
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger
    this.appVersion = options.appVersion
  }

  /**
   * One scheduler pass. Manual passes bypass the toggle and retry cap but queue behind an
   * in-flight run instead of being absorbed.
   */
  async tick(manual = false): Promise<void> {
    // An automatic tick joins existing work; a second scan would only repeat the same day.
    if (!manual && (this.queue.length > 0 || this.draining !== null)) {
      return this.draining ?? Promise.resolve()
    }
    this.queue.push(manual)
    return this.drain()
  }

  private drain(): Promise<void> {
    if (this.draining !== null) return this.draining
    if (this.queue.length === 0) return Promise.resolve()
    const loop = this.runQueue()
    this.draining = loop
    return loop
  }

  private async runQueue(): Promise<void> {
    for (;;) {
      const manual = this.queue.shift()
      if (manual === undefined) {
        // Clear the handle while observing the empty queue, or a tick can join a loop that already ended.
        this.draining = null
        return
      }
      // A pass must not kill the drain loop and strand queued work.
      try {
        await this.run(manual)
      } catch (error) {
        this.logger?.warn(`[minimax-code-checkin] pass failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private async run(manual: boolean): Promise<void> {
    // Wait for stored preferences; shipped defaults could otherwise sign in an account the user disabled.
    await this.ready()
    const settings = this.options.settings()
    if (!manual && !settings.enabled) return
    await this.load()
    const nowMs = this.now()
    const today = localDateString(nowMs)
    let accounts: MinimaxCodeAccountSummaryDto[]
    try {
      accounts = await this.pool.listAccounts()
    } catch (error) {
      this.logger?.warn(`[minimax-code-checkin] account scan failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const account of accounts) {
      const existing = this.state[account.id]
      const sameDay = existing?.date === today
      if (sameDay && existing.done) continue
      if (!manual && sameDay && existing.attempts >= CHECKIN_ATTEMPT_CAP) continue
      // Respect the inactive recheck cadence unless this is a manual pass.
      if (!manual && sameDay && existing.inactive === true
        && nowMs - (existing.inactiveAt ?? 0) < CHECKIN_INACTIVE_RECHECK_MS) continue
      await this.checkinOne(account, today, nowMs)
    }
    // Record every pass so the card shows a real last-run time across restarts.
    this.lastRunAt = nowMs
    await this.save()
  }

  /** Wait for the preference store's warmup read, once. */
  private async ready(): Promise<void> {
    if (this.readyWait === null) {
      this.readyWait = Promise.resolve(this.options.ready?.()).catch(() => undefined)
    }
    await this.readyWait
  }

  /**
   * Resolve the account's realUserID, cached across days.
   */
  private async identityFor(
    account: MinimaxCodeAccountSummaryDto,
    credentials: MinimaxCodeCredentials,
    region: MinimaxCodeRegion,
  ): Promise<{ identity: CheckinIdentityState; changedFrom: string | undefined }> {
    const credentialIdentity = checkinAccountIdentity(credentials)
    const cached = this.identities[account.id]
    // Reuse the pin only while it still describes the credential in hand; absent keys match.
    if (cached !== undefined && cached.region === region && cached.accountIdentity === credentialIdentity) {
      return { identity: cached, changedFrom: undefined }
    }
    const identity = await fetchAccountIdentity(credentials.accessToken, region, {
      fetchFn: this.fetchFn,
      ...(this.appVersion === undefined ? {} : { appVersion: this.appVersion }),
    })
    const next: CheckinIdentityState = {
      realUserID: identity.realUserID,
      region,
      ...(credentialIdentity === undefined ? {} : { accountIdentity: credentialIdentity }),
    }
    this.identities[account.id] = next
    // Warn only for a real account change, not an upgrade from an unpinned entry.
    const changedFrom = cached?.accountIdentity !== undefined && cached.accountIdentity !== credentialIdentity
      ? cached.accountIdentity
      : undefined
    return { identity: next, changedFrom }
  }

  /** Check one account in, recording the outcome in its today's entry. */
  private async checkinOne(account: MinimaxCodeAccountSummaryDto, today: string, nowMs: number): Promise<void> {
    const existing = this.state[account.id]
    const entry: CheckinAccountState = existing?.date === today
      ? existing
      : { date: today, done: false, attempts: 0 }
    this.state[account.id] = entry
    const region: MinimaxCodeRegion = isRegion(account.region) ? account.region : 'cn'
    try {
      // The pool serializes refreshes and writes rotated tokens back; the check-in never refreshes itself.
      const credentials = await this.pool.getFreshCredential(account.id, this.fetchFn)
      try {
        await this.attemptOnce(account, entry, credentials, region, nowMs)
      } catch (error) {
        // A revoked-but-unexpired token gets one forced renewal and one retry before counting as a failed attempt.
        if (!(error instanceof MinimaxCodeCheckinHttpError) || (error.status !== 401 && error.status !== 403)) throw error
        // Drop the cached identity so the retry resolves it afresh.
        delete this.identities[account.id]
        const renewed = await this.pool.renewCredential(account.id, this.fetchFn)
        // A renewal that returns another account must not be used for this claim.
        const beforeRenewal = checkinAccountIdentity(credentials)
        const afterRenewal = checkinAccountIdentity(renewed)
        if (beforeRenewal !== undefined && afterRenewal !== undefined && beforeRenewal !== afterRenewal) {
          throw new MinimaxCodeCheckinAccountMismatchError(account.id, beforeRenewal, afterRenewal)
        }
        await this.attemptOnce(account, entry, renewed, region, nowMs)
      }
    } catch (error) {
      entry.attempts += 1
      entry.lastError = error instanceof Error ? error.message : String(error)
      // A thrown attempt is a failure, not an inactive day.
      entry.inactive = false
      delete entry.inactiveAt
      this.logger?.warn(`[minimax-code-checkin] ${account.id} attempt ${entry.attempts}/${CHECKIN_ATTEMPT_CAP} failed: ${entry.lastError}`)
    }
  }

  /**
   * One full attempt: resolve identity, read the panel, then claim when possible; settles the day entry.
   */
  private async attemptOnce(
    account: MinimaxCodeAccountSummaryDto,
    entry: CheckinAccountState,
    credentials: MinimaxCodeCredentials,
    region: MinimaxCodeRegion,
    nowMs: number,
  ): Promise<void> {
    const { identity, changedFrom } = await this.identityFor(account, credentials, region)
    if (changedFrom !== undefined) {
      // Log only account keys and row id, never tokens or realUserID.
      this.logger?.warn(
        `[minimax-code-checkin] ${account.id} account changed since the last pass (${changedFrom} -> `
        + `${checkinAccountIdentity(credentials) ?? 'unknown'}); entry re-synced to the credential now held`,
      )
    }
    // The credential that resolved the identity is the only one allowed to act for it.
    const pinned = checkinAccountIdentity(credentials)
    const panel = await this.panel(account, credentials, identity, region, pinned)
    if (this.recordPanelOutcome(entry, panel, account.id, nowMs)) return
    const claim = await this.claim(account, credentials, identity, region, pinned)
    this.markSignedIn(entry, claim.panel)
    if (claim.claim_result === 1) entry.claimedPoints = claim.points
    this.logger?.info(`[minimax-code-checkin] ${account.id} signed in; +${claim.points} credits${claim.claim_result === 2 ? ' (already claimed upstream)' : ''}`)
  }

  /**
   * Status call for the current credential; the identity guard runs before the panel is read.
   */
  private async panel(
    account: MinimaxCodeAccountSummaryDto,
    credentials: MinimaxCodeCredentials,
    identity: CheckinIdentityState,
    region: MinimaxCodeRegion,
    pinned: string | undefined,
  ): Promise<SigninPanel> {
    assertSameAccount(account.id, credentials, pinned)
    return fetchSigninPanel(credentials.accessToken, identity.realUserID, region, {
      fetchFn: this.fetchFn,
      ...(this.appVersion === undefined ? {} : { appVersion: this.appVersion }),
    })
  }

  /**
   * Claim call, guarded again so a panel read for one account cannot be followed by another account claim.
   */
  private async claim(
    account: MinimaxCodeAccountSummaryDto,
    credentials: MinimaxCodeCredentials,
    identity: CheckinIdentityState,
    region: MinimaxCodeRegion,
    pinned: string | undefined,
  ) {
    assertSameAccount(account.id, credentials, pinned)
    return claimSignin(credentials.accessToken, identity.realUserID, region, {
      fetchFn: this.fetchFn,
      ...(this.appVersion === undefined ? {} : { appVersion: this.appVersion }),
    })
  }

  /**
   * Fold a panel into the day entry; true means the day is settled and the claim can be skipped.
   */
  private recordPanelOutcome(entry: CheckinAccountState, panel: SigninPanel, accountId: string, nowMs: number): boolean {
    const today = panel.days.find((day) => day.is_today)
    if (today?.status === SIGNIN_DAY_CLAIMED) {
      this.markSignedIn(entry, panel)
      this.logger?.info(`[minimax-code-checkin] ${accountId} already signed in today`)
      return true
    }
    if (today?.status !== SIGNIN_DAY_CLAIMABLE) {
      // Parked, not terminal: the activity may open later; the throttle and manual passes allow a retry.
      entry.inactive = true
      entry.inactiveAt = nowMs
      delete entry.lastError
      this.logger?.info(`[minimax-code-checkin] ${accountId} has no claimable day today; will re-check later`)
      return true
    }
    entry.inactive = false
    delete entry.inactiveAt
    return false
  }

  /** Record a confirmed sign-in, clearing the transient failure bookkeeping. */
  private markSignedIn(entry: CheckinAccountState, panel: SigninPanel): void {
    entry.done = true
    entry.inactive = false
    delete entry.inactiveAt
    delete entry.lastError
    entry.streakDays = currentSigninStreak(panel.days)
  }

  /**
   * Local-only summary for the settings card; never spends a network request.
   */
  async summary(): Promise<MinimaxCodeCheckinSummary> {
    // Wait for stored preferences before rendering the card.
    await this.ready()
    await this.load()
    const settings = this.options.settings()
    const accounts = await this.pool.listAccounts().catch(() => [] as MinimaxCodeAccountSummaryDto[])
    const today = localDateString(this.now())
    let doneToday = 0
    let skippedToday = 0
    let failedToday = 0
    let streakDays: number | undefined
    let claimedPoints: number | undefined
    for (const account of accounts) {
      const entry = this.state[account.id]
      if (entry?.date !== today) continue
      // A completed entry wins over stale inactive bookkeeping from an earlier pass.
      if (entry.done) {
        doneToday += 1
        if (entry.streakDays !== undefined) streakDays = Math.max(streakDays ?? 0, entry.streakDays)
        if (entry.claimedPoints !== undefined) claimedPoints = (claimedPoints ?? 0) + entry.claimedPoints
      } else if (entry.inactive === true) {
        skippedToday += 1
      } else if (entry.attempts >= CHECKIN_ATTEMPT_CAP) {
        failedToday += 1
      }
    }
    return {
      enabled: settings.enabled,
      totalAccounts: accounts.length,
      doneToday,
      skippedToday,
      failedToday,
      lastRunAt: this.lastRunAt,
      ...(streakDays === undefined ? {} : { streakDays }),
      ...(claimedPoints === undefined ? {} : { claimedPoints }),
    }
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(await fs.readFile(this.statePath, 'utf8')) as unknown
      if (isRecord(parsed)) {
        // Persist last-run time so a restart does not reset it.
        const lastRunAt = asCount(parsed.lastRunAt)
        if (lastRunAt !== undefined) this.lastRunAt = lastRunAt
        if (isRecord(parsed.accounts)) {
          for (const [id, value] of Object.entries(parsed.accounts)) {
            const entry = parseStateEntry(value)
            if (entry !== null) this.state[id] = entry
          }
        }
        if (isRecord(parsed.identities)) {
          for (const [id, value] of Object.entries(parsed.identities)) {
            if (isRecord(value) && typeof value.realUserID === 'string' && isRegion(value.region)) {
              this.identities[id] = {
                realUserID: value.realUserID,
                region: value.region,
                ...(typeof value.accountIdentity === 'string' && value.accountIdentity !== ''
                  ? { accountIdentity: value.accountIdentity } : {}),
              }
            }
          }
        }
      }
    } catch {
      // A missing or unreadable state file starts empty; the server's own
      // idempotency (today already claimed / AlreadyClaimed) keeps a re-run
      // from double-signing.
    }
  }

  private async save(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.statePath), { recursive: true })
      const tmp = `${this.statePath}.tmp.${process.pid}`
      const document = { version: 1, lastRunAt: this.lastRunAt, accounts: this.state, identities: this.identities }
      await fs.writeFile(tmp, JSON.stringify(document, null, 2), 'utf8')
      await fs.rename(tmp, this.statePath)
    } catch {
      // The state file is a dedup optimization; a failed write must not fail
      // the check-in that already happened.
    }
  }
}
