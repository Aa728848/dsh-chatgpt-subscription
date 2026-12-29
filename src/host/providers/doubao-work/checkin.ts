/** Inspect both Doubao Work check-in surfaces and perform an explicit one-shot press. */
import { randomUUID } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'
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
import type {
  DoubaoWorkCheckinResultDto,
  DoubaoWorkCheckinSettings,
  DoubaoWorkCheckinSummaryDto,
} from '../../../shared/doubao-work-contracts.ts'
import { DoubaoWorkClient, type DoubaoWorkFetch } from './client.ts'
import {
  CHECKIN_CALL_TIMEOUT_MS,
  CHECKIN_GROUP,
  CHECKIN_REPORT_GRACE_MS,
  CHECKIN_REWARD_FAILED_STATUS,
  CHECKIN_SIGNIN_TASK,
} from './types.ts'
import type { DoubaoWorkCredentialStore, DoubaoWorkCredentials } from './token-store.ts'
import { doubaoWorkText } from './messages.ts'

export { CHECKIN_ATTEMPT_CAP, CHECKIN_INACTIVE_RECHECK_MS, CHECKIN_TICK_MS, localDateString }

export function doubaoWorkCheckinStatePath(): string {
  return dailyCheckinStatePath('doubao-work-checkin.json')
}

interface DailyTask {
  group: string
  task: Record<string, unknown>
  daily: Record<string, unknown>
}

function numeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function collectDailyTasks(
  value: unknown,
  inheritedGroup: string,
  out: DailyTask[],
  depth = 0,
): void {
  if (depth > 8 || out.length > 512) return
  if (Array.isArray(value)) {
    for (const item of value) collectDailyTasks(item, inheritedGroup, out, depth + 1)
    return
  }
  if (!isRecord(value)) return
  const group = typeof value.campaign_group_code === 'string' && value.campaign_group_code.trim() !== ''
    ? value.campaign_group_code.trim() : inheritedGroup
  for (const key of ['tasks', 'campaigns', 'milestones'] as const) {
    const rows = value[key]
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      if (!isRecord(row) || !isRecord(row.daily_checkin)) continue
      const rowGroup = typeof row.campaign_group_code === 'string' && row.campaign_group_code.trim() !== ''
        ? row.campaign_group_code.trim() : group
      out.push({ group: rowGroup, task: row, daily: row.daily_checkin })
    }
  }
  for (const key of ['campaign_group', 'campaign_groups'] as const) collectDailyTasks(value[key], group, out, depth + 1)
}

function findDailyTask(payload: Record<string, unknown>, fallbackGroup: string): DailyTask | undefined {
  const data = isRecord(payload.data) ? payload.data : payload
  const tasks: DailyTask[] = []
  collectDailyTasks(data, fallbackGroup, tasks)
  if (tasks.length === 0) return undefined
  return tasks.find(task => task.task.campaign_code === CHECKIN_SIGNIN_TASK) ?? tasks[0]
}

export interface DoubaoWorkCheckinState {
  readonly group: string
  readonly checkedInToday: boolean
  readonly taskStatus: number | undefined
  readonly streakDays: number | undefined
  readonly rewardAmount: number | undefined
  readonly rewardStatus: number | undefined
}

export function parseDoubaoWorkCheckinState(
  payload: Record<string, unknown>,
  fallbackGroup = CHECKIN_GROUP,
): DoubaoWorkCheckinState | undefined {
  const found = findDailyTask(payload, fallbackGroup)
  if (found === undefined) return undefined
  const { task, daily, group } = found
  const reward = isRecord(daily.reward) ? daily.reward : undefined
  return {
    group,
    checkedInToday: daily.checked_in_today === true,
    taskStatus: numeric(task.task_status),
    streakDays: numeric(daily.continuous_days ?? daily.streak_days ?? task.continuous_days),
    rewardAmount: numeric(daily.reward_amount ?? reward?.reward_amount),
    rewardStatus: numeric(daily.reward_status ?? task.reward_status ?? reward?.reward_status),
  }
}

export interface DoubaoWorkCheckinCallOptions {
  readonly client?: DoubaoWorkClient
  readonly fetchFn?: DoubaoWorkFetch
  /** Passed through when this call constructs its own client. */
  readonly controlQueryComplete?: boolean
  readonly signal?: AbortSignal
  readonly report?: boolean
}

