/** Host-only constants for the Xiaomi MiMo Token Plan line. */
import {
  XIAOMI_MIMO_PROVIDER_ID,
  XIAOMI_MIMO_PROVIDER_NAME,
  type XiaomiMimoRegion,
} from '../../../shared/xiaomi-mimo-contracts.ts'

export const PROVIDER_ID = XIAOMI_MIMO_PROVIDER_ID
export const PROVIDER_NAME = XIAOMI_MIMO_PROVIDER_NAME

/**
 * A Token Plan key is served only by its own region's host, so the host is a
 * stored setting (see the plan document for the source of each host).
 * Pay-as-you-go (api.xiaomimimo.com) is deliberately not a deployment of this
 * line: it is a different product with different billing.
 */
const REGION_HOSTS: Readonly<Record<XiaomiMimoRegion, string>> = {
  cn: 'https://token-plan-cn.xiaomimimo.com',
  sgp: 'https://token-plan-sgp.xiaomimimo.com',
  ams: 'https://token-plan-ams.xiaomimimo.com',
}

export const XIAOMI_MIMO_DEFAULT_REGION: XiaomiMimoRegion = 'cn'

export interface XiaomiMimoEndpoints {
  /** Host root, without a protocol path. */
  origin: string
  /** OpenAI-compatible root; chat, responses and models hang off it. */
  baseUrl: string
  chatUrl: string
  responsesUrl: string
  modelsUrl: string
  /** Anthropic Messages root, kept for the connection probe and future use. */
  anthropicUrl: string
}

export function xiaomiMimoEndpoints(region: XiaomiMimoRegion): XiaomiMimoEndpoints {
  const origin = REGION_HOSTS[region] ?? REGION_HOSTS[XIAOMI_MIMO_DEFAULT_REGION]
  const baseUrl = origin + '/v1'
  return {
    origin,
    baseUrl,
    chatUrl: baseUrl + '/chat/completions',
    responsesUrl: baseUrl + '/responses',
    modelsUrl: baseUrl + '/models',
    anthropicUrl: origin + '/anthropic',
  }
}

export function regionLabel(region: XiaomiMimoRegion): string {
  return region === 'cn' ? '中国站' : region === 'sgp' ? '新加坡站' : '欧洲站'
}

export const XIAOMI_MIMO_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

/**
 * Image budget bounds are this line's own conservative local policy, not an
 * upstream-published limit: no Xiaomi document states one (see the plan
 * document's left-unverified list). They only bound what we inline per request.
 */
export const XIAOMI_MIMO_MIN_PIXELS = 65_536
export const XIAOMI_MIMO_MAX_PIXELS = 16_777_216
export const XIAOMI_MIMO_DEFAULT_MAX_PIXELS = 2_621_440

export function xiaomiMimoHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    'user-agent': XIAOMI_MIMO_USER_AGENT,
  }
}
