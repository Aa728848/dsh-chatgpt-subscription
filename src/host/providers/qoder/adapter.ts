import {
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { t } from '../../common/i18n/index.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  type StreamActivity,
} from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { modelTrialArm } from '../../common/model-trial.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import type { StreamTimingOutcome, StreamTimingRecord } from '../../common/stream-timing.ts'
import {
  DEFAULT_REGIONAL_POOL_COOLDOWN_MS,
  RegionalSubscriptionAdapterBase,
  buildResolvedRegionalModelInfo,
  consumeSseStream,
  createRegionalRetryPolicyConfig,
  rotatePooledAccount,
  toRegionalModelInfo,
  type RotationOutcome,
} from '../_shared/regional-adapter.ts'
import {
  clearCachedQoderModelCatalog,
  getCachedQoderModelCatalog,
  getQoderCosyVersion,
  loadQoderQuota,
  qoderCatalogIsLive,
  qoderChatUrl,
  qoderCosyIdentityOf,
  type QoderUpstreamCredential,
} from './client.ts'
import { isQoderSotaModel, isQoderSotaModelEntry, qoderSotaRemaining } from './sota.ts'
import { buildQoderCosyHeaders, encodeQoderGenerationBody } from './cosy.ts'
import { disableQoderCompression, isQoderCompressionRejection, qoderWireBody } from './request-compression.ts'
import { QoderBusinessLifecycle } from './business-lifecycle.ts'
import {
  bundledQoderCatalog,
  catalogSize,
  convergeQoderEnabledModelIds,
  resolveQoderModel,
  type QoderModelEntry,
} from './model-catalog.ts'
import {
  assertQoderStreamComplete,
  buildQoderChatRequest,
  classifyQoderFailure,
  closeQoderStream,
  createQoderReplayDiagnostics,
  createQoderStreamState,
  type QoderReplayDiagnostics,
  isQoderPaidConfirmFailure,
  isQoderQueueFailure,
  qoderQueueExhaustedError,
  qoderQueueHintOf,
  type QoderQueueHint,
  offloadOldestQoderRequestImages,
  processQoderStreamLine,
  qoderBusinessName,
  type QoderStreamState,
  qoderRequestOptionsFor,
  qoderRequestSetId,
  qoderSessionId,
  resolveRequestImages,
} from './mapper.ts'
import { clearQoderQueuePosition, recordQoderQueuePosition, recordQoderQueueWait } from './queue-state.ts'
import { loadQoderOutputBudget, resolveQoderOutputBudgetDetail, type QoderOutputBudget } from './output-budget.ts'
import { openAiGptContextWindow } from '../../common/openai-gpt-defaults.ts'
import {
  addQoderUsage,
  canContinueQoderOutput,
  createQoderUsageTotals,
  offsetQoderStreamChunk,
  qoderContinuationOptions,
  qoderFinishWithReplay,
  qoderUsageChunk,
} from './continuation.ts'
import { parseQoderQueueComment, QoderQueueLease, type QoderQueueStatus } from './queue-lifecycle.ts'
import {
  QoderCredentialStore,
  QoderModelSettingsStore,
  type QoderCredentials,
  type QoderModelSettings,
  type QoderPreferenceStore,
} from './token-store.ts'
import type { QoderAccountPool } from './account-pool.ts'
import { qoderAffinityHint, rememberQoderAffinity } from './account-affinity.ts'
import { readQoderCacheObservations, recordQoderCacheObservation } from './cache-diagnostics.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import type { QoderCacheStatsDto, QoderRegion } from '../../../shared/qoder-contracts.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { recordCacheWarmupUsage } from '../../runtime/cache-warmup/index.ts'
import { isMinimaxM4OpenModel } from '../../runtime/open-models/profiles.ts'

/** 刻意排除 AUTH、PROVIDER_ERROR 与 ABORTED（不可重试或需重新授权）。 */
export const QODER_RETRY_POLICY_CONFIG: {
  mode: 'normal'
  maxRetries: number
  retryableCodes: string[]
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number }
} = createRegionalRetryPolicyConfig()

const RETRY_POLICY = resolveRetryPolicy(
  QODER_RETRY_POLICY_CONFIG,
  'dsh-chatgpt-subscription.qoder.retry',
)

/** 上游没有给 Retry-After 时，一次 429 按 5 分钟冷却。 */
export const QODER_POOL_COOLDOWN_MS = DEFAULT_REGIONAL_POOL_COOLDOWN_MS

/**
 * 这个部署能调的模型：**进程内缓存优先、随包目录兜底，请求路径上绝不联网**。
 *
 * 实时目录由 \`/catalog/refresh\`、登录/adopt，以及 \`GET /status\` **应答背后**
 * 的那次自动刷新产生（见 routes.ts）；本函数自己一次请求都不发——
 * 让每一次模型解析都去打上游只会把设置页变成一条压测。
 */
export function cachedQoderModelCatalog(region: QoderRegion): readonly QoderModelEntry[] {
  const runtime = getCachedQoderModelCatalog(region)
  return runtime.length > 0 ? runtime : bundledQoderCatalog(region)
}

/** Whether this process may express tool changes in history; an operator can turn it off. */
export function qoderToolUpdateMode(): 'in-history' | undefined {
  const raw = (process.env.DSH_QODER_TOOL_UPDATE ?? '').trim().toLowerCase()
  if (raw !== '' && ['0', 'false', 'no', 'off', 'none'].includes(raw)) return undefined
  return 'in-history'
}

/**
 * 一行的白名单该按哪一套规则收敛；**口径只有这一处**。
 *
 * 适配器的过滤（listModels）与状态面的勾选标记（getQoderStatus）都从这里读，
 * 免得两边各写一份「兜底阶段要不要按白名单筛」而慢慢漂开。
 */
export function convergeQoderSelection(
  stored: readonly string[] | null,
  live: boolean,
  catalog: readonly QoderModelEntry[],
): string[] | null {
  if (live) return convergeQoderEnabledModelIds(stored, catalog.map((entry) => entry.id))
  // 兜底表阶段只有 `[]` 还能表达出确定的意思（全关），其余一律当成「不过滤」：
  // - 非空白名单**不能**拿去筛兜底表，也不能原样交回给调用方去筛——两种写法结果一样，
  //   DSH 把整个 provider 分组过滤掉。所以这里直接返回 null：占位期间全部可用。
  return stored === null || stored.length > 0 ? null : []
}

