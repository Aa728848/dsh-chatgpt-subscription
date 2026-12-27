import { createHash } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import { isLoopbackAuthority } from '../../common/same-origin.ts'
import {
  QODER_MAX_OUTPUT_TOKENS_CEILING,
  type QoderOutputTokensSource,
  type QoderRegion,
} from '../../../shared/qoder-contracts.ts'
import {
  DISCOVERY_TIMEOUT_MS,
  QODER_DEFAULT_MAX_OUTPUT_TOKENS,
  openapiBaseForRegion,
} from './types.ts'

export { QODER_MAX_OUTPUT_TOKENS_CEILING, type QoderOutputTokensSource }

export const QODER_OUTPUT_BUDGET_NAMESPACE = 'qodercli-feature-gates'
export const QODER_OUTPUT_BUDGET_KEY = 'model_max_output_tokens'
export const QODER_OUTPUT_BUDGET_PATH = '/api/v1/qcs/config/resolve'
export const QODER_OUTPUT_BUDGET_BASE_URL_ENV = 'QODER_CONFIG_SERVICE_URL'
export const QODER_MAX_OUTPUT_TOKENS_ENV = 'QODER_MAX_OUTPUT_TOKENS'

/** 官方客户端每 10 分钟轮询一次；本线路沿用同一刷新节奏。 */
export const QODER_OUTPUT_BUDGET_TTL_MS = 10 * 60 * 1000
/** 配置服务失败后的短时负缓存：避免同一账号每个回合都再等一次完整超时。 */
export const QODER_OUTPUT_BUDGET_FAILURE_TTL_MS = 5 * 60 * 1000

export interface QoderOutputBudget {
  defaultTokens: number
  /** `defaultTokens` 是否来自 QCS 显式下发，用于区分 `'qcs'` 与 32,000 兜底 `'default'`。 */
  readonly defaultFromQcs?: boolean
  /** 上游模型 key → 单次请求的 `max_tokens` 上限。 */
  models: ReadonlyMap<string, number>
}

export interface QoderOutputBudgetDetail {
  tokens: number
  baseTokens: number
  source: QoderOutputTokensSource
}

export interface QoderOutputBudgetResolveInput {
  modelKey: string
  catalogMaxTokens?: number
  /** Bundled model-card fallback for models the host catalog does not size explicitly. */
  modelDefaultTokens?: number
  budget?: QoderOutputBudget
  maxTokensOverride?: number
  env?: NodeJS.ProcessEnv
}

export interface QoderOutputBudgetCredential {
  readonly accessToken: string
  readonly region: QoderRegion
  readonly uid: string | null
  readonly organizationId?: string | null
}

export interface QoderOutputBudgetOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  now?: () => number
}

const DEFAULT_BUDGET: QoderOutputBudget = {
  defaultTokens: QODER_DEFAULT_MAX_OUTPUT_TOKENS,
  defaultFromQcs: false,
  models: new Map(),
}

