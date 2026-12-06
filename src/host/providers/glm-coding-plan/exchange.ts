
import type { GlmAllowanceKind, GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import {
  DISCOVERY_TIMEOUT_MS,
  ERROR_CODE,
  EXCHANGE_PATHS,
  GLM_KEY_NAME,
  QUOTA_PLAN_LEVELS,
  QUOTA_PATH,
  USER_AGENT,
  businessHost,
  keyName,
} from './types.ts'

/**
 * 国区兑换链的未验证声明。
 *
 * 任何国区失败都要把它带上：一句「兑换失败」对用户毫无指导意义，
 * 而「国区兑换链未经验证」能直接告诉他下一步是换国际区，还是用 `DSH_GLM_*` 覆盖指向实测过的部署。
 */
export const CN_EXCHANGE_UNVERIFIED_NOTICE =
  '国区（bigmodel.cn）兑换链未经验证：计划 §3.2 / R5 记录三个同构实现都以国际区为主，'
  + '国区业务面形状没有实测样本。可改用国际区登录，或用 DSH_GLM_CN_BUSINESS_HOST 等环境变量指向实测过的部署。'

/** 兑换链的任何一步失败。 */
export class GlmExchangeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options === undefined ? undefined : { cause: options.cause })
    this.name = 'GlmExchangeError'
  }
}

/**
 * 兑换链跑通了，但这把 Key 不能服务 Coding Plan 面。
 *
 * 单独一类是因为处置不同：这不是「再试一次」能解决的，也不是链路故障，
 * 而是这个账号没有套餐 / 套餐已失效 / 没有建 Key 的权限，必须让用户在登录阶段就看到。
 */
export class GlmCodingPlanUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GlmCodingPlanUnavailableError'
  }
}

export interface GlmCodingPlanKey {
  region: GlmRegion
  codingPlanKey: string
  apiKeyId: string
  secretKey: string
  /** Key 名，便于诊断「是不是本线路建的」。 */
  keyName: string
  keyCreated: boolean
  organizationId: string
  projectId: string
  accountName: string | null
  /**
   * 业务 JWT（控制台口径：zcodejwttoken），落盘给 `biz-token-cache.ts` 用。
   *
   * 国区没有这一层（它拿裸 access_token 直接打 `/api/biz/*`），所以那里是 null。
   */
  bizToken: string | null
  bizTokenExpiresAt: number | null
  planLevel: string | null
  /**
   * 验活认定的额度类型。落盘后由设置卡片如实显示，**不假装**免费额度是付费套餐。
   *
   * 缺省取 'unknown' 而不是必填：旧凭据文件里没有这个键，解析时补成 unknown
   * （见 `token-store.ts`），因此它必须允许「读不到」。
   */
  allowance?: GlmAllowanceKind
}

export interface GlmExchangeOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

function fail(region: GlmRegion, message: string, cause?: unknown): never {
  throw new GlmExchangeError(
    region === 'cn' ? message + '　' + CN_EXCHANGE_UNVERIFIED_NOTICE : message,
    cause === undefined ? undefined : { cause },
  )
}

/**
 * 业务面信封里被当成成功的那几个码。
 */
function isBizSuccessCode(code: number | string): boolean {
  return code === 0 || code === 200 || code === '0' || code === '200'
}

function readBizCode(payload: Record<string, unknown>): number | string | undefined {
  const raw = payload['code'] ?? payload['status']
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  return undefined
}

function fillPath(template: string, values: {
  organizationId: string
  projectId: string
  apiKeyId?: string
}): string {
  return template
    .replace('{orgId}', encodeURIComponent(values.organizationId))
    .replace('{projectId}', encodeURIComponent(values.projectId))
    .replace('{apiKeyId}', encodeURIComponent(values.apiKeyId ?? ''))
}

export interface GlmBizToken {
  token: string
  expiresInSec: number
  expiresAt: number
}

