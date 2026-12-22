
import { isRecord } from '../../common/json-utils.ts'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { t } from '../../common/i18n/index.ts'
import type { QoderLoginFlowStatus, QoderRegion } from '../../../shared/qoder-contracts.ts'
import {
  DEVICE_POLL_INTERVAL_MS,
  DEVICE_TOKEN_POLL_PATH,
  DEVICE_VERIFIER_BYTES,
  LOGIN_REQUEST_TIMEOUT_MS,
  PROVIDER_NAME,
  QODER_DEVICE_CLIENT_ID,
  REGION_HOSTS,
  loginTimeoutMs,
  openapiBaseForRegion,
  regionSupportsDeviceLogin,
} from './types.ts'
import {
  QoderPatExchangeError,
  exchangeQoderJobToken,
  fetchQoderUserInfo,
  qoderErrorDetail,
  qoderPatRejectionStatus,
  refreshQoderAccessToken,
  type QoderRequestOptions,
} from './client.ts'
import { resolveQoderMachineId } from './cosy.ts'
import { QODER_REGIONS } from '../../../shared/qoder-contracts.ts'
import { qoderExpiresAtFrom, type QoderCredentials } from './token-store.ts'

/**
 * PKCE 风格参数。
 *
 * - verifier：43..128 字符（A-Z a-z 0-9 -._~）——32 字节 base64url 正好 43 字符。
 * - challenge：base64url_nopad(SHA256(verifier))。
 * - nonce：random UUID。
 */
export function createQoderDeviceParams(env: NodeJS.ProcessEnv = process.env): {
  verifier: string
  challenge: string
  nonce: string
  machineId: string
} {
  const verifier = randomBytes(DEVICE_VERIFIER_BYTES).toString('base64url')
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
    nonce: randomUUID(),
    machineId: resolveQoderMachineId(env),
  }
}

/**
 * 授权页 URL（host 拼，卡片打开）。
 */
export function qoderDeviceAuthorizeUrl(params: { challenge: string; nonce: string; machineId: string }): string {
  const page = REGION_HOSTS.global.deviceAuthorizePage
  if (page === null) throw new Error(t('qo.noBrowserOutsideGlobal', { provider: PROVIDER_NAME }))
  const url = new URL(page)
  url.searchParams.set('challenge', params.challenge)
  url.searchParams.set('challenge_method', 'S256')
  url.searchParams.set('nonce', params.nonce)
  url.searchParams.set('machine_id', params.machineId)
  url.searchParams.set('client_id', QODER_DEVICE_CLIENT_ID)
  return url.toString()
}

export type QoderDevicePoll =
  | { readonly state: 'pending' }
  | { readonly state: 'ready'; readonly token: string; readonly userId: string | null; readonly refreshToken: string | null; readonly expiresAt: number }
  | { readonly state: 'failed'; readonly reason: string }

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * GET {openapi}/api/v1/deviceToken/poll?nonce=…&verifier=…&challenge_method=S256。
 * - 404 / 202 = pending（用户还没在浏览器里确认）。
 */
export async function pollQoderDeviceToken(
  params: { nonce: string; verifier: string },
  options: QoderRequestOptions = {},
): Promise<QoderDevicePoll> {
  const fetchFn = options.fetchFn ?? fetch
  const env = options.env ?? process.env
  const url = new URL(openapiBaseForRegion('global', env) + DEVICE_TOKEN_POLL_PATH)
  url.searchParams.set('nonce', params.nonce)
  url.searchParams.set('verifier', params.verifier)
  url.searchParams.set('challenge_method', 'S256')
  const response = await fetchFn(url.toString(), {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: options.signal ?? AbortSignal.timeout(LOGIN_REQUEST_TIMEOUT_MS),
  })
  if (response.status === 404 || response.status === 202) return { state: 'pending' }
  if (!response.ok) {
    const detail = qoderErrorDetail(await response.text().catch(() => ''), 160)
    return {
      state: 'failed',
      reason: t('qo.devicePollFailed', { provider: PROVIDER_NAME, status: response.status, detail: detail === '' ? '' : '：' + detail }),
    }
  }
  const payload = (await response.json().catch(() => undefined)) as unknown
  if (!isRecord(payload)) return { state: 'failed', reason: t('qo.devicePollNotJson', { provider: PROVIDER_NAME }) }
  const token = asText(payload.token)
  if (token === undefined) return { state: 'failed', reason: t('qo.devicePollNoToken', { provider: PROVIDER_NAME }) }
  return {
    state: 'ready',
    token,
    userId: asText(payload.user_id) ?? null,
    refreshToken: asText(payload.refresh_token) ?? null,
    expiresAt: qoderExpiresAtFrom(payload.expires_at, payload.expires_in),
  }
}

