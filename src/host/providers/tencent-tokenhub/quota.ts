/**
 * TokenHub 套餐的额度窗口，从腾讯云控制面读取。
 *
 * 只有**企业版**有接口：TokenHub 的云 API 以 `DescribeTokenPlanList` /
 * `DescribeTokenPlan` 告诉账号的套餐用了多少（TOKENHUB_OPENAPI_VERSION、
 * TC3-HMAC-SHA256，用账号的 SecretId/SecretKey 签，绝不用套餐自己的 `sk-tp-` key）。
 * 个人版没有任何接口，控制台之外拿不到；拿不到就不出卡，绝不编一个 0 出来。
 * 来源：magpie internal/provider/tencent_usage.go（其注释引腾讯云 api/1823/132270）。
 *
 * 注意：签名实现按腾讯云文档的 TC3 规范写成纯函数，但**没有**对真实账号验证过；
 * 相关风险写在 docs/tencent-tokenhub-line-plan.md 的 left-unverified 里。
 */
import { createHash, createHmac } from 'node:crypto'
import type { TokenHubDeployment, TokenHubQuotaDto, TokenHubQuotaWindowDto } from '../../../shared/tencent-tokenhub-contracts.ts'
import { TOKENHUB_OPENAPI_HOST, TOKENHUB_OPENAPI_REGION, TOKENHUB_OPENAPI_SERVICE, TOKENHUB_OPENAPI_VERSION } from './types.ts'
import type { TokenHubCredentials } from './token-store.ts'

const CONTENT_TYPE = 'application/json; charset=utf-8'
const SIGNED_HEADERS = 'content-type;host;x-tc-action'

export function hasSecretKey(credentials: Pick<TokenHubCredentials, 'secretId' | 'secretKey'> | null): boolean {
  return credentials !== null
    && typeof credentials.secretId === 'string' && credentials.secretId !== ''
    && typeof credentials.secretKey === 'string' && credentials.secretKey !== ''
}

const sha256Hex = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const hmac = (key: Buffer | string, value: string): Buffer => createHmac('sha256', key).update(value).digest()

export interface Tc3SignedRequest {
  url: string
  headers: Record<string, string>
  authorization: string
  timestamp: number
}

/**
 * TC3-HMAC-SHA256，腾讯云的规范签名：CanonicalRequest 由 method、uri、query、
 * canonical headers、signed headers 与 payload 哈希拼成；签名密钥由 `TC3`+SecretKey
 * 逐层派生。`X-TC-Action` 在参与签名时取小写值（腾讯云文档的示例如此）。
 */
