/**
 * Optional daily account tasks, each behind its own switch and all off by default: they spend
 * requests, claim rewards, or run a web conversation on the user's accounts, which only the user may
 * decide to do. One pass a day per account, after the same warm-up and jitter as the check-in
 * scheduler.
 */

import { randomUUID } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import type { WorkBuddyAutomationSummary, WorkBuddyFeatureSettings } from '../../../shared/workbuddy-contracts.ts'
import {
  DailyCheckinScheduler,
  dailyCheckinStatePath,
  errorMessage,
  type DailyCheckinAccountState,
  type DailyCheckinBaseOptions,
  type DailyCheckinBaseSummary,
} from '../_shared/daily-checkin.ts'
import { refreshCredentials } from './client.ts'
import { reportChatActivity } from './activity-report.ts'
import { runWebActivity } from './web-activity.ts'
import {
  envelopeError,
  envelopeOk,
  isIntlAccount,
  workBuddyEnvelopeCall,
  workBuddyGrowthBase,
  type WorkBuddyEnvelope,
} from './growth.ts'
import { workBuddyAccountId, type FileCredentialStore, type WorkBuddyCredentials } from './token-store.ts'

export const STREAK_PATH = '/activity/growth/streak'
export const STREAK_REDEEM_PATH = '/activity/growth/redeem'
export const HEATMAP_PATH = '/activity/growth/heatmap'
export const MAKEUP_USE_PATH = '/activity/growth/makeup-cards/use'
export const LOTTERY_SUMMARY_PATH = '/activity/growth/lottery/summary'
export const LOTTERY_DRAW_PATH = '/activity/growth/lottery/draw'
export const TASKS_PATH = '/v2/activity/growth/tasks'
export const TASKS_ACCEPT_PATH = '/v2/activity/growth/tasks/accept'
export const TRAVEL_STATUS_PATH = '/activity/growth/buddy/travel/status'
export const TRAVEL_DEPART_PATH = '/activity/growth/buddy/travel/depart'
export const TRAVEL_CLAIM_PATH = '/activity/growth/buddy/travel/claim'
export const GIFT_STATUS_PATH = '/billing/meter/check-gift-claimed'
export const GIFT_CLAIM_PATH = '/billing/meter/claim-gift'
export const INTL_TRIAL_PATH = '/billing/ide/trial'
/** Business code of a trial pack already claimed: success, not failure. */
const TRIAL_ALREADY_CLAIMED = 14051
/** Upper bound on lottery draws in one pass, so a malformed count cannot loop on the upstream. */
const MAX_DRAWS_PER_PASS = 20
const STREAK_TIERS = ['7d', '14d', '28d'] as const
/**
 * Earliest day the growth centre accepts a makeup for; the official page applies the same floor.
 * A day before it scores 0 too, because the account or the activity did not exist yet.
 */
const MAKEUP_FLOOR = '2026-06-17'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const AUTOMATION_TIMEOUT_MS = 20_000

/** Whether any daily task switch is on; the tool switches do not run passes. */
export function automationEnabled(features: WorkBuddyFeatureSettings): boolean {
  return features.streakRewards || features.makeupCards || features.growthTaskRewards || features.catTravel
    || features.welcomeGift || features.activityReport || features.webActivity
}

function dateOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 10) return undefined
  const day = value.slice(0, 10)
  return DATE_RE.test(day) ? day : undefined
}

/**
 * Missed days a makeup card may fill, most recent first, capped at the cards held. The window matches
 * the official page: this calendar month, before the server's today, not before the activity launch or
 * {@link MAKEUP_FLOOR}, and not a day already made up. Returns an empty list on any missing or malformed
 * field rather than guessing the window: a card spent on a day the service refuses is simply lost.
 */
