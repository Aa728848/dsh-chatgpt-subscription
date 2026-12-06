
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { t } from '../../common/i18n/index.ts'
import type { GlmLoginFlowStatus, GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import {
  CLI_INIT_RESPONSE_FIELDS,
  CLI_PROVIDER_BY_REGION,
  CLI_READY_FIELDS,
  CLI_READY_STATUS,
  DEFAULT_REGION,
  OAUTH_FLOW_TIMEOUT_MS,
  OAUTH_REQUEST_TIMEOUT_MS,
  POLL_MIN_INTERVAL_MS,
  POLL_TOKEN_ENTROPY_BYTES,
  USER_AGENT,
  cliInitUrl,
  cliPollUrl,
} from './types.ts'

/**
 * 致命的登录失败：重试同一个流程不会改变结果。
 */
export class GlmLoginFatalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GlmLoginFatalError'
  }
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 剥掉业务信封，取真正承载字段的那一层。
 */
function unwrapBody(
  payload: Record<string, unknown>,
  expectedKeys: readonly string[],
): Record<string, unknown> | undefined {
  if (expectedKeys.some((key) => key in payload)) return payload
  const data = asRecord(payload['data'])
  return data !== undefined && expectedKeys.some((key) => key in data) ? data : undefined
}

/**
 * 读出信封里的业务码。
 */
function readEnvelopeCode(payload: Record<string, unknown>): number | string | undefined {
  const code = payload['code']
  if (typeof code === 'number' && Number.isFinite(code)) return code
  if (typeof code === 'string' && code.trim() !== '') return code.trim()
  return undefined
}

export interface GlmCliInit {
  flowId: string
  authorizeUrl: string
  expiresAt: number
  pollIntervalSec: number
  pollToken: string
}

export interface GlmRequestOptions {
  /** 注入的 fetch；测试全部走它，所以本文件离网。 */
  fetchFn?: typeof fetch
  signal?: AbortSignal
  /** 环境覆盖（`DSH_GLM_*`），读取时机与 types.ts 的覆盖表一致：调用时读。 */
  env?: NodeJS.ProcessEnv
}

function cliHeaders(pollToken: string): Record<string, string> {
  return {
    authorization: 'Bearer ' + pollToken,
    accept: 'application/json',
    'user-agent': USER_AGENT,
  }
}

/**
 * 开一次流：`POST {ZCODE_API_BASE}/oauth/cli/init`。
 *
 * 请求体只有 `{"provider": "zai" | "bigmodel"}`——区域到上游 provider 名的翻译只在这一处
 * （`CLI_PROVIDER_BY_REGION`），翻译错会让开流成功但授权落到另一个部署的账号上。
 */
export async function requestCliInit(
  region: GlmRegion,
  options: GlmRequestOptions = {},
): Promise<GlmCliInit> {
  const fetchFn = options.fetchFn ?? fetch
  const env = options.env ?? process.env
  const pollToken = randomBytes(POLL_TOKEN_ENTROPY_BYTES).toString('hex')
  const url = cliInitUrl(env)

  const response = await fetchFn(url, {
    method: 'POST',
    headers: { ...cliHeaders(pollToken), 'content-type': 'application/json' },
    body: JSON.stringify({ provider: CLI_PROVIDER_BY_REGION[region] }),
    signal: withTimeout(options.signal, OAUTH_REQUEST_TIMEOUT_MS),
  })

  const payload: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const record = asRecord(payload)
    const message = asString(record?.msg) ?? asString(record?.message) ?? ''
    throw new GlmLoginFatalError(
      'ZCode 开流失败（HTTP ' + response.status + '）'
      + (message === '' ? '' : '：' + message)
      + '（' + url + '）',
    )
  }

  const root = asRecord(payload)
  const body = root === undefined ? undefined : unwrapBody(root, Object.values(CLI_INIT_RESPONSE_FIELDS))
  if (body === undefined) {
    throw new GlmLoginFatalError('ZCode 开流响应不是对象，缺少 ' + Object.values(CLI_INIT_RESPONSE_FIELDS).join(' / '))
  }

  const flowId = asString(body[CLI_INIT_RESPONSE_FIELDS.flowId])
  const authorizeUrl = asString(body[CLI_INIT_RESPONSE_FIELDS.authorizeUrl])
  const expiresAtSec = asNumber(body[CLI_INIT_RESPONSE_FIELDS.expiresAt])
  const pollIntervalSec = asNumber(body[CLI_INIT_RESPONSE_FIELDS.pollIntervalSec])
  const missing: string[] = []
  if (flowId === undefined) missing.push(CLI_INIT_RESPONSE_FIELDS.flowId)
  if (authorizeUrl === undefined) missing.push(CLI_INIT_RESPONSE_FIELDS.authorizeUrl)
  if (expiresAtSec === undefined || expiresAtSec <= 0) missing.push(CLI_INIT_RESPONSE_FIELDS.expiresAt)
  if (pollIntervalSec === undefined) missing.push(CLI_INIT_RESPONSE_FIELDS.pollIntervalSec)
  if (missing.length > 0) {
    throw new GlmLoginFatalError('ZCode 开流响应缺少字段：' + missing.join(' / '))
  }

  return {
    flowId: flowId!,
    authorizeUrl: authorizeUrl!,
    expiresAt: expiresAtSec! * 1000,
    pollIntervalSec: pollIntervalSec!,
    pollToken,
  }
}

