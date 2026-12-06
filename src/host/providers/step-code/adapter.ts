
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
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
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
import { outputReservation } from '../../common/output-reservation.ts'
import { sharedPrefixGroupKey, withStaticPrefixOrdering } from '../../common/prefix-stability.ts'
import { promptCachePolicyOf, type PromptCacheOverride } from '../../common/prompt-cache-policy.ts'
import { fetchWithPrefixCoordination, PrefixRequestCoordinator } from '../../common/prefix-request-coordinator.ts'
import { requestImageTargetOrOriginal, type AttachmentImageReader } from '../../common/request-images.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { NOISE_FLOOR_TOKENS, promptTokensOf, type StepCodeCacheUsage } from './cache-stats.ts'
import { promptCacheActivityStore } from '../../common/cache-activity.ts'
import { evaluateCacheHint } from '../../common/cache-hint.ts'
import { orderAffinityCandidates, remainingQuotaShare } from '../../common/cache-affinity.ts'
import type { AccountSelectionHint } from '../../common/account-pool.ts'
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

/**
 * 刻意不在集合里：AUTH（被拒的 Key 每次都一样，而它只能重新授权）、
 * PROVIDER_ERROR（400 或套餐拒绝）、ABORTED（调用方自己取消）。
 */
export const STEP_CODE_RETRY_POLICY_CONFIG: {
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
  STEP_CODE_RETRY_POLICY_CONFIG,
  'dsh-chatgpt-subscription.step-code.retry',
)

/** 上游没有给 `Retry-After` 时，一次 429 按 5 分钟冷却。 */
export const STEP_CODE_POOL_COOLDOWN_MS = 5 * 60 * 1000

/**
 * 目录缓存 → 能力行。
 * `client.ts` 的缓存装的是 `StepCodeCatalogEntry`（**只含端点真的报了的字段**），
 * 而请求面与设置面要的是 `model-catalog.ts` 的 `StepCodeModelEntry`。
 */
export function stepCodeModelCatalogFrom(
  entries: readonly StepCodeCatalogEntry[],
): StepCodeModelEntry[] {
  return parseStepCodeModelListing(entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    ...(entry.modelType === undefined ? {} : { model_type: entry.modelType }),
    ...(entry.maxInputTokens === undefined ? {} : { max_input_tokens: entry.maxInputTokens }),
    // 真实输出上限：端点报了就带走，没报就没有（窗口不是上限）。
    ...(entry.maxOutputTokens === undefined ? {} : { max_output_tokens: entry.maxOutputTokens }),
    ...(entry.reasoning === undefined ? {} : { enable_reason: entry.reasoning }),
    ...(entry.vision === undefined ? {} : { enable_vision_input: entry.vision }),
    reasoning_effort_support_list: entry.efforts,
    description: entry.description,
  })))
}

/**
 * 这个部署能调的模型：**进程内缓存优先、随包目录兜底，请求路径上绝不联网**。
 *
 * 实时目录只由 `/catalog/refresh` 与登录/adopt 产生（见 `routes.ts`），
 * 卡片打开时就能把它同步好；让每一次模型解析都去打上游只会把设置页变成一条压测。
 */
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

/**
 * 本进程累计的缓存用量。
 * 写成模块级而不是适配器实例级，是因为契约里的 `StepCodeStatusDto.cacheStats` 说的是
 * 「本进程累计」：设置路由读的就是这一份，而适配器与路由之间除了 index 的装配块之外
 */
let cacheTotals: StepCodeCacheTotals = {
  promptTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  requests: 0,
}

/**
 * 记下一次请求的用量（流读到终止帧之后调用）。
 *
 * 口径全部借自 `cache-stats.ts` 的 {@link promptTokensOf}——它是本线路对
 * 「聚合 prompt = 未命中 + 缓存读入 + 缓存写入」的唯一写法，这里不再复述一遍。
 */
export function rememberStepCodeCacheUsage(usage: StepCodeCacheUsage): void {
  cacheTotals = {
    promptTokens: cacheTotals.promptTokens + promptTokensOf(usage),
    cacheReadTokens: cacheTotals.cacheReadTokens + (usage.cacheReadTokens ?? 0),
    cacheWriteTokens: cacheTotals.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    requests: cacheTotals.requests + 1,
  }
}

/**
 * 卡片要的那份切片；**尚无样本时返回 undefined**。
 *
 * 「还没有样本」与「样本全都没命中」必须能被区分：契约里 `cacheStats` 是可选的，
 * 客户端把缺失渲染成占位符、把 0 渲染成真实的 0%，所以这里绝不下发一个全 0 的对象。
 */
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

/**
 * Step Code（Step Plan 订阅）线路的 LlmAdapter 实现。
 *
 * 请求面只有一个：四条 profile 全部走 OpenAI Chat Completions（官方
 * `STEP_MODEL_API = "openai-completions"` 对所有模型一视同仁），所以本文件里
 * **没有**协议面判定——而 region 也不在这里拼，URL 由 `client.ts` 从凭据的 profile 得出。
 */