export function makeupCandidates(streak: unknown, heatmap: unknown): string[] {
  if (!isRecord(streak) || !isRecord(heatmap)) return []
  const cards = isRecord(streak.makeup_cards) ? readNumber(streak.makeup_cards.balance) ?? 0 : 0
  const launch = dateOf(streak.launch_date)
  const today = isRecord(heatmap.today) ? dateOf(heatmap.today.date) : undefined
  if (cards <= 0 || launch === undefined || today === undefined) return []
  const history = isRecord(streak.streak) && Array.isArray(streak.streak.makeup_dates) ? streak.streak.makeup_dates : []
  const madeUp = new Set<string>()
  for (const raw of history) {
    const day = dateOf(raw)
    if (day === undefined) return []
    madeUp.add(day)
  }
  const floor = [today.slice(0, 8) + '01', launch, MAKEUP_FLOOR].reduce((a, b) => (a > b ? a : b))
  const cells = Array.isArray(heatmap.cells) ? heatmap.cells : []
  const missed = new Set<string>()
  for (const cell of cells) {
    if (!isRecord(cell)) continue
    const day = dateOf(cell.date)
    if (day !== undefined && readNumber(cell.score) === 0 && day >= floor && day < today && !madeUp.has(day)) missed.add(day)
  }
  return [...missed].sort().reverse().slice(0, Math.floor(cards))
}

export interface WorkBuddyAutomationOptions extends Omit<DailyCheckinBaseOptions, 'settings'> {
  /** Live switches, re-read on every pass. */
  features: () => WorkBuddyFeatureSettings
  pause?: (ms: number) => Promise<void>
}

/** A task as the list reports it; both the CN and international spellings are read. */
interface GrowthTask {
  code: string
  acceptStatus: string
  claimable: boolean
}

function readNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Parse `data.tasks`; progress may be flat or nested under `progress`. */
export function parseGrowthTasks(data: unknown): GrowthTask[] {
  const tasks = isRecord(data) && Array.isArray(data.tasks) ? data.tasks : []
  const out: GrowthTask[] = []
  for (const raw of tasks) {
    if (!isRecord(raw)) continue
    const code = typeof raw.task_code === 'string' && raw.task_code !== ''
      ? raw.task_code
      : (typeof raw.code === 'string' ? raw.code : '')
    if (code === '') continue
    const progress = isRecord(raw.progress) ? raw.progress : raw
    const current = readNumber(progress.current)
    const target = readNumber(progress.target)
    const acceptStatus = typeof raw.accept_status === 'string' ? raw.accept_status : ''
    // Claimable only on reported progress: a task that names no progress is never guessed complete.
    const claimable = acceptStatus !== 'claimed' && raw.locked !== true
      && current !== undefined && target !== undefined && target > 0 && current >= target
    out.push({ code, acceptStatus, claimable })
  }
  return out
}

export class WorkBuddyAutomationService extends DailyCheckinScheduler<
  WorkBuddyCredentials,
  DailyCheckinAccountState,
  WorkBuddyAutomationSummary
