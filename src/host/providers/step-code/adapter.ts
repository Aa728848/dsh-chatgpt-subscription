import {
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { t } from '../../common/i18n/index.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import {
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  type StreamActivity,
} from '../../common/idle-watchdog.ts'
import {
  LlmError,
  normalizeGenerateOptions,
  type GenerateOptions as NormalizedGenerateOptions,
} from '../../common/llm-compat.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { evaluateCacheHint } from '../../common/cache-hint.ts'
import { orderAffinityCandidates, remainingQuotaShare } from '../../common/cache-affinity.ts'
import type { AccountSelectionHint } from '../../common/account-pool.ts'
import {
  DEFAULT_REGIONAL_POOL_COOLDOWN_MS,
  RegionalSubscriptionAdapterBase,
  buildResolvedRegionalModelInfo,
  consumeSseStream,
  createRegionalRetryPolicyConfig,
  fetchWithAccountRotation,
  requireResponseBody,
  toRegionalModelInfo,
} from '../_shared/regional-adapter.ts'
import { NOISE_FLOOR_TOKENS, promptTokensOf, type StepCodeCacheUsage } from './cache-stats.ts'
import {
  getCachedStepModelCatalog,
  getCachedStepQuotaFor,
  stepChatCompletionsUrl,
  stepCodeModelHeaders,
  type StepCodeCatalogEntry,
  type StepCodeUpstreamCredential,
} from './client.ts'
import {
  STEP_CODE_MODEL_CATALOG,
  catalogSize,
  declaredMaxOutputTokensFor,
  defaultContextWindowFor,
  defaultStepCodeReasoningEffort,
  parseStepCodeModelListing,
  resolveStepCodeModel,
  type StepCodeModelEntry,
} from './model-catalog.ts'
import {
  assertStreamComplete,
  buildChatRequest,
  classifyStepCodeFailure,
  closeStream,
  createStreamState,
  offloadOldestStepCodeRequestImages,
  processStreamLine,
  resolveRequestImages,
  stepCodeRequestOptionsFor,
} from './mapper.ts'
import {
  StepCodeCredentialStore,
  StepCodeModelSettingsStore,
  type StepCodeModelSettings,
  type StepCodePreferenceStore,
} from './token-store.ts'
import type { StepCodeAccountPool } from './account-pool.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'
import type {
  StepCodeCacheStatsDto,
  StepCodeProfile,
} from '../../../shared/step-code-contracts.ts'

/** 瞬时故障重试策略（AUTH / PROVIDER_ERROR / ABORTED 刻意排除）。 */
export const STEP_CODE_RETRY_POLICY_CONFIG: {
  mode: 'normal'
  maxRetries: number
  retryableCodes: string[]
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number }
} = createRegionalRetryPolicyConfig()

const RETRY_POLICY = resolveRetryPolicy(
  STEP_CODE_RETRY_POLICY_CONFIG,
  'dsh-chatgpt-subscription.step-code.retry',
)

/** 上游没有给 `Retry-After` 时，一次 429 按 5 分钟冷却。 */
export const STEP_CODE_POOL_COOLDOWN_MS = DEFAULT_REGIONAL_POOL_COOLDOWN_MS

/** 将 `client.ts` 缓存条目转换为 `model-catalog.ts` 能力行（仅透传端点真实上报的字段）。 */
export function stepCodeModelCatalogFrom(
  entries: readonly StepCodeCatalogEntry[],
): StepCodeModelEntry[] {
  return parseStepCodeModelListing(entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    ...(entry.modelType === undefined ? {} : { model_type: entry.modelType }),
    ...(entry.maxInputTokens === undefined ? {} : { max_input_tokens: entry.maxInputTokens }),
    ...(entry.maxOutputTokens === undefined ? {} : { max_output_tokens: entry.maxOutputTokens }),
    ...(entry.reasoning === undefined ? {} : { enable_reason: entry.reasoning }),
    ...(entry.vision === undefined ? {} : { enable_vision_input: entry.vision }),
    reasoning_effort_support_list: entry.efforts,
    description: entry.description,
  })))
}

/** 进程内缓存优先、随包目录兜底，请求路径上绝不联网。 */
export function cachedStepCodeModelCatalog(profile?: StepCodeProfile): readonly StepCodeModelEntry[] {
  const runtime = stepCodeModelCatalogFrom(getCachedStepModelCatalog(profile))
  return runtime.length > 0 ? runtime : STEP_CODE_MODEL_CATALOG
}

export function stepCodeCatalogSize(): number {
  return catalogSize(STEP_CODE_MODEL_CATALOG)
}

interface StepCodeCacheTotals {
  promptTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  requests: number
}

/** 进程级累计缓存用量，供设置路由直接读取。 */
let cacheTotals: StepCodeCacheTotals = {
  promptTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  requests: 0,
}

export function rememberStepCodeCacheUsage(usage: StepCodeCacheUsage): void {
  cacheTotals = {
    promptTokens: cacheTotals.promptTokens + promptTokensOf(usage),
    cacheReadTokens: cacheTotals.cacheReadTokens + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: cacheTotals.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    requests: cacheTotals.requests + 1,
  }
}