/**
 * 只解码不校验地读一个 JWT 的 `exp`。
 *
 * 它**不参与任何鉴权判断**——校验签名需要上游密钥，本插件没有也不需要：
 * 这里只想在上游漏给 `expires_in` 时仍能给缓存算一个失效时刻。
 */
function jwtExpiryMs(token: string): number | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const payload = asRecord(JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')))
    if (payload === undefined) return undefined
    const exp = Number(payload['exp'])
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

/**
 * `POST {business}/api/auth/z/login`，体 `{"token": <oauth access_token>}`。
 *
 * 请求**不带** Authorization 头：access_token 在体里，这是三个同构实现一致的做法。
 * 响应取 `access_token`（同构实现还兼容 `accessToken` 与 `data.access_token`，本线路同样容忍）。
 */
export async function loginBizToken(
  accessToken: string,
  region: GlmRegion,
  options: GlmExchangeOptions = {},
): Promise<GlmBizToken> {
  const fetchFn = options.fetchFn ?? fetch
  const env = options.env ?? process.env
  const url = businessHost(region, env) + EXCHANGE_PATHS.login

  let payload: unknown
  let ok = false
  let status = 0
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify({ token: accessToken }),
      signal: withTimeout(options.signal, options.timeoutMs ?? DISCOVERY_TIMEOUT_MS),
    })
    status = response.status
    ok = response.ok
    payload = await response.json().catch(() => undefined)
  } catch (error) {
    fail(region, '业务登录（' + url + '）请求失败：' + (error instanceof Error ? error.message : String(error)), error)
  }

  if (!ok) {
    fail(region, '业务登录失败（HTTP ' + status + '）：' + url + '。OAuth 登录态可能已过期，请重新登录。')
  }
  const root = asRecord(payload)
  if (root === undefined) {
    return fail(region, '业务登录响应不是对象：' + url)
  }
  const code = readBizCode(root)
  if (code !== undefined && !isBizSuccessCode(code)) {
    fail(region, '业务登录返回业务码 ' + String(code) + '：' + (asString(root['msg']) ?? asString(root['message']) ?? '（无说明）'))
  }

  const data = asRecord(root['data']) ?? root
  const token = asString(data['access_token']) ?? asString(data['accessToken']) ?? asString(root['access_token'])
  if (token === undefined) {
    return fail(region, '业务登录响应里没有 access_token，兑换链无法继续（响应形状可能已变更）。')
  }

  const expiresInRaw = Number(data['expires_in'] ?? root['expires_in'])
  let expiresAt = Number.isFinite(expiresInRaw) && expiresInRaw > 0
    ? Date.now() + expiresInRaw * 1000
    : undefined
  if (expiresAt === undefined) expiresAt = jwtExpiryMs(token)
  if (expiresAt === undefined) {
    return fail(region, '业务登录既没有 expires_in、token 里也解不出 exp，无法判断业务 JWT 的有效期。')
  }
  return { token, expiresInSec: Math.max(1, Math.round((expiresAt - Date.now()) / 1000)), expiresAt }
}

/**
 * 找的是**包含**关系而不是全等：控制台的展示名可能带前后缀，
 * 而这两个中文名是唯一稳定的锚点——它们是界面文案，机器名随时可能变。
 */
const DEFAULT_ORG_MARKER = '默认机构'
const DEFAULT_PROJECT_MARKER = '默认项目'

export interface GlmCustomerScope {
  organizationId: string
  projectId: string
  organizationName: string | null
  projectName: string | null
}

/**
 * 业务面一次调用：统一处理状态码、信封与区域说明。
 *
 * 返回的是 `body.data ?? body`——业务接口把结果放在 `data` 里，
 * 但同构实现允许信封与数据同层，所以两种都认。
 */