/**
 * 设置卡片渲染的模型总数（hub 概览用；取两区随包表的较大者）。
 *
 * ⚠ 它**不带区域**，所以只适合当「这条线路大概有几个模型」的量级读数。
 * 需要与勾选收敛对齐时用 {@link cachedQoderModelCatalog}（按区取，分子分母同源）。
 */
export function qoderCatalogSize(): number {
  return catalogSize(getCachedQoderModelCatalog().length > 0
    ? getCachedQoderModelCatalog()
    : bundledQoderCatalog('global'))
}

interface QoderCacheTotals {
  promptTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  requests: number
}

/**
 * 本进程累计的缓存用量。
 *
 * 写成模块级而不是适配器实例级，是因为契约里的 \`QoderStatusDto.cacheStats\` 说的是
 * 「本进程累计」（同 step-code 的同名累计器的理由）。
 */
let cacheTotals: QoderCacheTotals = {
  promptTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  requests: 0,
}

export function rememberQoderCacheUsage(usage: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}): void {
  cacheTotals = {
    promptTokens: cacheTotals.promptTokens + usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    cacheReadTokens: cacheTotals.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: cacheTotals.cacheWriteTokens + usage.cacheWriteTokens,
    requests: cacheTotals.requests + 1,
  }
}

/**
 * 本进程累计的「被跳过的推理回放」。
 *
 * 它不是一个错误计数：跨模型回放本来就不该发生，跳过是正确行为。要能观测是因为
 * 「提升没有把功能改没了」与「判定过严把同模型的思考也拦掉了」在日志里长得一样，
 * 只有这个数字能把两者分开。
 */
let replayTotals: QoderReplayDiagnostics = { skippedForeignReasoning: 0, skippedUnmarkedReasoning: 0, skippedEmptyReasoning: 0 }

export function rememberQoderReplayDiagnostics(diagnostics: QoderReplayDiagnostics): void {
  replayTotals = {
    skippedForeignReasoning: replayTotals.skippedForeignReasoning + diagnostics.skippedForeignReasoning,
    skippedUnmarkedReasoning: replayTotals.skippedUnmarkedReasoning + diagnostics.skippedUnmarkedReasoning,
    skippedEmptyReasoning: replayTotals.skippedEmptyReasoning + diagnostics.skippedEmptyReasoning,
  }
}

/**
 * 卡片要的那份切片；**尚无样本时返回 undefined**。
 *
 * 「还没有样本」与「样本全都没命中」必须能被区分：契约里 \`cacheStats\` 是可选的，
 * 客户端把缺失渲染成占位符、把 0 渲染成真实的 0%，所以这里绝不下发一个全 0 的对象。
 */
export function readQoderCacheStats(): QoderCacheStatsDto | undefined {
  if (cacheTotals.requests === 0) return undefined
  return {
    cacheReadTokens: cacheTotals.cacheReadTokens,
    missedInputTokens: Math.max(0, cacheTotals.promptTokens - cacheTotals.cacheReadTokens - cacheTotals.cacheWriteTokens),
    cacheWriteTokens: cacheTotals.cacheWriteTokens,
    requests: cacheTotals.requests,
    replay: { ...replayTotals },
    recent: readQoderCacheObservations(),
  }
}

export interface QoderPickedCredential {
  accountId: string | null
  credentials: QoderUpstreamCredential
}

/**
 * 单次排队等待的上限。
 *
 * 上游高峰期实测建议 `retryAfterSeconds: 30` 或 `60`；90 秒能完整等满常见建议值，
 * 同时保持严格低于 `STREAM_IDLE_TIMEOUT_MS`（120 秒），避免单次 sleep 触发空闲看门狗。
 */
export const QODER_QUEUE_WAIT_CAP_MS = 90_000
/**
 * 一个回合内因排队累计等待的默认上限。
 *
 * 180 秒对应 `retryAfterSeconds: 60` × 3 次；上游建议 30 秒时仍受 `QODER_QUEUE_WAITS_MAX`
 * 约束在 90 秒内，超过预算后由用户决定是否继续，避免单回合无限挂起。
 */
export const QODER_QUEUE_WAIT_TOTAL_CAP_MS = 180_000
/** SOTA 保护在请求路径上等待额度确认的上限；超时按「没有可证明的积分」处理。 */
const QODER_SOTA_QUOTA_TIMEOUT_MS = 5_000
/**
 * `serviceAvailable=false` + `queueCount=0` 的服务级排队默认总预算（与普通排队对齐，
 * 两者均可通过 `DSH_QODER_QUEUE_BUDGET_MS` 调整到 30 秒–10 分钟）。
 */
export const QODER_OUTAGE_WAIT_TOTAL_CAP_MS = 180_000
export const QODER_OUTAGE_WAITS_MAX = 6

/** 环境开关：fast = 不等待，立即把排队错误交给宿主；wait = 按预算等待。 */
function qoderQueueMode(): 'fast' | 'wait' {
  return process.env.DSH_QODER_QUEUE_MODE === 'fast' ? 'fast' : 'wait'
}

/** 排队累计等待预算（默认 180 秒；环境变量可调至 30 秒–10 分钟，同时覆盖普通与服务级排队）。 */
function qoderQueueBudgetMs(): number {
  const raw = Number(process.env.DSH_QODER_QUEUE_BUDGET_MS)
  if (!Number.isFinite(raw) || raw <= 0) return QODER_QUEUE_WAIT_TOTAL_CAP_MS
  return Math.min(600_000, Math.max(30_000, Math.floor(raw)))
}

/** 默认预算下普通排队单回合最多等待次数；每次等待同时受剩余累计预算钳制。 */
export const QODER_QUEUE_WAITS_MAX = 3

/**
 * 这一次该等多久；返回 0 表示不再等。
 *
 * 只认上游自己给的秒数：没有建议值就不发明等待（宁可沿用既有轮询/失败路径）。
 */