/** 尚无样本时返回 `undefined`，以便客户端区分「无样本」与「真实 0% 命中」。 */
export function readStepCodeCacheStats(): StepCodeCacheStatsDto | undefined {
  if (cacheTotals.requests === 0) return undefined
  return {
    cacheReadTokens: cacheTotals.cacheReadTokens,
    missedInputTokens: Math.max(0, cacheTotals.promptTokens - cacheTotals.cacheReadTokens),
    cacheWriteTokens: cacheTotals.cacheWriteTokens,
    requests: cacheTotals.requests,
  }
}

export interface StepCodePickedCredential {
  accountId: string | null
  credentials: StepCodeUpstreamCredential
}

function streamHeadersFor(credentials: StepCodeUpstreamCredential): Record<string, string> {
  return { ...stepCodeModelHeaders(credentials), accept: 'text/event-stream' }
}

export interface StepCodeAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  accountPool?: StepCodeAccountPool
  promptCache?: PromptCacheOverride
}

const stepPrefixRequests = new PrefixRequestCoordinator()
const stepCacheActivity = promptCacheActivityStore('step-code')

/** Step Code（Step Plan 订阅）线路的 `LlmAdapter` 实现（四条 profile 均走 OpenAI Chat Completions）。 */
export class StepCodeAdapter extends RegionalSubscriptionAdapterBase<StepCodeModelSettings> {
  // 显式声明字段以兼容 Node 类型擦除加载器。
  private readonly store: StepCodeCredentialStore
  private readonly accountPool: StepCodeAccountPool | null
  private readonly options: StepCodeAdapterOptions
  protected readonly providerName = PROVIDER_NAME
  protected readonly retryPolicy = RETRY_POLICY
  protected readonly streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS
  protected readonly streamIdleTimeoutCode = STREAM_IDLE_TIMEOUT_CODE

