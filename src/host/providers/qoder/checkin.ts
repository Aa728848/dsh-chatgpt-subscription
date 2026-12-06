import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { DISCOVERY_TIMEOUT_MS, QODER_CONFIG_DIR, QODER_OPENAPI_COSY_VERSION, USER_AGENT, openapiBaseForRegion } from './types.ts'
import { qoderActiveClientType } from './client-type.ts'
import { qoderMachineOS, resolveQoderMachineId } from './cosy.ts'
import type { QoderCheckinCampaignDto } from '../../../shared/qoder-contracts.ts'

/** 上游一个签到活动（字段按上游口径，缺的不编）。 */
export interface QoderCampaign {
  id: string
  name?: string
  state?: string
  /** 上游明说这一轮还能不能领；缺失就是上游没说。 */
  claimable?: boolean
  actionType?: string
  rewardCredits?: number
  startAt?: string
  endAt?: string
}

export interface QoderClaimResult {
  campaignId: string
  grantId?: string
  rewardCredits?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 官方桌面端 UMID 缓存里的三个机器身份字段；没有就不发。 */
export interface QoderUmidIdentity {
  machineCode: string
  machineToken: string
  machineType: string
}

/** 官方桌面包默认缓存位置；环境变量只给测试/自定义安装用。 */
function qoderUmidCachePath(env: NodeJS.ProcessEnv): string {
  const override = env.QODER_UMID_CACHE_PATH?.trim()
  return override !== undefined && override !== ''
    ? override
    : path.join(homedir(), QODER_CONFIG_DIR, 'umid-cache.json')
}

/**
 * 读官方桌面端缓存的 UMID。
 *
 * 这是一个只读快照：缺文件、坏 JSON、字段为空都返回 undefined，签到仍可继续；
 * token 不写日志、不进 DTO，也不从 machine id 推导。
 */
export function readQoderUmidIdentity(env: NodeJS.ProcessEnv = process.env): QoderUmidIdentity | undefined {
  try {
    const parsed = JSON.parse(readFileSync(qoderUmidCachePath(env), 'utf8')) as unknown
    if (!isRecord(parsed) || !isRecord(parsed.info)) return undefined
    const info = parsed.info
    const machineCode = typeof info.machineCode === 'string' ? info.machineCode.trim() : ''
    const machineToken = typeof info.machineToken === 'string' ? info.machineToken.trim() : ''
    const machineType = typeof info.machineType === 'string' ? info.machineType.trim() : ''
    if (machineCode === '' || machineToken === '' || machineType === '') return undefined
    return { machineCode, machineToken, machineType }
  } catch {
    return undefined
  }
}

/** 签到请求的头：device token + 客户端身份，没有签名。 */
export function qoderCheckinHeaders(
  credentials: { accessToken: string },
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const umid = readQoderUmidIdentity(env)
  return {
    accept: 'application/json',
    authorization: 'Bearer ' + credentials.accessToken,
    'cosy-clienttype': qoderActiveClientType(),
    'cosy-version': QODER_OPENAPI_COSY_VERSION,
    'cosy-machineos': qoderMachineOS(),
    ...(umid === undefined
      ? { 'cosy-machineid': resolveQoderMachineId(env) }
      : {
          'cosy-machinecode': umid.machineCode,
          'cosy-machinetoken': umid.machineToken,
          'cosy-machinetype': umid.machineType,
        }),
    'user-agent': USER_AGENT,
  }
}

export function qoderCheckinUrl(
  region: 'global' | 'cn',
  path: 'campaigns' | { claim: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const base = openapiBaseForRegion(region, env)
  return path === 'campaigns'
    ? base + '/sash/api/v1/me/campaigns'
    : base + '/sash/api/v1/me/campaigns/' + encodeURIComponent(path.claim) + '/claim'
}

/**
 * 只有明确的已领取词形才算已领取。
 *
 * `claimable: false` 不走这里：它只说明「现在不能领」，把两者混为一谈会让卡片对一轮
 * 还没开始的活动说「已领取」。
 */
function campaignClaimed(state: string | undefined): boolean {
  if (state === undefined) return false
  return /^(claimed|completed|done|received|used)$/i.test(state.trim())
}

export function qoderCheckinCampaignDto(campaign: QoderCampaign): QoderCheckinCampaignDto {
  return {
    id: campaign.id,
    title: campaign.name?.trim() || campaign.id,
    claimed: campaignClaimed(campaign.state),
    ...(campaign.claimable === undefined ? {} : { claimable: campaign.claimable }),
    ...(campaign.rewardCredits === undefined ? {} : { rewardCredits: campaign.rewardCredits }),
  }
}

/**
 * 活动清单只在 `campaigns` 这一个键下（可能再包一层信封）。
 *
 * 别的键里同样有带 id 的对象——`placements[].commands[]` 就是——把「带 id 的对象数组」
 * 一律当成活动会让卡片对着一堆展示位发领取请求，而那些 id 在上游并不存在。
 */
function campaignArray(payload: unknown): unknown[] {
  if (!isRecord(payload)) return []
  if (Array.isArray(payload.campaigns)) return payload.campaigns
  for (const value of Object.values(payload)) {
    if (isRecord(value) && Array.isArray(value.campaigns)) return value.campaigns
  }
  return []
}

/**
 * 这一轮的数额。
 */
function rewardCreditsOf(record: Record<string, unknown>): number | undefined {
  const benefit = isRecord(record.benefit) ? record.benefit : undefined
  const kind = typeof benefit?.kind === 'string' ? benefit.kind.trim().toUpperCase() : undefined
  if (benefit !== undefined && (kind === undefined || kind === 'CREDITS')) {
    for (const key of ['amount', 'credits', 'rewardCredits']) {
      const value = benefit[key]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
  }
  for (const key of ['credits', 'rewardCredits']) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function placementTitleOf(placement: Record<string, unknown>): string | undefined {
  if (typeof placement.title === 'string' && placement.title.trim() !== '') return placement.title.trim()
  const content = isRecord(placement.content) ? placement.content : undefined
  for (const locale of ['zh', 'en'] as const) {
    const localized = content === undefined ? undefined : content[locale]
    if (isRecord(localized) && typeof localized.title === 'string' && localized.title.trim() !== '') {
      return localized.title.trim()
    }
  }
  return undefined
}

function campaignTitleOf(record: Record<string, unknown>): string | undefined {
  if (typeof record.name === 'string' && record.name.trim() !== '') return record.name.trim()
  const placements = Array.isArray(record.placements) ? record.placements : []
  for (const placement of placements) {
    if (!isRecord(placement)) continue
    const title = placementTitleOf(placement)
    if (title !== undefined) return title
  }
  return undefined
}

export function parseQoderCampaigns(payload: unknown): QoderCampaign[] {
  const out: QoderCampaign[] = []
  const seen = new Set<string>()
  for (const item of campaignArray(payload)) {
    if (!isRecord(item)) continue
    const id = typeof item.campaignId === 'string'
      ? item.campaignId.trim()
      : typeof item.id === 'string' ? item.id.trim() : ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const campaign: QoderCampaign = { id }
    const title = campaignTitleOf(item)
    if (title !== undefined) campaign.name = title
    const state = typeof item.state === 'string'
      ? item.state
      : typeof item.claimStatus === 'string' ? item.claimStatus : undefined
    if (state !== undefined) campaign.state = state
    if (typeof item.claimable === 'boolean') campaign.claimable = item.claimable
    if (typeof item.actionType === 'string') campaign.actionType = item.actionType
    if (typeof item.startAt === 'string') campaign.startAt = item.startAt
    if (typeof item.endAt === 'string') campaign.endAt = item.endAt
    const credits = rewardCreditsOf(item)
    if (credits !== undefined) campaign.rewardCredits = credits
    // VIEW_DETAILS 是展示位，不是领取活动；它的 claimStatus 不能读成「已领取」。
    if (campaign.actionType === 'VIEW_DETAILS') {
      campaign.claimable = false
      delete campaign.state
    }
    // VIEW_DETAILS 不是领取动作，卡片不能给它一个领取按钮。
    if (campaign.claimable === undefined && campaign.actionType === 'CLAIM_BENEFIT' && state !== undefined) {
      campaign.claimable = !campaignClaimed(state)
    } else if (campaign.claimable === undefined && campaign.actionType !== undefined) {
      campaign.claimable = false
    }
    out.push(campaign)
  }
  return out
}

export interface QoderCheckinDeps {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  /** 环境变量读取处。默认 process.env，且**调用时**读取。 */
  env?: NodeJS.ProcessEnv
}

/** 没有超时的话，上游挂住会把整条路由和卡片上的 busy 一起挂住。 */
function checkinSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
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

export async function listQoderCampaigns(
  credentials: { accessToken: string; region: 'global' | 'cn' },
  deps: QoderCheckinDeps = {},
): Promise<QoderCampaign[]> {
  const fetchFn = deps.fetchFn ?? fetch
  const env = deps.env ?? process.env
  const response = await fetchFn(qoderCheckinUrl(credentials.region, 'campaigns', env), {
    method: 'GET',
    headers: qoderCheckinHeaders(credentials, env),
    signal: checkinSignal(deps.signal),
  })
  const payload = await readJson(response)
  if (!response.ok) {
    throw new Error('Qoder check-in listing failed (' + response.status + ')'
      + (typeof payload === 'string' && payload !== '' ? ': ' + payload.slice(0, 200) : ''))
  }
  return parseQoderCampaigns(payload)
}

export async function claimQoderCampaign(
  credentials: { accessToken: string; region: 'global' | 'cn' },
  campaignId: string,
  deps: QoderCheckinDeps = {},
): Promise<QoderClaimResult> {
  if (campaignId.trim() === '') throw new Error('Qoder check-in claim needs a campaign id.')
  const fetchFn = deps.fetchFn ?? fetch
  const env = deps.env ?? process.env
  const response = await fetchFn(qoderCheckinUrl(credentials.region, { claim: campaignId }, env), {
    method: 'POST',
    headers: { ...qoderCheckinHeaders(credentials, env), 'content-type': 'application/json' },
    body: '{}',
    signal: checkinSignal(deps.signal),
  })
  const payload = await readJson(response)
  if (!response.ok) {
    throw new Error('Qoder check-in claim failed (' + response.status + ')'
      + (typeof payload === 'string' && payload !== '' ? ': ' + payload.slice(0, 200) : ''))
  }
  const result: QoderClaimResult = { campaignId }
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const nested = isRecord(record.data) ? record.data : record
    const direct = typeof record.grantId === 'string'
      ? record.grantId
      : typeof nested.grantId === 'string' ? nested.grantId : undefined
    if (direct !== undefined) result.grantId = direct
    const credits = rewardCreditsOf(nested) ?? rewardCreditsOf(record)
    if (credits !== undefined) result.rewardCredits = credits
  }
  return result
}