function failed(message: string): DoubaoWorkCheckinResultDto { return { outcome: 'failed', message } }

function words(info: unknown): string {
  if (!isRecord(info)) return ''
  return [info.title, info.content]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .map(value => value.trim()).join('，')
}

type LandingOffer = { card?: { card_id: string; button_id?: string } }

function landingOffer(data: Record<string, unknown>): LandingOffer | undefined {
  const chosenType = numeric(data.chosen_type)
  if (chosenType === 1) {
    const page = isRecord(data.main_page_info) ? data.main_page_info : undefined
    const buttons = Array.isArray(page?.buttons) ? page.buttons : []
    if (buttons.some(button => isRecord(button) && numeric(button.button_type) === 2)) return {}
  }
  if (chosenType === 3) {
    const cards = Array.isArray(data.landing_cards) ? data.landing_cards : []
    for (const card of cards) {
      if (!isRecord(card) || typeof card.card_id !== 'string' || card.card_id === '') continue
      const buttons = Array.isArray(card.buttons) ? card.buttons : []
      const button = buttons.find(item => isRecord(item) && numeric(item.interaction_type) === 2)
      if (button === undefined) continue
      return {
        card: {
          card_id: card.card_id,
          ...(isRecord(button) && typeof button.button_id === 'string' && button.button_id !== ''
            ? { button_id: button.button_id } : {}),
        },
      }
    }
  }
  return undefined
}

function reportBody(offer: LandingOffer): Record<string, unknown> {
  return {
    event_type: 'user_operate',
    biz_event_name: 'check_in',
    ...(offer.card === undefined ? {} : { card_event: { ...offer.card, event_id: randomUUID() } }),
  }
}

interface PressDefaults { streakDays?: number; rewardAmount?: number }

function mapPressResult(
  claimed: Record<string, unknown>,
  defaults: PressDefaults,
): DoubaoWorkCheckinResultDto {
  const data = isRecord(claimed.data) ? claimed.data : {}
  const rewardStatus = numeric(data.reward_status)
  const streak = numeric(data.continuous_days) ?? defaults.streakDays
  const credit = numeric(data.reward_amount) ?? defaults.rewardAmount
  if (data.checked_in !== true) {
    return failed(doubaoWorkText('checkin.serverUnconfirmed'))
  }
  if (rewardStatus === CHECKIN_REWARD_FAILED_STATUS) {
    return {
      outcome: 'done',
      message: doubaoWorkText('checkin.rewardFailedAfterPress'),
      ...(streak !== undefined && streak > 0 ? { streakDays: streak } : {}),
    }
  }
  if (data.idempotent === true) {
    return {
      outcome: 'done',
      message: doubaoWorkText('checkin.alreadyDone'),
      ...(streak !== undefined && streak > 0 ? { streakDays: streak } : {}),
    }
  }
  return {
    outcome: 'claimed',
    message: doubaoWorkText('checkin.claimed')
      + (credit !== undefined && credit > 0 ? doubaoWorkText('checkin.claimedCredit', { credit }) : ''),
    ...(streak !== undefined && streak > 0 ? { streakDays: streak } : {}),
    ...(credit !== undefined && credit > 0 ? { claimedAmount: credit } : {}),
  }
}

/**
 * Inspect the desktop campaign first, then the growth landing surface when no
 * daily task exists. A press has no retry. A landing report is instrumentation
 * beside the press, bounded by its own grace, and can never overturn a landed
 * check-in; the desktop campaign's own press sends no report.
 */