export function signTc3Request(input: {
  secretId: string
  secretKey: string
  action: string
  payload: string
  region: string
  now?: Date
}): Tc3SignedRequest {
  const now = input.now ?? new Date()
  const timestamp = Math.floor(now.getTime() / 1000)
  const date = now.toISOString().slice(0, 10)
  const canonicalHeaders = 'content-type:' + CONTENT_TYPE + '\n'
    + 'host:' + TOKENHUB_OPENAPI_HOST + '\n'
    + 'x-tc-action:' + input.action.toLowerCase() + '\n'
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, SIGNED_HEADERS, sha256Hex(input.payload)].join('\n')
  const scope = date + '/' + TOKENHUB_OPENAPI_SERVICE + '/tc3_request'
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), scope, sha256Hex(canonicalRequest)].join('\n')
  let key = hmac('TC3' + input.secretKey, date)
  key = hmac(key, TOKENHUB_OPENAPI_SERVICE)
  key = hmac(key, 'tc3_request')
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex')
  const authorization = 'TC3-HMAC-SHA256 Credential=' + input.secretId + '/' + scope
    + ', SignedHeaders=' + SIGNED_HEADERS + ', Signature=' + signature
  return {
    url: 'https://' + TOKENHUB_OPENAPI_HOST + '/',
    headers: {
      'content-type': CONTENT_TYPE,
      'x-tc-action': input.action,
      'x-tc-timestamp': String(timestamp),
      'x-tc-version': TOKENHUB_OPENAPI_VERSION,
      'x-tc-region': input.region,
      authorization,
    },
    authorization,
    timestamp,
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 控制面把数字发成 number 或字符串两种情况。 */
export function tcNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** RFC3339 文本到 epoch 毫秒。 */
export function tcTime(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const at = Date.parse(value.trim())
  return Number.isFinite(at) ? at : null
}

/** 腾讯云把错误放在 200 应答的 Response.Error 里。 */
function responseError(raw: unknown): string | null {
  if (!isRecord(raw) || !isRecord(raw.Response)) return null
  const error = raw.Response.Error
  if (!isRecord(error)) return null
  const code = typeof error.Code === 'string' ? error.Code : ''
  const message = typeof error.Message === 'string' ? error.Message : ''
  const text = [code, message].filter(Boolean).join(': ')
  return text === '' ? null : text
}

const SECRET_HINT = '检查账号 SecretId / SecretKey（腾讯云访问管理 → API 密钥），并确认该密钥有读取 TokenHub 的权限'

interface TcTokenPlan {
  teamId: string
  name: string
  status: string
  productType: string
  cycleQuota: number | null
  totalQuota: number | null
  totalUsed: number | null
}

function plansOf(raw: unknown): TcTokenPlan[] {
  if (!isRecord(raw) || !isRecord(raw.Response)) return []
  const set = raw.Response.TokenPlanSet
  if (!Array.isArray(set)) return []
  const plans: TcTokenPlan[] = [];
  for (const entry of set) {
    if (!isRecord(entry)) continue
    const teamId = typeof entry.TeamId === 'string' ? entry.TeamId : ''
    if (teamId === '') continue
    const pkg = isRecord(entry.PackageInfo) ? entry.PackageInfo : null
    plans.push({
      teamId,
      name: typeof entry.Name === 'string' ? entry.Name : '',
      status: typeof entry.Status === 'string' ? entry.Status : '',
      productType: typeof entry.ProductType === 'string' ? entry.ProductType : '',
      cycleQuota: pkg === null ? null : tcNumber(pkg.CycleQuota),
      totalQuota: pkg === null ? null : tcNumber(pkg.TotalQuota),
      totalUsed: pkg === null ? null : tcNumber(pkg.TotalUsed),
    });
  }
  return plans;
}

const deploymentLabelOf = (deployment: TokenHubDeployment): string =>
  deployment === 'intl' ? '企业版（新加坡）' : 'Token Plan（广州）'

export interface TokenHubQuotaFetchOptions {
  fetchFn?: typeof fetch
  now?: Date
  signal?: AbortSignal
  region?: string
}

/** 读一次套餐窗口。永不抛错：失败通过 DTO 的 error 字段回来。 */
export async function fetchTokenHubPlanQuota(
  credentials: TokenHubCredentials,
  deployment: TokenHubDeployment,
  options: TokenHubQuotaFetchOptions = {},
): Promise<TokenHubQuotaDto> {
  const checkedAt = Date.now()
  const base: TokenHubQuotaDto = { deployment, deploymentLabel: deploymentLabelOf(deployment), tier: null, windows: [], checkedAt }
  if (!hasSecretKey(credentials)) {
    return { ...base, error: '尚未配置账号 SecretId / SecretKey，无法读取套餐用量。' }
  }
  const region = options.region ?? TOKENHUB_OPENAPI_REGION[deployment]
  const fetchFn = options.fetchFn ?? fetch
  const call = async (action: string, params: Record<string, unknown>): Promise<unknown> => {
    const payload = JSON.stringify(params)
    const signed = signTc3Request({
      secretId: credentials.secretId as string,
      secretKey: credentials.secretKey as string,
      action,
      payload,
      region,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const response = await fetchFn(signed.url, {
      method: 'POST',
      headers: signed.headers,
      body: payload,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const text = await response.text().catch(() => '');
    let parsed: unknown = undefined
    try { parsed = JSON.parse(text) as unknown } catch { parsed = undefined }
    const error = responseError(parsed)
    if (error !== null) throw new Error('腾讯云控制面返回 ' + error + (/auth|secret|permission|failedoperation|unauthorized/i.test(error) ? '；' + SECRET_HINT : ''))
    if (!response.ok) throw new Error('腾讯云控制面返回 HTTP ' + response.status + (response.status === 401 || response.status === 403 ? '；' + SECRET_HINT : ''))
    if (parsed === undefined) throw new Error('腾讯云控制面的应答不是 JSON。')
    return parsed
  };
  try {
    const list = await call('DescribeTokenPlanList', { Offset: 0, Limit: 100 })
    const plans = plansOf(list)
    if (plans.length === 0) {
      return {
        ...base,
        error: deployment === 'cn'
          ? '这个账号在这个地域没有 Token Plan 企业版；个人版没有可用接口，控制台之外取不到用量。'
          : '这个账号在这个地域没有 Token Plan 企业版，或该密钥看不到它。'
      }
    }
    const plan = plans[0]!
    let cycleEnd: number | null = null
    try {
      const detail = await call('DescribeTokenPlan', { TeamId: plan.teamId })
      if (isRecord(detail) && isRecord(detail.Response)) {
        const summary = detail.Response.TokenSummary
        if (isRecord(summary)) cycleEnd = tcTime(summary.CycleEndTime)
      }
    } catch { /* 详情读不到就用列表里的额度，不要因此丢掉整张卡 */ }
    const limit = plan.cycleQuota !== null && plan.cycleQuota > 0 ? plan.cycleQuota : plan.totalQuota
    if (limit === null || limit <= 0 || plan.totalUsed === null) {
      return { ...base, tier: plan.productType === '' ? null : plan.productType, error: '腾讯云没有给出这个套餐的额度数字。' }
    }
    const window: TokenHubQuotaWindowDto = {
      level: 'monthly',
      label: '本周期',
      usedPercent: Math.max(0, Math.min(100, (plan.totalUsed / limit) * 100)),
      amount: plan.totalUsed,
      limit,
      resetsAt: cycleEnd,
    }
    return { ...base, tier: plan.productType === '' ? null : plan.productType, windows: [window] }
  } catch (error) {
    return { ...base, error: '额度查询失败：' + (error instanceof Error ? error.message : String(error)) }
  }
}