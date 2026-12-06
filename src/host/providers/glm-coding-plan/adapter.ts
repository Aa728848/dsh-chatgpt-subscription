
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
import { t } from '../../common/i18n/index.ts'
import { localizedProviderName } from '../../common/i18n/index.ts'
import type {} from '@deepseek-ai/dsh-attachment'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import {
  LlmError,
  normalizeGenerateOptions,
  type GenerateOptions as NormalizedGenerateOptions,
} from '../../common/llm-compat.ts'
import { wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import {
  offloadOldestRequestImages,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  normalizeRegion,
} from './types.ts'
import {
  GLM_MODEL_CATALOG,
  canonicalGlmModelId,
  canonicalGlmModelIds,
  canonicalGlmModelOverrideKeys,
  modelsForRegion,
  resolveGlmModel,
  type GlmCatalogWire,
  type GlmModelEntry,
} from './model-catalog.ts'
import {
  buildGlmAnthropicRequest,
  assertGlmStreamComplete,
  glmAnthropicHeaders,
  glmAnthropicUrl,
  glmStreamHasContent,
  glmUpstreamError,
  closeGlmAnthropicStream,
  createGlmAnthropicStreamState,
  processGlmAnthropicStreamLine,
} from './mapper-anthropic.ts'
import {
  assertStreamComplete,
  buildChatRequest,
  chatCompletionsUrl,
  classifyGlmOpenAiFailure,
  closeStream,
  createStreamState,
  glmOpenAiHeaders,
  processStreamLine,
} from './mapper-openai.ts'
import { getCachedCatalog } from './client.ts'
import {
  GlmCodingPlanCredentialStore,
  GlmCodingPlanModelSettingsStore,
  type GlmCodingPlanCredentials,
  type GlmCodingPlanModelSettings,
  type GlmCodingPlanPreferenceStore,
} from './token-store.ts'
import type { GlmCodingPlanAccountPool } from './account-pool.ts'
import type { GlmRegion, GlmWire } from '../../../shared/glm-coding-plan-contracts.ts'

/**
 * 这条路由的瞬时故障重试策略。
 */
export const GLM_CODING_PLAN_RETRY_POLICY_CONFIG: {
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
  GLM_CODING_PLAN_RETRY_POLICY_CONFIG,
  'dsh-chatgpt-subscription.glm-coding-plan.retry',
)

/** 上游没有给 `Retry-After`、正文也没有重置时刻时，一次冷却按多久算。 */
export const GLM_POOL_COOLDOWN_MS = 5 * 60 * 1000

/**
 * 从一份 429 正文里取窗口重置时刻（Unix 毫秒）。
 *
 * 它**不做分类**——分类是两个 mapper 各自唯一的一份，本文件只取一个时间：
 * 「这个账号要到什么时候才能再用」是号池需要的，而「这是不是限流」不是。
 */
export function readGlmResetAt(body: unknown): number | undefined {
  const pick = (value: unknown): number | undefined => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
    if (typeof value === 'string' && value.trim() !== '') {
      const numeric = Number(value)
      if (Number.isFinite(numeric) && numeric > 0) return numeric
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? parsed : undefined
    }
    return undefined
  }
  if (typeof body !== 'object' || body === null) return undefined
  const record = body as Record<string, unknown>
  for (const key of ['resetTime', 'nextResetTime', 'resetAt', 'resetsAt', 'reset_time', 'next_reset_time']) {
    const found = pick(record[key])
    if (found !== undefined) return found > 10_000_000_000 ? found : found * 1000
  }
  const data = typeof record.data === 'object' && record.data !== null
    ? record.data as Record<string, unknown>
    : undefined
  if (data !== undefined && data !== record) return readGlmResetAt(data)
  return undefined
}

/**
 * 一次 429 该不该冷却这个账号、冷却多久。
 *
 * 判据是**状态码 429**，而不是错误码：冻结的 `ERROR_CODE` 表里七条 429 中五条是额度类，
 * 它们分别映射到 `QUOTA` / `PROVIDER_ERROR`，只认 `code === 'RATE_LIMIT'` 会让
 * 「窗口已用尽」永远走不到冷却这一步——而那恰恰是最需要冷却的场景。
 */
export function glmCooldownDecision(input: {
  status: number
  headers?: Headers
  body?: unknown
}): { cooldown: boolean; durationMs: number; reason: string } {
  if (input.status !== 429) return { cooldown: false, durationMs: 0, reason: '' }
  const resetsAt = readGlmResetAt(input.body)
  if (resetsAt !== undefined) {
    const durationMs = Math.max(30_000, resetsAt - Date.now())
    return { cooldown: true, durationMs, reason: t('glm.cooldownUntilReset', { provider: PROVIDER_NAME, at: new Date(resetsAt).toISOString() }) }
  }
  const after = input.headers === undefined ? undefined : retryAfterMs(input.headers)
  if (after !== undefined && after > 0) {
    return { cooldown: true, durationMs: after, reason: t('glm.cooldownRetryAfter', { provider: PROVIDER_NAME, seconds: Math.ceil(after / 1000) }) }
  }
  return { cooldown: true, durationMs: GLM_POOL_COOLDOWN_MS, reason: t('glm.cooldownNoReset', { provider: PROVIDER_NAME }) }
}