export async function runDoubaoWorkCheckin(
  credentials: DoubaoWorkCredentials,
  options: DoubaoWorkCheckinCallOptions = {},
): Promise<DoubaoWorkCheckinResultDto> {
  const client = options.client ?? new DoubaoWorkClient({
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    ...(options.controlQueryComplete === undefined ? {} : { controlQueryComplete: options.controlQueryComplete }),
  })
  type ControlEndpoint = 'checkinDetail' | 'checkinLanding' | 'checkinPress' | 'checkinReport'
  const control = (
    endpoint: ControlEndpoint,
    body: Record<string, unknown>,
    call: { allowCode200?: boolean; timeoutMs?: number } = {},
  ) => client.postControl(credentials, endpoint, body, {
    timeoutMs: call.timeoutMs ?? CHECKIN_CALL_TIMEOUT_MS,
    ...(call.allowCode200 === true ? { allowCode200: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const pressOnce = async (
    offer: LandingOffer | undefined,
    report: boolean,
    defaults: PressDefaults,
  ): Promise<DoubaoWorkCheckinResultDto> => {
    const instrumentation = report && offer !== undefined
      ? control('checkinReport', reportBody(offer), { timeoutMs: CHECKIN_REPORT_GRACE_MS }).catch(() => undefined)
      : Promise.resolve(undefined)
    let claimed: Record<string, unknown> | undefined
    let pressError: unknown
    try {
      claimed = await control('checkinPress', {})
    } catch (error) {
      pressError = error
    } finally {
      await instrumentation
    }
    if (claimed === undefined) {
      return failed(doubaoWorkText('checkin.pressUnconfirmed', {
        reason: errorMessage(pressError).slice(0, 240),
      }))
    }
    return mapPressResult(claimed, defaults)
  }
  let detail: Record<string, unknown> | undefined
  let detailProblem: unknown
  try {
    detail = await control('checkinDetail', { campaign_group_code: CHECKIN_GROUP }, { allowCode200: true })
  } catch (error) {
    detailProblem = error
  }
  const state = detail === undefined ? undefined : parseDoubaoWorkCheckinState(detail)
  if (state !== undefined) {
    if (state.checkedInToday) {
      const lost = state.rewardStatus === CHECKIN_REWARD_FAILED_STATUS
      const said = [
        state.streakDays !== undefined && state.streakDays > 0
          ? doubaoWorkText('checkin.streakSegment', { days: state.streakDays }) : '',
        !lost && state.rewardAmount !== undefined && state.rewardAmount > 0
          ? doubaoWorkText('checkin.rewardSegment', { amount: state.rewardAmount }) : '',
      ].filter(Boolean)
      return {
        outcome: 'done',
        message: lost ? doubaoWorkText('checkin.alreadyDoneRewardLost')
          : doubaoWorkText('checkin.todayDone') + (said.length > 0
            ? doubaoWorkText('checkin.doneSuffix', { details: said.join(doubaoWorkText('list.separator')) }) : ''),
        ...(state.streakDays !== undefined && state.streakDays > 0 ? { streakDays: state.streakDays } : {}),
      }
    }
    return pressOnce(undefined, false, {
      ...(state.streakDays !== undefined ? { streakDays: state.streakDays } : {}),
      ...(state.rewardAmount !== undefined && state.rewardStatus !== CHECKIN_REWARD_FAILED_STATUS
        ? { rewardAmount: state.rewardAmount } : {}),
    })
  }
  if (detailProblem instanceof LlmError && detailProblem.code === 'AUTH') {
    return failed(doubaoWorkText('checkin.detailFailed', { reason: errorMessage(detailProblem).slice(0, 240) }))
  }
  let landing: Record<string, unknown>
  try {
    landing = await control('checkinLanding', {}, { allowCode200: true })
  } catch (error) {
    const reason = detailProblem ?? error
    return failed(doubaoWorkText('checkin.detailFailed', { reason: errorMessage(reason).slice(0, 240) }))
  }
  const landingData = isRecord(landing.data) ? landing.data : {}
  if (numeric(landingData.chosen_type) === 2) {
    const message = words(landingData.complete_page_info)
    return { outcome: 'done', ...(message === '' ? {} : { message }) }
  }
  const offer = landingOffer(landingData)
  if (offer === undefined) {
    if (detailProblem !== undefined) {
      return failed(doubaoWorkText('checkin.detailFailed', { reason: errorMessage(detailProblem).slice(0, 240) }))
    }
    if (!client.hasCompleteControlQuery()) {
      return failed(doubaoWorkText('checkin.completeQueryRequired'))
    }
    return { outcome: 'inactive', message: doubaoWorkText('checkin.inactive') }
  }
  const result = await pressOnce(offer, options.report !== false, {})
  const landingMessage = words(landingData.complete_page_info)
  if (result.outcome === 'claimed' && result.message === doubaoWorkText('checkin.claimed') && landingMessage !== '') {
    return { ...result, message: landingMessage }
  }
  return result
}

interface CheckinAccountState extends DailyCheckinAccountState {
  claimedAmount?: number
}

export interface DoubaoWorkCheckinServiceOptions extends DailyCheckinBaseOptions {
  readonly settings: () => DoubaoWorkCheckinSettings
  readonly client?: DoubaoWorkClient
  readonly report?: boolean
}

/** Shared daily scheduler; only an explicit run bypasses the enabled preference. */
export class DoubaoWorkCheckinService extends DailyCheckinScheduler<
  DoubaoWorkCredentials, CheckinAccountState, DoubaoWorkCheckinSummaryDto
> {
  private readonly store: DoubaoWorkCredentialStore
  private readonly client: DoubaoWorkClient
  private readonly report: boolean

  constructor(store: DoubaoWorkCredentialStore, options: DoubaoWorkCheckinServiceOptions) {
    super(options, {
      logPrefix: 'doubao-work-checkin',
      defaultStatePath: doubaoWorkCheckinStatePath(),
      stateVersion: 1,
    })
    this.store = store
    this.client = options.client ?? new DoubaoWorkClient({
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    this.report = options.report !== false
  }

  protected override parseExtraEntry(raw: Record<string, unknown>, entry: CheckinAccountState): void {
    const claimed = asFiniteCount(raw.claimedAmount)
    if (claimed !== undefined) entry.claimedAmount = claimed
  }

  protected override recheckDoneOnManual(): boolean { return true }

  protected async listAccounts(): Promise<DoubaoWorkCredentials[]> {
    return this.store.list()
  }

  protected accountId(credentials: DoubaoWorkCredentials): string { return credentials.id }

  protected async checkinAccount(
    credentials: DoubaoWorkCredentials,
    id: string,
    entry: CheckinAccountState,
  ): Promise<void> {
    try {
      const result = await runDoubaoWorkCheckin(credentials, {
        client: this.client,
        ...(this.fetchFn === undefined ? {} : { fetchFn: this.fetchFn }),
        report: this.report,
      })
      if (result.outcome === 'done' || result.outcome === 'claimed') {
        this.markDone(entry)
        if (result.streakDays !== undefined) entry.streakDays = result.streakDays
        if (result.outcome === 'claimed' && result.claimedAmount !== undefined) entry.claimedAmount = result.claimedAmount
        else delete entry.claimedAmount
        this.logger?.info('[doubao-work-checkin] ' + id + ' ' + result.outcome + (result.message === undefined ? '' : ': ' + result.message))
        return
      }
      if (result.outcome === 'inactive') {
        this.markInactive(entry, Date.now())
        this.logger?.info('[doubao-work-checkin] ' + id + ' inactive: ' + (result.message ?? 'no campaign'))
        return
      }
      this.recordFailure(entry, id, result.message ?? doubaoWorkText('checkin.failed'))
      // A failed check-in may already have consumed the day's reward upstream.
      // Automatic passes must re-read, not re-submit; only an explicit manual run bypasses this.
      entry.attempts = Math.max(entry.attempts, CHECKIN_ATTEMPT_CAP)
    } catch (error) {
      this.recordFailure(entry, id, errorMessage(error))
      entry.attempts = Math.max(entry.attempts, CHECKIN_ATTEMPT_CAP)
    }
  }

  protected override buildSummary(
    base: { enabled: boolean; totalAccounts: number; doneToday: number; skippedToday: number; failedToday: number; lastRunAt: number | null },
    doneEntries: readonly CheckinAccountState[],
  ): DoubaoWorkCheckinSummaryDto {
    let streakDays: number | undefined
    let claimedAmount: number | undefined
    for (const entry of doneEntries) {
      if (entry.streakDays !== undefined && (streakDays === undefined || entry.streakDays > streakDays)) streakDays = entry.streakDays
      if (entry.claimedAmount !== undefined) claimedAmount = (claimedAmount ?? 0) + entry.claimedAmount
    }
    return {
      ...base,
      ...(streakDays === undefined ? {} : { streakDays }),
      ...(claimedAmount === undefined ? {} : { claimedAmount }),
    }
  }
}
