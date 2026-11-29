/**
 * The Alibaba Token Plan's quota windows, read from Alibaba's console gateway.
 *
 * The plan's own inference key is refused by the console (BailianGateway.Login.NotLogined),
 * so a card can only be read with the **account's** AccessKey ID + Secret: a console token
 * is minted by an ACS3-HMAC-SHA256-signed call, and that token is then used against the
 * console gateway's usage API. Source for every constant here: magpie
 * internal/provider/alibaba_usage.go (its header cites Alibaba's own console client,
 * modelstudioai/cli, `bl usage token-plan`).
 *
 * Two deployments can be read this way (Bailian cn-beijing, Alibaba Cloud ap-southeast-1);
 * Qwen Cloud's plan has no console route in that source, so it reports that honestly
 * instead of inventing a number. A deployment without a stored AccessKey pair produces a
 * placeholder, never a zero.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { AtpDeploymentId, AtpQuotaDto, AtpQuotaWindowDto } from '../../../shared/alibaba-token-plan-contracts.ts'
import {
  ATP_ACS_ACTION,
  ATP_ACS_PATH,
  ATP_ACS_VERSION,
  ATP_DEPLOYMENTS,
  ATP_PRODUCT,
  ATP_USAGE_API,
} from './types.ts'
import type { AtpCredentials } from './token-store.ts'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const sha256Hex = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

export function hasAccessKey(credentials: Pick<AtpCredentials, 'accessKeyId' | 'secretAccessKey'> | null): boolean {
  return credentials !== null
    && typeof credentials.accessKeyId === 'string' && credentials.accessKeyId !== ''
    && typeof credentials.secretAccessKey === 'string' && credentials.secretAccessKey !== ''
}

export function atpQuotaReadable(deployment: AtpDeploymentId): boolean {
  return ATP_DEPLOYMENTS[deployment].quota !== null
}

/**
 * The canonical request and Authorization header of an ACS3-HMAC-SHA256 call: the signed
 * headers are the ones Alibaba's own client signs, sorted, with the body's SHA-256 in both
 * the headers and the canonical request. Exported so the tests can pin its shape; there is
 * no published signature vector to compare against, so "matches the vendor exactly" is
 * explicitly unverified (see the plan doc).
 */
export interface AcsSignedRequest {
  headers: Record<string, string>
  canonicalRequest: string
  signedHeaders: string
  stringToSign: string
}

export function signAcsRequest(input: {
  accessKeyId: string
  secretAccessKey: string
  host: string
  path: string
  action: string
  version: string
  body?: string
  now?: Date
  nonce?: string
}): AcsSignedRequest {
  const body = input.body ?? ''
  const now = input.now ?? new Date()
  const nonce = input.nonce ?? randomBytes(16).toString('hex')
  const contentSha = sha256Hex(body)
  const headers: Record<string, string> = {
    host: input.host,
    'x-acs-action': input.action,
    'x-acs-version': input.version,
    'x-acs-date': now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    'x-acs-signature-nonce': nonce,
    'x-acs-content-sha256': contentSha,
    'content-type': 'application/json',
  }
  const keys = Object.keys(headers).sort()
  const canonicalHeaders = keys.map(key => key + ':' + headers[key] + '\n').join('')
  const signedHeaders = keys.join(';')
  const canonicalRequest = ['POST', input.path, '', canonicalHeaders, signedHeaders, contentSha].join('\n')
  const stringToSign = 'ACS3-HMAC-SHA256\n' + sha256Hex(canonicalRequest)
  const signature = createHmac('sha256', input.secretAccessKey).update(stringToSign).digest('hex')
  return {
    headers: {
      ...headers,
      authorization: 'ACS3-HMAC-SHA256 Credential=' + input.accessKeyId
        + ',SignedHeaders=' + signedHeaders + ',Signature=' + signature,
    },
    canonicalRequest,
    signedHeaders,
    stringToSign,
  }
}

/** A JSON number, or a string of one (the console sends both). */
export function atpNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const WINDOW_UNITS: Record<string, AtpQuotaWindowDto['level'] | undefined> = {
  '5Hour': 'session',
  '1Week': 'weekly',
  '1Month': 'monthly',
}
const WINDOW_LABELS: Record<AtpQuotaWindowDto['level'], string> = {
  session: '5 小时',
  weekly: '每周',
  monthly: '每月',
}

