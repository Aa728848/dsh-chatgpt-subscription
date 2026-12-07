import { claimQoderCampaign, listQoderCampaigns, qoderCheckinCampaignDto, type QoderCampaign, type QoderClaimResult } from './checkin.ts'
import type { QoderRegion } from '../../../shared/qoder-contracts.ts'

/** 自动领取的补检间隔；上游活动可能稍后开放，所以不能只在启动时查一次。 */
export const QODER_CHECKIN_AUTO_CLAIM_INTERVAL_MS = 10 * 60 * 1000

export interface QoderCheckinTarget {
  accountId: string
  credentials: { accessToken: string; region: QoderRegion }
}

export interface QoderCheckinAutoClaimSettings {
  checkinEnabled: boolean
  checkinAutoClaim: boolean
}

export interface QoderCheckinAutoClaimOptions {
  fetchFn: typeof fetch
  env?: NodeJS.ProcessEnv
  intervalMs?: number
  now?: () => number
  ready?: () => Promise<void>
  settings: () => QoderCheckinAutoClaimSettings | Promise<QoderCheckinAutoClaimSettings>
  target: () => Promise<QoderCheckinTarget>
  logger?: {
    info(message: string): void
    warn(message: string): void
  }
}

/** 本进程已经提交过该活动；继续提交可能重复领取。 */
export class QoderCheckinAlreadyAttemptedError extends Error {}

/**
 * Qoder 自动领取调度器。
 *
 * 自动与手动领取共用一条串行队列，避免两个入口同时提交同一活动。一次领取在提交前按
 * 「账号 + 活动 + 本地日期」记录：同一账号当天只要上游仍说它可领，本进程就不会重发；
 * 上游明确结算、切换账号或进入新一天后才解除。进程在提交后崩溃时无法跨重启保证只发一次，
 * 这一点不从内存状态里假装做到。
 */
export class QoderCheckinAutoClaimService {
  private readonly controller = new AbortController()
  private readonly attempted = new Map<string, Map<string, string>>()
  private tail: Promise<void> = Promise.resolve()
  private autoRun: Promise<void> | null = null
  private timer: ReturnType<typeof setInterval> | undefined
  private disposed = false

  constructor(private readonly options: QoderCheckinAutoClaimOptions) {}

  /** 启动后台补检；首次执行会先等设置存储完成预热。 */
  start(): void {
    if (this.disposed || this.timer !== undefined) return
    const intervalMs = this.options.intervalMs !== undefined && Number.isFinite(this.options.intervalMs)
      && this.options.intervalMs > 0
      ? this.options.intervalMs
      : QODER_CHECKIN_AUTO_CLAIM_INTERVAL_MS
    const timer = setInterval(() => {
      void this.runAuto().catch((error: unknown) => { this.warn(error) })
    }, intervalMs)
    const unref = (timer as { unref?: () => void }).unref
    unref?.call(timer)
    this.timer = timer
    void this.options.ready?.().catch(() => undefined)
      .then(() => this.runAuto())
      .catch((error: unknown) => { this.warn(error) })
  }

