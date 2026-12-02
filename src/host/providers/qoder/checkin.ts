/**
 * Qoder 每日签到（领 Credits）。
 *
 * 上游事实（qoder2api `checkin.go`，2026-11 记录）：
 * - 域名按账号区域走 OpenAPI 主机：全球 `openapi.qoder.sh`、国内 `openapi.qoder.com.cn`
 *   —— 与本线路 `QODER_ENDPOINTS[region].openapi` 是同一个事实，所以直接从那里取。
 * - 列表 `GET /sash/api/v1/me/campaigns`，领取 `POST /sash/api/v1/me/campaigns/{id}/claim`。
 * - 只带 device token（Bearer access_token）+ `cosy-clienttype` 等头，**不需要 COSY 签名**。
 * - 领取窗口 10:00 → 次日 09:59（UTC+8）；返回 `grantId` 可用于核验到账。
 *
 * 未实测：没有凭据跑过真实应答，所以解析对信封形状保持宽容（只认"带 id 的对象数组"），
 * 失败一律原样上抛而不是猜一个成功。
 */
import { COSY_CLIENT_TYPE, REGION_HOSTS, USER_AGENT } from './types.ts'
import { getQoderCosyVersion } from './client.ts'
import { qoderActiveClientType } from './client-type.ts'
import type { QoderCheckinCampaignDto } from '../../../shared/qoder-contracts.ts'

/** 上游一个签到活动（字段按上游口径，缺的不编）。 */
export interface QoderCampaign {
  id: string
  name?: string
  state?: string
  rewardCredits?: number
  startAt?: string
  endAt?: string
}

/** 一次领取的结果。 */
export interface QoderClaimResult {
  campaignId: string
  grantId?: string
  rewardCredits?: number
}

/** 签到请求的头：device token + 客户端身份，没有签名。 */
export function qoderCheckinHeaders(credentials: { accessToken: string }): Record<string, string> {
  return {
    accept: 'application/json',
    authorization: 'Bearer ' + credentials.accessToken,
    'cosy-clienttype': qoderActiveClientType(),
    'cosy-version': getQoderCosyVersion(),
    'user-agent': USER_AGENT,
  }
}

/** 签到接口的 URL：区域决定主机。 */
export function qoderCheckinUrl(
  region: 'global' | 'cn',
  path: 'campaigns' | { claim: string },
): string {
  const base = REGION_HOSTS[region].openapi.replace(/\/+$/, '')
  return path === 'campaigns'
    ? base + '/sash/api/v1/me/campaigns'
    : base + '/sash/api/v1/me/campaigns/' + encodeURIComponent(path.claim) + '/claim'
}

/** 活动状态来自上游自由文本；只把明确的已领取词形判为已领取。 */
function campaignClaimed(state: string | undefined): boolean {
  if (state === undefined) return false
  return /^(claimed|completed|done|received|used)$/i.test(state.trim())
}

/** 把上游活动转成客户端稳定的 title/claimed 形状。 */
export function qoderCheckinCampaignDto(campaign: QoderCampaign): QoderCheckinCampaignDto {
  return {
    id: campaign.id,
    title: campaign.name?.trim() || campaign.id,
    claimed: campaignClaimed(campaign.state),
    ...(campaign.rewardCredits === undefined ? {} : { rewardCredits: campaign.rewardCredits }),
  }
}

/** 从任意信封里找出"带 id 的对象数组"；找不到就是空数组（不编活动）。 */
export function parseQoderCampaigns(payload: unknown): QoderCampaign[] {
  const out: QoderCampaign[] = []
  const visit = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== 'object' || depth > 6) return
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item !== null && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
          const record = item as Record<string, unknown>
          const campaign: QoderCampaign = { id: record.id as string }
          if (typeof record.name === 'string') campaign.name = record.name
          if (typeof record.state === 'string') campaign.state = record.state
          if (typeof record.credits === 'number') campaign.rewardCredits = record.credits
          if (typeof record.rewardCredits === 'number') campaign.rewardCredits = record.rewardCredits
          if (typeof record.startAt === 'string') campaign.startAt = record.startAt
          if (typeof record.endAt === 'string') campaign.endAt = record.endAt
          out.push(campaign)
        }
        visit(item, depth + 1)
      }
      return
    }
    for (const value of Object.values(node as Record<string, unknown>)) visit(value, depth + 1)
  }
  visit(payload, 0)
  return out
}

export interface QoderCheckinDeps {
  fetchFn?: typeof fetch
  now?: () => number
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '')
  if (text.trim() === '') return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

/** 列出当前账号的签到活动。 */
export async function listQoderCampaigns(
  credentials: { accessToken: string; region: 'global' | 'cn' },
  deps: QoderCheckinDeps = {},
): Promise<QoderCampaign[]> {
  const fetchFn = deps.fetchFn ?? fetch
  const response = await fetchFn(qoderCheckinUrl(credentials.region, 'campaigns'), {
    method: 'GET',
    headers: qoderCheckinHeaders(credentials),
  })
  const payload = await readJson(response)
  if (!response.ok) {
    throw new Error('Qoder check-in listing failed (' + response.status + ')'
      + (typeof payload === 'string' && payload !== '' ? ': ' + payload.slice(0, 200) : ''))
  }
  return parseQoderCampaigns(payload)
}

/** 领取一个活动的奖励。 */
export async function claimQoderCampaign(
  credentials: { accessToken: string; region: 'global' | 'cn' },
  campaignId: string,
  deps: QoderCheckinDeps = {},
): Promise<QoderClaimResult> {
  if (campaignId.trim() === '') throw new Error('Qoder check-in claim needs a campaign id.')
  const fetchFn = deps.fetchFn ?? fetch
  const response = await fetchFn(qoderCheckinUrl(credentials.region, { claim: campaignId }), {
    method: 'POST',
    headers: { ...qoderCheckinHeaders(credentials), 'content-type': 'application/json' },
    body: '{}',
  })
  const payload = await readJson(response)
  if (!response.ok) {
    throw new Error('Qoder check-in claim failed (' + response.status + ')'
      + (typeof payload === 'string' && payload !== '' ? ': ' + payload.slice(0, 200) : ''))
  }
  const result: QoderClaimResult = { campaignId }
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const direct = typeof record.grantId === 'string' ? record.grantId : undefined
    if (direct !== undefined) result.grantId = direct
    if (typeof record.credits === 'number') result.rewardCredits = record.credits
  }
  return result
}