export function qoderQueueWaitMs(
  hint: QoderQueueHint | undefined,
  waitsSoFar: number,
  waitedSoFar: number,
): number {
  const serviceUnavailable = hint?.serviceAvailable === false && (hint.queueCount ?? 0) === 0
  const totalCap = qoderQueueBudgetMs()
  // 显式通过环境变量放宽总预算时同步放宽次数上限，避免 30s 建议在 90s 就提前停等。
  const maxWaits = serviceUnavailable
    ? Math.max(1, Math.ceil(totalCap / 30_000))
    : totalCap > QODER_QUEUE_WAIT_TOTAL_CAP_MS
      ? Math.max(QODER_QUEUE_WAITS_MAX, Math.ceil(totalCap / 30_000))
      : QODER_QUEUE_WAITS_MAX
  if (waitsSoFar >= maxWaits) return 0
  const seconds = hint?.retryAfterSeconds
  if (seconds === undefined || !(seconds > 0)) return 0
  const remaining = totalCap - waitedSoFar
  if (remaining <= 0) return 0
  return Math.min(seconds * 1000, QODER_QUEUE_WAIT_CAP_MS, remaining)
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  const aborted = (): LlmError =>
    new LlmError(t('qo.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED')
  if (signal.aborted) return Promise.reject(aborted())
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(aborted())
    }
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface QoderAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  accountPool?: QoderAccountPool
  queueSleep?: (ms: number, signal: AbortSignal) => Promise<void>
  cacheAffinity?: () => boolean
  promptCache?: PromptCacheOverride
  /** 诊断缝：只在部署显式开启时记录首字三段耗时。 */
  timing?: (record: StreamTimingRecord) => void
}

/** 与 `buildResolvedRegionalModelInfo` 对齐的生效上下文窗口，供输出上限安全钳位共用。 */
function effectiveQoderContextWindow(
  model: string,
  defaultContextWindow: number,
  contextWindowOverride: unknown,
): number {
  const override = typeof contextWindowOverride === 'number'
    && Number.isFinite(contextWindowOverride)
    && contextWindowOverride > 0
    ? contextWindowOverride
    : openAiGptContextWindow(model) ?? defaultContextWindow
  return override > 0 ? Math.floor(override) : defaultContextWindow
}

function clampQoderOutputTokens(
  entry: QoderModelEntry,
  requestedModel: string,
  settings: QoderModelSettings,
  outputBudget: QoderOutputBudget | undefined,
): number {
  const detail = resolveQoderOutputBudgetDetail({
    modelKey: entry.upstreamKey,
    catalogMaxTokens: entry.catalogMaxTokens,
    modelDefaultTokens: entry.modelMaxTokens,
    budget: outputBudget,
    maxTokensOverride: settings.maxTokensOverrides[entry.id] ?? settings.maxTokensOverrides[requestedModel],
  })
  const effectiveWindow = effectiveQoderContextWindow(
    requestedModel,
    entry.defaultContextWindow,
    settings.contextWindowOverrides[requestedModel] ?? settings.contextWindowOverrides[entry.id],
  )
  return Math.max(1, Math.min(detail.tokens, effectiveWindow))
}

/** 单凭据存储读出的凭据 → 上游面认得的切片。 */
function upstreamCredentialOf(credentials: QoderCredentials): QoderUpstreamCredential {
  return {
    accessToken: credentials.accessToken,
    region: credentials.region,
    uid: credentials.uid,
    email: credentials.email,
    accountName: credentials.accountName,
    organizationId: credentials.organizationId,
    organizationTags: credentials.organizationTags,
    dataPolicyAgreed: credentials.dataPolicyAgreed,
  }
}

/** Qoder（订阅）线路的 `LlmAdapter` 实现（COSY 签名 SSE 端点，区域由凭据决定）。 */
export class QoderAdapter extends RegionalSubscriptionAdapterBase<QoderModelSettings> {
  // 显式声明字段以兼容 Node 类型擦除加载器。
  private readonly store: QoderCredentialStore
  private readonly accountPool: QoderAccountPool | null
  private readonly options: QoderAdapterOptions
  private readonly business = new QoderBusinessLifecycle()
  protected readonly providerName = PROVIDER_NAME
  protected readonly retryPolicy = RETRY_POLICY
  protected readonly streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS
  protected readonly streamIdleTimeoutCode = STREAM_IDLE_TIMEOUT_CODE

  constructor(
    store: QoderCredentialStore = new QoderCredentialStore(),
    modelSettings: QoderModelSettingsStore = new QoderModelSettingsStore(),
    preferences?: QoderPreferenceStore,
    options: QoderAdapterOptions = {},
  ) {
    super(modelSettings, preferences)
    this.store = store
    this.options = options
    this.accountPool = options.accountPool ?? null
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }

  /** 这个部署的目录行（缓存优先，请求路径不联网）。 */
  private catalog(region: QoderRegion): readonly QoderModelEntry[] {
    return cachedQoderModelCatalog(region)
  }

  private async readStoredUpstreamCredential(): Promise<QoderUpstreamCredential> {
    const stored = await this.store.read()
    if (stored === null) {
      throw new LlmError(
        '还没有登录 ' + PROVIDER_NAME
        + ' 账号。请在设置页点击登录（全球区）、粘贴 PAT，或在本机 qodercli 登录后使用导入。',
        'MISSING_CREDENTIAL',
      )
    }
    return upstreamCredentialOf(stored)
  }

  /**
   * 这一行请求用哪份凭据。
   *
   * 有池时轮转（核心自己做刷新）；没有池时读单凭据存储（无头 host 与测试的形态）。
   */
  private cacheAffinityEnabled(): boolean {
    return this.options.cacheAffinity?.() !== false
  }

  private modelRegions(model: string): QoderRegion[] {
    const regions: QoderRegion[] = []
    for (const region of ['global', 'cn'] as const) {
      if (this.catalog(region).some((entry) => entry.id === model)) regions.push(region)
    }
    return regions
  }