  constructor(
    store: StepCodeCredentialStore = new StepCodeCredentialStore(),
    modelSettings: StepCodeModelSettingsStore = new StepCodeModelSettingsStore(),
    preferences?: StepCodePreferenceStore,
    options: StepCodeAdapterOptions = {},
  ) {
    super(modelSettings, preferences)
    this.store = store
    this.options = options
    this.accountPool = options.accountPool ?? null
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image)
  }

  private catalog(profile: StepCodeProfile | undefined): readonly StepCodeModelEntry[] {
    return cachedStepCodeModelCatalog(profile)
  }

  private async credentialFor(
    excludeIds?: ReadonlySet<string>,
    selection?: AccountSelectionHint,
  ): Promise<StepCodePickedCredential> {
    const fetchFn = this.options.fetchFn ?? fetch
    if (this.accountPool !== null) {
      const effective = await this.accountPool.getEffectiveCredential(excludeIds, fetchFn, selection)
      const credentials = effective.credentials
      return {
        accountId: effective.account.id,
        credentials: {
          apiKey: credentials.access,
          profile: credentials.profile,
          ...(credentials.uid === undefined ? {} : { uid: credentials.uid }),
        },
      }
    }
    const stored = await this.store.read()
    if (stored === null) {
      throw new LlmError(
        '还没有登录 ' + PROVIDER_NAME
        + ' 账号。请在设置页点击登录、在 stepcode 客户端登录后使用导入，或粘贴一个 Platform API Key。',
        'MISSING_CREDENTIAL',
      )
    }
    return {
      accountId: null,
      credentials: {
        apiKey: stored.apiKey,
        profile: stored.profile,
        ...(stored.uid === null || stored.uid === '' ? {} : { uid: stored.uid }),
      },
    }
  }

  /** Warm-prefix account preference, inert unless a deployment proves account scope. */
  private async cacheAffinityHint(options: NormalizedGenerateOptions): Promise<AccountSelectionHint | undefined> {
    const pool = this.accountPool
    if (pool === null) return undefined
    const policy = promptCachePolicyOf('step-code', this.options.promptCache)
    if (!policy.affinity || policy.ttlMs === undefined) return undefined
    const data = await pool.read().catch(() => undefined)
    if (data === undefined || data.accounts.length < 2) return undefined
    const candidates: Array<{ id: string; warm: boolean }> = []
    const remainingShareById: Record<string, number | null> = {}
    for (const account of data.accounts) {
      const key = sharedPrefixGroupKey('step-code', options, account.credentials.profile, account.id)
      if (key === undefined || !stepPrefixRequests.isWarm(key, policy.ttlMs)) continue
      candidates.push({ id: account.id, warm: true })
      remainingShareById[account.id] = remainingQuotaShare(getCachedStepQuotaFor(account.id))
    }
    const preferAccountIds = orderAffinityCandidates({ candidates, remainingShareById })
    return preferAccountIds.length === 0 ? undefined : { preferAccountIds }
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.readSettings()
    if (settings.enabled === false) return []
    const picked = await this.credentialFor().catch(() => null)
    if (picked === null) return []
    const available = this.catalog(picked.credentials.profile)
    const selected = settings.enabledModelIds ?? []
    const noFilter = selected.length === 0
    return available
      .filter((model) => noFilter || selected.includes(model.id))
      .map((model) => toRegionalModelInfo(prov, model))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.readSettings()
    const picked = await this.credentialFor().catch(() => null)
    const catalog = this.catalog(picked?.credentials.profile)
    const entry = resolveStepCodeModel(model, catalog)
    // 仅传端点真实声明的输出上限；不能把上下文窗口误当 wire 输出上限。
    const declaredCap = declaredMaxOutputTokensFor(model, catalog)
    return buildResolvedRegionalModelInfo({
      provider,
      model,
      name: entry.name,
      supportsImages: entry.supportsImages,
      contextWindowOverride: settings.contextWindowOverrides[model],
      defaultContextWindow: defaultContextWindowFor(model, catalog),
      declaredMaxOutputTokens: declaredCap,
      efforts: entry.reasoningEfforts,
      configuredEffort: settings.defaultReasoningEffort ?? defaultStepCodeReasoningEffort(model),
    })
  }

  protected async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    const settings = await this.readSettings()
    const normalized = withStaticPrefixOrdering('step-code', normalizeGenerateOptions(options), this.options.promptCache)
    // 先缩放解析图片再按实际发送字节裁剪，避免大原图被误判超预算。
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestStepCodeRequestImages(normalized, images)
    const affinity = await this.cacheAffinityHint(requestOptions)

    const { response } = await fetchWithAccountRotation({
      pool: this.accountPool,
      signal,
      activity,
      pickAccount: (tried) => this.credentialFor(tried, affinity),
      send: async (picked) => {
        const entry = resolveStepCodeModel(options.model, this.catalog(picked.credentials.profile))
        const body = JSON.stringify(buildChatRequest(
          requestOptions,
          images,
          stepCodeRequestOptionsFor(entry, { cacheRequestParams: settings.cacheRequestParams }),
        ))
        const url = stepChatCompletionsUrl(picked.credentials.profile)
        const cachePolicy = promptCachePolicyOf('step-code', this.options.promptCache)
        const groupKey = cachePolicy.coldStart === 'off'
          ? undefined
          : sharedPrefixGroupKey('step-code', requestOptions, picked.credentials.profile, picked.accountId ?? 'legacy')
        const response = await fetchWithPrefixCoordination(
          fetchWithContextBudgetRecovery(fetchFn),
          stepPrefixRequests,
          groupKey,
          cachePolicy.coldStart === 'warm' ? cachePolicy.ttlMs : undefined,
          url,
          { method: 'POST', headers: streamHeadersFor(picked.credentials), body, signal },
        )
        return { response, attempt: undefined }
      },
      abortedMessage: () => t('sc.requestAborted', { provider: PROVIDER_NAME }),
      transportMessage: (detail) => t('sc.requestFailed', { provider: PROVIDER_NAME, detail }),
      onHttpFailure: (response, detail) => {
        const failure = classifyStepCodeFailure(response.status, detail.slice(0, 600))
        if (failure.code === 'RATE_LIMIT') {
          const after = retryAfterMs(response.headers)
          return {
            failure,
            rotation: {
              kind: 'cooldown',
              durationMs: after ?? STEP_CODE_POOL_COOLDOWN_MS,
              reason: PROVIDER_NAME + ' 429：上游限流或额度用尽',
            },
          }
        }
        if (failure.code === 'AUTH') {
          return { failure, rotation: { kind: 'auth', reason: failure.message } }
        }
        return { failure, rotation: { kind: 'none' } }
      },
    })

    const body = requireResponseBody(
      response,
      () => t('sc.noResponse', { provider: PROVIDER_NAME }),
      () => t('sc.emptyBody', { provider: PROVIDER_NAME }),
    )

    const state = createStreamState()
    try {
      yield* consumeSseStream({
        body,
        state,
        activity,
        processLine: processStreamLine,
        assertComplete: assertStreamComplete,
        closeStream,
      })
    } finally {
      if (state.sawUsage) {
        const sample: StepCodeCacheUsage = {
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          cacheReadTokens: state.cacheReadTokens,
          cacheWriteTokens: state.cacheWriteTokens,
        }
        rememberStepCodeCacheUsage(sample)
        stepCacheActivity.record(options.sessionId, promptTokensOf(sample))
      }
    }
  }
}

export function readStepCodeCacheHint(
  sessionId?: string,
  override?: PromptCacheOverride,
): { idleMs: number; totalTokens: number } | null {
  const policy = promptCachePolicyOf('step-code', override)
  if (!policy.hint) return null
  const activity = stepCacheActivity.read(sessionId)
  if (activity === undefined) return null
  const decision = evaluateCacheHint({
    now: Date.now(),
    lastActiveAt: activity.lastActiveAt,
    totalTokens: activity.totalTokens,
    ttlMs: policy.ttlMs,
    minTokensToHint: NOISE_FLOOR_TOKENS,
  })
  return decision.kind === 'hint' ? { idleMs: decision.idleMs, totalTokens: decision.totalTokens } : null
}

export { PROVIDER_ID, PROVIDER_NAME }
