
import {
  LlmAdapter,
  ReasoningEffortId,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  wrapStreamWithWatchdog,
  type StreamActivity,
} from '../../common/idle-watchdog.ts'
import {
  LlmError,
  normalizeGenerateOptions,
  type GenerateOptions as NormalizedGenerateOptions,
} from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import type { StreamTimingOutcome, StreamTimingRecord } from '../../common/stream-timing.ts'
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
  defaultContextWindowFor,
  maxOutputTokensFor,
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
  qoderRequestOptionsFor,
  qoderRequestSetId,
  qoderSessionId,
  resolveRequestImages,
} from './mapper.ts'
import { clearQoderQueuePosition, recordQoderQueuePosition, recordQoderQueueWait } from './queue-state.ts'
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

/**
 * 刻意不在集合里：AUTH（被拒的 token 每次都一样，而它只能重新授权）、
 * PROVIDER_ERROR（400 或套餐拒绝）、ABORTED（调用方自己取消）。
 */
export const QODER_RETRY_POLICY_CONFIG: {
  mode: 'normal'
  maxRetries: number
  retryableCodes: string[]
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number }
} = {
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}

const RETRY_POLICY = resolveRetryPolicy(
  QODER_RETRY_POLICY_CONFIG,
  'dsh-chatgpt-subscription.qoder.retry',
)

/** 上游没有给 Retry-After 时，一次 429 按 5 分钟冷却。 */
export const QODER_POOL_COOLDOWN_MS = 5 * 60 * 1000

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
 * 排队等待的上限。
 *
 * 上游建议 30 秒，而本线路交给 harness 的三次重试（1.5s/3s/6s，合计约 10 秒）在远早于
 * 建议时间就打完了，用户因此看到一条「终态失败」——真机上同一账号用官方 CLI 立刻能跑通。
 * 所以等待必须由本线路自己做过，且必须有界。
 */
export const QODER_QUEUE_WAIT_CAP_MS = 45_000
/**
 * 一个回合内因排队累计等待的上限。
 *
 * 90 秒的由来：上游真机给的是 `retryAfterSeconds: 30`，而 `QODER_QUEUE_WAITS_MAX` 是 3 次——
 * 三次各自按 30 秒等正好用满 90 秒，超过这个数就不再等（一次拥塞窗口通常就是这个量级；
 * 更长的等待应当由用户自己决定要不要重试，而不是让一个回合挂在那里）。
 */
export const QODER_QUEUE_WAIT_TOTAL_CAP_MS = 90_000
/** SOTA 保护在请求路径上等待额度确认的上限；超时按「没有可证明的积分」处理。 */
const QODER_SOTA_QUOTA_TIMEOUT_MS = 5_000
/**
 * `serviceAvailable=false` + `queueCount=0` 的服务级排队总预算。
 *
 * 这组字段说明当前模型没有分到容量，换模型只会制造更多排队条目；参考实现
 * （qoder2api / Liki4）都是同账号继续等。这里取 90 秒：足够跨过一次瞬时拥塞，
 * 又不会让用户在没有反馈的情况下被挂几分钟。
 */
export const QODER_OUTAGE_WAIT_TOTAL_CAP_MS = 90_000
export const QODER_OUTAGE_WAITS_MAX = 3

/** 环境开关：fast = 不等待，立即把排队错误交给宿主；wait = 按预算等待。 */
function qoderQueueMode(): 'fast' | 'wait' {
  return process.env.DSH_QODER_QUEUE_MODE === 'fast' ? 'fast' : 'wait'
}