export class StepCodeAdapter extends LlmAdapter {
  // 显式声明而不是构造函数参数属性：Node 的类型擦除加载器不接受参数属性。
  private readonly store: StepCodeCredentialStore
  private readonly modelSettings: StepCodeModelSettingsStore
  private readonly preferences: StepCodePreferenceStore | undefined
  private readonly accountPool: StepCodeAccountPool | null
  private readonly options: StepCodeAdapterOptions
  /** 辅助请求（压缩摘要等）不带档位，靠这里沿用主回合的档位，否则请求体与缓存前缀不一致。 */
  private readonly effortMemory = new SessionEffortMemory()

  constructor(
    store: StepCodeCredentialStore = new StepCodeCredentialStore(),
    modelSettings: StepCodeModelSettingsStore = new StepCodeModelSettingsStore(),
    preferences?: StepCodePreferenceStore,
    options: StepCodeAdapterOptions = {},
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

  private settings(): Promise<StepCodeModelSettings> {
    return this.preferences === undefined
      ? this.modelSettings.read()
      : Promise.resolve(this.preferences.status())
  }

  /** 这个部署的目录行（缓存优先，请求路径不联网）。 */
  private catalog(profile: StepCodeProfile | undefined): readonly StepCodeModelEntry[] {
    return cachedStepCodeModelCatalog(profile)
  }

  /**
   * 这一行请求用哪份凭据。
   *
   * 有池时轮转；没有池时读单凭据存储（无头 host 与测试的形态）。
   * 两条路径都**不刷新**：Step 的 api_key 永不过期，号池的 refresh 钩子恒抛
   * `StepCodeCredentialRefreshError`，所以这里不存在「刷新失败后再试一次」的分支。
   */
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
    const settings = await this.settings()
    if (settings.enabled === false) return []
    const picked = await this.credentialFor().catch(() => null)
    if (picked === null) return []
    const available = this.catalog(picked.credentials.profile)
    // 缺省或空数组 = 不过滤（全选），非空 = 显式选择。见 token-store 的同一段注释。
    const selected = settings.enabledModelIds ?? []
    const noFilter = selected.length === 0
    return available
      .filter((model) => noFilter || selected.includes(model.id))
      .map((model) => ({
        provider: prov,
        id: model.id,
        name: model.name,
        inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
      }))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settings()
    const picked = await this.credentialFor().catch(() => null)
    const catalog = this.catalog(picked?.credentials.profile)
    const entry = resolveStepCodeModel(model, catalog)
    const override = settings.contextWindowOverrides[model]
    const contextWindow = typeof override === 'number' && Number.isFinite(override) && override > 0
      ? override
      : defaultContextWindowFor(model, catalog)
    const efforts = entry.reasoningEfforts
    const configured = settings.defaultReasoningEffort ?? defaultStepCodeReasoningEffort(model)
    const defaultEffortId = configured !== null && configured !== undefined && efforts.includes(configured)
      ? ReasoningEffortId(configured)
      : undefined
    // 上下文窗口是「能读多少」，不是「能写多少」：拿它当输出上限，等于替上游
    // 编一个上限出来。而且这份元数据会**一路走到 wire**——宿主在调用方没指定
    // 时会用它填请求的 maxTokens（DSH 的 resolveCallWithInfo），所以窗口派生的
    // 值放进来，最终就是每个请求都带着一个编出来的上限。
    const declaredCap = declaredMaxOutputTokensFor(model, catalog)
    return {
      provider,
      id: model,
      name: entry.name,
      inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
      toolUpdate: 'in-history',
      context: { contextWindow: contextWindow > 0 ? contextWindow : defaultContextWindowFor(model, catalog) },
      ...(declaredCap === undefined
        ? {}
        : outputReservation(contextWindow > 0 ? contextWindow : defaultContextWindowFor(model, catalog), declaredCap)),
      // 空梯子 = 该模型不接受 reasoning_effort，这时**不**声明 reasoning 段，
      // 让 DSH 知道它没有可调档位，而不是给它一个空的档位表。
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
   * 一次请求的完整往返：选账号 → 定目录行 → 发 → 解析流。
   *
   * 账号轮转的循环只有一处：一次 429 或一次 AUTH 会把那个账号移出本次请求，
   * 由另一个账号来发**同一份**请求体。没有池时这个循环只跑一次。
   */
  private async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    const settings = await this.settings()
    const normalized = withStaticPrefixOrdering('step-code', normalizeGenerateOptions(options), this.options.promptCache)
    // 顺序反了，预算量的是**存储字节**：一张 5 MB 的截图会被算成 ~6.7 MB 的 base64，
    // 于是「缩放后其实只有 ~350 KB、装得下」的图被当成超限而丢掉。
    const images = await resolveRequestImages(normalized, this.options.attachments, signal)
    const requestOptions = offloadOldestStepCodeRequestImages(normalized, images)

    const tried = new Set<string>()
    let response: Response | undefined
    let url = ''
    const affinity = await this.cacheAffinityHint(requestOptions)
    let picked = await this.credentialFor(tried, affinity)

    while (true) {
      if (picked.accountId !== null) tried.add(picked.accountId)
      const catalog = this.catalog(picked.credentials.profile)
      const entry = resolveStepCodeModel(options.model, catalog)
      // 请求体与输出上限口径全部来自 mapper；本文件不拼字段。
      // **wire 上的输出上限只有两种来源**：调用方自己要的，或目录**真实**声明的 cap。
      // 上下文窗口是 host 元数据（压缩与溢出判断），不是上游的输出上限——
      // 把它当 wire 默认发出去，就是拿一个自己编的数去限上游，所以这里不再传它。
      const body = JSON.stringify(buildChatRequest(
        requestOptions,
        images,
        stepCodeRequestOptionsFor(entry, {
          cacheRequestParams: settings.cacheRequestParams,
        }),
      ))
      url = stepChatCompletionsUrl(picked.credentials.profile)

      try {
        const cachePolicy = promptCachePolicyOf('step-code', this.options.promptCache)
        const groupKey = cachePolicy.coldStart === 'off'
          ? undefined
          : sharedPrefixGroupKey('step-code', requestOptions, picked.credentials.profile, picked.accountId ?? 'legacy')
        response = await fetchWithPrefixCoordination(
          fetchWithContextBudgetRecovery(fetchFn),
          stepPrefixRequests,
          groupKey,
          cachePolicy.coldStart === 'warm' ? cachePolicy.ttlMs : undefined,
          url,
          {
            method: 'POST',
            headers: streamHeadersFor(picked.credentials),
            body,
            // 空闲看门狗拥有这个 deadline：它在出字时重置，所以一次又长又活跃的生成
            // 不会被一个墙钟上限砍断。
            signal,
          },
        )
        // Headers are transport activity: the streaming idle budget starts at
        // the hand-off, so a slow prefill is not spent from it.
        activity?.pulse()
      } catch (error) {
        if (signal.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
        throw new LlmError(
          t('sc.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }),
          'TRANSPORT',
          { cause: error },
        )
      }

      if (response.ok) break

      const detail = await response.text().catch(() => '')
      // 错误分类**只在 mapper 里**，本文件不再写第二份：两份分类器一定会漂。
      const failure = classifyStepCodeFailure(response.status, detail.slice(0, 600))

      if (picked.accountId !== null && this.accountPool !== null) {
        if (failure.code === 'RATE_LIMIT') {
          const after = retryAfterMs(response.headers)
          await this.accountPool
            .markCooldown(picked.accountId, after ?? STEP_CODE_POOL_COOLDOWN_MS, PROVIDER_NAME + ' 429：上游限流或额度用尽')
            .catch(() => undefined)
          if (await this.accountPool.hasAnotherAvailableAccount(tried)) {
            picked = await this.credentialFor(tried, affinity)
            continue
          }
        } else if (failure.code === 'AUTH') {
          // 凭据被拒是**这个账号**的事：保留它（重新授权才恢复），把它移出本次请求。
          // 本线路没有刷新链，所以这里绝不试图「刷新一次再试」。
          await this.accountPool.markAuthFailed(picked.accountId, failure.message).catch(() => undefined)
          if (await this.accountPool.hasAnotherAvailableAccount(tried)) {
            picked = await this.credentialFor(tried, affinity)
            continue
          }
        }
      }

      throw failure
    }

    if (response === undefined) throw new LlmError(t('sc.noResponse', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
    if (response.body === null) throw new LlmError(t('sc.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createStreamState()
    let buffer = ''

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
          for (const chunk of processStreamLine(line, state)) yield chunk
          if (state.finished) return
        }
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') {
        for (const line of buffer.split('\n')) {
          for (const chunk of processStreamLine(line, state)) yield chunk
        }
      }
      if (state.finished) return
      // 没有终止事件的流是被截断的回复，不是一份完整答案。
      assertStreamComplete(state)
      for (const chunk of closeStream(state)) yield chunk
    } finally {
      // 缓存用量在这里记账：流的末端是唯一同时知道「这次请求有没有用量帧」的地方，
      // 而没有用量帧的一拍不计入样本（否则 `requests` 会把没报用量的请求算进来）。
      if (state.sawUsage) {
        rememberStepCodeCacheUsage({
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          cacheReadTokens: state.cacheReadTokens,
          cacheWriteTokens: state.cacheWriteTokens,
        })
        stepCacheActivity.record(options.sessionId, promptTokensOf({
          inputTokens: state.inputTokens,
          outputTokens: state.outputTokens,
          cacheReadTokens: state.cacheReadTokens,
          cacheWriteTokens: state.cacheWriteTokens,
        }))
      }
      void reader.cancel().catch(() => undefined)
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
