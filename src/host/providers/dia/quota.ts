import { createHash } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import type { DiaQuotaDto, DiaQuotaWindow } from '../../../shared/dia-contracts.ts'
import { ensureDiaDevice } from './device-identity.ts'
import type { DiaCredentialStore, DiaCredentials, DiaDeviceStore } from './token-store.ts'
import type { DiaTransport } from './transport.ts'
import { accountHeaders } from './vendor/auth.mjs'
import { AUTH_ORIGIN } from './vendor/constants.mjs'

export const DIA_QUOTA_PATH = '/subscription/v2/usage'
export const DIA_QUOTA_CACHE_TTL_MS = 60_000
const UNAVAILABLE = '上游没有返回可用额度'

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function minorUnits(value: unknown): number | undefined {
  if (isRecord(value)) return finiteNonNegative(value.minorUnits)
  return finiteNonNegative(value)
}

function resetMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(text)) return resetMs(Number(text))
    const parsed = Date.parse(text)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

/** Translate only the documented trialLimit shape; an unknown payload is not a zero quota. */
export function parseDiaQuota(payload: unknown, fetchedAt: number = Date.now()): DiaQuotaDto {
  const root = isRecord(payload) ? payload : {}
  const trial = isRecord(root.trialLimit) ? root.trialLimit : isRecord(root.result) && isRecord(root.result.trialLimit) ? root.result.trialLimit : null
  if (trial === null) return { windows: [], error: UNAVAILABLE, fetchedAt }
  const session = isRecord(trial.currentSession) ? trial.currentSession : isRecord(trial.session) ? trial.session : null
  if (session === null) return { windows: [], error: UNAVAILABLE, fetchedAt }
  const limit = minorUnits(session.usageLimitUnits)
  const used = minorUnits(session.usedUnits)
  if (limit === undefined || used === undefined || limit <= 0) return { windows: [], error: UNAVAILABLE, fetchedAt }

  const limitUnits = isRecord(session.usageLimitUnits) ? session.usageLimitUnits : {}
  const rawUnit = typeof limitUnits.currency === 'string' && limitUnits.currency.trim() !== ''
    ? limitUnits.currency.trim()
    : typeof limitUnits.unit === 'string' && limitUnits.unit.trim() !== '' ? limitUnits.unit.trim() : undefined
  const isPercent = rawUnit !== undefined && /percent|%/i.test(rawUnit)
  const percent = Math.round((used / limit) * 10000) / 100
  const period = isRecord(session.period) ? session.period : {}
  const resetsAt = resetMs(period.endsAt ?? session.endsAt ?? trial.endsAt)
  const window: DiaQuotaWindow = {
    name: isPercent ? '试用额度' : '用量',
    used: percent,
    limit: 100,
    ...(isPercent ? { unit: '%', display: '已用 ' + used + '%' } : rawUnit === undefined ? {} : { unit: rawUnit }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }
  const tier = typeof trial.tier === 'string' ? trial.tier.trim() : typeof session.tier === 'string' ? session.tier.trim() : ''
  return { ...(tier === '' ? {} : { plan: tier }), windows: [window], fetchedAt }
}

function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function failureMessage(status: number): string {
  if (status === 401) return 'Dia 登录已失效，请重新登录'
  if (status === 403 || status === 470) return 'Dia 请求触发上游风控，请暂停请求后再试'
  if (status === 429) return 'Dia 额度请求已被限流，请稍后重试'
  return '读取 Dia 额度失败（HTTP ' + status + '）'
}

export interface DiaQuotaOptions { now?: () => number; cacheTtlMs?: number }

/** Fetch the account usage through the production transport; failures become error DTOs. */
export async function fetchDiaQuota(
  credentials: DiaCredentials,
  transport: DiaTransport,
  deviceStore: DiaDeviceStore,
  options: DiaQuotaOptions & { signal?: AbortSignal; fetchedAt?: number } = {},
): Promise<DiaQuotaDto> {
  const now = options.now ?? (() => Date.now())
  const fetchedAt = options.fetchedAt ?? now()
  try {
    const device = await ensureDiaDevice(deviceStore)
    const headers = accountHeaders({ token: credentials.accessToken, deviceHeader: device.signedHeader() }) as Record<string, string>
    const response = await transport.fetch(AUTH_ORIGIN + DIA_QUOTA_PATH, {
      method: 'POST', headers, body: '{}', ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!response.ok) return { windows: [], error: failureMessage(response.status), fetchedAt }
    let payload: unknown
    try { payload = JSON.parse(await response.text()) as unknown } catch { return { windows: [], error: UNAVAILABLE, fetchedAt } }
    return parseDiaQuota(payload, fetchedAt)
  } catch {
    return { windows: [], error: '读取 Dia 额度失败，请稍后重试', fetchedAt }
  }
}

/** In-memory 60-second status cache, keyed by a digest of the credential so accounts never mix. */
export class DiaQuotaManager {
  private readonly credentials: DiaCredentialStore
  private readonly deviceStore: DiaDeviceStore
  private readonly transport: DiaTransport
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private cached: { fingerprint: string; expiresAt: number; dto: DiaQuotaDto } | null = null

  constructor(credentials: DiaCredentialStore, deviceStore: DiaDeviceStore, transport: DiaTransport, options: DiaQuotaOptions = {}) {
    this.credentials = credentials
    this.deviceStore = deviceStore
    this.transport = transport
    this.now = options.now ?? (() => Date.now())
    this.cacheTtlMs = options.cacheTtlMs ?? DIA_QUOTA_CACHE_TTL_MS
  }

  peek(credentials: DiaCredentials | null): DiaQuotaDto | null {
    if (credentials === null || this.cached === null) return null
    if (this.cached.fingerprint !== tokenFingerprint(credentials.accessToken)) return null
    return this.now() < this.cached.expiresAt ? this.cached.dto : null
  }

  async refresh(credentials?: DiaCredentials | null, signal?: AbortSignal): Promise<DiaQuotaDto> {
    const creds = credentials === undefined ? await this.credentials.read() : credentials
    if (creds === null) throw new Error('Dia 未登录，请先完成登录。')
    const cacheKey = tokenFingerprint(creds.accessToken)
    const prior = this.cached
    const dto = await fetchDiaQuota(creds, this.transport, this.deviceStore, {
      now: this.now, ...(signal === undefined ? {} : { signal }),
    })
    if (dto.error === undefined && dto.windows.length > 0) {
      this.cached = { fingerprint: cacheKey, expiresAt: this.now() + this.cacheTtlMs, dto }
    } else if (prior?.fingerprint === cacheKey) {
      this.cached = null
    }
    return dto
  }

  clear(): void { this.cached = null }
}
