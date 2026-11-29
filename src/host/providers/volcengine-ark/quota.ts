/**
 * The Ark plans' quota windows, read from Volcengine's control plane.
 *
 * Ark tells a plan's 5-hour / weekly / monthly windows only to the account's control
 * plane, signed with the account's AccessKey ID + Secret — never to the plan's
 * inference key (magpie internal/provider/volcengine_usage.go, whose comment cites
 * #1427). Actions: GetCodingPlanUsage for the Coding Plan, GetAFPUsage for the Agent
 * Plan; service `ark`, version 2024-01-01. A plan we hold no access key for produces
 * a placeholder, never a zero.
 */
import { createHash, createHmac } from 'node:crypto'
import type { ArkPlanId, ArkQuotaDto, ArkQuotaWindowDto } from '../../../shared/volcengine-ark-contracts.ts'
import { ARK_OPENAPI_HOST, ARK_OPENAPI_REGION, ARK_OPENAPI_SERVICE, ARK_OPENAPI_VERSION } from './types.ts'
import type { ArkCredentials } from './token-store.ts'

const OPEN_API_BODY = '{}'
const SIGNED_HEADERS = 'content-type;host;x-content-sha256;x-date'

export function hasAccessKey(credentials: Pick<ArkCredentials, 'accessKeyId' | 'secretAccessKey'> | null): boolean {
  return credentials !== null
    && typeof credentials.accessKeyId === 'string' && credentials.accessKeyId !== ''
    && typeof credentials.secretAccessKey === 'string' && credentials.secretAccessKey !== ''
}

export function quotaActionOf(plan: ArkPlanId): 'GetCodingPlanUsage' | 'GetAFPUsage' {
  return plan === 'agent' ? 'GetAFPUsage' : 'GetCodingPlanUsage'
}
const sha256Hex = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const hmac = (key: Buffer | string, value: string): Buffer => createHmac('sha256', key).update(value).digest()

/** Sorted, percent-encoded query exactly as the SDK signs and sends it. */
export function volcCanonicalQuery(action: string): string {
  return 'Action=' + encodeURIComponent(action) + '&Version=' + encodeURIComponent(ARK_OPENAPI_VERSION)
}

export interface VolcSignedRequest {
  url: string
  headers: Record<string, string>
  xDate: string
  contentSha: string
  authorization: string
}