/**
 * 一次请求的线路形状：URL、请求头、请求体，以及它走了哪个协议面。
 *
 * 做成一个**纯函数**而不是把构建过程埋进流里，是为了「两个 mapper 按 wire 正确路由」
 * 与「ladder 正确传入」这两条验收点能被直接断言：它们是这个函数的输出，不是
 * 一次网络往返的副产品。
 */
export interface GlmRequestPlan {
  /** 实际走的协议面；调用方据此选流解析器。 */
  wire: GlmWire
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/**
 * 目录里没有转录过的模型：拒绝，而不是替它挑一个面。
 */
function requireWire(modelId: string, entry: GlmModelEntry): GlmWire {
  const wire: GlmCatalogWire = entry.wire
  if (wire === 'anthropic' || wire === 'openai') return wire
  throw new LlmError(
    PROVIDER_NAME + ' 的模型目录里没有 ' + modelId + ' 的协议声明，无法选择调用面。'
    + '请在设置页刷新模型目录；若这是上游新增的模型，本插件还没记录它走哪个面。',
    'NOT_FOUND',
  )
}

/**
 * 构造一次请求。**不联网、不读设置**，所以可以被单独测。
 *
 * @param options - harness 归一化后的会话。
 * @param request - 区域、目录行、已读图片与环境覆盖。
 */
export function buildGlmRequestPlan(
  options: NormalizedGenerateOptions,
  request: {
    region: GlmRegion
    entry: GlmModelEntry
    images?: ResolvedRequestImages
    env?: NodeJS.ProcessEnv
  },
): GlmRequestPlan {
  const wire = requireWire(options.model, request.entry)
  // 认证头由调用方在拿到真实 Coding Plan Key 之后补上（两个 mapper 的头构造都需要它），
  // 所以这里只决定**发哪个面、发什么体**，不碰凭据。
  if (wire === 'anthropic') {
    return {
      wire,
      url: glmAnthropicUrl(request.region, request.env),
      headers: { accept: 'text/event-stream' },
      body: buildGlmAnthropicRequest(options, {
        ladder: request.entry.reasoningEfforts,
        // 「能不能关思考」也是逐模型事实：官方规则集里 GLM-5.2 / GLM-5-Turbo 的
        thinkingDisableable: request.entry.thinkingDisableable,
        ...(request.images === undefined ? {} : { images: request.images }),
        defaultMaxTokens: request.entry.defaultMaxTokens,
        replayScope: {
          provider: PROVIDER_ID,
          route: PROVIDER_ID,
          model: options.model,
        },
      }),
    }
  }
  return {
    wire,
    url: chatCompletionsUrl(request.region, request.env),
    headers: { accept: 'text/event-stream' },
    body: buildChatRequest(options, request.images, {
      reasoningEfforts: request.entry.reasoningEfforts,
      supportsImages: request.entry.supportsImages,
      defaultMaxTokens: request.entry.defaultMaxTokens,
    }),
  }
}

export interface GlmCodingPlanAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  accountPool?: GlmCodingPlanAccountPool
}

/**
 * GLM（ZCode 账号）线路的 LlmAdapter 实现。
 *
 * 目录在进程内缓存优先：请求路径上不去打上游拉目录（那会让每一次请求都多一个往返，
 * 而且卡片打开时就能把目录同步好），实时目录只作为 `/catalog/refresh` 的产物存在。
 */
export class GlmCodingPlanAdapter extends LlmAdapter {
  // 显式声明而不是构造函数参数属性：Node 的类型擦除加载器不接受参数属性。
  private readonly store: GlmCodingPlanCredentialStore
  private readonly modelSettings: GlmCodingPlanModelSettingsStore
  private readonly preferences: GlmCodingPlanPreferenceStore | undefined
  private readonly accountPool: GlmCodingPlanAccountPool | null
  private readonly options: GlmCodingPlanAdapterOptions
  /** 辅助请求（压缩摘要等）不带档位，靠这里沿用主回合的档位，否则请求体与缓存前缀不一致。 */
  private readonly effortMemory = new SessionEffortMemory()
  private catalogRegionSnapshot: {
    revision: number
    selectedAccountId: string | null
    region: Promise<GlmRegion | null>
  } | undefined

