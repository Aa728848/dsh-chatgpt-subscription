import { isRecord } from '../../common/json-utils.ts'
import type { MinimaxCodeCheckinSummary, MinimaxCodeRegion } from '../../../shared/minimax-code-contracts.ts'
import {
  CHECKIN_ATTEMPT_CAP,
  CHECKIN_INACTIVE_RECHECK_MS,
  CHECKIN_TICK_MS,
  DailyCheckinScheduler,
  dailyCheckinStatePath,
  errorMessage,
  localDateString,
  type DailyCheckinAccountState,
  type DailyCheckinBaseOptions,
  type DailyCheckinBaseSummary,
} from '../_shared/daily-checkin.ts'
import type { MinimaxCodeAccountPool, MinimaxCodeAccountSummaryDto } from './account-pool.ts'
import type { MinimaxCodeCredentials } from './token-store.ts'
import {
  checkinAccountIdentity,
  claimSignin,
  currentSigninStreak,
  fetchAccountIdentity,
  fetchSigninPanel,
  MinimaxCodeCheckinHttpError,
  SIGNIN_CLAIM_FRESH,
  SIGNIN_DAY_CLAIMABLE,
  SIGNIN_DAY_CLAIMED,
  type SigninPanel,
} from './checkin-gateway.ts'

export { CHECKIN_ATTEMPT_CAP, CHECKIN_INACTIVE_RECHECK_MS, CHECKIN_TICK_MS, localDateString }

/** State document the scheduler keeps beside the other plugin stores. */
export function checkinStatePath(): string {
  return dailyCheckinStatePath('minimax-code-checkin.json')
}

