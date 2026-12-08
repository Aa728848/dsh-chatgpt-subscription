import {
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { t } from '../../common/i18n/index.ts'
import type {} from '@deepseek-ai/dsh-attachment'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import {
  LlmError,
  normalizeGenerateOptions,
  type GenerateOptions as NormalizedGenerateOptions,
} from '../../common/llm-compat.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import {
  offloadOldestRequestImages,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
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

/** 这条路由的瞬时故障重试策略。 */
export const GLM_CODING_PLAN_RETRY_POLICY_CONFIG: {
  mode: 'normal'
  maxRetries: number
  retryableCodes: string[]
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number }
} = createRegionalRetryPolicyConfig()

const RETRY_POLICY = resolveRetryPolicy(
  GLM_CODING_PLAN_RETRY_POLICY_CONFIG,
  'dsh-chatgpt-subscription.glm-coding-plan.retry',
)

/** 上游没有给 `Retry-After`、正文也没有重置时刻时，一次冷却按多久算。 */
export const GLM_POOL_COOLDOWN_MS = DEFAULT_REGIONAL_POOL_COOLDOWN_MS

/** 从 429 响应正文提取窗口重置时刻（Unix 毫秒），不做错误分类。 */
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
 * 判定 429 是否冷却账号及时长。
 * 判据是 HTTP 429 本身而非 `RATE_LIMIT` 错误码，因为额度耗尽类业务码同样走 429 返回且最需要冷却。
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