async function bizRequest(options: {
  url: string
  method: 'GET' | 'POST'
  authorization: string
  body?: unknown
  region: GlmRegion
  action: string
  fetchFn?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<unknown> {
  const fetchFn = options.fetchFn ?? fetch

  let response: Response
  try {
    response = await fetchFn(options.url, {
      method: options.method,
      headers: {
        authorization: options.authorization,
        accept: 'application/json',
        ...(options.method === 'POST' ? { 'content-type': 'application/json' } : {}),
        'user-agent': USER_AGENT,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: withTimeout(options.signal, options.timeoutMs ?? DISCOVERY_TIMEOUT_MS),
    })
  } catch (error) {
    fail(options.region, options.action + ' 请求失败：' + (error instanceof Error ? error.message : String(error)), error)
  }

  const payload: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    fail(options.region, options.action + ' 失败（HTTP ' + response.status + '）：' + options.url)
  }
  const root = asRecord(payload)
  if (root === undefined) {
    return fail(options.region, options.action + ' 的响应不是对象：' + options.url)
  }
  const code = readBizCode(root)
  if (code !== undefined && !isBizSuccessCode(code)) {
    fail(
      options.region,
      options.action + ' 返回业务码 ' + String(code) + '：'
      + (asString(root['msg']) ?? asString(root['message']) ?? '（无说明）'),
    )
  }
  return root['data'] === undefined || root['data'] === null ? root : root['data']
}

function pickByName(items: readonly unknown[], marker: string): Record<string, unknown> | undefined {
  for (const item of items) {
    const record = asRecord(item)
    if (record === undefined) continue
    const name = asString(record['organizationName'])
      ?? asString(record['projectName'])
      ?? asString(record['name'])
    if (name !== undefined && name.includes(marker)) return record
  }
  return undefined
}

/**
 * `GET {business}/api/biz/customer/getCustomerInfo`：定位默认机构与默认项目。
 *
 * 找不到标记文案时退回列表第一项（同构实现的做法）：宁可猜一个，也不要让用户去回答
 * 「你的机构叫什么」——那条交互在本插件里不存在，而列表非空本身就说明账号有机构。
 * 列表为空才是真失败。
 */
export async function resolveCustomerScope(
  region: GlmRegion,
  authorization: string,
  options: GlmExchangeOptions = {},
): Promise<GlmCustomerScope> {
  const env = options.env ?? process.env
  const url = businessHost(region, env) + EXCHANGE_PATHS.customerInfo
  const raw = await bizRequest({
    url,
    method: 'GET',
    authorization,
    region,
    action: '查询客户信息（默认机构 / 默认项目）',
    ...options,
  })
  const data = asRecord(raw)
  if (data === undefined) {
    return fail(region, '客户信息的响应结构无法解析：' + url)
  }

  const orgs = Array.isArray(data['organizations'])
    ? data['organizations'] as unknown[]
    : Array.isArray(data['orgs']) ? data['orgs'] as unknown[] : []
  if (orgs.length === 0) {
    return fail(region, '账号下没有可用机构（getCustomerInfo 返回空列表）。')
  }
  const orgRecord = pickByName(orgs, DEFAULT_ORG_MARKER) ?? asRecord(orgs[0]) ?? {}
  const organizationId = asString(orgRecord['organizationId']) ?? asString(orgRecord['id']) ?? asString(orgRecord['orgId'])
  if (organizationId === undefined) {
    return fail(region, '客户信息里找不到机构 id（organizationId / id / orgId 都没有）。')
  }

  const projects = Array.isArray(orgRecord['projects']) ? orgRecord['projects'] as unknown[] : []
  if (projects.length === 0) {
    return fail(region, '机构 ' + organizationId + ' 下没有可用项目（默认项目缺失）。')
  }
  const projectRecord = pickByName(projects, DEFAULT_PROJECT_MARKER) ?? asRecord(projects[0]) ?? {}
  const projectId = asString(projectRecord['projectId']) ?? asString(projectRecord['id'])
  if (projectId === undefined) {
    return fail(region, '客户信息里找不到项目 id（projectId / id 都没有）。')
  }

  return {
    organizationId,
    projectId,
    organizationName: asString(orgRecord['organizationName']) ?? asString(orgRecord['name']) ?? null,
    projectName: asString(projectRecord['projectName']) ?? asString(projectRecord['name']) ?? null,
  }
}

export interface GlmApiKeyRef {
  apiKeyId: string
  created: boolean
}

/**
 * 在该机构该项目下找一把本线路的 Key，没有就建一把。
 */
export async function findOrCreateApiKey(
  region: GlmRegion,
  authorization: string,
  scope: { organizationId: string; projectId: string },
  options: GlmExchangeOptions & { name?: string } = {},
): Promise<GlmApiKeyRef> {
  const env = options.env ?? process.env
  const name = options.name ?? keyName(env)
  const url = businessHost(region, env) + fillPath(EXCHANGE_PATHS.apiKeys, scope)

  let listed: unknown[] = []
  try {
    const data = await bizRequest({
      url,
      method: 'GET',
      authorization,
      region,
      action: '列出 API Key',
      ...options,
    })
    // 列表的 data **就是数组**（同构实现按 Array.isArray 判断），也兼容包一层的形状。
    if (Array.isArray(data)) listed = data
    else {
      const record = asRecord(data)
      if (record !== undefined) {
        if (Array.isArray(record['apiKeys'])) listed = record['apiKeys'] as unknown[]
        else if (Array.isArray(record['list'])) listed = record['list'] as unknown[]
      }
    }
  } catch {
    listed = []
  }

  for (const item of listed) {
    const record = asRecord(item)
    if (record === undefined || asString(record['name']) !== name) continue
    const apiKeyId = asString(record['apiKey']) ?? asString(record['apiKeyId']) ?? asString(record['id'])
    // 只在形状真的可用时复用：一条畸形记录走新建，比存下一把注定 401 的凭据好。
    if (apiKeyId !== undefined) return { apiKeyId, created: false }
  }

  const created = await bizRequest({
    url,
    method: 'POST',
    authorization,
    region,
    action: '创建 API Key（名称 ' + name + '）',
    ...options,
    body: { name },
  })
  const createdRecord = asRecord(created)
  const apiKeyId = asString(createdRecord?.['apiKey'])
    ?? asString(createdRecord?.['apiKeyId'])
    ?? asString(createdRecord?.['id'])
  if (apiKeyId === undefined) {
    return fail(region, '创建 API Key 的响应里没有 apiKey 字段（响应形状可能已变更）。')
  }
  return { apiKeyId, created: true }
}

/**
 * `GET .../api_keys/copy/{apiKeyId}`：取 secretKey。
 */
export async function copyApiKeySecret(
  region: GlmRegion,
  authorization: string,
  scope: { organizationId: string; projectId: string; apiKeyId: string },
  options: GlmExchangeOptions = {},
): Promise<string> {
  const env = options.env ?? process.env
  const url = businessHost(region, env) + fillPath(EXCHANGE_PATHS.apiKeyCopy, scope)
  const data = await bizRequest({
    url,
    method: 'GET',
    authorization,
    region,
    action: '取 API Key 的 secret',
    ...options,
  })
  const record = asRecord(data)
  const secret = asString(record?.['secretKey']) ?? asString(record?.['secret_key'])
  if (secret === undefined) {
    return fail(region, 'API Key copy 的响应里没有 secretKey（响应形状可能已变更）。')
  }
  return secret
}

/**
 * 「账号没有付费 Coding Plan」这一类业务码 → 一句能照做的提示。
 */
const NO_PLAN_REASONS: Readonly<Record<number, string>> = {
  [ERROR_CODE.NO_BALANCE]: '账号没有余额，也没有可用的资源包。',
  [ERROR_CODE.NO_PERMISSION]: '当前套餐不包含 Coding Plan API。',
  [ERROR_CODE.PLAN_EXPIRED]: 'GLM Coding Plan 套餐已失效。',
  [ERROR_CODE.PLAN_LIMIT]: '套餐额度已用尽（本线路只提示，不绕过）。',
  [ERROR_CODE.MODEL_NOT_IN_PLAN]: '当前套餐不包含 Coding Plan 模型。',
}

/**
 * 「凭据本身不被接受」这一类业务码。
 *
 * 与上面那张表的区别就是本次改动要解决的那件事：**这一组说的是 key 有问题，
 * 上面那一组说的是账号没有付费套餐**。前者必须失败（放行等于拿着一把废 Key 进对话），
 * 后者必须放行（挡住新用户等于把免费额度用户挡在门外）。
 */
const BAD_CREDENTIAL_REASONS: Readonly<Record<number, string>> = {
  [ERROR_CODE.AUTH_MISSING]: 'Coding Plan Key 没有出现在请求头里。',
  [ERROR_CODE.AUTH_INVALID]: 'Coding Plan Key 无效或不被接受。',
  [ERROR_CODE.AUTH_EXPIRED]: 'Coding Plan Key 已过期。',
}

export interface GlmPlanProbe {
  planLevel: string | null
  /**
   * 这次探活认定的额度类型。
   *
   * `plan` = 配额面给出了付费套餐的机器档位；`free-trial` = 配额面明确按套餐/额度维度
   * 拒了它（凭据有效）；`unknown` = 分不出是「key 坏了」还是「没有付费套餐」，
   * 而本线路在分不出时**选择放行**。
   */
  allowance: GlmAllowanceKind
}

/**
 * 把一次配额探活的观察结果归成三种额度类型之一。
 */
function classifyProbe(data: Record<string, unknown> | undefined): GlmAllowanceKind {
  const level = data === undefined ? undefined : asString(data['level'])
  if (level !== undefined && (QUOTA_PLAN_LEVELS as readonly string[]).includes(level)) {
    return 'plan'
  }
  return 'unknown'
}

function noPlanError(region: GlmRegion, detail: string): GlmCodingPlanUnavailableError {
  return new GlmCodingPlanUnavailableError(
    '兑换成功，但这把 Key 不能服务 GLM Coding Plan：' + detail
    + (region === 'cn' ? '　' + CN_EXCHANGE_UNVERIFIED_NOTICE : ''),
  )
}

/**
 * 落盘前的验活：`GET {business}/api/monitor/usage/quota/limit`。
 */
export async function verifyCodingPlanKey(
  region: GlmRegion,
  codingPlanKey: string,
  options: GlmExchangeOptions = {},
): Promise<GlmPlanProbe> {
  const fetchFn = options.fetchFn ?? fetch
  const env = options.env ?? process.env
  const url = businessHost(region, env) + QUOTA_PATH

  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers: {
        authorization: codingPlanKey,
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      signal: withTimeout(options.signal, options.timeoutMs ?? DISCOVERY_TIMEOUT_MS),
    })
  } catch (error) {
    fail(region, '配额验活请求失败：' + (error instanceof Error ? error.message : String(error)), error)
  }

  const payload: unknown = await response.json().catch(() => undefined)
  const root = asRecord(payload)

  const rootCode = root === undefined ? undefined : Number(root['code'])
  const finiteCode = rootCode !== undefined && Number.isFinite(rootCode) ? rootCode : undefined

  if (!response.ok) {
    // 唯一的硬失败分支：业务码明说「凭据本身不被接受」。
    if (finiteCode !== undefined && BAD_CREDENTIAL_REASONS[finiteCode] !== undefined) {
      throw noPlanError(region, '业务码 ' + finiteCode + '：' + BAD_CREDENTIAL_REASONS[finiteCode])
    }
    // 套餐/额度维度的拒绝：配额面已经认出这把 Key，拒的是它的套餐。官方文档写明新用户
    // 有免费体验额度，所以放行并如实记成 free-trial。
    if (finiteCode !== undefined && NO_PLAN_REASONS[finiteCode] !== undefined) {
      return { planLevel: null, allowance: 'free-trial' }
    }
    if (response.status === 401 || response.status === 403) {
      // **未验证**：正文里没有可识别的业务码，分不出「key 真坏了」与「上游对无套餐账号也回 401」。
      // 选放行（unknown）：额度耗尽时上游回 429，可恢复；误拒有效账号不可恢复。
      return { planLevel: null, allowance: 'unknown' }
    }
    fail(region, '配额验活失败（HTTP ' + response.status + '）：' + url)
  }

  if (root === undefined) {
    return fail(region, '配额验活的响应不是对象：' + url)
  }
  const bizCode = readBizCode(root)
  if (bizCode !== undefined && !isBizSuccessCode(bizCode)) {
    const numeric = Number(bizCode)
    if (Number.isFinite(numeric) && BAD_CREDENTIAL_REASONS[numeric] !== undefined) {
      throw noPlanError(region, '业务码 ' + numeric + '：' + BAD_CREDENTIAL_REASONS[numeric])
    }
    if (Number.isFinite(numeric) && NO_PLAN_REASONS[numeric] !== undefined) {
      // 与上面同一个依据：套餐/额度维度，放行成免费额度。
      return { planLevel: null, allowance: 'free-trial' }
    }
    return { planLevel: null, allowance: 'unknown' }
  }

  const data = asRecord(root['data']) ?? root
  return { planLevel: asString(data['level']) ?? null, allowance: classifyProbe(data) }
}