interface CheckinIdentityState {
  realUserID: string
  region: MinimaxCodeRegion
  /** Identity of the credential this realUserID was resolved with; an absent value from older state is adopted. */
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

function isRegion(value: unknown): value is MinimaxCodeRegion {
  return value === 'cn' || value === 'global'
}

/** The slice of the account pool the scheduler uses. */
export type MinimaxCodeCheckinPool = Pick<
  MinimaxCodeAccountPool,
  'listAccounts' | 'getFreshCredential' | 'renewCredential'
>

export interface MinimaxCodeCheckinServiceOptions extends DailyCheckinBaseOptions {
  /** `desktop_version` the wire request reports; the plugin version in production. */
  appVersion?: string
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

/** One scheduler per plugin load; the host owns and clears its interval. */
export class MinimaxCodeCheckinService extends DailyCheckinScheduler<
  MinimaxCodeAccountSummaryDto,
  DailyCheckinAccountState,
  MinimaxCodeCheckinSummary
> {
  private readonly appVersion: string | undefined
  private readonly identities: Record<string, CheckinIdentityState> = {}
  /** Points actually claimed in the most recent admitted pass; never restored from disk. */
  private claimedPointsThisRun: number | undefined

  constructor(
    private readonly pool: MinimaxCodeCheckinPool,
    options: MinimaxCodeCheckinServiceOptions,
  ) {
    super(options, {
      logPrefix: 'minimax-code-checkin',
      defaultStatePath: checkinStatePath(),
      stateVersion: 1,
    })
    this.appVersion = options.appVersion
  }

  protected listAccounts(): Promise<MinimaxCodeAccountSummaryDto[]> {
    return this.pool.listAccounts()
  }

  protected accountId(account: MinimaxCodeAccountSummaryDto): string {
    return account.id
  }

  protected override loadExtraDocument(parsed: Record<string, unknown>): void {
    if (!isRecord(parsed.identities)) return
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

  protected override extraDocumentFields(): Record<string, unknown> {
    return { identities: this.identities }
  }

  protected override beginPass(_manual: boolean): void {
    this.claimedPointsThisRun = undefined
  }

  protected override recheckDoneOnManual(): boolean { return true }

  protected override buildSummary(
    base: DailyCheckinBaseSummary,
    doneEntries: readonly DailyCheckinAccountState[],
  ): MinimaxCodeCheckinSummary {
    let streakDays: number | undefined
    for (const entry of doneEntries) {
      if (entry.streakDays !== undefined) streakDays = Math.max(streakDays ?? 0, entry.streakDays)
    }
    return {
      ...base,
      ...(streakDays === undefined ? {} : { streakDays }),
      ...(this.claimedPointsThisRun === undefined ? {} : { claimedPoints: this.claimedPointsThisRun }),
    }
  }

  protected async checkinAccount(
    account: MinimaxCodeAccountSummaryDto,
    id: string,
    entry: DailyCheckinAccountState,
    nowMs: number,
  ): Promise<void> {
    const region: MinimaxCodeRegion = isRegion(account.region) ? account.region : 'cn'
    try {
      // The pool serializes refreshes and writes rotated tokens back; check-in never refreshes itself.
      const credentials = await this.pool.getFreshCredential(id, this.fetchFn)
      try {
        await this.attemptOnce(account, entry, credentials, region, nowMs)
      } catch (error) {
        // A revoked-but-unexpired token gets one forced renewal and retry before counting as a failed attempt.
        if (!(error instanceof MinimaxCodeCheckinHttpError) || (error.status !== 401 && error.status !== 403)) throw error
        delete this.identities[id]
        const renewed = await this.pool.renewCredential(id, this.fetchFn)
        const beforeRenewal = checkinAccountIdentity(credentials)
        const afterRenewal = checkinAccountIdentity(renewed)
        if (beforeRenewal !== undefined && afterRenewal !== undefined && beforeRenewal !== afterRenewal) {
          throw new MinimaxCodeCheckinAccountMismatchError(id, beforeRenewal, afterRenewal)
        }
        await this.attemptOnce(account, entry, renewed, region, nowMs)
      }
    } catch (error) {
      // A thrown attempt is a failure, not an inactive day.
      this.recordFailure(entry, id, errorMessage(error), true)
    }
  }

  private gatewayOptions() {
    return {
      fetchFn: this.fetchFn,
      ...(this.appVersion === undefined ? {} : { appVersion: this.appVersion }),
    }
  }

  /** Resolve the account's realUserID, cached across days while the credential identity stays the same. */
  private async identityFor(
    account: MinimaxCodeAccountSummaryDto,
    credentials: MinimaxCodeCredentials,
    region: MinimaxCodeRegion,
  ): Promise<{ identity: CheckinIdentityState; changedFrom: string | undefined }> {
    const credentialIdentity = checkinAccountIdentity(credentials)
    const cached = this.identities[account.id]
    if (cached !== undefined && cached.region === region && cached.accountIdentity === credentialIdentity) {
      return { identity: cached, changedFrom: undefined }
    }
    const identity = await fetchAccountIdentity(credentials.accessToken, region, this.gatewayOptions())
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

  private async attemptOnce(
    account: MinimaxCodeAccountSummaryDto,
    entry: DailyCheckinAccountState,
    credentials: MinimaxCodeCredentials,
    region: MinimaxCodeRegion,
    nowMs: number,
  ): Promise<void> {
    const { identity, changedFrom } = await this.identityFor(account, credentials, region)
    if (changedFrom !== undefined) {
      // Log only non-secret identity keys and row id, never tokens or realUserID.
      this.logger?.warn(
        `[minimax-code-checkin] ${account.id} account changed since the last pass (${changedFrom} -> `
        + `${checkinAccountIdentity(credentials) ?? 'unknown'}); entry re-synced to the credential now held`,
      )
    }
    // Pin the credential that resolved the identity and re-check before both wire calls.
    const pinned = checkinAccountIdentity(credentials)
    assertSameAccount(account.id, credentials, pinned)
    const panel = await fetchSigninPanel(credentials.accessToken, identity.realUserID, region, this.gatewayOptions())
    if (this.recordPanelOutcome(entry, panel, account.id, nowMs)) return
    assertSameAccount(account.id, credentials, pinned)
    const claim = await claimSignin(credentials.accessToken, identity.realUserID, region, this.gatewayOptions())
    let confirmed = claim.panel
    if (confirmed.days.find((day) => day.is_today)?.status !== SIGNIN_DAY_CLAIMED) {
      assertSameAccount(account.id, credentials, pinned)
      confirmed = await fetchSigninPanel(credentials.accessToken, identity.realUserID, region, this.gatewayOptions())
    }
    if (confirmed.days.find((day) => day.is_today)?.status !== SIGNIN_DAY_CLAIMED) {
      throw new Error('sign-in claim was not confirmed as claimed by the server')
    }
    this.markSignedIn(entry, confirmed)
    if (claim.claim_result === SIGNIN_CLAIM_FRESH) {
      this.claimedPointsThisRun = (this.claimedPointsThisRun ?? 0) + claim.points
    }
    this.logger?.info(`[minimax-code-checkin] ${account.id} signed in; +${claim.points} credits${claim.claim_result === 2 ? ' (already claimed upstream)' : ''}`)
  }

  /** Fold a panel into the day entry; true means the day is settled and claim can be skipped. */
  private recordPanelOutcome(entry: DailyCheckinAccountState, panel: SigninPanel, accountId: string, nowMs: number): boolean {
    const today = panel.days.find((day) => day.is_today)
    if (today?.status === SIGNIN_DAY_CLAIMED) {
      this.markSignedIn(entry, panel)
      this.logger?.info(`[minimax-code-checkin] ${accountId} already signed in today`)
      return true
    }
    if (today?.status !== SIGNIN_DAY_CLAIMABLE) {
      this.markInactive(entry, nowMs)
      this.logger?.info(`[minimax-code-checkin] ${accountId} has no claimable day today; will re-check later`)
      return true
    }
    // A stale local "done" must not survive a server-confirmed claimable day.
    entry.done = false
    this.clearInactive(entry)
    return false
  }

  private markSignedIn(entry: DailyCheckinAccountState, panel: SigninPanel): void {
    this.markDone(entry)
    entry.streakDays = currentSigninStreak(panel.days)
  }
}