/**
 * 设备流轮询结果 → 落盘凭据。
 */
export async function qoderCredentialsFromDevicePoll(
  ready: { token: string; userId: string | null; refreshToken: string | null; expiresAt: number },
  machineId: string,
  options: QoderRequestOptions = {},
): Promise<QoderCredentials> {
  let email: string | null = null
  let name: string | null = null
  let uid = ready.userId
  try {
    const info = await fetchQoderUserInfo(ready.token, 'global', options)
    uid = uid ?? (info.userID === '' ? null : info.userID)
    email = info.email === '' ? null : info.email
    name = info.name === '' ? null : info.name
  } catch {
    // best-effort：uid 已有轮询给的那一份；邮箱与名字缺了只影响卡片显示。
  }
  return {
    accessToken: ready.token,
    refreshToken: ready.refreshToken,
    expiresAt: ready.expiresAt,
    region: 'global',
    origin: 'device',
    uid,
    email,
    accountName: name,
    personalToken: null,
    organizationId: null,
    organizationTags: [],
    dataPolicyAgreed: false,
    authenticatedAt: Date.now(),
    // machineId 不落盘：它不是凭据的一部分，只是签名材料；读取顺序见 cosy.ts。
    ...(() => { void machineId; return {} })(),
  }
}

/**
 * Clipboard copies of a PAT can carry invisible format controls, line wraps,
 * surrounding quotes or a Bearer prefix. Remove only those transport artifacts;
 * the caller still enforces the exact pt- prefix before any network request.
 */