export function signVolcOpenApiRequest(input: {
  accessKeyId: string
  secretAccessKey: string
  action: string
  region?: string
  now?: Date
}): VolcSignedRequest {
  const region = input.region ?? ARK_OPENAPI_REGION
  const now = input.now ?? new Date()
  const xDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const date = xDate.slice(0, 8)
  const contentSha = sha256Hex(OPEN_API_BODY)
  const query = volcCanonicalQuery(input.action)
  const canonicalHeaders = 'content-type:application/json\n'
    + 'host:' + ARK_OPENAPI_HOST + '\n'
    + 'x-content-sha256:' + contentSha + '\n'
    + 'x-date:' + xDate + '\n'
  const canonicalRequest = ['POST', '/', query, canonicalHeaders, SIGNED_HEADERS, contentSha].join('\n')
  const scope = date + '/' + region + '/' + ARK_OPENAPI_SERVICE + '/request'
  const stringToSign = ['HMAC-SHA256', xDate, scope, sha256Hex(canonicalRequest)].join('\n')
  let key = hmac(input.secretAccessKey, date)
  for (const part of [region, ARK_OPENAPI_SERVICE, 'request']) key = hmac(key, part)
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex')
  const authorization = 'HMAC-SHA256 Credential=' + input.accessKeyId + '/' + scope
    + ', SignedHeaders=' + SIGNED_HEADERS + ', Signature=' + signature
  return {
    url: 'https://' + ARK_OPENAPI_HOST + '/?' + query,
    headers: {
      'content-type': 'application/json',
      'x-date': xDate,
      'x-content-sha256': contentSha,
      accept: 'application/json',
      authorization,
    },
    xDate,
    contentSha,
    authorization,
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A JSON number, or a string of one (the control plane sends both). */
export function volcNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Seconds or milliseconds to epoch milliseconds. */
export function volcTime(value: unknown): number | null {
  const raw = volcNumber(value)
  if (raw === null || raw <= 0) return null
  return raw > 1e11 ? Math.round(raw) : Math.round(raw * 1000)
}

function windowOf(level: unknown): { level: ArkQuotaWindowDto['level']; label: string } | null {
  const name = typeof level === 'string' ? level.trim().toLowerCase() : ''
  if (name === 'session') return { level: 'session', label: '5 小时' }
  if (name === 'weekly') return { level: 'weekly', label: '每周' }
  if (name === 'monthly') return { level: 'monthly', label: '每月' }
  return null
}

/** GetCodingPlanUsage's Result: QuotaUsage[{Level, Percent, ResetTimestamp}]. */
export function parseCodingPlanResult(result: unknown): ArkQuotaWindowDto[] {
  if (!isRecord(result) || !Array.isArray(result.QuotaUsage)) return []
  const windows: ArkQuotaWindowDto[] = []
  for (const entry of result.QuotaUsage) {
    if (!isRecord(entry)) continue
    const window = windowOf(entry.Level)
    const used = volcNumber(entry.Percent)
    if (window === null || used === null) continue
    windows.push({ ...window, usedPercent: used, amount: null, limit: null, resetsAt: volcTime(entry.ResetTimestamp) })
  }
  return windows
}

/**
 * GetAFPUsage's Result: AFPFiveHour / AFPWeekly / AFPMonthly buckets, each with a
 * Percent or a Used-of-Quota pair and a reset (ResetTime or ResetTimestamp). AFPDaily
 * is not shown by Ark's own console either, so it is not shown here.
 */
export function parseAgentPlanResult(result: unknown): { windows: ArkQuotaWindowDto[]; tier: string | null } {
  if (!isRecord(result)) return { windows: [], tier: null }
  const tier = typeof result.Tier === 'string' && result.Tier.trim() !== '' ? result.Tier.trim() : null
  const windows: ArkQuotaWindowDto[] = []
  const buckets: Array<{ level: ArkQuotaWindowDto['level']; key: string }> = [
    { level: 'session', key: 'AFPFiveHour' },
    { level: 'weekly', key: 'AFPWeekly' },
    { level: 'monthly', key: 'AFPMonthly' },
  ]
  for (const bucket of buckets) {
    const raw = result[bucket.key]
    if (!isRecord(raw)) continue
    const window = windowOf(bucket.level)
    if (window === null) continue
    let usedPercent = volcNumber(raw.Percent)
    let amount: number | null = null
    let limit: number | null = null
    if (usedPercent === null) {
      const used = volcNumber(raw.Used)
      const total = volcNumber(raw.Quota) ?? volcNumber(raw.Total)
      if (used === null || total === null || total <= 0) continue
      usedPercent = (used / total) * 100
      amount = used
      limit = total
    }
    windows.push({
      ...window,
      usedPercent,
      amount,
      limit,
      resetsAt: volcTime(raw.ResetTime) ?? volcTime(raw.ResetTimestamp),
    })
  }
  return { windows, tier }
}

const planLabelOf = (plan: ArkPlanId): string => plan === 'agent' ? 'Agent Plan' : 'Coding Plan'
const ACCESS_KEY_HINT = '检查账号 AccessKey ID / Secret，并确认该密钥拥有查询方舟（ark）的权限'

function refusalCode(raw: unknown): string | null {
  if (!isRecord(raw)) return null
  const metadata = isRecord(raw.ResponseMetadata) ? raw.ResponseMetadata : null
  const error = metadata !== null && isRecord(metadata.Error) ? metadata.Error : null
  const code = error === null ? null : error.Code
  return typeof code === 'string' ? code : null
}
const refusesKey = (code: string): boolean =>
  /accesskey|signature|accessdenied|unauthorized|forbidden|credential|authfailure/i.test(code)

export interface ArkQuotaFetchOptions {
  fetchFn?: typeof fetch
  now?: Date
  signal?: AbortSignal
  region?: string
}

/** Reads one plan's windows. Never throws: a failure comes back on the DTO as `error`. */
export async function fetchArkPlanQuota(
  credentials: ArkCredentials,
  plan: ArkPlanId,
  options: ArkQuotaFetchOptions = {},
): Promise<ArkQuotaDto> {
  const checkedAt = Date.now()
  const base: ArkQuotaDto = { plan, planLabel: planLabelOf(plan), tier: null, windows: [], checkedAt }
  if (!hasAccessKey(credentials)) {
    return { ...base, error: '尚未配置账号 AccessKey ID / Secret，无法读取套餐用量。' }
  }
  const action = quotaActionOf(plan)
  const signed = signVolcOpenApiRequest({
    accessKeyId: credentials.accessKeyId as string,
    secretAccessKey: credentials.secretAccessKey as string,
    action,
    region: options.region ?? ARK_OPENAPI_REGION,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  let response: Response
  try {
    response = await (options.fetchFn ?? fetch)(signed.url, {
      method: 'POST',
      headers: signed.headers,
      body: OPEN_API_BODY,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error) {
    return { ...base, error: '额度查询失败：' + (error instanceof Error ? error.message : String(error)) }
  }
  const text = await response.text().catch(() => '')
  let payload: unknown = undefined
  try { payload = JSON.parse(text) as unknown } catch { payload = undefined }
  const code = refusalCode(payload)
  if (code !== null && code !== '') {
    return { ...base, error: '方舟控制面返回 ' + code + (refusesKey(code) ? '；' + ACCESS_KEY_HINT : '') }
  }
  if (!response.ok) {
    const detail = text.trim().slice(0, 300)
    return {
      ...base,
      error: '方舟控制面返回 HTTP ' + response.status + (detail === '' ? '' : '：' + detail)
        + (response.status === 401 || response.status === 403 ? '；' + ACCESS_KEY_HINT : ''),
    }
  }
  const result = isRecord(payload) && isRecord(payload.Result) ? payload.Result : undefined
  if (result === undefined) return { ...base, error: '方舟控制面应答缺少 Result。' }
  if (plan === 'agent') {
    const parsed = parseAgentPlanResult(result)
    return parsed.windows.length === 0
      ? { ...base, tier: parsed.tier, error: '这个账号没有 Agent Plan，或应答字段不在已知范围内。' }
      : { ...base, tier: parsed.tier, windows: parsed.windows }
  }
  const windows = parseCodingPlanResult(result)
  return windows.length === 0
    ? { ...base, error: '这个账号没有 Coding Plan，或应答字段不在已知范围内。' }
    : { ...base, windows }
}