function positiveToken(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** 校验用户覆盖或解析后的环境变量输出上限：必须为 1..QODER_MAX_OUTPUT_TOKENS_CEILING 的安全整数。 */
export function isValidQoderMaxOutputTokens(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= QODER_MAX_OUTPUT_TOKENS_CEILING
}

function parseMaxOutputTokensEnv(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '' || !/^\d+$/u.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return isValidQoderMaxOutputTokens(parsed) ? parsed : undefined
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  let source = value
  if (typeof source === 'string') {
    const trimmed = source.trim()
    if (trimmed === '') return undefined
    try {
      source = JSON.parse(trimmed) as unknown
    } catch {
      return undefined
    }
  }
  return isRecord(source) ? source : undefined
}

/**
 * 解析 QCS 的 `model_max_output_tokens` 值。
 *
 * 与官方客户端同一口径：值可以是对象或 JSON 字符串；非法数字逐项忽略，
 * 缺失或整体不可识别时回到默认 32000，绝不把 0、负数或小数当成预算。
 */
export function parseQoderOutputBudget(value: unknown): QoderOutputBudget {
  const source = recordOf(value)
  if (source === undefined) return DEFAULT_BUDGET

  const explicitDefault = positiveToken(source.default)
  const defaultTokens = explicitDefault ?? QODER_DEFAULT_MAX_OUTPUT_TOKENS
  const models = new Map<string, number>()
  const rawModels = recordOf(source.models)
  if (rawModels !== undefined) {
    for (const [modelKey, rawLimit] of Object.entries(rawModels)) {
      const limit = positiveToken(rawLimit)
      if (modelKey.trim() !== '' && limit !== undefined) models.set(modelKey, limit)
    }
  }
  return { defaultTokens, defaultFromQcs: explicitDefault !== undefined, models }
}

/** 从 QCS resolve 应答里取出目标特性值；配置项既可能是裸值，也可能包在 `value` 里。 */
export function readQoderOutputBudgetValue(payload: unknown): unknown {
  if (!isRecord(payload) || !isRecord(payload.configs)) return undefined
  const namespace = payload.configs[QODER_OUTPUT_BUDGET_NAMESPACE]
  if (!isRecord(namespace)) return undefined
  const entry = namespace[QODER_OUTPUT_BUDGET_KEY]
  return isRecord(entry) && Object.hasOwn(entry, 'value') ? entry.value : entry
}

/**
 * 解析单次输出上限及其来源（单一事实源）。
 *
 * 优先级：用户逐模型覆盖 → 环境变量 → 目录/随包模型声明 → QCS 模型覆盖 → 模型级兜底 → QCS 通用默认 → 32,000。
 */
export function resolveQoderOutputBudgetDetail(input: QoderOutputBudgetResolveInput): QoderOutputBudgetDetail {
  const budget = input.budget ?? DEFAULT_BUDGET
  const envTokens = parseMaxOutputTokensEnv((input.env ?? process.env)[QODER_MAX_OUTPUT_TOKENS_ENV])
  const catalogTokens = positiveToken(input.catalogMaxTokens)
  const qcsModelTokens = positiveToken(budget.models.get(input.modelKey))
  const modelDefaultTokens = positiveToken(input.modelDefaultTokens)
  const qcsDefaultTokens = positiveToken(budget.defaultTokens) ?? QODER_DEFAULT_MAX_OUTPUT_TOKENS
  const hasQcsDefault = budget.defaultFromQcs === true || qcsDefaultTokens !== QODER_DEFAULT_MAX_OUTPUT_TOKENS

  let baseTokens: number
  let baseSource: Exclude<QoderOutputTokensSource, 'override'>
  if (envTokens !== undefined) {
    baseTokens = envTokens
    baseSource = 'env'
  } else if (catalogTokens !== undefined) {
    baseTokens = catalogTokens
    baseSource = 'catalog'
  } else if (qcsModelTokens !== undefined) {
    baseTokens = qcsModelTokens
    baseSource = 'qcs'
  } else if (modelDefaultTokens !== undefined) {
    baseTokens = modelDefaultTokens
    baseSource = 'default'
  } else if (hasQcsDefault) {
    baseTokens = qcsDefaultTokens
    baseSource = 'qcs'
  } else {
    baseTokens = qcsDefaultTokens
    baseSource = 'default'
  }

  const overrideTokens = isValidQoderMaxOutputTokens(input.maxTokensOverride)
    ? input.maxTokensOverride
    : undefined
  if (overrideTokens !== undefined) {
    return { tokens: overrideTokens, baseTokens, source: 'override' }
  }
  return { tokens: baseTokens, baseTokens, source: baseSource }
}

/** 保留旧签名的兼容封装；需要来源或基线回显时使用 {@link resolveQoderOutputBudgetDetail}。 */
export function resolveQoderOutputTokens(
  modelKey: string,
  catalogMaxTokens: number | undefined,
  budget: QoderOutputBudget = DEFAULT_BUDGET,
  options: { maxTokensOverride?: number; modelDefaultTokens?: number; env?: NodeJS.ProcessEnv } = {},
): number {
  return resolveQoderOutputBudgetDetail({
    modelKey,
    catalogMaxTokens,
    modelDefaultTokens: options.modelDefaultTokens,
    budget,
    maxTokensOverride: options.maxTokensOverride,
    env: options.env,
  }).tokens
}

interface CachedBudget {
  budget: QoderOutputBudget
  expiresAt: number
}

const budgetCache = new Map<string, CachedBudget>()
const budgetInFlight = new Map<string, Promise<QoderOutputBudget>>()

function cacheKey(credentials: QoderOutputBudgetCredential): string {
  const tokenScope = createHash('sha256').update(credentials.accessToken).digest('hex').slice(0, 16)
  return JSON.stringify([
    credentials.region,
    credentials.uid,
    credentials.organizationId ?? null,
    tokenScope,
  ])
}

function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
}

/**
 * 配置服务地址可单独覆盖；携带 Bearer 令牌时远程地址只允许 HTTPS，HTTP 仅限显式回环。
 * 缺协议时回环按 HTTP、其余按 HTTPS；无效或不安全的值回官方区域地址。
 */