const CLI_USER_FIELDS = {
  userId: 'user_id',
  email: 'email',
  name: 'name',
  avatar: 'avatar',
} as const

/**
 * 上游的「还没好」状态字面量。
 */
const CLI_PENDING_STATUS = 'pending'

/** 一次登录成功后的凭据。host 侧专用，**不进任何共享契约**。 */
export interface GlmCliCredentials {
  region: GlmRegion
  accessToken: string
  /**
   * 上游同包下发的 refresh_token。
   */
  refreshToken: string | null
  /**
   * 就绪载荷里的 `token`（ZCode 平台自己的 JWT）。
   */
  zcodeToken: string | null
  userId: string | null
  email: string | null
  displayName: string | null
  hasAvatar: boolean
  authenticatedAt: number
}

/** 一次轮询的结论。致命不是一个结论，是一个异常（{@link GlmLoginFatalError}）。 */
export type GlmPollOutcome =
  | { kind: 'pending'; progress: string }
  | { kind: 'ready'; credentials: GlmCliCredentials }

/**
 * 解析就绪载荷。
 */
function parseReadyCredentials(
  payload: Record<string, unknown>,
  region: GlmRegion,
  now: number,
): GlmCliCredentials | null {
  const providerKey = CLI_PROVIDER_BY_REGION[region]
  const body = unwrapBody(payload, [CLI_READY_FIELDS.status, providerKey])
  if (body === undefined) return null
  const provider = asRecord(body[CLI_READY_FIELDS[providerKey]])
  if (provider === undefined) return null
  const accessToken = asString(provider[CLI_READY_FIELDS.accessToken])
  if (accessToken === undefined) return null
  const user = asRecord(body[CLI_READY_FIELDS.user]) ?? {}
  const avatar = asString(user[CLI_USER_FIELDS.avatar])
  return {
    region,
    accessToken,
    refreshToken: asString(provider[CLI_READY_FIELDS.refreshToken]) ?? null,
    zcodeToken: asString(body[CLI_READY_FIELDS.token]) ?? null,
    userId: asString(user[CLI_USER_FIELDS.userId]) ?? null,
    email: asString(user[CLI_USER_FIELDS.email]) ?? null,
    displayName: asString(user[CLI_USER_FIELDS.name]) ?? null,
    hasAvatar: avatar !== undefined,
    authenticatedAt: now,
  }
}

/**
 * 轮询一次：`GET {ZCODE_API_BASE}/oauth/cli/poll/{flow_id}`。
 */