  /** 停止定时器并中止在途请求；已提交到上游的领取无法撤回。 */
  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    this.controller.abort()
  }

  /** 运行一次自动领取；已有自动任务在排队或在途时复用它。 */
  runAuto(): Promise<void> {
    if (this.autoRun !== null) return this.autoRun
    const run = this.enqueue(() => this.executeAuto()).finally(() => {
      if (this.autoRun === run) this.autoRun = null
    })
    this.autoRun = run
    return run
  }

  /** 手动领取与自动领取串行，避免用户点击和后台任务同时提交。 */
  claimManual(campaignId: string): Promise<QoderClaimResult> {
    return this.enqueue(() => this.executeManual(campaignId))
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async enabled(): Promise<boolean> {
    const settings = await this.options.settings()
    return settings.checkinEnabled === true && settings.checkinAutoClaim === true
  }

  private async executeAuto(): Promise<void> {
    await this.options.ready?.()
    if (this.disposed || !(await this.enabled())) return
    const target = await this.options.target()
    const campaigns = await listQoderCampaigns(target.credentials, this.requestOptions())
    const today = this.today()
    this.releaseSettled(target.accountId, campaigns, today)
    for (const campaign of campaigns) {
      if (this.disposed || !(await this.enabled())) return
      const dto = qoderCheckinCampaignDto(campaign)
      // 自动流程只提交上游明确可领且奖励是 Credits 的活动；其它权益与未知状态留给用户判断。
      if (dto.claimed || dto.claimable !== true) continue
      if (campaign.rewardCredits === undefined || campaign.rewardCredits <= 0) continue
      if (this.wasAttempted(target.accountId, campaign.id, today)) continue
      const current = await this.options.target()
      // 列表属于旧账号时宁可整轮放弃，也不能把旧账号的活动交给新账号领取。
      if (current.accountId !== target.accountId) return
      this.markAttempted(current.accountId, campaign.id, today)
      try {
        const claimed = await claimQoderCampaign(current.credentials, campaign.id, this.requestOptions())
        this.options.logger?.info(
          `[qoder-checkin] auto-claimed ${campaign.id}`
          + (claimed.rewardCredits === undefined ? '' : ` (+${claimed.rewardCredits} Credits)`),
        )
      } catch (error) {
        // 结果不明或被拒绝都不自动重发；上游明确改变状态后才会解除。
        this.options.logger?.warn(`[qoder-checkin] auto-claim ${campaign.id} failed: ${this.messageOf(error)}`)
      }
    }
  }

  private async executeManual(campaignId: string): Promise<QoderClaimResult> {
    await this.options.ready?.()
    if (this.disposed) throw new Error('Qoder check-in service is disposed.')
    const settings = await this.options.settings()
    if (!settings.checkinEnabled) throw new Error('Check-in is disabled.')
    const target = await this.options.target()
    const today = this.today()
    if (this.wasAttempted(target.accountId, campaignId, today)) {
      throw new QoderCheckinAlreadyAttemptedError(
        'This campaign was already submitted by this process; wait for the upstream status to change.',
      )
    }
    this.markAttempted(target.accountId, campaignId, today)
    return claimQoderCampaign(target.credentials, campaignId, this.requestOptions())
  }

  private requestOptions(): { fetchFn: typeof fetch; signal: AbortSignal; env?: NodeJS.ProcessEnv } {
    return {
      fetchFn: this.options.fetchFn,
      signal: this.controller.signal,
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
    }
  }

  private today(): string {
    const date = new Date(this.options.now?.() ?? Date.now())
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }

  private attemptsOf(accountId: string): Map<string, string> {
    const existing = this.attempted.get(accountId)
    if (existing !== undefined) return existing
    const created = new Map<string, string>()
    this.attempted.set(accountId, created)
    return created
  }

  private wasAttempted(accountId: string, campaignId: string, today: string): boolean {
    return this.attemptsOf(accountId).get(campaignId) === today
  }

  private markAttempted(accountId: string, campaignId: string, today: string): void {
    this.attemptsOf(accountId).set(campaignId, today)
  }

  private releaseSettled(accountId: string, campaigns: readonly QoderCampaign[], today: string): void {
    const attempts = this.attemptsOf(accountId)
    for (const [id, date] of attempts) {
      if (date !== today) attempts.delete(id)
    }
    const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]))
    for (const id of attempts.keys()) {
      const campaign = byId.get(id)
      if (campaign === undefined) continue
      const dto = qoderCheckinCampaignDto(campaign)
      if (dto.claimed || dto.claimable === false) attempts.delete(id)
    }
  }

  private warn(error: unknown): void {
    this.options.logger?.warn(`[qoder-checkin] automatic pass failed: ${this.messageOf(error)}`)
  }

  private messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }
}