  private async credentialFor(
    excludeIds?: ReadonlySet<string>,
    sessionId?: string,
    model?: string,
    settings?: QoderModelSettings,
  ): Promise<QoderPickedCredential> {
    const fetchFn = this.options.fetchFn ?? fetch
    if (settings?.sotaModelsRequireCredits === true && model !== undefined && isQoderSotaModel(model)) {
      return this.sotaCredentialFor(excludeIds, sessionId, model)
    }
    if (this.accountPool !== null) {
      const affinity = this.cacheAffinityEnabled() ? qoderAffinityHint(sessionId) : undefined
      // 模型只在一个区域存在时，先把该区域账号排在前面；两区都有或目录没这个 id
      // 时保持原来的亲和/轮转顺序，绝不按猜测硬过滤。
      const modelRegions = model === undefined ? [] : this.modelRegions(model)
      // 单区域模型把区域偏好和选号放在同一次池读取里；两区模型或未知 id 走普通亲和。
      const effective = modelRegions.length === 1
        ? await this.accountPool.getEffectiveCredentialForRegions(modelRegions, excludeIds, fetchFn, affinity)
        : await this.accountPool.getEffectiveCredential(excludeIds, fetchFn, affinity)
      rememberQoderAffinity(sessionId, effective.account.id)
      return {
        accountId: effective.account.id,
        credentials: upstreamCredentialOf(effective.credentials),
      }
    }
    return { accountId: null, credentials: await this.readStoredUpstreamCredential() }
  }

  /** 当前部署是否至少有一个账号能证明仍有可用 SOTA 积分。 */
  private async hasSotaCredits(region?: QoderRegion): Promise<boolean> {
    const fetchFn = this.options.fetchFn ?? fetch
    if (this.accountPool !== null) {
      return (await this.accountPool.sotaAccountIds({
        fetchFn,
        timeoutMs: QODER_SOTA_QUOTA_TIMEOUT_MS,
        ...(region === undefined ? {} : { regions: [region] }),
      })).length > 0
    }
    const stored = await this.store.read()
    if (stored === null || (region !== undefined && stored.region !== region)) return false
    const read = await loadQoderQuota(upstreamCredentialOf(stored), {
      fetchFn,
      cacheKey: stored.uid ?? stored.accessToken,
      signal: AbortSignal.timeout(QODER_SOTA_QUOTA_TIMEOUT_MS),
    })
    return read.ok && qoderSotaRemaining(read.snapshot) > 0
  }

  private sotaUnavailableError(): LlmError {
    return new LlmError(t('qo.sotaUnavailable', { provider: PROVIDER_NAME }), 'QUOTA')
  }

  /**
   * SOTA 请求的硬过滤选号。
   *
   * 先用池级扫描缩小候选，再对最终选中的账号强制重读一次额度；读失败、已过期或余额
   * 不为正都把它移出本轮，绝不回落到普通 Credits 账号。
   */
  private async sotaCredentialFor(
    excludeIds: ReadonlySet<string> | undefined,
    sessionId: string | undefined,
    model: string,
  ): Promise<QoderPickedCredential> {
    const fetchFn = this.options.fetchFn ?? fetch
    if (this.accountPool === null) {
      const stored = await this.store.read()
      if (stored === null) throw this.sotaUnavailableError()
      const credentials = upstreamCredentialOf(stored)
      const read = await loadQoderQuota(credentials, {
        fetchFn,
        force: true,
        cacheKey: stored.uid ?? stored.accessToken,
        signal: AbortSignal.timeout(QODER_SOTA_QUOTA_TIMEOUT_MS),
      })
      if (!read.ok || qoderSotaRemaining(read.snapshot) <= 0) throw this.sotaUnavailableError()
      return { accountId: null, credentials }
    }

    const rejected = new Set(excludeIds ?? [])
    const modelRegions = this.modelRegions(model)
    for (;;) {
      const data = await this.accountPool.read()
      const allowed = new Set(await this.accountPool.sotaAccountIds({
        fetchFn,
        timeoutMs: QODER_SOTA_QUOTA_TIMEOUT_MS,
        ...(modelRegions.length === 0 ? {} : { regions: modelRegions }),
      }))
      const candidates = data.accounts.filter((account) => allowed.has(account.id)
        && !rejected.has(account.id)
        && (modelRegions.length !== 1 || modelRegions.includes(account.region)))
      if (candidates.length === 0) throw this.sotaUnavailableError()
      const candidateIds = new Set(candidates.map((account) => account.id))
      const blocked = new Set(data.accounts.filter((account) => !candidateIds.has(account.id)).map((account) => account.id))
      const affinity = this.cacheAffinityEnabled() ? qoderAffinityHint(sessionId) : undefined
      const preferred = [...new Set([...(affinity?.preferAccountIds ?? []), ...candidateIds])]
      const effective = await this.accountPool.getEffectiveCredential(
        new Set([...rejected, ...blocked]),
        fetchFn,
        { preferAccountIds: preferred },
      )
      const read = await loadQoderQuota(effective.credentials, {
        fetchFn,
        force: true,
        cacheKey: effective.account.id,
        signal: AbortSignal.timeout(QODER_SOTA_QUOTA_TIMEOUT_MS),
      })
      if (read.ok && qoderSotaRemaining(read.snapshot) > 0) {
        rememberQoderAffinity(sessionId, effective.account.id)
        return { accountId: effective.account.id, credentials: upstreamCredentialOf(effective.credentials) }
      }
      rejected.add(effective.account.id)
    }
  }

