/**
 * Step Code 额度活动：官方 Dashboard 协议、持久化状态与自动领取调度。
 *
 * 领取是写操作，所以这里的所有 guard 都默认失败关闭：查询不到唯一可领取活动、
 * 状态文件写不进去、结果不确定或身份被拒绝时，一律不提交。
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import type {
  StepCodeCampaignState,
  StepCodeCampaignStatusDto,
  StepCodeProfile,
} from '../../../shared/step-code-contracts.ts'
import type { StepCodeQuotaCredential } from './client.ts'
import {
  CAMPAIGN_ACTIVITY,
  CAMPAIGN_CLIENT,
  CAMPAIGN_ENVELOPE_STATUS,
  CAMPAIGN_MAX_DAILY_ATTEMPTS,
  CAMPAIGN_MAX_RESPONSE_BYTES,
  CAMPAIGN_PAGE_TEMPLATE_ID_PATTERN,
  CAMPAIGN_PATHS,
  CAMPAIGN_TIMEOUT_MS,
  OASIS_APP_ID,
  OASIS_PLATFORM,
  authBaseForProfile,
} from './types.ts'

export interface StepCampaignActivity {
  readonly seriesCode: string
  readonly activityType: number
  readonly state: number
  readonly waitReason: number | null
  readonly verifyUrl: string | null
  readonly claimTemplateId: string | null
}

export interface StepCampaignGrant {
  readonly seriesCode: string
  readonly status: number
}

export interface StepCampaignList {
  readonly status: number
  readonly activities: StepCampaignActivity[]
  readonly retryAfterSeconds: number | null
}

export interface StepCampaignClaim {
  readonly status: number
  readonly activity: StepCampaignActivity | null
  readonly retryAfterSeconds: number | null
  readonly grant: StepCampaignGrant | null
}

export interface StepCampaignGrants {
  readonly status: number
  readonly grants: StepCampaignGrant[]
}

type CampaignCallFailureKind = 'auth' | 'rate-limit' | 'rejected' | 'uncertain' | 'protocol'

type CampaignCallResult =
  | { readonly ok: true; readonly payload: Record<string, unknown> }
  | {
    readonly ok: false
    readonly kind: CampaignCallFailureKind
    readonly status: number | null
    readonly retryAfterSeconds: number | null
  }

interface CampaignRequestOptions {
  readonly fetchFn?: typeof fetch
  readonly signal?: AbortSignal
  readonly env?: NodeJS.ProcessEnv
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function integer(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined
  return value
}

function retrySeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function httpUrl(value: unknown): string | null {
  const candidate = text(value)
  if (candidate === undefined) return null
  try {
    const url = new URL(candidate)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}

function parseActivity(value: unknown): StepCampaignActivity | undefined {
  const record = isRecord(value) ? value : undefined
  if (record === undefined) return undefined
  const seriesCode = text(record.series_code)
  const activityType = integer(record.activity_type)
  const state = integer(record.state)
  if (seriesCode === undefined || activityType === undefined || state === undefined) return undefined
  let claimTemplateId: string | null = null
  if (Array.isArray(record.page_templates)) {
    for (const entry of record.page_templates) {
      if (!isRecord(entry) || integer(entry.page_type) !== CAMPAIGN_ACTIVITY.pageType.claim) continue
      const templateId = text(entry.page_template_id)
      if (templateId !== undefined && CAMPAIGN_PAGE_TEMPLATE_ID_PATTERN.test(templateId)) {
        claimTemplateId = templateId
        break
      }
    }
  }
  return {
    seriesCode,
    activityType,
    state,
    waitReason: integer(record.wait_reason) ?? null,
    verifyUrl: httpUrl(record.verify_url),
    claimTemplateId,
  }
}

function parseGrant(value: unknown): StepCampaignGrant | undefined {
  const record = isRecord(value) ? value : undefined
  if (record === undefined) return undefined
  const seriesCode = text(record.series_code)
  const status = integer(record.status)
  return seriesCode === undefined || status === undefined ? undefined : { seriesCode, status }
}

export function parseStepCampaignList(value: unknown): StepCampaignList | undefined {
  const record = isRecord(value) ? value : undefined
  const status = integer(record?.status)
  if (record === undefined || status === undefined) return undefined
  const rawActivities = record.activities ?? []
  if (!Array.isArray(rawActivities)) return undefined
  const activities: StepCampaignActivity[] = []
  for (const raw of rawActivities) {
    const activity = parseActivity(raw)
    if (activity === undefined) return undefined
    activities.push(activity)
  }
  return { status, activities, retryAfterSeconds: retrySeconds(record.retry_after) }
}

export function parseStepCampaignClaim(value: unknown): StepCampaignClaim | undefined {
  const record = isRecord(value) ? value : undefined
  const status = integer(record?.status)
  if (record === undefined || status === undefined) return undefined
  const activity = record.activity === undefined || record.activity === null ? null : parseActivity(record.activity) ?? undefined
  const grant = record.grant === undefined || record.grant === null ? null : parseGrant(record.grant) ?? undefined
  if (activity === undefined || grant === undefined) return undefined
  return { status, activity, retryAfterSeconds: retrySeconds(record.retry_after), grant }
}

export function parseStepCampaignGrants(value: unknown): StepCampaignGrants | undefined {
  const record = isRecord(value) ? value : undefined
  const status = integer(record?.status)
  if (record === undefined || status === undefined) return undefined
  const rawGrants = record.grants ?? []
  if (!Array.isArray(rawGrants)) return undefined
  const grants: StepCampaignGrant[] = []
  for (const raw of rawGrants) {
    const grant = parseGrant(raw)
    if (grant === undefined) return undefined
    grants.push(grant)
  }
  return { status, grants }
}

/** 官方 `callDashboard` 的活动请求头；device id 来自真实额度凭据。 */
export function stepCampaignRequestHeaders(credential: StepCodeQuotaCredential): Record<string, string> {
  return {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    'Oasis-Token': credential.token,
    cookie: 'Oasis-Token=' + credential.token,
    'Oasis-appID': OASIS_APP_ID,
    'Oasis-Platform': OASIS_PLATFORM,
    'Oasis-Webid': credential.deviceId,
    [CAMPAIGN_CLIENT.headers.name]: CAMPAIGN_CLIENT.name,
    [CAMPAIGN_CLIENT.headers.version]: CAMPAIGN_CLIENT.version,
    [CAMPAIGN_CLIENT.headers.deviceId]: credential.deviceId,
  }
}