/** 一次请求的纯函数路由结果：协议面、URL、基础头与请求体。 */
export interface GlmRequestPlan {
  wire: GlmWire
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

function requireWire(modelId: string, entry: GlmModelEntry): GlmWire {
  const wire: GlmCatalogWire = entry.wire
  if (wire === 'anthropic' || wire === 'openai') return wire
  throw new LlmError(
    PROVIDER_NAME + ' 的模型目录里没有 ' + modelId + ' 的协议声明，无法选择调用面。'
    + '请在设置页刷新模型目录；若这是上游新增的模型，本插件还没记录它走哪个面。',
    'NOT_FOUND',
  )
}

/** 纯函数构造一次请求（不联网、不读设置，不含认证头）。 */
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
  if (wire === 'anthropic') {
    return {
      wire,
      url: glmAnthropicUrl(request.region, request.env),
      headers: { accept: 'text/event-stream' },
      body: buildGlmAnthropicRequest(options, {
        ladder: request.entry.reasoningEfforts,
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

/** GLM（ZCode 账号）线路的 `LlmAdapter` 实现（目录缓存优先，请求路径不联网）。 */
export class GlmCodingPlanAdapter extends RegionalSubscriptionAdapterBase<GlmCodingPlanModelSettings> {
  // 显式声明字段以兼容 Node 类型擦除加载器。
  private readonly store: GlmCodingPlanCredentialStore
  private readonly accountPool: GlmCodingPlanAccountPool | null
  private readonly options: GlmCodingPlanAdapterOptions
  protected readonly providerName = PROVIDER_NAME
  protected readonly retryPolicy = RETRY_POLICY
  protected readonly streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS
  protected readonly streamIdleTimeoutCode = STREAM_IDLE_TIMEOUT_CODE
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
    super(modelSettings, preferences)
    this.store = store
    this.options = options
    this.accountPool = options.accountPool ?? null
  }

  private catalog(region: GlmRegion): GlmModelEntry[] {
    const cached = getCachedCatalog(region)
    return cached.length > 0 ? cached : modelsForRegion(region, GLM_MODEL_CATALOG)
  }

  /** 模型目录只需要区域，按账号池 revision 与选中账号缓存以避免重复读盘。 */
  private catalogRegion(settings: GlmCodingPlanModelSettings): Promise<GlmRegion | null> {
    const pool = this.accountPool
    if (pool === null) return this.readCatalogRegion(settings).catch(() => null)
    const revision = pool.currentIdentityRevision()
    const selectedAccountId = settings.selectedAccountId
    const cached = this.catalogRegionSnapshot
    if (cached !== undefined && cached.revision === revision && cached.selectedAccountId === selectedAccountId) {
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
    const usable = data.accounts.filter((account) => account.authStatus === undefined || account.authStatus === 'ok')
    const selected = usable.find((account) => account.id === settings.selectedAccountId)
      ?? usable.find((account) => account.id === data.activeAccountId)
      ?? usable.find((account) => account.isPrimary)
      ?? usable[0]
    return selected?.credentials.codingPlan.region ?? null
  }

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
    const settings = await this.readSettings()
    if (settings.enabled === false || settings.enabledModelIds.length === 0) return []
    const region = await this.catalogRegion(settings)
    if (region === null) return []
    const available = this.catalog(region)
    const enabled = new Set(canonicalGlmModelIds(settings.enabledModelIds, available))
    return available
      .filter((model) => model.wire !== null && enabled.has(model.id))
      .map((model) => toRegionalModelInfo(prov, model))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('glm.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.readSettings()
    const region: GlmRegion = await this.catalogRegion(settings) ?? 'intl'
    const catalog = this.catalog(region)
    const entry = resolveGlmModel(model, catalog)
    const override = canonicalGlmModelOverrideKeys(settings.contextWindowOverrides, catalog)[
      canonicalGlmModelId(model, catalog)
    ]
    return buildResolvedRegionalModelInfo({
      provider,
      model,
      name: entry.name,
      supportsImages: entry.supportsImages,
      contextWindowOverride: override,
      defaultContextWindow: entry.defaultContextWindow,
      declaredMaxOutputTokens: entry.defaultMaxTokens,
      efforts: entry.reasoningEfforts,
      configuredEffort: settings.defaultReasoningEffort,
    })
  }

  protected async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    await this.readSettings()
    const requestOptions = offloadOldestRequestImages(normalizeGenerateOptions(options))
    const images = await resolveRequestImages(requestOptions, this.options.attachments, signal)

    const { response, attempt: settled } = await fetchWithAccountRotation({
      pool: this.accountPool,
      signal,
      activity,
      pickAccount: (tried) => this.credentialFor(tried),
      send: async (picked) => {
        const region = normalizeRegion(picked.credentials.codingPlan.region) ?? 'intl'
        const plan = buildGlmRequestPlan(requestOptions, {
          region,
          entry: resolveGlmModel(options.model, this.catalog(region)),
          images,
        })
        const key = picked.credentials.codingPlan.codingPlanKey
        const headers = plan.wire === 'anthropic'
          ? glmAnthropicHeaders(key, plan.headers)
          : glmOpenAiHeaders(key, plan.headers)
        const response = await fetchWithContextBudgetRecovery(fetchFn)(plan.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(plan.body),
          signal,
        })
        return { response, attempt: plan }
      },
      abortedMessage: () => t('glm.requestAborted', { provider: PROVIDER_NAME }),
      transportMessage: (detail) => t('glm.requestFailed', { provider: PROVIDER_NAME, detail }),
      onHttpFailure: (response, detail, plan) => {
        let parsedBody: unknown
        try {
          parsedBody = JSON.parse(detail) as unknown
        } catch {
          parsedBody = detail
        }
        const failure = plan.wire === 'anthropic'
          ? glmUpstreamError({ status: response.status, body: parsedBody })
          : classifyGlmOpenAiFailure(response.status, detail.slice(0, 600), response.headers)
        const decision = glmCooldownDecision({ status: response.status, headers: response.headers, body: parsedBody })
        if (decision.cooldown) {
          return { failure, rotation: { kind: 'cooldown', durationMs: decision.durationMs, reason: decision.reason } }
        }
        if (failure.code === 'AUTH') {
          return { failure, rotation: { kind: 'auth', reason: failure.message } }
        }
        return { failure, rotation: { kind: 'none' } }
      },
    })

    const body = requireResponseBody(
      response,
      () => t('glm.noResponse', { provider: PROVIDER_NAME }),
      () => t('glm.emptyBody', { provider: PROVIDER_NAME }),
    )

    if (settled.wire === 'anthropic') {
      const state = createGlmAnthropicStreamState({ provider: PROVIDER_ID, route: PROVIDER_ID, model: options.model })
      yield* consumeSseStream({
        body,
        state,
        activity,
        processLine: processGlmAnthropicStreamLine,
        beforeAssertComplete: (current) => {
          if (!glmStreamHasContent(current)) {
            throw new LlmError(t('glm.anthropicEmpty', { provider: PROVIDER_NAME }), 'PROVIDER_ERROR')
          }
        },
        assertComplete: assertGlmStreamComplete,
        closeStream: closeGlmAnthropicStream,
      })
      return
    }

    yield* consumeSseStream({
      body,
      state: createStreamState(),
      activity,
      processLine: processStreamLine,
      assertComplete: assertStreamComplete,
      closeStream,
    })
  }
}