  /** 元数据读取用的凭据：只回答区域，不参与轮转记账。 */
  private async metadataCredential(): Promise<QoderUpstreamCredential> {
    if (this.accountPool !== null) {
      const effective = await this.accountPool.getCredentialAccount(this.options.fetchFn ?? fetch)
      return upstreamCredentialOf(effective.credentials)
    }
    return this.readStoredUpstreamCredential()
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.readSettings()
    if (settings.enabled === false) return []
    const credentials = await this.metadataCredential().catch(() => null)
    if (credentials === null) return []
    const region = credentials.region
    let available = this.catalog(region)
    if (settings.sotaModelsRequireCredits === true && !(await this.hasSotaCredits(region))) {
      available = available.filter((model) => !isQoderSotaModelEntry(model))
    }
    const selected = convergeQoderSelection(
      settings.enabledModelIds ?? null,
      qoderCatalogIsLive(region),
      available,
    )
    const allow = selected === null ? null : new Set(selected)
    return available
      .filter((model) => allow === null || allow.has(model.id))
      .map((model) => toRegionalModelInfo(prov, model))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('qo.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.readSettings()
    const credentials = await this.metadataCredential().catch(() => null)
    const region = credentials?.region ?? 'global'
    if (settings.sotaModelsRequireCredits === true
      && isQoderSotaModel(model)
      && !(await this.hasSotaCredits(region))) {
      throw this.sotaUnavailableError()
    }
    const catalog = this.catalog(region)
    const entry = resolveQoderModel(model, catalog, region)
    const outputBudget = credentials === null
      ? undefined
      : await loadQoderOutputBudget(credentials, {
        fetchFn: this.options.fetchFn,
        ...(signal === undefined ? {} : { signal }),
      })
    const contextWindowOverride = settings.contextWindowOverrides[model] ?? settings.contextWindowOverrides[entry.id]
    return buildResolvedRegionalModelInfo({
      provider,
      model,
      name: entry.name,
      supportsImages: true,
      contextWindowOverride,
      defaultContextWindow: entry.defaultContextWindow,
      declaredMaxOutputTokens: clampQoderOutputTokens(entry, model, settings, outputBudget),
      efforts: entry.reasoningEfforts,
      configuredEffort: settings.defaultReasoningEffort,
      toolUpdate: qoderToolUpdateMode() ?? null,
    })
  }

  /**
   * 当前模型在上游排队（RESOURCE_LIMIT / 10605）时，按已启用模型的环序挑下一个候选。
   *
   * 只在实时目录上存在明确多模型时做轮询切换；仅剩兜底表（无实时目录）且没有显式
   * 白名单时不盲切，避免冷启动在未知目录上空转。
   */
  private async nextQueuedFallbackModel(
    currentModel: string,
    triedModels: ReadonlySet<string>,
    region: QoderRegion,
    settings: QoderModelSettings,
  ): Promise<string | undefined> {
    // An experiment measures one model. A queued request may wait, but never switch the upstream model.
    if (modelTrialArm() !== undefined) return undefined
    const live = qoderCatalogIsLive(region)
    const available = this.catalog(region)
    const sotaAvailable = settings.sotaModelsRequireCredits !== true || await this.hasSotaCredits(region)
    if (!live && (settings.enabledModelIds === null || settings.enabledModelIds === undefined)) {
      return undefined
    }
    const selected = convergeQoderSelection(settings.enabledModelIds ?? null, live, available)
    const allow = selected === null ? null : new Set(selected)
    const enabled = available
      .filter((model) => (allow === null || allow.has(model.id))
        && (sotaAvailable || !isQoderSotaModelEntry(model)))
      .map((model) => model.id)
    if (enabled.length <= 1) return undefined

    const currentIndex = enabled.findIndex(
      (id) => id === currentModel || id.toLowerCase() === currentModel.toLowerCase(),
    )
    const startIndex = currentIndex >= 0 ? currentIndex : 0
    for (let offset = 1; offset <= enabled.length; offset += 1) {
      const candidate = enabled[(startIndex + offset) % enabled.length]!
      if (!triedModels.has(candidate) && candidate.toLowerCase() !== currentModel.toLowerCase()) {
        return candidate
      }
    }
    return undefined
  }

    /**
     * 一次请求的完整往返：选账号 → 定目录行 → 编码+签名 → 发 → 解析信封流。
     */
  protected async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    const requestStartedAt = Date.now()
    const settings = await this.readSettings()
    const normalized = normalizeGenerateOptions(options)
    // 顺序反了，预算量的是**存储字节**：一张 5 MB 的截图会被算成 ~6.7 MB 的 base64，
    // 于是「缩放后其实只有 ~350 KB、装得下」的图被当成超限而丢掉。
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestQoderRequestImages(normalized, images)
    // 续写属于同一个用户 turn：request_set_id、business 名称与起始时刻都取首段，
    // 后续片段只追加消息，不重新开一个 business。
    const turnRequestSetId = qoderRequestSetId(options.sessionId, requestOptions.messages)
    const turnBusinessName = qoderBusinessName(requestOptions.messages)
    let activeRequestOptions = requestOptions
    let outputContinuations = 0
    let blockIndexOffset = 0
    const continuationStates: QoderStreamState[] = []
    const usageTotals = createQoderUsageTotals()

    const triedAccounts = new Set<string>()
    const triedModels = new Set<string>([options.model])
    let currentModel = options.model
    let picked = await this.credentialFor(triedAccounts, options.sessionId, currentModel, settings)
    // 排队等待的本回合记账：次数与累计毫秒，两者都有上限（见 qoderQueueWaitMs）。
    let queueWaits = 0
    let queueWaitedMs = 0
    // 付费确认按账号记账：每个账号最多自动确认一次；确认头在发包时消费，后续重试不再带。
    const paidConfirmAttempted = new Set<string>()
    const paidConfirmPending = new Set<string>()
    const accountKey = (): string => picked.accountId ?? picked.credentials.uid ?? picked.credentials.email ?? 'single'
    const queueSleep = this.options.queueSleep ?? sleepAbortable
    let currentRequestSetId: string | undefined
    let currentRequestId: string | undefined
    let currentUpstreamKey = options.model
    let queueLease: QoderQueueLease | undefined
    let queueLeaseUid: string | null | undefined
    let queueLeaseModel: string | undefined
    let queueLeaseRequestId: string | undefined
    let terminalKind: 'tool-calls' | 'max-tokens' | 'stop' | 'error' | 'aborted' | null = null
    let streamFailed = false
    let businessCredentials: QoderUpstreamCredential | undefined
    let auxiliaryBusinessBeginAt: number | undefined

    /** 换模型或换账号前闭合旧账号的 business；新记录仍沿用同一个用户 turn id。 */
    const closeBusiness = async (): Promise<void> => {
      const credentials = businessCredentials
      if (credentials === undefined) return
      businessCredentials = undefined
      await this.business.finish(turnRequestSetId, credentials, fetchFn, 'abort')
    }

    const ensureQueueLease = (): QoderQueueLease | undefined => {
      if (currentRequestSetId === undefined || currentRequestId === undefined) return undefined
      const uid = picked.credentials.uid
      if (queueLease !== undefined && (
        queueLeaseUid !== uid
        || queueLeaseModel !== currentUpstreamKey
        || queueLeaseRequestId !== currentRequestId
      )) {
        void queueLease.finish()
        queueLease = undefined
      }
      if (queueLease === undefined) {
        queueLease = new QoderQueueLease({
          requestSetId: currentRequestSetId,
          requestId: currentRequestId,
          sessionId: options.sessionId,
          modelKey: currentUpstreamKey,
          region: picked.credentials.region,
          credentials: picked.credentials,
          fetchFn,
        })
        queueLeaseUid = uid
        queueLeaseModel = currentUpstreamKey
        queueLeaseRequestId = currentRequestId
      }
      return queueLease
    }

    const applyQueueStatus = (status: QoderQueueStatus | undefined): void => {
      if (status === undefined) return
      if (!status.isQueued) {
        clearQoderQueuePosition()
        return
      }
      const hint: QoderQueueHint = {
        isQueued: true,
        ...(status.queueCount === undefined ? {} : { queueCount: status.queueCount }),
        ...(status.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: status.retryAfterSeconds }),
        ...(status.serviceAvailable === undefined ? {} : { serviceAvailable: status.serviceAvailable }),
        ...(status.modelKey === undefined ? {} : { modelKey: status.modelKey }),
      }
      if (recordQoderQueuePosition(hint) === undefined) recordQoderQueueWait(hint)
    }