/**
 * 这一层之后 `/api/biz/*` 该带的头。
 */
export async function resolveBizAuthorization(
  accessToken: string,
  region: GlmRegion,
  options: GlmExchangeOptions = {},
): Promise<{ authorization: string; bizToken: string | null; bizTokenExpiresAt: number | null }> {
  if (region === 'intl') {
    const biz = await loginBizToken(accessToken, region, options)
    return {
      authorization: 'Bearer ' + biz.token,
      bizToken: biz.token,
      bizTokenExpiresAt: biz.expiresAt,
    }
  }
  return { authorization: accessToken, bizToken: null, bizTokenExpiresAt: null }
}

/**
 * 走完整条兑换链并验活。
 */
export async function exchangeForCodingPlanKey(
  accessToken: string,
  region: GlmRegion,
  options: GlmExchangeOptions = {},
): Promise<GlmCodingPlanKey> {
  const env = options.env ?? process.env
  const configured = keyName(env)
  // GLM_KEY_NAME 是默认值（可被 DSH_GLM_KEY_NAME 覆盖）；这里兜一次底。
  const effectiveName = configured.trim() === '' ? GLM_KEY_NAME : configured

  const biz = await resolveBizAuthorization(accessToken, region, options)
  const authorization = biz.authorization
  const scope = await resolveCustomerScope(region, authorization, options)
  const key = await findOrCreateApiKey(region, authorization, scope, { ...options, name: effectiveName })
  const secret = await copyApiKeySecret(region, authorization, { ...scope, apiKeyId: key.apiKeyId }, options)
  const codingPlanKey = key.apiKeyId + '.' + secret
  const probe = await verifyCodingPlanKey(region, codingPlanKey, options)

  return {
    region,
    codingPlanKey,
    apiKeyId: key.apiKeyId,
    secretKey: secret,
    keyName: effectiveName,
    keyCreated: key.created,
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    accountName: scope.organizationName,
    bizToken: biz.bizToken,
    bizTokenExpiresAt: biz.bizTokenExpiresAt,
    planLevel: probe.planLevel,
    allowance: probe.allowance,
  }
}