export async function pollCliFlow(
  flow: { flowId: string; pollToken: string; region: GlmRegion },
  options: GlmRequestOptions = {},
): Promise<GlmPollOutcome> {
  const fetchFn = options.fetchFn ?? fetch
  const env = options.env ?? process.env
  const url = cliPollUrl(flow.flowId, env)

  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers: cliHeaders(flow.pollToken),
      signal: withTimeout(options.signal, OAUTH_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    // 调用方主动取消时原样抛出：那不是「上游没结论」，不要把取消吞成 pending。
    if (options.signal?.aborted === true) throw error
    return { kind: 'pending', progress: t('glm.connectingUpstream') }
  }

  const payload: unknown = await response.json().catch(() => undefined)

  if (response.status >= 500) {
    return { kind: 'pending', progress: t('glm.upstreamUnavailable', { status: response.status }) }
  }
  if (!response.ok) {
    // 408/429 是「再等等」的信号（上游自己在限流或处理超时），其余 4xx 一律致命。
    if (response.status === 408 || response.status === 429) {
      return { kind: 'pending', progress: t('glm.upstreamRetryLater', { status: response.status }) }
    }
    throw new GlmLoginFatalError(t('glm.pollRejected', { status: response.status, url }))
  }

  const root = asRecord(payload)
  if (root === undefined) {
    return { kind: 'pending', progress: t('glm.unparsableRetry') }
  }

  const code = readEnvelopeCode(root)
  if (code !== undefined && code !== 0 && code !== '0') {
    const message = asString(root.msg) ?? asString(root.message)
    throw new GlmLoginFatalError(
      t('glm.pollBusinessCode', { code: String(code), detail: message === undefined ? '' : '：' + message }),
    )
  }

  const body = unwrapBody(root, [CLI_READY_FIELDS.status, CLI_READY_FIELDS.user])
  const status = body === undefined ? undefined : asString(body[CLI_READY_FIELDS.status])

  if (status === CLI_PENDING_STATUS) {
    return { kind: 'pending', progress: t('glm.waitingBrowser') }
  }
  if (status === CLI_READY_STATUS) {
    const credentials = parseReadyCredentials(root, flow.region, Date.now())
    if (credentials === null) {
      return { kind: 'pending', progress: t('glm.readyNoToken') }
    }
    return { kind: 'ready', credentials }
  }

  throw new GlmLoginFatalError(
    'ZCode 登录轮询返回未知的 status：' + (status === undefined ? '(缺失)' : status),
  )
}

/**
 * 取小者的理由写在 `OAUTH_FLOW_TIMEOUT_MS` 的注释里：`expires_at` 才是上游真正的失效时刻，
 * 本地 5 分钟只是兜底。
 */
export function flowDeadlineMs(now: number, expiresAt: number): number {
  return Math.min(now + OAUTH_FLOW_TIMEOUT_MS, expiresAt)
}

export function pollIntervalMs(pollIntervalSec: number): number {
  return Math.max(POLL_MIN_INTERVAL_MS, pollIntervalSec * 1000)
}

export interface GlmWebLogin extends GlmLoginFlowStatus {
  /**
   * 本次流程的会话 id。卡片轮询与取消都用它；
   * `GlmLoginFlowStatus` 里没有这个字段，因为「会话 id」是 host 的实现细节，
   * 不该出现在共享契约里。
   */
  loginId: string
  credentials: GlmCliCredentials | null
}

interface LoginSession {
  loginId: string
  region: GlmRegion
  flow: { flowId: string; pollToken: string; region: GlmRegion }
  init: GlmCliInit
  startedAt: number
  deadline: number
  intervalMs: number
  /** 下一次轮询允许的最早时刻，防止卡片把上游打成限流。 */
  nextPollAt: number
  status: GlmLoginFlowStatus
  manualCode: string | null
}

const loginSessions = new Map<string, LoginSession>()

let latestLoginId: string | null = null

/** 丢掉已经越过截止时刻的会话，避免卡片重开后读到一条死流程。 */
function pruneLoginSessions(now: number = Date.now()): void {
  for (const [loginId, session] of loginSessions) {
    if (session.deadline <= now) loginSessions.delete(loginId)
  }
  if (latestLoginId !== null && !loginSessions.has(latestLoginId)) latestLoginId = null
}

export interface BeginWebLoginOptions extends GlmRequestOptions {
  region?: GlmRegion
  openBrowser?: (url: string) => void
}

function snapshot(session: LoginSession, credentials: GlmCliCredentials | null = null): GlmWebLogin {
  return { ...session.status, loginId: session.loginId, credentials }
}

/**
 * 开一次浏览器登录：开流 → 尽力打开授权页 → 落一条 pending 状态。
 *
 * 这里**不开轮询循环**：卡片通过 `/login/poll` 显式驱动，host 自己在后台轮询的话，
 * 用户关掉设置页之后还会继续打上游。
 */