function outputBudgetBaseUrl(region: QoderRegion, env: NodeJS.ProcessEnv): string {
  const fallback = openapiBaseForRegion(region, env)
  const override = (env[QODER_OUTPUT_BUDGET_BASE_URL_ENV] ?? '').trim()
  if (override === '') return fallback
  try {
    const explicitScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(override)
    const parsed = explicitScheme
      ? new URL(override)
      : new URL((isLoopbackAuthority(new URL('http://' + override).host) ? 'http' : 'https') + '://' + override)
    const safeTransport = parsed.protocol === 'https:'
      || (parsed.protocol === 'http:' && isLoopbackAuthority(parsed.host))
    if (!safeTransport || parsed.username !== '' || parsed.password !== '') return fallback
    return parsed.toString().replace(/\/+$/u, '')
  } catch {
    return fallback
  }
}

async function requestQoderOutputBudget(
  credentials: QoderOutputBudgetCredential,
  options: QoderOutputBudgetOptions,
): Promise<QoderOutputBudget> {
  const fetchFn = options.fetchFn ?? fetch
  const url = outputBudgetBaseUrl(credentials.region, options.env ?? process.env) + QODER_OUTPUT_BUDGET_PATH
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + credentials.accessToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ namespaces: [QODER_OUTPUT_BUDGET_NAMESPACE], keys: [] }),
    signal: timeoutSignal(),
  })
  if (!response.ok) throw new Error('Qoder output budget request failed with HTTP ' + response.status)
  const payload = (await response.json().catch(() => undefined)) as unknown
  return parseQoderOutputBudget(readQoderOutputBudgetValue(payload))
}

/** 调用方取消只让本次调用回默认预算，不能取消其它调用方共用的在飞探测。 */
function budgetForCaller(
  request: Promise<QoderOutputBudget>,
  signal: AbortSignal | undefined,
): Promise<QoderOutputBudget> {
  if (signal === undefined) return request
  if (signal.aborted) return Promise.resolve(DEFAULT_BUDGET)
  return new Promise((resolve) => {
    const onAbort = (): void => resolve(DEFAULT_BUDGET)
    signal.addEventListener('abort', onAbort, { once: true })
    void request.then((budget) => {
      signal.removeEventListener('abort', onAbort)
      resolve(budget)
    })
  })
}

/**
 * 读取当前账号的逐模型输出预算。
 *
 * 配置服务不可用、鉴权失败或载荷改版时静默回到默认预算：输出预算不能阻断对话。
 * 成功结果按账号缓存 10 分钟，失败回默认预算后负缓存 5 分钟；并发请求共用同一次在飞请求。
 */
export async function loadQoderOutputBudget(
  credentials: QoderOutputBudgetCredential,
  options: QoderOutputBudgetOptions = {},
): Promise<QoderOutputBudget> {
  if (credentials.accessToken.trim() === '') return DEFAULT_BUDGET
  const now = options.now ?? Date.now
  const currentTime = now()
  for (const [cachedKey, cached] of budgetCache) {
    if (currentTime >= cached.expiresAt) budgetCache.delete(cachedKey)
  }
  const key = cacheKey(credentials)
  const cached = budgetCache.get(key)
  if (cached !== undefined) return cached.budget

  const inFlight = budgetInFlight.get(key)
  if (inFlight !== undefined) return budgetForCaller(inFlight, options.signal)
  // 共享探测只受自身超时约束；调用方 signal 在 budgetForCaller 里单独结算。
  const { signal, ...sharedOptions } = options
  const request = requestQoderOutputBudget(credentials, sharedOptions)
    .then((budget) => {
      budgetCache.set(key, { budget, expiresAt: now() + QODER_OUTPUT_BUDGET_TTL_MS })
      return budget
    })
    .catch(() => {
      budgetCache.set(key, { budget: DEFAULT_BUDGET, expiresAt: now() + QODER_OUTPUT_BUDGET_FAILURE_TTL_MS })
      return DEFAULT_BUDGET
    })
    .finally(() => {
      if (budgetInFlight.get(key) === request) budgetInFlight.delete(key)
    })
  budgetInFlight.set(key, request)
  return budgetForCaller(request, signal)
}

/** 测试用：清空逐账号输出预算缓存。 */
export function clearQoderOutputBudgetCache(): void {
  budgetCache.clear()
  budgetInFlight.clear()
}