/**
 * The plan's windows, out of the console's `per<N><Unit>Percentage` / `…ResetTime` pairs
 * (shares used, 0-1, and reset in milliseconds).
 */
export function parseUsageWindows(payload: unknown): AtpQuotaWindowDto[] {
  if (!isRecord(payload)) return []
  const windows: AtpQuotaWindowDto[] = []
  for (const [key, level] of Object.entries(WINDOW_UNITS)) {
    if (level === undefined) continue
    const share = atpNumber(payload['per' + key + 'Percentage'])
    if (share === null) continue
    const reset = atpNumber(payload['per' + key + 'ResetTime'])
    windows.push({
      level,
      label: WINDOW_LABELS[level],
      usedPercent: Math.min(100, Math.max(0, share <= 1 ? share * 100 : share)),
      amount: null,
      limit: null,
      resetsAt: reset !== null && reset > 0 ? Math.round(reset) : null,
    })
  }
  return windows
}

/**
 * The console seats the business data at `data.DataV2.data.data`; it sometimes arrives as
 * a JSON string one level down, so both shapes are followed.
 */
export function readBusinessData(payload: unknown): unknown {
  if (!isRecord(payload)) return undefined
  let node: unknown = isRecord(payload.data) ? payload.data : undefined
  for (let depth = 0; depth < 4 && node !== undefined; depth += 1) {
    if (typeof node === 'string') {
      try { node = JSON.parse(node) as unknown } catch { return undefined }
      continue
    }
    if (!isRecord(node)) return undefined
    let current: Record<string, unknown> = node
    if (typeof current.DataV2 === 'string') {
      try { current = { ...current, DataV2: JSON.parse(current.DataV2) as unknown } } catch { return undefined }
    }
    if (isRecord(current.DataV2) || Array.isArray(current.DataV2)) {
      let inner: unknown = current.DataV2
      if (Array.isArray(inner)) inner = inner[0]
      if (typeof inner === 'string') {
        try { inner = JSON.parse(inner) as unknown } catch { return undefined }
      }
      if (!isRecord(inner)) return undefined
      const data = inner.data
      if (Array.isArray(data)) return data[0]
      if (typeof data === 'string') {
        try { return JSON.parse(data) as unknown } catch { return undefined }
      }
      return data
    }
    node = current.data
  }
  return undefined
}

interface ConsoleToken { token: string; at: number }
const TOKEN_TTL_MS = 20 * 60_000
const consoleTokens = new Map<string, ConsoleToken>()
/** Tests only: forget every minted console token. */
export function resetConsoleTokens(): void { consoleTokens.clear() }

const ACCESS_KEY_HINT = '检查账号 AccessKey ID / Secret，以及该 RAM 用户是否具备 AliyunTokenPlanReadOnlyAccess / AliyunBSSReadOnlyAccess 与百炼控制台的套餐权限'

export interface AtpQuotaFetchOptions {
  fetchFn?: typeof fetch
  now?: Date
  signal?: AbortSignal
}

const deploymentLabelOf = (deployment: AtpDeploymentId): string => ATP_DEPLOYMENTS[deployment].label

const refuseRe = /NotLogined|NotAuthorised|AccessDenied|InvalidAccessKey|SignatureDoesNotMatch|Forbidden|Unauthorized/i