export async function beginWebLogin(options: BeginWebLoginOptions = {}): Promise<GlmWebLogin> {
  const region = options.region ?? DEFAULT_REGION
  const now = Date.now()
  try {
    const init = await requestCliInit(region, options)
    pruneLoginSessions(now)
    const loginId = randomUUID()
    const session: LoginSession = {
      loginId,
      region,
      flow: { flowId: init.flowId, pollToken: init.pollToken, region },
      init,
      startedAt: now,
      deadline: flowDeadlineMs(now, init.expiresAt),
      intervalMs: pollIntervalMs(init.pollIntervalSec),
      nextPollAt: 0,
      manualCode: null,
      status: {
        status: 'pending',
        region,
        authorizeUrl: init.authorizeUrl,
        startedAt: now,
        expiresAt: init.expiresAt,
        pollIntervalSec: init.pollIntervalSec,
        progress: t('glm.waitingBrowser'),
      },
    }
    loginSessions.set(loginId, session)
    latestLoginId = loginId

    // 授权页打不开不是致命错误：卡片始终渲染 authorizeUrl，用户可以自己复制打开。
    const open = options.openBrowser ?? openBrowser
    try {
      open(init.authorizeUrl)
    } catch {
    }
    return snapshot(session)
  } catch (error) {
    // 开流失败没有会话可更新（会话是开流成功之后才有的），所以这里只有一件事可做：
    // 然后把原因原样抛给路由层——卡片是从那次 HTTP 失败里读原因的，不是从状态里。
    latestLoginId = null
    throw error
  }
}

export function getWebLoginStatus(loginId?: string): GlmWebLogin | null {
  const id = loginId ?? latestLoginId
  if (id === null || id === undefined) return null
  const session = loginSessions.get(id)
  if (session === undefined) return null
  return snapshot(session)
}

/** 取消一次登录，让后续轮询无从恢复。 */
export function cancelWebLogin(loginId?: string): boolean {
  const id = loginId ?? latestLoginId
  if (id === null || id === undefined) return false
  const cancelled = loginSessions.delete(id)
  if (latestLoginId === id) latestLoginId = null
  return cancelled
}

/** 测试缝：忘掉所有会话与最近一次流程。 */
export function resetWebLogins(): void {
  loginSessions.clear()
  latestLoginId = null
}

export interface PollWebLoginOptions extends GlmRequestOptions {
  /**
   * 本模块**不持有凭据存储**，所以持久化失败不吞：吞掉的话卡片会显示
   * 「登录成功」而凭据根本没落盘。
   */
  onAuthenticated?: (credentials: GlmCliCredentials) => Promise<void> | void
}

/**
 * 轮询一次，把状态机往前推一格。
 *
 * 三种停下来的方式都返回状态而不抛：卡片轮询的语义是「读状态」，
 * 让它去 catch 异常只会把「上游说了不行」显示成 500。
 */
export async function pollWebLogin(
  loginId: string,
  options: PollWebLoginOptions = {},
): Promise<GlmWebLogin> {
  const now = Date.now()
  const session = loginSessions.get(loginId)
  if (session === undefined) {
    return {
      loginId,
      credentials: null,
      status: 'error',
      error: t('glm.sessionCancelled'),
      retryable: false,
    }
  }

  // 超时检查排在清扫之前：清扫会顺手删掉过期会话，而「超时」与「被取消」
  if (now >= session.deadline) {
    loginSessions.delete(loginId)
    if (latestLoginId === loginId) latestLoginId = null
    session.status = {
      ...session.status,
      status: 'error',
      progress: undefined,
      error: t('glm.loginTimeout', { at: new Date(session.deadline).toISOString() }),
      retryable: false,
    }
    return snapshot(session)
  }
  pruneLoginSessions(now)

  // 卡片轮询得比间隔还快时，这里回答 pending，而不是替上游把限流打出来。
  if (session.manualCode === null && now < session.nextPollAt) return snapshot(session)
  session.manualCode = null

  try {
    const outcome = await pollCliFlow(session.flow, options)
    if (outcome.kind === 'pending') {
      session.nextPollAt = Date.now() + session.intervalMs
      session.status = { ...session.status, status: 'pending', progress: outcome.progress }
      return snapshot(session)
    }

    loginSessions.delete(loginId)
    if (latestLoginId === loginId) latestLoginId = null
    session.status = {
      ...session.status,
      status: 'complete',
      completedAt: outcome.credentials.authenticatedAt,
      progress: undefined,
      ...(outcome.credentials.email === null ? {} : { email: outcome.credentials.email }),
      error: undefined,
      retryable: undefined,
    }
    if (options.onAuthenticated !== undefined) await options.onAuthenticated(outcome.credentials)
    return snapshot(session, outcome.credentials)
  } catch (error) {
    loginSessions.delete(loginId)
    if (latestLoginId === loginId) latestLoginId = null
    const fatal = error instanceof GlmLoginFatalError
    session.status = {
      ...session.status,
      status: 'error',
      progress: undefined,
      error: error instanceof Error ? error.message : String(error),
      retryable: !fatal,
    }
    return snapshot(session)
  }
}