    const observeQueueComment = (line: string): void => {
      const comment = parseQoderQueueComment(line)
      if (comment === undefined) return
      const lease = ensureQueueLease()
      if (lease === undefined) return
      lease.register(comment.queueType)
      void lease.poll().then(applyQueueStatus).catch(() => undefined)
    }

    const observeTerminal = (chunk: StreamChunk): void => {
      if (chunk.type === 'finish') terminalKind = chunk.reason.kind
    }

    try {
    const rotationForFailure = (failure: LlmError, responseHeaders?: Headers): RotationOutcome =>
      failure.code === 'RATE_LIMIT' || failure.code === 'QUOTA'
        ? {
            kind: 'cooldown',
            durationMs: (responseHeaders === undefined ? undefined : retryAfterMs(responseHeaders)) ?? QODER_POOL_COOLDOWN_MS,
            reason: failure.code === 'QUOTA'
              ? PROVIDER_NAME + '：当前账号额度已用尽'
              : PROVIDER_NAME + ' 429：上游限流或额度用尽',
          }
        : failure.code === 'AUTH'
          ? { kind: 'auth', reason: failure.message }
          : { kind: 'none' }

    /** A stream that already emitted content cannot be replayed, but its account still has to cool. */
    const recordPostContentFailure = async (failure: LlmError, responseHeaders?: Headers): Promise<void> => {
      const rotation = rotationForFailure(failure, responseHeaders)
      if (rotation.kind === 'none' || picked.accountId === null || this.accountPool === null) return
      if (rotation.kind === 'cooldown') {
        await this.accountPool.markCooldown(picked.accountId, rotation.durationMs, rotation.reason).catch(() => undefined)
      } else {
        await this.accountPool.markAuthFailed(picked.accountId, rotation.reason).catch(() => undefined)
      }
    }

    const handlePreContentFailure = async (
      failure: LlmError,
      responseHeaders?: Headers,
    ): Promise<boolean> => {
      if (isQoderQueueFailure(failure)) {
        const hint = qoderQueueHintOf(failure)
        // 让输入框胶囊能看到「排在第 N 位」：只在真的排进队列时记（见 queue-state.ts）。
        if (recordQoderQueuePosition(hint) === undefined) recordQoderQueueWait(hint)
        const lease = ensureQueueLease()
        if (lease !== undefined) {
          lease.register()
          void lease.poll().then(applyQueueStatus).catch(() => undefined)
        }
        // serviceAvailable=false + queueCount=0 是**账号级托管队列**，不是单模型容量：
        // 换模型/换账号只会制造更多排队条目，必须留在同一模型上等。
        // 只有真的排进队列（queueCount > 0）时，换一个不排队的模型才有意义。
        const serviceOutage = hint !== undefined
          && hint.serviceAvailable === false
          && (hint.queueCount ?? 0) === 0
        if (qoderQueueMode() === 'fast') throw failure
        if (!serviceOutage) {
          // 已经续写过就不能换模型或账号：前一段文本与 business 都属于当前路由，跨路由拼接会破坏连续性。
          if (outputContinuations === 0) {
            const nextModel = await this.nextQueuedFallbackModel(
              currentModel,
              triedModels,
              picked.credentials.region,
              settings,
            )
            if (nextModel !== undefined) {
              await closeBusiness()
              triedModels.add(nextModel)
              currentModel = nextModel
              return true
            }
            if (picked.accountId !== null && this.accountPool !== null) {
              if (await this.accountPool.hasAnotherAvailableAccount(triedAccounts)) {
                const nextPicked = await this.credentialFor(triedAccounts, options.sessionId, currentModel, settings)
                await closeBusiness()
                picked = nextPicked
                return true
              }
            }
          }
        }
        // 没有可换的候选：照上游自己给的秒数等一次，而不是用 1.5s/3s/6s 的退避硬撞。
        const waitMs = qoderQueueWaitMs(hint, queueWaits, queueWaitedMs)
        if (waitMs > 0) {
          // 排队等待是上游仍在正常应答的真实活动，不能让 120 秒空闲看门狗
          // 把一次 5 分钟的同账号等待误判成静默。等待本身仍受预算与取消约束。
          activity?.pulse()
          await queueSleep(waitMs, signal)
          if (signal.aborted) throw new LlmError(t('qo.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED')
          activity?.pulse()
          queueWaits += 1
          queueWaitedMs += waitMs
          return true
        }
        if (queueWaits > 0) throw qoderQueueExhaustedError(failure, queueWaits, queueWaitedMs)
        return false
      }

      if (failure.code === 'QUOTA' && isQoderPaidConfirmFailure(failure)) {
        const key = accountKey()
        if (!paidConfirmAttempted.has(key)) {
          paidConfirmAttempted.add(key)
          paidConfirmPending.add(key)
          return true
        }
      }

      const rotation = rotationForFailure(failure, responseHeaders)
      if (await rotatePooledAccount(this.accountPool, picked.accountId, triedAccounts, rotation)) {
        const nextPicked = await this.credentialFor(triedAccounts, options.sessionId, currentModel, settings)
        await closeBusiness()
        picked = nextPicked
        return true
      }
      return false
    }

    let attempt = 0
    while (true) {
      attempt += 1
      // Snapshot before handlePreContentFailure mutates currentModel during model fallback.
      const attemptModel = currentModel
      const attemptStartedAt = attempt === 1 ? requestStartedAt : Date.now()
      const timing = this.options.timing
      let beforeFetchAt: number | null = null
      let headersAt: number | null = null
      let firstContentAt: number | null = null
      let timingOutcome: StreamTimingOutcome = 'completed'
      let timingEmitted = false
      const emitTiming = (outcome: StreamTimingOutcome = timingOutcome): void => {
        if (timing === undefined || timingEmitted) return
        timingEmitted = true
        const now = Date.now()
        timing({
          provider: PROVIDER_ID,
          model: attemptModel,
          attempt,
          preFetchMs: Math.max(0, (beforeFetchAt ?? now) - attemptStartedAt),
          headersMs: headersAt === null || beforeFetchAt === null ? null : Math.max(0, headersAt - beforeFetchAt),
          firstContentMs: firstContentAt === null || headersAt === null ? null : Math.max(0, firstContentAt - headersAt),
          totalMs: Math.max(0, now - attemptStartedAt),
          outcome,
        })
      }
      if (picked.accountId !== null) triedAccounts.add(picked.accountId)
      const region = picked.credentials.region
      const catalog = this.catalog(region)
      const entry = resolveQoderModel(currentModel, catalog, region)
      // 输出预算按账号缓存；配置服务不可用时 loadQoderOutputBudget 自己回默认预算。
      activity?.pulse()
      const outputBudget = await loadQoderOutputBudget(picked.credentials, { fetchFn, signal })
      activity?.pulse()
      const wireOptions = qoderRequestOptionsFor(entry, {
        defaultMaxTokens: clampQoderOutputTokens(entry, currentModel, settings, outputBudget),
      })
      // 请求体拼一次、串行化一次；编码与签名都吃这同一份字节。
      const replay = createQoderReplayDiagnostics()
      const businessBegun = this.business.begin({
        id: turnRequestSetId,
        sessionId: qoderSessionId(picked.credentials.uid ?? '', entry.upstreamKey, options.sessionId),
        modelKey: entry.upstreamKey,
        name: turnBusinessName,
        product: 'cli',
        version: getQoderCosyVersion(),
        auxiliary: options.purpose !== undefined,
        credentials: picked.credentials,
      })
      // 辅助请求不进 lifecycle 账本；续写仍必须沿用首段的 begin_at。
      const businessBeginAt = options.purpose !== undefined
        ? auxiliaryBusinessBeginAt ??= businessBegun.beginAt
        : businessBegun.beginAt
      if (options.purpose === undefined) businessCredentials = picked.credentials
      const chatRequest = buildQoderChatRequest(
        activeRequestOptions,
        images,
        wireOptions,
        {
          modelKey: entry.upstreamKey,
          entry,
          cosyVersion: getQoderCosyVersion(),
          businessBeginAt,
          requestSetId: turnRequestSetId,
          businessName: turnBusinessName,
          sessionId: options.sessionId,
          uid: picked.credentials.uid,
          // 诊断只进本进程的计数器，不进 body：body 的字节是被签名覆盖的那一份。
          replay,
        },
      )
      const bodyText = JSON.stringify(chatRequest)
      currentRequestSetId = typeof chatRequest.request_set_id === 'string' ? chatRequest.request_set_id : undefined
      currentRequestId = typeof chatRequest.request_id === 'string' ? chatRequest.request_id : undefined
      currentUpstreamKey = entry.upstreamKey
      rememberQoderReplayDiagnostics(replay)
      const encodedBody = await encodeQoderGenerationBody(bodyText, signal)
      const url = qoderChatUrl(region)
      const identity = qoderCosyIdentityOf(picked.credentials)
      const headers = buildQoderCosyHeaders(identity, {
        encodedBody,
        url,
        accept: 'text/event-stream',
        withContentType: true,
        modelKey: entry.upstreamKey,
        modelSource: entry.source,
      })
      // 官方客户端在用户点「继续」后带这个头重发。头只发一次：发包即消费，
      // 断线或排队后的普通重试不能再自动确认一次。
      if (paidConfirmPending.delete(accountKey())) headers['Cosy-Paid-Confirmed'] = 'true'
      // 压缩发生在 COSY 编码与签名之后：签名覆盖的仍是 encodedBody。
      const wireBody = await qoderWireBody(encodedBody, url)
      if (wireBody.compressed) headers['Content-Encoding'] = 'zstd'

      let response: Response
      try {
        beforeFetchAt = Date.now()
        response = await fetchFn(url, {
          method: 'POST',
          headers,
          body: wireBody.body,
          // 空闲看门狗拥有这个 deadline：它在出字时重置，所以一次又长又活跃的生成
          // 不会被一个墙钟上限砍断。
          signal,
        })
        headersAt = Date.now()
        // Headers are transport activity: the streaming idle budget starts at
        // the hand-off, so a slow prefill is not spent from it.
        activity?.pulse()
      } catch (error) {
        emitTiming(signal.aborted ? 'aborted' : 'error')
        if (signal.aborted) throw new LlmError(t('qo.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
        throw new LlmError(
          t('qo.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }),
          'TRANSPORT',
          { cause: error },
        )
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        // 上游没见过 zstd 时只拒绝一次：禁用该端点后回到 identity 重发，
        // 不能把一次编码协商失败说成账号或模型错误。
        if (wireBody.compressed && isQoderCompressionRejection(response.status, detail)) {
          disableQoderCompression(url)
          emitTiming('error')
          continue
        }
        // 错误分类**只在 mapper 里**，本文件不再写第二份：两份分类器一定会漂。
        const failure = classifyQoderFailure(response.status, detail.slice(0, 600))
        if (await handlePreContentFailure(failure, response.headers)) {
          emitTiming('error')
          continue
        }
        emitTiming('error')
        throw failure
      }

      clearQoderQueuePosition()
      if (response.body === null) {
        emitTiming('error')
        throw new LlmError(t('qo.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
      }

      // 上行模型 key 随状态走：终止时写进 replayState，下一轮据此判断能不能回放思考。
      const state = createQoderStreamState(entry.upstreamKey)
      const terminalChunks: StreamChunk[] = []
      let yielded = false

      try {
        for await (const chunk of consumeSseStream({
          body: response.body,
          state,
          activity,
          onLine: observeQueueComment,
          processLine: processQoderStreamLine,
          assertComplete: assertQoderStreamComplete,
          closeStream: closeQoderStream,
        })) {
          yielded = true
          // 中间片段的 usage / finish 先留在本线路：续写成功时宿主只能看到一次汇总与最终终止。
          if (chunk.type === 'usage' || chunk.type === 'finish') {
            terminalChunks.push(chunk)
            continue
          }
          if (firstContentAt === null && chunk.type.endsWith('-delta')) firstContentAt = Date.now()
          yield offsetQoderStreamChunk(chunk, blockIndexOffset)
        }

        const finish = terminalChunks.find((chunk) => chunk.type === 'finish')
        for (const chunk of terminalChunks) {
          if (chunk.type === 'usage') addQoderUsage(usageTotals, chunk.usage)
        }
        if (finish === undefined) {
          throw new LlmError(PROVIDER_NAME + ' stream ended before its terminal event', 'PROVIDER_ERROR')
        }
        if (!signal.aborted && canContinueQoderOutput(state, outputContinuations)) {
          continuationStates.push(state)
          activeRequestOptions = qoderContinuationOptions(activeRequestOptions, state)
          outputContinuations += 1
          blockIndexOffset += state.blocks.length
          continue
        }

        const usage = qoderUsageChunk(usageTotals)
        if (usage !== undefined) yield usage
        const finalFinish = qoderFinishWithReplay(finish, [...continuationStates, state], entry.upstreamKey)
        observeTerminal(finalFinish)
        yield finalFinish
        return
      } catch (error) {
        timingOutcome = signal.aborted ? 'aborted' : 'error'
        if (!yielded && error instanceof LlmError) {
          if (await handlePreContentFailure(error, response.headers)) {
            emitTiming('error')
            continue
          }
        } else if (yielded && error instanceof LlmError) {
          await recordPostContentFailure(error, response.headers)
        }
        throw error
      } finally {
        emitTiming()
        // 缓存用量在这里记账：流的末端是唯一同时知道「这次请求有没有用量帧」的地方，
        // 而没有用量帧的一拍不计入样本（否则 requests 会把没报用量的请求算进来）。
        if (state.sawUsage) {
          const promptTokens = state.inputTokens + state.cacheReadTokens + state.cacheWriteTokens
          const cachePolicy = promptCachePolicyOf('qoder', this.options.promptCache)
          if (options.sessionId !== undefined && cachePolicy.ttlMs !== undefined) {
            // Only the MiniMax M4 route was measured at ~30m on Qoder; record 0 TTL on other models
            // unless the deployment set an explicit ttlMs override, so wait keepalive does not fire
            // stale 20-minute prompts against 5-minute models while totalTokens stays accurate.
            const recordedTtlMs = this.options.promptCache?.ttlMs !== undefined || isMinimaxM4OpenModel(currentModel)
              ? cachePolicy.ttlMs
              : 0
            promptCacheActivityStore('qoder').record(options.sessionId, promptTokens, requestStartedAt, recordedTtlMs)
          }
          if (options.sessionId !== undefined) recordCacheWarmupUsage({
            sessionId: options.sessionId, provider: 'qoder', model: options.model,
            inputTokens: state.inputTokens, cacheReadTokens: state.cacheReadTokens,
            outputTokens: state.outputTokens, totalTokens: promptTokens, at: requestStartedAt,
            ...(cachePolicy.ttlMs === undefined ? {} : { cacheTtlMs: cachePolicy.ttlMs }),
            blockAlignedContinuation: false,
          })
          rememberQoderCacheUsage({
            inputTokens: state.inputTokens,
            outputTokens: state.outputTokens,
            cacheReadTokens: state.cacheReadTokens,
            cacheWriteTokens: state.cacheWriteTokens,
          })
          recordQoderCacheObservation({
            model: currentModel,
            accountId: picked.accountId,
            uid: picked.credentials.uid,
            sessionId: options.sessionId,
            system: typeof normalized.system === 'string' ? normalized.system : undefined,
            tools: normalized.tools,
            messages: normalized.messages.length,
            bodyChars: bodyText.length,
            inputTokens: state.inputTokens,
            cacheReadTokens: state.cacheReadTokens,
            cacheWriteTokens: state.cacheWriteTokens,
          })
        }
      }
    }
    } catch (error) {
      streamFailed = true
      throw error
    } finally {
      const finishStage = options.purpose !== undefined
        ? null
        : terminalKind === 'aborted' || options.signal?.aborted
          ? 'abort'
          : terminalKind === 'stop' || terminalKind === 'max-tokens'
            ? 'complete'
            : terminalKind === null && !streamFailed
              ? 'abort'
              : null
      if (finishStage !== null && businessCredentials !== undefined) {
        void this.business.finish(turnRequestSetId, businessCredentials, fetchFn, finishStage)
      }
      const lease = queueLease
      queueLease = undefined
      void lease?.finish()
    }
  }
}

export { clearCachedQoderModelCatalog, PROVIDER_ID, PROVIDER_NAME }
