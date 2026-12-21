import { createHash } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import type { DiaQuotaDto, DiaQuotaWindow } from '../../../shared/dia-contracts.ts'
import { ensureDiaDevice } from './device-identity.ts'
import type { DiaCredentialStore, DiaCredentials, DiaDeviceStore } from './token-store.ts'
import type { DiaTransport } from './transport.ts'
import { accountHeaders, createAccountClient } from './vendor/auth.mjs'
import { AUTH_ORIGIN } from './vendor/constants.mjs'
import { DiaError, CODES, classify470 } from './vendor/errors.mjs'
import { diaAccountKey, diaCooldownRemaining, setDiaCooldown, type DiaCooldownKind } from './cooldown.ts'

export const DIA_QUOTA_PATH = '/subscription/v2/usage'
export const DIA_QUOTA_CACHE_TTL_MS = 60_000
const REFRESH_LEAD_MS = 5 * 60_000
const UNAVAILABLE = '上游没有返回可用额度'

function finiteNonNegative(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(number) && number >= 0 ? number : undefined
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

function envelopeNodes(payload: unknown): Record<string, unknown>[] {
  const root = isRecord(payload) ? payload : null
  if (root === null) return []
  const out: Record<string, unknown>[] = []
  const queue: Array<{ node: Record<string, unknown>; depth: number }> = [{ node: root, depth: 0 }]
  const seen = new Set<Record<string, unknown>>()
  while (queue.length > 0 && out.length < 48) {
    const { node, depth } = queue.shift()!
    if (seen.has(node)) continue
    seen.add(node); out.push(node)
    if (depth >= 3) continue
    for (const key of ['result', 'data', 'payload', 'value', 'usage']) {
      const child = node[key]
      if (isRecord(child)) queue.push({ node: child, depth: depth + 1 })
    }
  }
  return out
}

function parseTrialPayload(payload: unknown, fetchedAt: number): DiaQuotaDto | null {
  for (const root of envelopeNodes(payload)) {
    const trial = isRecord(root.trialLimit) ? root.trialLimit : null
    if (trial === null) continue
    const session = isRecord(trial.currentSession) ? trial.currentSession : isRecord(trial.session) ? trial.session : null
    if (session === null) continue
    const limit = minorUnits(session.usageLimitUnits)
    const used = minorUnits(session.usedUnits)
    if (limit === undefined || used === undefined || limit <= 0) continue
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
  return null
}

const USED_KEY = /(^|_)(used|consumed|spent)(_|$)|usedTasks|tasksUsed/i
const LIMIT_KEY = /(^|_)(limit|total|quota|allowance|included)(_|$)|tasksLimit|limitTasks/i
const LEFT_KEY = /(^|_)(remaining|left|balance|available)(_|$)|tasksLeft|remainingTasks/i
const RESET_KEY = /reset|renew|period.?end|cycle.?end|expires/i
const TASKS_HINT = /task/i

interface TaskCounters { used?: number; limit?: number; left?: number; resetsAt?: number; plan?: string; tasks: boolean }

/** Bounded fallback scan for account payloads that expose task counters instead of trialLimit. */
function pickTaskCounters(payload: unknown): TaskCounters | null {
  const root = isRecord(payload) ? payload : null
  if (root === null) return null
  const found: TaskCounters = { tasks: false }
  let visited = 0
  const walk = (node: Record<string, unknown>, trail: string, depth: number): void => {
    if (visited >= 400 || depth > 5) return
    for (const [key, value] of Object.entries(node)) {
      if (++visited >= 400) return
      const path = trail === '' ? key : trail + '.' + key
      if (isRecord(value)) { walk(value, path, depth + 1); continue }
      if (Array.isArray(value)) continue
      const n = finiteNonNegative(value)
      if (n === undefined) {
        if (typeof value === 'string' && /plan|tier/i.test(key) && found.plan === undefined && trail === '') found.plan = value
        continue
      }
      const taskContext = TASKS_HINT.test(path)
      if (!taskContext) {
        if (!/task/i.test(key)) continue
      }
      found.tasks = true
      if (USED_KEY.test(key) && found.used === undefined) found.used = n
      else if (LIMIT_KEY.test(key) && found.limit === undefined) found.limit = n
      else if (LEFT_KEY.test(key) && found.left === undefined) found.left = n
      else if (RESET_KEY.test(key) && found.resetsAt === undefined && n > 1e9) found.resetsAt = n
    }
  }
  for (const node of envelopeNodes(payload)) walk(node, '', 0)
  if (!found.tasks) return null
  if (found.used === undefined && found.limit !== undefined && found.left !== undefined) found.used = Math.max(0, found.limit - found.left)
  if (found.used === undefined && found.limit === undefined && found.left === undefined) return null
  return found
}

/** Translate known trialLimit and conservative Tasks counters; unknown payloads are never reported as zero. */
export function parseDiaQuota(payload: unknown, fetchedAt: number = Date.now()): DiaQuotaDto {
  const trial = parseTrialPayload(payload, fetchedAt)
  if (trial !== null) return trial
  const tasks = pickTaskCounters(payload)
  if (tasks !== null) {
    const plan = tasks.plan === undefined || tasks.plan.trim() === '' ? {} : { plan: tasks.plan.trim() }
    if (tasks.used !== undefined && tasks.limit !== undefined && tasks.limit > 0) {
      const percent = Math.round((tasks.used / tasks.limit) * 10000) / 100
      return {
        ...plan, fetchedAt,
        windows: [{
          name: 'Tasks', used: percent, limit: 100, unit: '%', display: '已用 ' + tasks.used + ' / ' + tasks.limit + ' Tasks',
          ...(tasks.resetsAt === undefined ? {} : { resetsAt: resetMs(tasks.resetsAt) }),
        }],
      }
    }
    if (tasks.used !== undefined && tasks.limit === undefined) {
      return { ...plan, windows: [], error: '上游只给了已用 ' + tasks.used + ' Tasks，没有下发上限，算不出占比。', fetchedAt }
    }
    if (tasks.left !== undefined) {
      return { ...plan, windows: [], error: '上游只返回剩余 ' + tasks.left + ' Tasks，无法计算占比。', fetchedAt }
    }
  }
  return { windows: [], error: UNAVAILABLE, fetchedAt }
}

function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function failureMessage(status: number): string {
  if (status === 401) return 'Dia 登录已失效，请重新登录'
  if (status === 403) return 'Dia 账号域请求被出口拦截（HTTP 403），请检查系统代理或出口 IP 后再试'
  if (status === 470) return 'Dia 判定额度请求存在可疑活动（HTTP 470），已暂停该账号请求；请勿连续刷新，可稍后在 Dia 官方应用查看用量'
  if (status === 429) return 'Dia 额度请求已被限流，请稍后重试'
  return '读取 Dia 额度失败（HTTP ' + status + '）'
}

function transportFailure(error: unknown): string {
  const code = error instanceof DiaError || isRecord(error) ? (error as { code?: unknown }).code : undefined
  if (code === CODES.CHROMIUM) return '无法启动本机 Chrome 或 Edge，请确认浏览器可用后重试'
  if (code === CODES.NETWORK || code === CODES.TIMEOUT) return '连接 Dia 失败，请检查网络或系统代理后重试'
  if (code === CODES.UNAUTHORIZED) return 'Dia 登录已失效，请重新登录'
  return '读取 Dia 额度失败，请稍后重试'
}

export interface DiaQuotaOptions { now?: () => number; cacheTtlMs?: number }
interface DiaQuotaFetchResult { dto: DiaQuotaDto; status?: number; cooldownKind?: DiaCooldownKind }

async function fetchDiaQuotaDetailed(
  credentials: DiaCredentials,
  transport: DiaTransport,
  deviceStore: DiaDeviceStore,
  options: DiaQuotaOptions & { signal?: AbortSignal; fetchedAt?: number } = {},
): Promise<DiaQuotaFetchResult> {
  const now = options.now ?? (() => Date.now())
  const fetchedAt = options.fetchedAt ?? now()
  try {
    const device = await ensureDiaDevice(deviceStore)
    const headers = accountHeaders({ token: credentials.accessToken, deviceHeader: device.signedHeader() }) as Record<string, string>
    const response = await transport.fetch(AUTH_ORIGIN + DIA_QUOTA_PATH, {
      method: 'POST', headers, body: '{}', ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!response.ok) {
      const cooldownKind: DiaCooldownKind | undefined = response.status === 403 ? 'blocked' : response.status === 470 ? (classify470(await response.text().catch(() => '')) === 'banned' ? 'banned' : 'counterabuse') : undefined
      return { status: response.status, ...(cooldownKind === undefined ? {} : { cooldownKind }), dto: { windows: [], error: failureMessage(response.status), fetchedAt } }
    }
    let payload: unknown
    try { payload = JSON.parse(await response.text()) as unknown } catch { return { dto: { windows: [], error: UNAVAILABLE, fetchedAt } } }
    return { dto: parseDiaQuota(payload, fetchedAt) }
  } catch (error) {
    return { dto: { windows: [], error: transportFailure(error), fetchedAt } }
  }
}

/** Fetch the account usage through the production transport; failures become error DTOs. */
export async function fetchDiaQuota(
  credentials: DiaCredentials,
  transport: DiaTransport,
  deviceStore: DiaDeviceStore,
  options: DiaQuotaOptions & { signal?: AbortSignal; fetchedAt?: number } = {},
): Promise<DiaQuotaDto> {
  return (await fetchDiaQuotaDetailed(credentials, transport, deviceStore, options)).dto
}

/** In-memory 60-second status cache, keyed by a digest of the credential so accounts never mix. */
export class DiaQuotaManager {
  private readonly credentials: DiaCredentialStore
  private readonly deviceStore: DiaDeviceStore
  private readonly transport: DiaTransport
  private readonly now: () => number
  private readonly cacheTtlMs: number
  private cached: { fingerprint: string; expiresAt: number; dto: DiaQuotaDto } | null = null
  private generation = 0
  private inFlight: Promise<DiaQuotaDto> | null = null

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

  private async refreshCredentials(credentials: DiaCredentials, signal?: AbortSignal): Promise<DiaCredentials> {
    const device = await ensureDiaDevice(this.deviceStore)
    const client = createAccountClient({ transport: this.transport, device })
    const refreshed = await client.refresh(credentials.refreshToken, { email: credentials.email, ...(signal === undefined ? {} : { signal }) })
    const next: DiaCredentials = {
      ...credentials,
      accessToken: refreshed.access,
      refreshToken: refreshed.refresh || credentials.refreshToken,
      expiresAt: refreshed.expires,
      email: refreshed.email || credentials.email,
      accountUuid: refreshed.userId || credentials.accountUuid,
    }
    await this.credentials.write(next)
    return next
  }

  private async runRefresh(initial: DiaCredentials, signal?: AbortSignal): Promise<DiaQuotaDto> {
    const generation = this.generation
    const fetchedAt = this.now()
    const remaining = diaCooldownRemaining(diaAccountKey(initial), fetchedAt)
    if (remaining > 0) return { windows: [], error: 'Dia 上游风控冷却中，还需等待约 ' + Math.ceil(remaining / 1000) + ' 秒；冷却期间不会发送额度请求。', fetchedAt }
    let credentials = initial
    if (!Number.isFinite(credentials.expiresAt) || credentials.expiresAt <= fetchedAt + REFRESH_LEAD_MS) {
      try { credentials = await this.refreshCredentials(credentials, signal) }
      catch { return { windows: [], error: 'Dia 登录续期失败，请重新登录或稍后重试', fetchedAt } }
    }
    let result = await fetchDiaQuotaDetailed(credentials, this.transport, this.deviceStore, { now: this.now, ...(signal === undefined ? {} : { signal }) })
    if (result.cooldownKind !== undefined) setDiaCooldown(credentials, result.cooldownKind, this.now())
    if (result.status === 401) {
      try {
        credentials = await this.refreshCredentials(credentials, signal)
        result = await fetchDiaQuotaDetailed(credentials, this.transport, this.deviceStore, { now: this.now, ...(signal === undefined ? {} : { signal }) })
        if (result.cooldownKind !== undefined) setDiaCooldown(credentials, result.cooldownKind, this.now())
      } catch {
        return { windows: [], error: 'Dia 登录已失效，请重新登录', fetchedAt }
      }
    }
    const cacheKey = tokenFingerprint(credentials.accessToken)
    if (generation !== this.generation) return result.dto
    if (result.dto.error === undefined && result.dto.windows.length > 0) {
      this.cached = { fingerprint: cacheKey, expiresAt: this.now() + this.cacheTtlMs, dto: result.dto }
    } else this.cached = null
    return result.dto
  }

  async refresh(credentials?: DiaCredentials | null, signal?: AbortSignal): Promise<DiaQuotaDto> {
    const initial = credentials === undefined ? await this.credentials.read() : credentials
    if (initial === null) throw new Error('Dia 未登录，请先完成登录。')
    if (this.inFlight !== null) return this.inFlight
    const task = this.runRefresh(initial, signal)
    this.inFlight = task
    try { return await task } finally { if (this.inFlight === task) this.inFlight = null }
  }

  clear(): void { this.generation += 1; this.cached = null; this.inFlight = null }
}