async function boundedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > CAMPAIGN_MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('campaign response exceeded the maximum size')
  }
  const body = response.body
  if (body === null) return ''
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      if (next.value === undefined) continue
      total += next.value.byteLength
      if (total > CAMPAIGN_MAX_RESPONSE_BYTES) throw new Error('campaign response exceeded the maximum size')
      chunks.push(Buffer.from(next.value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function callDashboard(
  requestPath: string,
  credential: StepCodeQuotaCredential,
  profile: StepCodeProfile,
  options: CampaignRequestOptions,
): Promise<CampaignCallResult> {
  const fetchFn = options.fetchFn ?? fetch
  const authBase = authBaseForProfile(profile, options.env ?? process.env)
  const timeout = AbortSignal.timeout(CAMPAIGN_TIMEOUT_MS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  let response: Response
  try {
    response = await fetchFn(authBase + requestPath, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: stepCampaignRequestHeaders(credential),
      body: '{}',
      signal,
    })
  } catch {
    return { ok: false, kind: 'uncertain', status: null, retryAfterSeconds: null }
  }
  const retryAfterSeconds = retrySeconds(response.headers.get('retry-after'))
  if (response.status === 401 || response.status === 403) {
    return { ok: false, kind: 'auth', status: response.status, retryAfterSeconds }
  }
  if (response.status === 429) {
    return { ok: false, kind: 'rate-limit', status: response.status, retryAfterSeconds }
  }
  if (!response.ok) {
    return {
      ok: false,
      kind: response.status >= 500 ? 'uncertain' : 'rejected',
      status: response.status,
      retryAfterSeconds,
    }
  }
  let payload: unknown
  try {
    payload = JSON.parse(await boundedText(response)) as unknown
  } catch {
    return { ok: false, kind: 'protocol', status: response.status, retryAfterSeconds }
  }
  if (!isRecord(payload)) return { ok: false, kind: 'protocol', status: response.status, retryAfterSeconds }
  return { ok: true, payload }
}

export async function readStepCampaigns(
  credential: StepCodeQuotaCredential,
  profile: StepCodeProfile,
  options: CampaignRequestOptions = {},
): Promise<StepCampaignList | undefined> {
  const result = await callDashboard(CAMPAIGN_PATHS.list, credential, profile, options)
  if (!result.ok) return undefined
  return parseStepCampaignList(result.payload)
}

export async function claimStepCampaign(
  credential: StepCodeQuotaCredential,
  profile: StepCodeProfile,
  options: CampaignRequestOptions = {},
): Promise<{ readonly call: CampaignCallResult; readonly claim: StepCampaignClaim | undefined }> {
  const call = await callDashboard(CAMPAIGN_PATHS.claim, credential, profile, options)
  return { call, claim: call.ok ? parseStepCampaignClaim(call.payload) : undefined }
}

export async function readStepCampaignGrants(
  credential: StepCodeQuotaCredential,
  profile: StepCodeProfile,
  options: CampaignRequestOptions = {},
): Promise<StepCampaignGrants | undefined> {
  const result = await callDashboard(CAMPAIGN_PATHS.grants, credential, profile, options)
  if (!result.ok) return undefined
  return parseStepCampaignGrants(result.payload)
}

/** 自动领取状态文件；只保存哈希身份与非机密结果。 */
export function stepCampaignStatePath(): string {
  return path.join(dshHomeDir(), 'storages', 'step-code-campaign.json')
}

interface CampaignEntry {
  state: StepCodeCampaignState
  phase: 'idle' | 'submitting' | 'uncertain'
  seriesCode: string | null
  checkedAt: number | null
  lastAttemptAt: number | null
  retryAfterSeconds: number | null
  retryAt: number | null
  verifyUrl: string | null
  error: string | null
  attemptsDate: string | null
  attempts: number
}

interface CampaignStateDocument {
  version: 1
  entries: Record<string, CampaignEntry>
}

function emptyEntry(): CampaignEntry {
  return {
    state: 'idle',
    phase: 'idle',
    seriesCode: null,
    checkedAt: null,
    lastAttemptAt: null,
    retryAfterSeconds: null,
    retryAt: null,
    verifyUrl: null,
    error: null,
    attemptsDate: null,
    attempts: 0,
  }
}

function parseEntry(value: unknown): CampaignEntry | undefined {
  if (!isRecord(value)) return undefined
  const entry = emptyEntry()
  const states: readonly StepCodeCampaignState[] = [
    'idle', 'claimable', 'not_open', 'sold_out', 'claimed', 'verification_required',
    'rate_limited', 'granting', 'granted', 'uncertain', 'failed', 'unavailable',
  ]
  if (states.includes(value.state as StepCodeCampaignState)) entry.state = value.state as StepCodeCampaignState
  if (value.phase === 'submitting' || value.phase === 'uncertain') entry.phase = value.phase
  entry.seriesCode = text(value.seriesCode) ?? null
  entry.checkedAt = integer(value.checkedAt) ?? null
  entry.lastAttemptAt = integer(value.lastAttemptAt) ?? null
  entry.retryAfterSeconds = integer(value.retryAfterSeconds) ?? null
  entry.retryAt = integer(value.retryAt) ?? null
  entry.verifyUrl = httpUrl(value.verifyUrl)
  entry.error = text(value.error) ?? null
  entry.attemptsDate = text(value.attemptsDate) ?? null
  entry.attempts = integer(value.attempts) ?? 0
  // 进程在提交后崩溃时没有机会写结果；下一次启动必须按“未知”处理。
  if (entry.phase === 'submitting') {
    entry.phase = 'uncertain'
    entry.state = 'uncertain'
    entry.error = '上次领取结果未确认；自动流程不会重发。'
  }
  return entry
}

function localDate(nowMs: number): string {
  const date = new Date(nowMs)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export interface StepCodeCampaignServiceOptions {
  readonly fetchFn?: typeof fetch
  readonly env?: NodeJS.ProcessEnv
  readonly statePath?: string
  readonly now?: () => number
  readonly settings: () => { readonly autoClaimCampaigns: boolean } | Promise<{ readonly autoClaimCampaigns: boolean }>
  readonly credential: () => Promise<StepCodeQuotaCredential | null>
  readonly profile: () => Promise<StepCodeProfile | null>
  readonly onSettled?: () => Promise<void>
}

export class StepCodeCampaignService {
  private readonly statePath: string
  private readonly now: () => number
  private entries: Record<string, CampaignEntry> = {}
  private loaded = false
  private current: Promise<void> | null = null
  private disposed = false
  private readonly controller = new AbortController()

  constructor(private readonly options: StepCodeCampaignServiceOptions) {
    this.statePath = options.statePath ?? stepCampaignStatePath()
    this.now = options.now ?? (() => Date.now())
  }

  /** 释放 timer 时一并中止在途请求。 */
  dispose(): void {
    this.disposed = true
    this.controller.abort()
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(await fs.readFile(this.statePath, 'utf8')) as unknown
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) return
      for (const [key, raw] of Object.entries(parsed.entries)) {
        const entry = parseEntry(raw)
        if (entry !== undefined) this.entries[key] = entry
      }
    } catch {
      // 缺失或损坏的状态文件从空状态开始；上游查询仍是每一次提交的权威 guard。
    }
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true })
    const temporary = `${this.statePath}.tmp.${process.pid}.${Date.now()}`
    const document: CampaignStateDocument = { version: 1, entries: this.entries }
    await fs.writeFile(temporary, JSON.stringify(document, null, 2) + '\n', 'utf8')
    await fs.rename(temporary, this.statePath)
  }

  private async saveBestEffort(): Promise<void> {
    await this.save().catch(() => undefined)
  }

  private async identity(): Promise<{ key: string; credential: StepCodeQuotaCredential; profile: StepCodeProfile } | null> {
    const [credential, profile] = await Promise.all([this.options.credential(), this.options.profile()])
    if (credential === null || profile === null) return null
    const key = createHash('sha256')
      .update(profile + '\0' + credential.deviceId + '\0' + (credential.account ?? ''))
      .digest('hex')
    return { key, credential, profile }
  }

  async status(): Promise<StepCodeCampaignStatusDto> {
    const settings = await this.options.settings()
    await this.load()
    const identity = await this.identity().catch(() => null)
    if (identity === null) {
      return {
        enabled: settings.autoClaimCampaigns,
        state: 'unavailable',
        checkedAt: null,
        lastAttemptAt: null,
        retryAfterSeconds: null,
        verifyUrl: null,
        error: '需要开发者中心额度凭据与 Step Code 号池。',
      }
    }
    const entry = this.entries[identity.key] ?? emptyEntry()
    const nowMs = this.now()
    const retryAfterSeconds = entry.retryAt === null || entry.retryAt <= nowMs
      ? null
      : Math.max(1, Math.ceil((entry.retryAt - nowMs) / 1000))
    return {
      enabled: settings.autoClaimCampaigns,
      state: entry.checkedAt === null && !settings.autoClaimCampaigns ? 'disabled' : entry.state,
      checkedAt: entry.checkedAt,
      lastAttemptAt: entry.lastAttemptAt,
      retryAfterSeconds,
      verifyUrl: entry.verifyUrl,
      ...(entry.error === null ? {} : { error: entry.error }),
    }
  }

  /** 自动与检查共用一个单飞流程；检查永不 claim。 */
  run(mode: 'auto' | 'check'): Promise<void> {
    if (this.current !== null) return this.current
    const running = this.execute(mode).finally(() => {
      if (this.current === running) this.current = null
    })
    this.current = running
    return running
  }

  private async execute(mode: 'auto' | 'check'): Promise<void> {
    if (this.disposed) return
    const settings = await this.options.settings()
    if (mode === 'auto' && !settings.autoClaimCampaigns) return
    await this.load()
    const identity = await this.identity().catch(() => null)
    if (identity === null) return
    const entry = this.entries[identity.key] ?? emptyEntry()
    this.entries[identity.key] = entry
    const nowMs = this.now()
    const today = localDate(nowMs)
    if (entry.attemptsDate !== today) {
      entry.attemptsDate = today
      entry.attempts = 0
    }
    const requestOptions: CampaignRequestOptions = {
      ...(this.options.fetchFn === undefined ? {} : { fetchFn: this.options.fetchFn }),
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
      signal: this.controller.signal,
    }
    const list = await readStepCampaigns(identity.credential, identity.profile, requestOptions)
    if (list === undefined) {
      entry.state = 'unavailable'
      entry.error = 'Step 活动查询失败或响应形状无法识别。'
      await this.saveBestEffort()
      return
    }
    if (list.status === CAMPAIGN_ENVELOPE_STATUS.rateLimit) {
      entry.state = 'rate_limited'
      entry.retryAfterSeconds = list.retryAfterSeconds
      entry.retryAt = list.retryAfterSeconds === null ? null : nowMs + list.retryAfterSeconds * 1000
      entry.error = '操作过于频繁，请稍后再试。'
      await this.saveBestEffort()
      return
    }
    if (list.status !== CAMPAIGN_ENVELOPE_STATUS.ok) {
      entry.state = 'unavailable'
      entry.error = 'Step 活动查询失败或响应形状无法识别。'
      await this.saveBestEffort()
      return
    }
    entry.checkedAt = nowMs
    entry.error = null
    const activeRetryAt = entry.retryAt
    entry.retryAfterSeconds = null
    entry.retryAt = null
    const credit = list.activities.filter((activity) => activity.activityType === CAMPAIGN_ACTIVITY.credit)
    const claimable = credit.filter((activity) => activity.state === CAMPAIGN_ACTIVITY.state.claimable)
    const notVerified = credit.filter((activity) => activity.state === CAMPAIGN_ACTIVITY.state.notVerified)
    if (claimable.length > 1 || (claimable.length === 1 && notVerified.length > 0)) {
      entry.state = 'unavailable'
      entry.error = '存在多个可领取或待认证活动，自动流程不会替用户选择。'
      await this.saveBestEffort()
      return
    }
    const candidate = claimable[0]
    if (candidate !== undefined) {
      if (candidate.claimTemplateId === null) {
        entry.state = 'unavailable'
        entry.seriesCode = candidate.seriesCode
        entry.error = '活动没有可用的领取页面模板。'
        await this.saveBestEffort()
        return
      }
      const uncertainSeries = entry.phase === 'uncertain' ? entry.seriesCode : undefined
      entry.seriesCode = candidate.seriesCode
      entry.verifyUrl = null
      entry.state = 'claimable'
      if (uncertainSeries !== undefined) {
        if (uncertainSeries === null || uncertainSeries === candidate.seriesCode) {
          entry.state = 'uncertain'
          entry.error = '上次领取结果未确认；自动流程不会重发。'
          await this.saveBestEffort()
          return
        }
        // 旧活动的未知结果只禁止同一 seriesCode 重发，不阻塞一个全新的活动。
        entry.phase = 'idle'
      }
      if (activeRetryAt !== null && activeRetryAt > nowMs) {
        entry.state = 'rate_limited'
        entry.retryAt = activeRetryAt
        entry.retryAfterSeconds = Math.max(1, Math.ceil((activeRetryAt - nowMs) / 1000))
        await this.saveBestEffort()
        return
      }
      if (mode === 'check') {
        await this.saveBestEffort()
        return
      }
      if (entry.attempts >= CAMPAIGN_MAX_DAILY_ATTEMPTS) {
        entry.state = 'failed'
        entry.error = '今天自动领取尝试次数已达上限。'
        await this.saveBestEffort()
        return
      }
      await this.submit(identity, entry, requestOptions, nowMs)
      return
    }
    entry.phase = 'idle'
    if (notVerified.length > 0) {
      const activity = notVerified[0] as StepCampaignActivity
      entry.seriesCode = activity.seriesCode
      entry.state = 'verification_required'
      entry.verifyUrl = activity.verifyUrl
    } else {
      const claimed = credit.find((activity) => activity.state === CAMPAIGN_ACTIVITY.state.claimed)
      const waiting = credit.find((activity) => activity.state === CAMPAIGN_ACTIVITY.state.soldOutWait)
      if (claimed !== undefined) {
        entry.seriesCode = claimed.seriesCode
        entry.verifyUrl = null
        await this.resolveClaimed(identity, entry, claimed, requestOptions)
      } else if (waiting !== undefined) {
        entry.seriesCode = waiting.seriesCode
        entry.verifyUrl = null
        entry.state = waiting.waitReason === CAMPAIGN_ACTIVITY.waitReason.notOpen ? 'not_open' : 'sold_out'
      } else if (credit.length === 0) {
        entry.seriesCode = null
        entry.verifyUrl = null
        entry.state = 'idle'
      } else {
        entry.state = 'unavailable'
        entry.error = '活动状态无法识别。'
      }
    }
    await this.saveBestEffort()
  }

  private async resolveClaimed(
    identity: { credential: StepCodeQuotaCredential; profile: StepCodeProfile },
    entry: CampaignEntry,
    activity: StepCampaignActivity,
    requestOptions: CampaignRequestOptions,
  ): Promise<void> {
    const grants = await readStepCampaignGrants(identity.credential, identity.profile, requestOptions)
    const grant = grants?.status === CAMPAIGN_ENVELOPE_STATUS.ok
      ? grants.grants.find((candidate) => candidate.seriesCode === activity.seriesCode)
      : undefined
    entry.phase = 'idle'
    if (grant === undefined) {
      entry.state = 'claimed'
      return
    }
    entry.state = grant.status === CAMPAIGN_ACTIVITY.grantStatus.granted ? 'granted' : 'granting'
  }

  private async submit(
    identity: { credential: StepCodeQuotaCredential; profile: StepCodeProfile },
    entry: CampaignEntry,
    requestOptions: CampaignRequestOptions,
    nowMs: number,
  ): Promise<void> {
    entry.phase = 'submitting'
    entry.state = 'claimable'
    const previousAttemptAt = entry.lastAttemptAt
    entry.lastAttemptAt = nowMs
    entry.error = null
    // 提交前必须落盘：写不进去就不能保证崩溃后不重发，因此宁可不领取。
    try {
      await this.save()
    } catch {
      entry.phase = 'idle'
      entry.state = 'unavailable'
      entry.lastAttemptAt = previousAttemptAt
      entry.error = '活动状态无法持久化，本次未提交领取。'
      return
    }
    const { call, claim } = await claimStepCampaign(identity.credential, identity.profile, requestOptions)
    if (!call.ok) {
      if (call.kind === 'auth') {
        entry.phase = 'idle'
        entry.state = 'unavailable'
        entry.error = 'Step 活动接口拒绝当前登录凭据。'
      } else if (call.kind === 'rate-limit') {
        entry.phase = 'idle'
        entry.state = 'rate_limited'
        entry.attempts += 1
        entry.retryAfterSeconds = call.retryAfterSeconds
        entry.retryAt = call.retryAfterSeconds === null ? null : nowMs + call.retryAfterSeconds * 1000
        entry.error = '操作过于频繁，请稍后再试。'
      } else if (call.kind === 'rejected') {
        entry.phase = 'idle'
        entry.state = 'failed'
        entry.attempts += 1
        entry.error = `Step 活动接口返回 HTTP ${call.status ?? 0}。`
      } else {
        entry.phase = 'uncertain'
        entry.state = 'uncertain'
        entry.error = '领取结果未确认；自动流程不会重发。'
      }
      await this.saveBestEffort()
      return
    }
    if (claim === undefined) {
      entry.phase = 'uncertain'
      entry.state = 'uncertain'
      entry.error = '领取响应无法识别；自动流程不会重发。'
      await this.saveBestEffort()
      return
    }
    if (claim.status === CAMPAIGN_ENVELOPE_STATUS.rateLimit) {
      entry.phase = 'idle'
      entry.state = 'rate_limited'
      entry.attempts += 1
      entry.retryAfterSeconds = claim.retryAfterSeconds
      entry.retryAt = claim.retryAfterSeconds === null ? null : nowMs + claim.retryAfterSeconds * 1000
      entry.error = '操作过于频繁，请稍后再试。'
      await this.saveBestEffort()
      return
    }
    if (claim.status !== CAMPAIGN_ENVELOPE_STATUS.ok) {
      entry.phase = 'idle'
      entry.state = 'failed'
      entry.attempts += 1
      entry.error = 'Step 活动接口拒绝了本次领取。'
      await this.saveBestEffort()
      return
    }
    if (claim.activity === null) {
      entry.phase = 'uncertain'
      entry.state = 'uncertain'
      entry.error = '领取结果未确认；自动流程不会重发。'
      await this.saveBestEffort()
      return
    }
    const activity = claim.activity
    entry.seriesCode = activity.seriesCode
    entry.phase = 'idle'
    if (activity.state === CAMPAIGN_ACTIVITY.state.claimed) {
      if (claim.grant !== null) {
        entry.state = claim.grant.status === CAMPAIGN_ACTIVITY.grantStatus.granted ? 'granted' : 'granting'
      } else {
        await this.resolveClaimed(identity, entry, activity, requestOptions)
      }
    } else if (activity.state === CAMPAIGN_ACTIVITY.state.notVerified) {
      entry.state = 'verification_required'
      entry.verifyUrl = activity.verifyUrl
    } else if (activity.state === CAMPAIGN_ACTIVITY.state.soldOutWait) {
      entry.state = activity.waitReason === CAMPAIGN_ACTIVITY.waitReason.notOpen ? 'not_open' : 'sold_out'
    } else {
      entry.phase = 'uncertain'
      entry.state = 'uncertain'
      entry.error = '领取后的活动状态无法识别；自动流程不会重发。'
    }
    await this.saveBestEffort()
    if (entry.state === 'granted' || entry.state === 'granting') {
      await this.options.onSettled?.().catch(() => undefined)
    }
  }
}