/**
 * 从用户粘回来的东西里取出授权码。
 *
 * 两种输入都是自然的（照 9ad8a53 那份 `extractAuthorizationCode` 的思路）：
 * 地址栏里回不来的那串裸 code，以及整条回调 URL。
 */
export function extractAuthorizationCode(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      const fromQuery = url.searchParams.get('code')
      if (fromQuery !== null && fromQuery.trim() !== '') return fromQuery.trim()
      const hash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash
      if (hash !== '') {
        const fromHash = new URLSearchParams(hash).get('code')
        if (fromHash !== null && fromHash.trim() !== '') return fromHash.trim()
      }
      return ''
    } catch {
      return ''
    }
  }
  if (trimmed.includes('=')) {
    const fromQuery = new URLSearchParams(trimmed).get('code')
    return fromQuery === null ? '' : fromQuery.trim()
  }
  return trimmed
}

/**
 * 从回调里取 `error` / `error_description`。
 *
 * 用户在授权页点「拒绝」时，上游会把错误塞进回调而不是给我们一个 code。
 * 那是用户的明确决定，不该被当成「还在等」，所以单独读出来判致命。
 */
export function extractAuthorizationError(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const params = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? (() => {
        try {
          const url = new URL(trimmed)
          const hash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash
          return new URLSearchParams(url.search + (hash === '' ? '' : '&' + hash))
        } catch {
          return new URLSearchParams()
        }
      })()
    : new URLSearchParams(trimmed.includes('=') ? trimmed : '')
  const description = params.get('error_description') ?? params.get('error')
  return description === null ? '' : description.trim()
}

/**
 * 用户把 code（或整条回调 URL）粘回来时调用。
 *
 * 存在的理由：防火墙或远程会话下浏览器可能走不到中转页，这时卡片会一直 pending 到超时，
 * 而用户手上明明已经有一个 code。
 */
export function submitLoginCode(raw: string, options: { loginId?: string } = {}): GlmWebLogin {
  const id = options.loginId ?? latestLoginId
  const session = id === null || id === undefined ? undefined : loginSessions.get(id)
  if (session === undefined || session.status.status !== 'pending') {
    throw new Error(t('glm.noSession'))
  }

  const denial = extractAuthorizationError(raw)
  if (denial !== '') {
    loginSessions.delete(session.loginId)
    if (latestLoginId === session.loginId) latestLoginId = null
    session.status = {
      ...session.status,
      status: 'error',
      progress: undefined,
      error: t('glm.authorizationDenied', { denial }),
      retryable: false,
    }
    return snapshot(session)
  }

  const code = extractAuthorizationCode(raw)
  if (code === '') {
    throw new Error(t('glm.notAuthorizationCode'))
  }
  session.manualCode = code
  session.nextPollAt = 0
  session.status = { ...session.status, progress: t('glm.callbackReceived') }
  return snapshot(session)
}

/**
 * 用平台默认浏览器打开一个 URL。
 *
 * 与其余各线路同一份形状（kimi-code / claude / command-code 都有一份）。
 * 全部按尽力而为处理：调用方永远会展示同一个 URL，所以启动失败是可恢复的。
 */
export function openBrowser(url: string): void {
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref()
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '""', '"' + url + '"'], {
        stdio: 'ignore',
        detached: true,
        windowsVerbatimArguments: true,
      }).on('error', () => undefined).unref()
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref()
    }
  } catch {
  }
}