> {
  private readonly store: FileCredentialStore
  private readonly features: () => WorkBuddyFeatureSettings
  private readonly pause: (ms: number) => Promise<void>

  constructor(store: FileCredentialStore, options: WorkBuddyAutomationOptions) {
    super({ ...options, settings: () => ({ enabled: automationEnabled(options.features()) }) }, {
      logPrefix: 'workbuddy-automation',
      defaultStatePath: dailyCheckinStatePath('workbuddy-automation.json'),
      stateVersion: 1,
    })
    this.store = store
    this.features = options.features
    this.pause = options.pause ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms) }))
  }

  protected async listAccounts(): Promise<WorkBuddyCredentials[]> {
    return this.store.list()
  }

  protected accountId(credentials: WorkBuddyCredentials): string {
    return workBuddyAccountId(credentials)
  }

  protected override async beforeNextAccount(): Promise<void> {
    await this.pause(2_000 + Math.floor(Math.random() * 3_000))
  }

  protected override buildSummary(base: DailyCheckinBaseSummary): WorkBuddyAutomationSummary {
    return {
      enabled: base.enabled,
      totalAccounts: base.totalAccounts,
      doneToday: base.doneToday,
      failedToday: base.failedToday,
      skippedToday: base.skippedToday,
      lastRunAt: base.lastRunAt,
    }
  }

  protected async checkinAccount(
    credentials: WorkBuddyCredentials,
    id: string,
    entry: DailyCheckinAccountState,
  ): Promise<void> {
    const features = this.features()
    try {
      const fresh = await this.store.ensureFresh(credentials, (current) => refreshCredentials(current, { fetchFn: this.fetchFn }))
      const intl = isIntlAccount(fresh)
      const problems: string[] = []
      const step = async (label: string, run: () => Promise<void>): Promise<void> => {
        try {
          await run()
        } catch (error) {
          problems.push(`${label}: ${errorMessage(error)}`)
        }
      }
      if (features.welcomeGift) await step('gift', () => (intl ? this.claimTrial(fresh, id) : this.claimGift(fresh, id)))
      // The streak, lottery and cat trip belong to the CN growth centre only.
      // Makeups run before redemption, so a repaired streak can unlock its tier in the same pass.
      if (features.makeupCards && !intl) await step('makeup', () => this.makeupMissedDays(fresh, id))
      if (features.streakRewards && !intl) await step('streak', () => this.streakRewards(fresh, id))
      if (features.catTravel && !intl) await step('travel', () => this.catTravel(fresh, id))
      if (features.growthTaskRewards) await step('tasks', () => this.taskRewards(fresh, id))
      if (features.activityReport) await step('activity', () => reportChatActivity(this.fetchFn, fresh))
      if (features.webActivity && intl) {
        await step('web-activity', async () => {
          const result = await runWebActivity(fresh, { fetchFn: this.fetchFn })
          this.logger?.info(`[workbuddy-automation] ${id} finished the web activity conversation (${result.chunks} chunks)`)
        })
      }
      if (problems.length === 0) this.markDone(entry)
      else this.recordFailure(entry, id, problems.join('; '))
    } catch (error) {
      this.recordFailure(entry, id, errorMessage(error))
    }
  }

  private call(
    credentials: WorkBuddyCredentials,
    method: 'GET' | 'POST',
    url: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<WorkBuddyEnvelope> {
    return workBuddyEnvelopeCall(this.fetchFn, credentials, method, url, {
      ...(body === undefined ? {} : { body }),
      ...(headers === undefined ? {} : { headers }),
      signal: AbortSignal.timeout(AUTOMATION_TIMEOUT_MS),
    })
  }

  /** A transport or server failure is worth a retry; a business refusal (locked, already done) is not. */
  private failIfServer(envelope: WorkBuddyEnvelope, credentials: WorkBuddyCredentials): void {
    if (envelope.status >= 500 || envelope.status === 401) throw new Error(envelopeError(envelope, credentials.accessToken))
  }

  private async claimGift(credentials: WorkBuddyCredentials, id: string): Promise<void> {
    const base = workBuddyGrowthBase(credentials)
    const status = await this.call(credentials, 'POST', base + GIFT_STATUS_PATH)
    this.failIfServer(status, credentials)
    const data = isRecord(status.data) ? status.data : {}
    // Claim only what is pending: a blind claim reports "+0" for every account already served.
    if (!envelopeOk(status) || data.active !== true || data.claimed === true || !((readNumber(data.credit_num) ?? 0) > 0)) return
    const claimed = await this.call(credentials, 'POST', base + GIFT_CLAIM_PATH)
    this.failIfServer(claimed, credentials)
    if (envelopeOk(claimed)) this.logger?.info(`[workbuddy-automation] ${id} claimed the welcome gift`)
  }

  private async claimTrial(credentials: WorkBuddyCredentials, id: string): Promise<void> {
    const result = await this.call(credentials, 'POST', credentials.backend + INTL_TRIAL_PATH)
    if (result.code === TRIAL_ALREADY_CLAIMED || result.text.includes(`"code":${TRIAL_ALREADY_CLAIMED}`)) return
    this.failIfServer(result, credentials)
    if (envelopeOk(result)) this.logger?.info(`[workbuddy-automation] ${id} claimed the trial pack`)
  }

  private async streakRewards(credentials: WorkBuddyCredentials, id: string): Promise<void> {
    const base = workBuddyGrowthBase(credentials)
    const streak = await this.call(credentials, 'GET', base + STREAK_PATH)
    this.failIfServer(streak, credentials)
    const redemption = isRecord(streak.data) && isRecord(streak.data.redemption_status) ? streak.data.redemption_status : {}
    for (const tier of STREAK_TIERS) {
      const status = redemption[`tier_${tier}_status`]
      // Only a tier the service reports as neither locked nor claimed is redeemed.
      if (typeof status !== 'string' || status === 'locked' || status === 'claimed') continue
      const redeemed = await this.call(credentials, 'POST', base + STREAK_REDEEM_PATH, { tier, client_token: randomUUID() })
      this.failIfServer(redeemed, credentials)
      if (envelopeOk(redeemed)) this.logger?.info(`[workbuddy-automation] ${id} redeemed the ${tier} streak tier`)
    }
    const summary = await this.call(credentials, 'GET', base + LOTTERY_SUMMARY_PATH)
    this.failIfServer(summary, credentials)
    const chances = Math.min(MAX_DRAWS_PER_PASS, Math.max(0, Math.floor(readNumber(isRecord(summary.data) ? summary.data.chances : undefined) ?? 0)))
    let used = 0
    for (let draw = 0; draw < chances; draw += 1) {
      const result = await this.call(credentials, 'POST', base + LOTTERY_DRAW_PATH, { client_token: randomUUID() })
      this.failIfServer(result, credentials)
      if (!envelopeOk(result)) break
      used += 1
    }
    if (used > 0) this.logger?.info(`[workbuddy-automation] ${id} used ${used} lottery draw(s)`)
  }

  private async makeupMissedDays(credentials: WorkBuddyCredentials, id: string): Promise<void> {
    const base = workBuddyGrowthBase(credentials)
    const streak = await this.call(credentials, 'GET', base + STREAK_PATH)
    this.failIfServer(streak, credentials)
    if (!envelopeOk(streak) || !isRecord(streak.data)) return
    // No card held: the heatmap read is skipped altogether.
    const balance = isRecord(streak.data.makeup_cards) ? readNumber(streak.data.makeup_cards.balance) ?? 0 : 0
    if (balance <= 0) return
    const heatmap = await this.call(credentials, 'GET', base + HEATMAP_PATH)
    this.failIfServer(heatmap, credentials)
    if (!envelopeOk(heatmap)) return
    for (const day of makeupCandidates(streak.data, heatmap.data)) {
      const used = await this.call(credentials, 'POST', base + MAKEUP_USE_PATH, { target_date: day })
      this.failIfServer(used, credentials)
      // The first refusal ends the pass: the remaining days share whatever the refusal was about.
      if (!envelopeOk(used)) return
      this.logger?.info(`[workbuddy-automation] ${id} used a makeup card on ${day}`)
    }
  }

  private async catTravel(credentials: WorkBuddyCredentials, id: string): Promise<void> {
    const base = workBuddyGrowthBase(credentials)
    const status = await this.call(credentials, 'GET', base + TRAVEL_STATUS_PATH)
    this.failIfServer(status, credentials)
    if (!envelopeOk(status) || !isRecord(status.data)) return
    let state = status.data.state
    if (state === 'arrived') {
      const recordId = readNumber(status.data.record_id)
      if (recordId !== undefined) {
        const claimed = await this.call(credentials, 'POST', base + TRAVEL_CLAIM_PATH, { record_id: recordId })
        this.failIfServer(claimed, credentials)
        if (envelopeOk(claimed)) {
          state = 'idle'
          this.logger?.info(`[workbuddy-automation] ${id} collected the cat's travel reward`)
        }
      }
    }
    if (state === 'idle' && status.data.daily_limit_reached !== true) {
      const departed = await this.call(credentials, 'POST', base + TRAVEL_DEPART_PATH, { location_id: 1 })
      this.failIfServer(departed, credentials)
    }
  }

  private async taskRewards(credentials: WorkBuddyCredentials, id: string): Promise<void> {
    const base = workBuddyGrowthBase(credentials)
    const listed = await this.call(credentials, 'GET', base + TASKS_PATH)
    this.failIfServer(listed, credentials)
    if (!envelopeOk(listed)) return
    const tasks = parseGrowthTasks(listed.data)
    // Accepting is enrolment only; progress still comes from real use.
    const pending = tasks.filter((task) => task.acceptStatus === 'not_accepted').map((task) => task.code)
    if (pending.length > 0) {
      const accepted = await this.call(credentials, 'POST', base + TASKS_ACCEPT_PATH, { task_codes: pending })
      this.failIfServer(accepted, credentials)
    }
    // Rewards are claimed on the web growth centre, the only surface that pays them out.
    const web = { 'x-client-platform': 'web', origin: base, referer: `${base}/profile/growth-center` }
    for (const task of tasks.filter((candidate) => candidate.claimable)) {
      const claimed = await this.call(credentials, 'POST', `${base}/activity/growth/tasks/${encodeURIComponent(task.code)}/claim`, undefined, web)
      this.failIfServer(claimed, credentials)
      if (envelopeOk(claimed)) this.logger?.info(`[workbuddy-automation] ${id} claimed the reward of task ${task.code}`)
    }
  }
}