function normalizeQoderPat(value: string): string {
  let pat = value.replace(/\p{Cf}/gu, '').trim()
  for (;;) {
    const before = pat
    pat = pat.replace(/^["'`<]+|["'`>]+$/gu, '').trim()
    const bearer = /^Bearer(?=\s|["'`<]|$)/iu.exec(pat)
    if (bearer !== null) pat = pat.slice(bearer[0].length).trim()
    if (pat === before) break
  }
  return pat.replace(/\s+/gu, '')
}

/**
 * PAT → 落盘凭据。保存的是清洗后的 PAT，后续刷新也复用它。
 */
export async function qoderCredentialsFromPat(
  personalToken: string,
  region: QoderRegion,
  options: QoderRequestOptions = {},
): Promise<QoderCredentials> {
  const pat = normalizeQoderPat(personalToken)
  if (pat === '') throw new Error(t('qo.patEmpty', { provider: PROVIDER_NAME }))
  if (!pat.startsWith('pt-')) {
    throw new Error(
      PROVIDER_NAME + ' 的 PAT 格式不对：它必须以 `pt-` 开头，且不能带其他认证前缀。'
      + '请从 https://qoder.cn/account/integrations（全球站是 https://qoder.com/account/integrations）重新复制完整令牌。',
    )
  }
  // 首选区域打头，其余区作为「区域猜错」的候选跟在后面；顺序稳定，首个成功者即区域。
  const candidates: readonly QoderRegion[] = [region, ...QODER_REGIONS.filter((other) => other !== region)]
  let resolved: QoderRegion = region
  let exchanged: Awaited<ReturnType<typeof exchangeQoderJobToken>> | null = null
  let rejection: unknown = null
  for (const candidate of candidates) {
    try {
      exchanged = await exchangeQoderJobToken(pat, candidate, options)
      resolved = candidate
      rejection = null
      break
    } catch (error) {
      rejection = error
      // 只有「这把 token 不认」才值得换区再试；其余（限流、5xx、超时）如实上抛。
      if (!(error instanceof QoderPatExchangeError) || !qoderPatRejectionStatus(error.status)) throw error
    }
  }
  if (exchanged === null) {
    // 用户看到 `{"errorCode":"BadRequest","errorMessage":"Bad request"}` 是没法行动的。
    // 抛的仍是 QoderPatExchangeError（不是普通 Error）：号池的 refreshFailureStatus 按类型与
    // status 分类，换成普通 Error 会让一个「该重新登录」的账号被当成瞬时故障一直重试。
    const primary = rejection instanceof Error ? rejection.message : String(rejection)
    const tried = candidates.length > 1
      ? regionLabel(candidates[0]!) + '与' + regionLabel(candidates[1]!) + '两个区域都试过'
      : regionLabel(region) + '区域试过'
    const status = rejection instanceof QoderPatExchangeError ? rejection.status : 400
    throw new QoderPatExchangeError(
      '这把 PAT 被上游拒了（' + tried + '，都会在兑换时被拒）。'
      + '最可能的原因是它已经被撤销或过期——请到 Integrations 页重新生成一个再粘贴。'
      + '技术详情：' + primary,
      status,
      region,
    )
  }
  let uid: string | null = null
  let email: string | null = null
  let name: string | null = null
  let organizationId: string | null = null
  let organizationTags: string[] = []
  let dataPolicyAgreed = false
  try {
    const info = await fetchQoderUserInfo(exchanged.token, resolved, options)
    uid = info.userID === '' ? null : info.userID
    email = info.email === '' ? null : info.email
    name = info.name === '' ? null : info.name
    organizationId = info.organizationId ?? null
    organizationTags = info.organizationTags ?? []
    dataPolicyAgreed = info.dataPolicyAgreed === true
  } catch {
  }
  return {
    accessToken: exchanged.token,
    refreshToken: exchanged.refreshToken,
    expiresAt: exchanged.expiresAt,
    region: resolved,
    origin: 'pat',
    uid,
    email,
    accountName: name,
    personalToken: pat,
    organizationId,
    organizationTags,
    dataPolicyAgreed,
    authenticatedAt: Date.now(),
  }
}

function regionLabel(region: QoderRegion): string {
  return REGION_HOSTS[region].title
}

/**
 * 刷新一份凭据（号池 refresh 钩子的实现）。
 */
export async function refreshQoderCredential(
  credentials: QoderCredentials,
  fetchFn: typeof fetch = fetch,
): Promise<QoderCredentials> {
  if (credentials.origin === 'pat' && credentials.personalToken !== null) {
    const refreshed = await qoderCredentialsFromPat(credentials.personalToken, credentials.region, { fetchFn })
    return {
      ...refreshed,
      authenticatedAt: credentials.authenticatedAt,
      ...(credentials.adopted === true ? { adopted: true as const, source: credentials.source, sourcePath: credentials.sourcePath } : {}),
    }
  }
  if (credentials.refreshToken === null || credentials.refreshToken === '') {
    const error = new Error(t('qo.noRefreshToken', { provider: PROVIDER_NAME })) as Error & { status?: number }
    error.status = 401
    throw error
  }
  const refreshed = await refreshQoderAccessToken(
    { accessToken: credentials.accessToken, refreshToken: credentials.refreshToken },
    credentials.region,
    { fetchFn },
  )
  return {
    ...credentials,
    accessToken: refreshed.token,
    refreshToken: refreshed.refreshToken,
    expiresAt: refreshed.expiresAt,
  }
}

let pendingCredential: QoderCredentials | null = null
let flow: QoderLoginFlowStatus = { status: 'idle' }
let controller: AbortController | null = null

export function getQoderLoginStatus(): QoderLoginFlowStatus {
  return { ...flow }
}

export function resetQoderLogin(): void {
  controller?.abort('login reset')
  controller = null
  flow = { status: 'idle' }
}

/** 看看有没有一份已经拿到、还没被取走的凭据（纯内存读）。 */
export function peekQoderLoginCredential(): QoderCredentials | null {
  return pendingCredential
}

/** 取走那份凭据并清空（同一份凭据只该被落盘一次）。 */
export function takeQoderLoginCredential(): QoderCredentials | null {
  const credential = pendingCredential
  pendingCredential = null
  return credential
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
    const timer = setTimeout(() => { cleanup(); resolve() }, Math.max(0, ms))
    function onAbort(): void {
      clearTimeout(timer)
      cleanup()
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new Error(t('qo.cancelled')))
    }
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface QoderLoginOptions {
  /** 测试缝。默认 fetch。 */
  fetchFn?: typeof fetch
  env?: NodeJS.ProcessEnv
  onSave?: (credential: QoderCredentials) => Promise<unknown>
  timeoutMs?: number
}

/**
 * 开始一次浏览器设备流登录（**仅全球区**；CN 没有设备流，走 PAT 或 adopt）。
 *
 * 流程跑在 host 上（controller + flow），设置卡片只跟随 getQoderLoginStatus——
 * 与其余各线路的登录面同构。轮询节奏 2 秒一次，总超时取本地总时限
 * （服务端对 verifier 的硬截止由 404→failed 的翻转表达）。
 */
export async function beginQoderLogin(
  region: QoderRegion,
  options: QoderLoginOptions = {},
): Promise<QoderLoginFlowStatus> {
  resetQoderLogin()
  pendingCredential = null
  const startedAt = Date.now()
  if (!regionSupportsDeviceLogin(region)) {
    flow = {
      status: 'error',
      region,
      startedAt,
      completedAt: Date.now(),
      error: t('qo.cnNoBrowserLogin', { provider: PROVIDER_NAME, patPage: REGION_HOSTS.cn.patPage }),
      retryable: false,
    }
    return getQoderLoginStatus()
  }
  const active = new AbortController()
  controller = active
  const env = options.env ?? process.env
  const params = createQoderDeviceParams(env)
  const authorizeUrl = qoderDeviceAuthorizeUrl(params)
  const deadline = startedAt + (options.timeoutMs ?? loginTimeoutMs(env))
  flow = {
    status: 'pending',
    region,
    authorizeUrl,
    startedAt,
    expiresAt: deadline,
    pollIntervalSec: DEVICE_POLL_INTERVAL_MS / 1000,
    progress: t('qo.waitingBrowserPoll', { seconds: DEVICE_POLL_INTERVAL_MS / 1000 }),
  }

  void (async () => {
    try {
      for (;;) {
        active.signal.throwIfAborted()
        if (Date.now() >= deadline) {
          throw new Error(t('qo.loginTimeout', { provider: PROVIDER_NAME }))
        }
        const result = await pollQoderDeviceToken(
          { nonce: params.nonce, verifier: params.verifier },
          { ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }), signal: active.signal, env },
        )
        if (result.state === 'ready') {
          const credentials = await qoderCredentialsFromDevicePoll(result, params.machineId, {
            ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
            env,
          })
          pendingCredential = credentials
          if (options.onSave !== undefined) await options.onSave(credentials)
          flow = {
            status: 'complete',
            region,
            authorizeUrl,
            startedAt,
            completedAt: Date.now(),
            expiresAt: deadline,
            pollIntervalSec: DEVICE_POLL_INTERVAL_MS / 1000,
            progress: t('qo.authorized'),
            ...(credentials.uid === null ? {} : { uid: credentials.uid }),
          }
          return
        }
        if (result.state === 'failed') {
          throw new Error(result.reason)
        }
        await sleep(DEVICE_POLL_INTERVAL_MS, active.signal)
      }
    } catch (error) {
      if (active.signal.aborted) return
      flow = {
        status: 'error',
        region,
        authorizeUrl,
        startedAt,
        completedAt: Date.now(),
        expiresAt: deadline,
        pollIntervalSec: DEVICE_POLL_INTERVAL_MS / 1000,
        error: error instanceof Error ? error.message : String(error),
        // transport 类的失败值得重试（再点一次登录）；协议类（形状不对）不值得。
        retryable: !(error instanceof Error && /不是 JSON|没有 token/.test(error.message)),
      }
    } finally {
      if (controller === active) controller = null
    }
  })()

  return getQoderLoginStatus()
}