/** 服务级排队预算（默认 90 秒；环境可调到 10 分钟，PTC/宿主的上限之外不无限延长）。 */
function qoderQueueBudgetMs(): number {
  const raw = Number(process.env.DSH_QODER_QUEUE_BUDGET_MS)
  if (!Number.isFinite(raw) || raw <= 0) return QODER_QUEUE_WAIT_TOTAL_CAP_MS
  return Math.min(600_000, Math.max(30_000, Math.floor(raw)))
}
/**
 * 一个回合内最多等几次。
 *
 * 保持 2：单次上限 45 秒 × 2 已经吃掉 60 秒累计上限，再放宽次数只会被累计上限直接
 * 折成 0（实测把 3 打开后，第 3 次仍然会等满 30 秒，说明累计记账与次数上限没有对齐——
 * 那是一次未完成的改动，不放进来）。真要放宽次数，先把累计记账改成"每次按剩余额度分配"。
 */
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
  // serviceAvailable=false 且队列为空：当前模型没有分到容量，但换模型只会把账号
  // 推进更长的队列。按上游建议持续等同一模型，预算由 QODER_OUTAGE_WAIT_TOTAL_CAP_MS 封顶。
  const serviceUnavailable = hint?.serviceAvailable === false && (hint.queueCount ?? 0) === 0
  const totalCap = serviceUnavailable ? qoderQueueBudgetMs() : QODER_QUEUE_WAIT_TOTAL_CAP_MS
  const maxWaits = serviceUnavailable
    ? Math.max(1, Math.ceil(totalCap / 30_000))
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

/**
 * Qoder（订阅）线路的 LlmAdapter 实现。
 *
 * 请求面只有一个：COSY 签名的 SSE 对话端点（两区同一协议面，区域由凭据决定），
 * 所以本文件里**没有**协议面判定——URL 由 client.ts 从凭据的区域得出。
 */
export class QoderAdapter extends LlmAdapter {
  // 显式声明而不是构造函数参数属性：Node 的类型擦除加载器不接受参数属性。
  private readonly store: QoderCredentialStore
  private readonly modelSettings: QoderModelSettingsStore
  private readonly preferences: QoderPreferenceStore | undefined
  private readonly accountPool: QoderAccountPool | null
  private readonly options: QoderAdapterOptions
  /** 把主回合的 effort 带给压缩/时间线/评审等辅助请求（否则前缀缓存整段失效）。 */
  private readonly effortMemory = new SessionEffortMemory()
  private readonly business = new QoderBusinessLifecycle()

  constructor(
    store: QoderCredentialStore = new QoderCredentialStore(),
    modelSettings: QoderModelSettingsStore = new QoderModelSettingsStore(),
    preferences?: QoderPreferenceStore,
    options: QoderAdapterOptions = {},
  ) {
    super()
    this.store = store
    this.modelSettings = modelSettings
    this.preferences = preferences
    this.options = options
    this.accountPool = options.accountPool ?? null
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }

  providerRetryPolicy(): ResolvedRetryPolicy {
    return RETRY_POLICY
  }