/** Reads one deployment's windows. Never throws: a failure comes back on the DTO as `error`. */
export async function fetchAtpDeploymentQuota(
  credentials: AtpCredentials,
  deployment: AtpDeploymentId,
  options: AtpQuotaFetchOptions = {},
): Promise<AtpQuotaDto> {
  const checkedAt = Date.now()
  const base: AtpQuotaDto = { deployment, deploymentLabel: deploymentLabelOf(deployment), tier: null, windows: [], checkedAt }
  const site = ATP_DEPLOYMENTS[deployment].quota
  if (site === null) {
    return { ...base, error: '这个部署（Qwen Cloud）没有可用的额度接口，因此不显示用量。' }
  }
  if (!hasAccessKey(credentials)) {
    return { ...base, error: '尚未配置账号 AccessKey ID / Secret，无法读取套餐用量。' }
  }
  const fetchFn = options.fetchFn ?? fetch
  const accessKeyId = credentials.accessKeyId as string
  const secretAccessKey = credentials.secretAccessKey as string
  const cacheKey = accessKeyId + ' ' + site.region
  try {
    const token = await mintConsoleToken({ accessKeyId, secretAccessKey, host: site.mint, fetchFn, options, cacheKey })
    const url = 'https://' + site.gateway + '/cli/api.json?action=' + site.action
      + '&product=' + ATP_PRODUCT + '&api=' + encodeURIComponent(ATP_USAGE_API)
    const params = JSON.stringify({
      Api: ATP_USAGE_API,
      V: '1.0',
      Data: { cornerstoneParam: { protocol: 'V2', console: 'ONE_CONSOLE', productCode: 'p_efm', switchUserType: 3, consoleSite: 'BAILIAN_ALIYUN' } },
    })
    const form = new URLSearchParams({ params, region: site.region })
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Bearer ' + token,
        accept: '*/*',
      },
      body: form.toString(),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const text = await response.text().catch(() => '')
    let payload: unknown
    try { payload = JSON.parse(text) as unknown } catch { payload = undefined }
    if (!response.ok) {
      const detail = text.trim().slice(0, 240)
      const denied = refuseRe.test(text)
      return { ...base, error: '阿里云控制台返回 HTTP ' + response.status + (detail === '' ? '' : '：' + detail) + (denied ? '；' + ACCESS_KEY_HINT : '') }
    }
    if (refuseRe.test(text) && !isRecord(payload)) {
      return { ...base, error: '阿里云控制台拒绝了这个 AccessKey；' + ACCESS_KEY_HINT }
    }
    const data = readBusinessData(payload)
    const windows = parseUsageWindows(data)
    if (windows.length === 0) {
      return { ...base, error: '这个账号没有可读的 Token Plan 窗口，或应答字段不在已知范围内。' }
    }
    return { ...base, windows }
  } catch (error) {
    return { ...base, error: '额度查询失败：' + (error instanceof Error ? error.message : String(error)) }
  }
}

async function mintConsoleToken(input: {
  accessKeyId: string
  secretAccessKey: string
  host: string
  fetchFn: typeof fetch
  options: AtpQuotaFetchOptions
  cacheKey: string
}): Promise<string> {
  const cached = consoleTokens.get(input.cacheKey)
  const nowMs = Date.now()
  if (cached !== undefined && nowMs - cached.at < TOKEN_TTL_MS) return cached.token
  const signed = signAcsRequest({
    accessKeyId: input.accessKeyId,
    secretAccessKey: input.secretAccessKey,
    host: input.host,
    path: ATP_ACS_PATH,
    action: ATP_ACS_ACTION,
    version: ATP_ACS_VERSION,
    ...(input.options.now === undefined ? {} : { now: input.options.now }),
  })
  const { host: _host, ...headers } = signed.headers
  const response = await input.fetchFn('https://' + input.host + ATP_ACS_PATH, {
    method: 'POST',
    headers: { ...headers, accept: 'application/json' },
    ...(input.options.signal === undefined ? {} : { signal: input.options.signal }),
  })
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    throw new Error('阿里云 ' + ATP_ACS_ACTION + ' 返回 HTTP ' + response.status + (refuseRe.test(text) ? '；' + ACCESS_KEY_HINT : ''))
  }
  let payload: unknown
  try { payload = JSON.parse(text) as unknown } catch { payload = undefined }
  const record = isRecord(payload) ? payload : {}
  const token = ['cliAccessToken', 'accessToken', 'token'].map(key => record[key])
    .find(value => typeof value === 'string' && value !== '')
  if (typeof token !== 'string') {
    const message = typeof record.message === 'string' ? record.message : typeof record.Message === 'string' ? record.Message : ''
    throw new Error('阿里云 ' + ATP_ACS_ACTION + ' 没有返回 cliAccessToken' + (message === '' ? '' : '：' + message))
  }
  consoleTokens.set(input.cacheKey, { token, at: nowMs })
  return token
}