  constructor(
    store: GlmCodingPlanCredentialStore = new GlmCodingPlanCredentialStore(),
    modelSettings: GlmCodingPlanModelSettingsStore = new GlmCodingPlanModelSettingsStore(),
    preferences?: GlmCodingPlanPreferenceStore,
    options: GlmCodingPlanAdapterOptions = {},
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

  private settings(): Promise<GlmCodingPlanModelSettings> {
    return this.preferences === undefined
      ? this.modelSettings.read()
      : Promise.resolve(this.preferences.status())
  }

  /**
   * 这个部署能调的模型。
   *
   * 进程内缓存优先、随包目录兜底：**请求路径上绝不联网**。
   * 实时目录只由 `/catalog/refresh` 与连接测试拉取，落进 `client.ts` 的缓存。
   */
  private catalog(region: GlmRegion): GlmModelEntry[] {
    const cached = getCachedCatalog(region)
    return cached.length > 0 ? cached : modelsForRegion(region, GLM_MODEL_CATALOG)
  }

    /**
     * 模型目录只需要区域，不需要一把可发请求的凭据。
     */
  private catalogRegion(settings: GlmCodingPlanModelSettings): Promise<GlmRegion | null> {
    const pool = this.accountPool
    if (pool === null) return this.readCatalogRegion(settings).catch(() => null)
    const revision = pool.currentIdentityRevision()
    const selectedAccountId = settings.selectedAccountId
    const cached = this.catalogRegionSnapshot
    if (cached !== undefined
      && cached.revision === revision
      && cached.selectedAccountId === selectedAccountId) {
      return cached.region
    }
    const snapshot = {
      revision,
      selectedAccountId,
      region: this.readCatalogRegion(settings).catch(() => null),
    }
    this.catalogRegionSnapshot = snapshot
    void snapshot.region.then((region) => {
      if (region === null && this.catalogRegionSnapshot === snapshot) {
        this.catalogRegionSnapshot = undefined
      }
    })
    return snapshot.region
  }

  private async readCatalogRegion(settings: GlmCodingPlanModelSettings): Promise<GlmRegion | null> {
    if (this.accountPool === null) {
      return (await this.store.read())?.codingPlan.region ?? null
    }
    const data = await this.accountPool.read()
    // 与 getCredentialAccount 一样，目录元数据不因请求冷却而消失；已经明确鉴权
    // 失败的账号则不用于决定区域。GLM 不主动刷新 Coding Plan Key，因此无需为了
    const usable = data.accounts.filter((account) => account.authStatus === undefined || account.authStatus === 'ok')
    const selected = usable.find((account) => account.id === settings.selectedAccountId)
      ?? usable.find((account) => account.id === data.activeAccountId)
      ?? usable.find((account) => account.isPrimary)
      ?? usable[0]
    return selected?.credentials.codingPlan.region ?? null
  }

  /**
   * 这一行请求用哪份凭据。
   *
   * 有池时轮转；没有池时读单凭据存储（无头 host 与测试的形态）。
   * 两条路径都不主动刷新：Coding Plan Key 不声明失效时刻（见 account-pool 的 needsRefresh）。
   */
  private async credentialFor(
    excludeIds?: ReadonlySet<string>,
  ): Promise<{ accountId: string | null; credentials: GlmCodingPlanCredentials }> {
    const fetchFn = this.options.fetchFn ?? fetch
    if (this.accountPool !== null) {
      const effective = await this.accountPool.getEffectiveCredential(excludeIds, fetchFn)
      return { accountId: effective.account.id, credentials: effective.credentials }
    }
    const stored = await this.store.read()
    if (stored === null) {
      throw new LlmError(
        '还没有登录 ' + PROVIDER_NAME + ' 账号。请在设置页点击登录，或先在 ZCode 客户端登录后使用 adopt。',
        'MISSING_CREDENTIAL',
      )
    }
    return { accountId: null, credentials: stored }
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.settings()
    if (settings.enabled === false || settings.enabledModelIds.length === 0) return []
    const region = await this.catalogRegion(settings)
    if (region === null) return []
    const available = this.catalog(region)
    const enabled = new Set(canonicalGlmModelIds(settings.enabledModelIds, available))
    return available
      .filter((model) => model.wire !== null && enabled.has(model.id))
      .map((model) => ({
        provider: prov,
        id: model.id,
        name: model.name,
        inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
      }))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('glm.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settings()
    const region: GlmRegion = await this.catalogRegion(settings) ?? 'intl'
    const catalog = this.catalog(region)
    const entry = resolveGlmModel(model, catalog)
    const override = canonicalGlmModelOverrideKeys(settings.contextWindowOverrides, catalog)[
      canonicalGlmModelId(model, catalog)
    ]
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
      toolUpdate: 'in-history',
      context: { contextWindow: contextWindow > 0 ? contextWindow : entry.defaultContextWindow },
      ...outputReservation(contextWindow > 0 ? contextWindow : entry.defaultContextWindow, entry.defaultMaxTokens),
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
   * 一次请求的完整往返：选账号 → 定协议面 → 发 → 解析流。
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
    const requestOptions = offloadOldestRequestImages(normalizeGenerateOptions(options))
    const images = await resolveRequestImages(requestOptions, this.options.attachments, signal)

    const tried = new Set<string>()
    let response: Response | undefined
    let plan: GlmRequestPlan | undefined
    let picked = await this.credentialFor(tried)

    while (true) {
      if (picked.accountId !== null) tried.add(picked.accountId)
      const region = normalizeRegion(picked.credentials.codingPlan.region) ?? 'intl'
      plan = buildGlmRequestPlan(requestOptions, {
        region,
        entry: resolveGlmModel(options.model, this.catalog(region)),
        images,
      })
      const key = picked.credentials.codingPlan.codingPlanKey
      const headers = plan.wire === 'anthropic'
        ? glmAnthropicHeaders(key, plan.headers)
        : glmOpenAiHeaders(key, plan.headers)
      const body = JSON.stringify(plan.body)

      try {
        response = await fetchWithContextBudgetRecovery(fetchFn)(plan.url, {
          method: 'POST',
          headers,
          body,
          // 空闲看门狗拥有这个 deadline：它在出字时重置，所以一次又长又活跃的生成
          // 不会被一个墙钟上限砍断。
          signal,
        })
        // Headers are transport activity: the streaming idle budget starts at
        // the hand-off, so a slow prefill is not spent from it.
        activity?.pulse()
      } catch (error) {
        if (signal.aborted) throw new LlmError(t('glm.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED', { cause: error })
        throw new LlmError(
          t('glm.requestFailed', { provider: PROVIDER_NAME, detail: error instanceof Error ? error.message : String(error) }),
          'TRANSPORT',
          { cause: error },
        )
      }

      if (response.ok) break

      const detail = await response.text().catch(() => '')
      let parsedBody: unknown
      try {
        parsedBody = JSON.parse(detail) as unknown
      } catch {
        parsedBody = detail
      }
      // 错误分类**只在 mapper 里**，本文件不再写第二份：两份分类器一定会漂。
      const failure = plan.wire === 'anthropic'
        ? glmUpstreamError({ status: response.status, body: parsedBody })
        : classifyGlmOpenAiFailure(response.status, detail.slice(0, 600), response.headers)

      if (picked.accountId !== null && this.accountPool !== null) {
        const decision = glmCooldownDecision({ status: response.status, headers: response.headers, body: parsedBody })
        if (decision.cooldown) {
          await this.accountPool.markCooldown(picked.accountId, decision.durationMs, decision.reason)
            .catch(() => undefined)
          if (await this.accountPool.hasAnotherAvailableAccount(tried)) {
            picked = await this.credentialFor(tried)
            continue
          }
        } else if (failure.code === 'AUTH') {
          // 凭据被拒是**这个账号**的事：保留它（重新登录才恢复），把它移出本次请求。
          await this.accountPool.markAuthFailed(picked.accountId, failure.message).catch(() => undefined)
          if (await this.accountPool.hasAnotherAvailableAccount(tried)) {
            picked = await this.credentialFor(tried)
            continue
          }
        }
      }

      throw failure
    }

    const settled = plan!
    if (response === undefined) throw new LlmError(t('glm.noResponse', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
    if (response.body === null) throw new LlmError(t('glm.emptyBody', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    if (settled.wire === 'anthropic') {
      const state = createGlmAnthropicStreamState({
        provider: PROVIDER_ID,
        route: PROVIDER_ID,
        model: options.model,
      })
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
            for (const chunk of processGlmAnthropicStreamLine(line, state)) yield chunk
            if (state.finished) return
          }
        }
        buffer += decoder.decode()
        if (buffer.trim() !== '') {
          for (const line of buffer.split('\n')) {
            for (const chunk of processGlmAnthropicStreamLine(line, state)) yield chunk
          }
        }
        if (state.finished) return
        // 没有终止事件就结束的流是被截断的回复，不是一份完整答案。
        if (!glmStreamHasContent(state)) {
          throw new LlmError(t('glm.anthropicEmpty', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
        }
        assertGlmStreamComplete(state)
        for (const chunk of closeGlmAnthropicStream(state)) yield chunk
      } finally {
        void reader.cancel().catch(() => undefined)
      }
      return
    }

    const state = createStreamState()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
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
      assertStreamComplete(state)
      for (const chunk of closeStream(state)) yield chunk
    } finally {
      void reader.cancel().catch(() => undefined)
    }
  }
}