  imageRequestPricing(): undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }

  private settings(): Promise<QoderModelSettings> {
    return this.preferences === undefined
      ? this.modelSettings.read()
      : Promise.resolve(this.preferences.status())
  }

  /** 这个部署的目录行（缓存优先，请求路径不联网）。 */
  private catalog(region: QoderRegion): readonly QoderModelEntry[] {
    return cachedQoderModelCatalog(region)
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
      const regionIds = modelRegions.length === 1
        ? await this.accountPool.accountIdsInRegions(modelRegions)
        : []
      const preferred = [...new Set([...regionIds, ...(affinity?.preferAccountIds ?? [])])]
      const selection = preferred.length === 0 ? undefined : { preferAccountIds: preferred }
      const effective = await this.accountPool.getEffectiveCredential(excludeIds, fetchFn, selection)
      rememberQoderAffinity(sessionId, effective.account.id)
      return {
        accountId: effective.account.id,
        credentials: upstreamCredentialOf(effective.credentials),
      }
    }
    const stored = await this.store.read()
    if (stored === null) {
      throw new LlmError(
        '还没有登录 ' + PROVIDER_NAME
        + ' 账号。请在设置页点击登录（全球区）、粘贴 PAT，或在本机 qodercli 登录后使用导入。',
        'MISSING_CREDENTIAL',
      )
    }
    return { accountId: null, credentials: upstreamCredentialOf(stored) }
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

    /**
   * 元数据读取用的凭据：只回答区域，不参与轮转记账。
   *
   * `listModels` / `resolveModel` 会被 DSH 的目录构建对每个模型调用一次。
   */
  private async metadataCredential(): Promise<QoderUpstreamCredential> {
    if (this.accountPool !== null) {
      const effective = await this.accountPool.getCredentialAccount(this.options.fetchFn ?? fetch)
      return upstreamCredentialOf(effective.credentials)
    }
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

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.settings()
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
      .map((model) => ({
        provider: prov,
        id: model.id,
        name: model.name,
        inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
      }))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('qo.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settings()
    const credentials = await this.metadataCredential().catch(() => null)
    const region = credentials?.region ?? 'global'
    if (settings.sotaModelsRequireCredits === true
      && isQoderSotaModel(model)
      && !(await this.hasSotaCredits(region))) {
      throw this.sotaUnavailableError()
    }
    const catalog = this.catalog(region)
    const entry = resolveQoderModel(model, catalog, region)
    const override = settings.contextWindowOverrides[model]
    const contextWindow = typeof override === 'number' && Number.isFinite(override) && override > 0
      ? override
      : entry.defaultContextWindow
    const efforts = entry.reasoningEfforts
    const configured = settings.defaultReasoningEffort
    const defaultEffortId = configured !== null && configured !== undefined && efforts.includes(configured)
      ? ReasoningEffortId(configured)
      : undefined
    return {
      provider,
      id: model,
      name: entry.name,
      inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
      context: { contextWindow: contextWindow > 0 ? contextWindow : entry.defaultContextWindow },
      ...outputReservation(
        contextWindow > 0 ? contextWindow : entry.defaultContextWindow,
        maxOutputTokensFor(model, catalog),
      ),
      // 空梯子 = 该模型不接受 reasoning_effort，这时**不**声明 reasoning 段。
      ...(efforts.length === 0
        ? {}
        : {
            reasoning: {
              efforts: efforts.map((effort) => ({ id: ReasoningEffortId(effort), name: effort })),
              ...(defaultEffortId === undefined ? {} : { defaultEffort: defaultEffortId }),
            },
          }),
    }
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 辅助请求（compaction 等）不自带 effort，先在解析任何默认值之前对齐主回合的档位。
    const followed = this.effortMemory.follow(options)
    yield* wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.requestStream(followed, watchdogSignal, activity),
      options.signal,
      STREAM_IDLE_TIMEOUT_MS,
      STREAM_IDLE_TIMEOUT_CODE,
      PROVIDER_NAME,
    )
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
  private async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    const requestStartedAt = Date.now()
    const settings = await this.settings()
    const normalized = normalizeGenerateOptions(options)
    // 顺序反了，预算量的是**存储字节**：一张 5 MB 的截图会被算成 ~6.7 MB 的 base64，
    // 于是「缩放后其实只有 ~350 KB、装得下」的图被当成超限而丢掉。
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestQoderRequestImages(normalized, images)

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
    let terminalKind: 'tool-calls' | 'max-tokens' | 'stop' | 'error' | 'aborted' | null = null
    let streamFailed = false

    const ensureQueueLease = (): QoderQueueLease | undefined => {
      if (currentRequestSetId === undefined || currentRequestId === undefined) return undefined
      const uid = picked.credentials.uid
      if (queueLease !== undefined && (queueLeaseUid !== uid || queueLeaseModel !== currentUpstreamKey)) {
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
          const nextModel = await this.nextQueuedFallbackModel(
            currentModel,
            triedModels,
            picked.credentials.region,
            settings,
          )
          if (nextModel !== undefined) {
            triedModels.add(nextModel)
            currentModel = nextModel
            return true
          }
          if (picked.accountId !== null && this.accountPool !== null) {
            if (await this.accountPool.hasAnotherAvailableAccount(triedAccounts)) {
              picked = await this.credentialFor(triedAccounts, options.sessionId, currentModel, settings)
              return true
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

      if (picked.accountId !== null && this.accountPool !== null) {
        if (failure.code === 'RATE_LIMIT' || failure.code === 'QUOTA') {
          const after = responseHeaders === undefined ? undefined : retryAfterMs(responseHeaders)
          const reason = failure.code === 'QUOTA'
            ? PROVIDER_NAME + '：当前账号额度已用尽'
            : PROVIDER_NAME + ' 429：上游限流或额度用尽'
          await this.accountPool
            .markCooldown(picked.accountId, after ?? QODER_POOL_COOLDOWN_MS, reason)
            .catch(() => undefined)
          if (await this.accountPool.hasAnotherAvailableAccount(triedAccounts)) {
            picked = await this.credentialFor(triedAccounts, options.sessionId, currentModel, settings)
            return true
          }
        } else if (failure.code === 'AUTH') {
          // 凭据被拒是**这个账号**的事：保留它（重新授权才恢复），把它移出本次请求。
          await this.accountPool.markAuthFailed(picked.accountId, failure.message).catch(() => undefined)
          if (await this.accountPool.hasAnotherAvailableAccount(triedAccounts)) {
            picked = await this.credentialFor(triedAccounts, options.sessionId, currentModel, settings)
            return true
          }
        }
      }
      return false
    }

    let attempt = 0
    while (true) {
      attempt += 1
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
          model: currentModel,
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
      const wireOptions = qoderRequestOptionsFor(entry, {
        defaultMaxTokens: maxOutputTokensFor(currentModel, catalog),
      })
      // 请求体拼一次、串行化一次；编码与签名都吃这同一份字节。
      const replay = createQoderReplayDiagnostics()
      const requestSetId = qoderRequestSetId(options.sessionId, requestOptions.messages)
      const businessBeginAt = this.business.begin({
        id: requestSetId,
        sessionId: qoderSessionId(picked.credentials.uid ?? '', entry.upstreamKey, options.sessionId),
        modelKey: entry.upstreamKey,
        name: qoderBusinessName(requestOptions.messages),
        product: 'cli',
        version: getQoderCosyVersion(),
        auxiliary: options.purpose !== undefined,
      }).beginAt
      const chatRequest = buildQoderChatRequest(
        requestOptions,
        images,
        wireOptions,
        {
          modelKey: entry.upstreamKey,
          entry,
          cosyVersion: getQoderCosyVersion(),
          businessBeginAt,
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

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      // 上行模型 key 随状态走：终止时写进 replayState，下一轮据此判断能不能回放思考。
      const state = createQoderStreamState(entry.upstreamKey)
      let buffer = ''
      let yielded = false

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          // 计时判据因此下沉到传输层，而不是解析器是否产出。
          if (value !== undefined && value.byteLength > 0) activity?.pulse()
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            activity?.pulse()
            observeQueueComment(line)
            for (const chunk of processQoderStreamLine(line, state)) {
              observeTerminal(chunk)
              if (firstContentAt === null && chunk.type.endsWith('-delta')) firstContentAt = Date.now()
              yielded = true
              yield chunk
            }
            if (state.finished) return
          }
        }
        buffer += decoder.decode()
        if (buffer.trim() !== '') {
          for (const line of buffer.split('\n')) {
            observeQueueComment(line)
          for (const chunk of processQoderStreamLine(line, state)) {
            observeTerminal(chunk)
            if (firstContentAt === null && chunk.type.endsWith('-delta')) firstContentAt = Date.now()
              yielded = true
              yield chunk
            }
          }
        }
        if (state.finished) return
        // 没有终止事件的流是被截断的回复，不是一份完整答案。
        assertQoderStreamComplete(state)
        for (const chunk of closeQoderStream(state)) {
          observeTerminal(chunk)
          if (firstContentAt === null && chunk.type.endsWith('-delta')) firstContentAt = Date.now()
          yielded = true
          yield chunk
        }
        return
      } catch (error) {
        timingOutcome = signal.aborted ? 'aborted' : 'error'
        if (!yielded && error instanceof LlmError) {
          if (await handlePreContentFailure(error, response.headers)) {
            emitTiming('error')
            continue
          }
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
            promptCacheActivityStore('qoder').record(options.sessionId, promptTokens, requestStartedAt, cachePolicy.ttlMs)
          }
          if (options.sessionId !== undefined) recordCacheWarmupUsage({
            sessionId: options.sessionId, provider: 'qoder',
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
        void reader.cancel().catch(() => undefined)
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
      if (finishStage !== null && currentRequestSetId !== undefined) {
        void this.business.finish(currentRequestSetId, picked.credentials, fetchFn, finishStage)
      }
      const lease = queueLease
      queueLease = undefined
      void lease?.finish()
    }
  }
}

export { clearCachedQoderModelCatalog, PROVIDER_ID, PROVIDER_NAME }
