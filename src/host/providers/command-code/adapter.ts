import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import {
  LlmAdapter,
  ReasoningEffortId,
  errorChain,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-attachment'
import {
  DEFAULT_CONTEXT_WINDOW,
  FALLBACK_MODELS,
  HEADER_ZDR,
  PLUGIN_USER_AGENT,
  PROVIDER_ID,
  PROVIDER_NAME,
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  declaredMaxOutputTokens,
  inputModalitiesFor,
  providerUrl,
  reasoningEffortsFor,
  resolveApiEnv,
  wireForCatalogEntry,
  wireForModel,
} from './types.ts'
import type { CommandCodeApiEnv, CommandCodeWire } from '../../../shared/command-code-contracts.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  type CommandCodeCatalogModel,
  type CommandCodePreferenceStore,
} from './token-store.ts'
import { CommandCodeAccountPool } from './account-pool.ts'
import { commandCodeHeaders, loadProviderModels } from './client.ts'
import {
  assertStreamComplete,
  buildRequest,
  closeStream,
  createStreamState,
  offloadOldestRequestImages,
  processAnthropicStreamLine,
  processOpenAIStreamLine,
  processResponsesStreamLine,
  resolveRequestImages,
  type AttachmentImageReader,
  type CommandCodeStreamState,
  type InBandStreamError,
} from './mapper.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { reclassifyInBandError, reclassifyInBandResponsesError } from '../../common/stream-error.ts'
import { wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { requireCapability } from '../../common/capabilities.ts'

/**
 * Transient-failure retry policy for the `command-code` route.
 *
 * Command Code fronts several upstream model providers, so a call can fail with
 * an upstream 502/503/504 (typically `{"error":{"type":"server_error"}}`)
 * while the account and the API key stay perfectly usable. Those failures are
 * classified as `SERVER` and given bounded exponential backoff, mirroring the
 * `codex-chatgpt` route; without an explicit policy the DSH normal defaults
 * would apply anyway, and stating it here pins their exact values so the route
 * never retries less than the rest of the plugin. Codes deliberately outside
 * the set: `INVALID_CREDENTIAL` (a rejected key fails identically on every
 * attempt) and `ABORTED` (the caller already cancelled).
 */
const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.command-code.retry')

/** Configured effort when the model supports it, else the adapter's preference order. */
export function resolveDefaultReasoningEffort(
  efforts: readonly string[],
  configuredEffort?: string | null,
): ReasoningEffortId | undefined {
  if (configuredEffort && efforts.includes(configuredEffort)) {
    return ReasoningEffortId(configuredEffort)
  }
  return undefined
}

export interface CommandCodeAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  /** Live catalog loader seam; defaults to the public `/provider/v1/models` call. */
  loadCatalog?: () => Promise<CommandCodeCatalogModel[]>
  /** Opt into strict Zero Data Retention (ZDR) routing. Overrides host environment when set. */
  zeroDataRetention?: boolean
}

/**
 * Resolves whether Zero Data Retention (ZDR) routing is active for Command Code.
 * An explicit boolean on adapter options wins; then a set DSH_COMMAND_CODE_ZDR,
 * then a set CMD_ZDR (`1` = on, anything else = off); otherwise the settings-card
 * switch, which is on by default.
 */
export function resolveZeroDataRetention(optionsZdr?: boolean, settingZdr?: boolean): boolean {
  if (optionsZdr !== undefined) return optionsZdr
  if (process.env.DSH_COMMAND_CODE_ZDR !== undefined) return process.env.DSH_COMMAND_CODE_ZDR === '1'
  if (process.env.CMD_ZDR !== undefined) return process.env.CMD_ZDR === '1'
  return settingZdr !== false
}

/** Whether host options or the environment fix ZDR, so the settings switch has no effect. */
export function isZeroDataRetentionLocked(optionsZdr?: boolean): boolean {
  return optionsZdr !== undefined || process.env.DSH_COMMAND_CODE_ZDR !== undefined || process.env.CMD_ZDR !== undefined
}

/**
 * Classifies model-specific access or plan entitlement denials.
 * These are failures of permissions/entitlement for this model/account,
 * not invalid API credentials, so the account must not be marked invalid
 * and whole-account rotation must not occur.
 */
export function isCommandCodeModelAccessDenied(status: number, detail: string): boolean {
  if (status === 403 || status === 404 || status === 400) {
    const lower = detail.toLowerCase()
    if (
      lower.includes('upgrade_required')
      || lower.includes('not entitled')
      || lower.includes('entitlement')
      || lower.includes('model_not_found')
      || lower.includes('model_not_allowed')
      || lower.includes('model_access_denied')
      || lower.includes('permission_denied')
      || lower.includes('access_denied')
      || lower.includes('insufficient_permissions')
      || (lower.includes('model') && (
        lower.includes('access')
        || lower.includes('permission')
        || lower.includes('entitled')
        || lower.includes('forbidden')
        || lower.includes('not allowed')
        || lower.includes('unauthorized')
        || lower.includes('not supported')
        || lower.includes('plan')
        || lower.includes('tier')
      ))
      || (lower.includes('plan') && (
        lower.includes('upgrade')
        || lower.includes('tier')
        || lower.includes('include')
        || lower.includes('support')
      ))
    ) {
      return true
    }
    if (status === 403 && !isCommandCodeCredentialInvalid(status, detail)) {
      return true
    }
  }
  return false
}

/**
 * Classifies actual credential invalidity (e.g. 401 Unauthorized, or 403 with explicit key errors).
 */
export function isCommandCodeCredentialInvalid(status: number, detail: string): boolean {
  if (status === 401) return true
  if (status === 403) {
    const lower = detail.toLowerCase()
    if (
      lower.includes('invalid_api_key')
      || lower.includes('invalid_token')
      || lower.includes('bad_api_key')
      || lower.includes('invalid key')
      || lower.includes('bad api key')
      || lower.includes('api key invalid')
      || lower.includes('key revoked')
      || lower.includes('revoked_key')
      || lower.includes('expired_key')
      || lower.includes('key expired')
      || lower.includes('token expired')
      || lower.includes('incorrect api key')
      || lower.includes('authentication failed')
    ) {
      return true
    }
  }
  return false
}

/** What one failed response means for this route's retry policy. */
export interface CommandCodeFailureClassification {
  /** DSH error code; decides whether the route retries. */
  code: string
  /** True only when the failure is worth repeating. */
  retryable: boolean
}

/**
 * The verdict one failed response becomes on this route.
 *
 * An in-band `error` event is a status the provider chose not to send as a
 * status, so the chain that answers a non-2xx body has to answer it too rather
 * than a second, looser one: every rule this route already owns - a model the
 * plan does not include, a rejected key, a spent quota - keeps owning the
 * answer, and the codes below are the ONLY place the HTTP path reads them from.
 *
 * `retryable` is membership of this route's own policy rather than a second
 * judgement, because a code is worth repeating exactly when RETRY_POLICY repeats
 * it; a verdict the policy would not act on must not be filed as transient.
 *
 * @param status - the response status, or the status an in-band type stands for.
 * @param detail - the response body, or the serialized in-band error envelope.
 */
export function classifyCommandCodeFailure(
  status: number,
  detail: string,
): CommandCodeFailureClassification {
  // The order is the order of the throw chain below and is load-bearing: a 403
  // is an entitlement denial BEFORE it is a rejected key, because that verdict
  // keeps the account, and a 429 is a rate limit before it is anything else.
  let code: string
  if (status === 422) {
    code = 'PROVIDER_ERROR'
  } else if (isCommandCodeModelAccessDenied(status, detail)) {
    code = 'PROVIDER_ERROR'
  } else if (isCommandCodeCredentialInvalid(status, detail) || status === 401) {
    code = 'INVALID_CREDENTIAL'
  } else if (status === 429) {
    code = 'RATE_LIMIT'
  } else if (status >= 500) {
    code = 'SERVER'
  } else {
    code = isHttpContextOverflow(status, detail) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR'
  }
  return {
    code,
    retryable: RETRY_POLICY.mode === 'normal' && RETRY_POLICY.retryableCodes.includes(code),
  }
}

/** Cooldown one rate-limited key takes when the provider states no delay. */
const POOL_COOLDOWN_MS = 15 * 60_000

export class CommandCodeAdapter extends LlmAdapter {
  /**
   * Rotation pool, or null for the single stored key.
   *
   * The pool is only ever installed by the plugin entry, which owns its storage.
   * An adapter built without one must keep reading the one credential file and
   * must not create pool state on its own: that state outlives the process and
   * would leak cooldowns between unrelated runs.
   */
  private readonly accountPool: CommandCodeAccountPool | null

  /** Follows the session's main-turn effort onto auxiliary (compaction/timeline/review) requests. */
  private readonly effortMemory = new SessionEffortMemory()

  constructor(
    private readonly store = new FileCredentialStore(),
    private readonly modelSettings = new FileModelSettingsStore(),
    private readonly preferences?: CommandCodePreferenceStore,
    private readonly options: CommandCodeAdapterOptions = {},
    accountPool?: CommandCodeAccountPool,
  ) {
    super()
    this.accountPool = accountPool ?? null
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

  private settings() {
    return this.preferences ? Promise.resolve(this.preferences.status()) : this.modelSettings.read()
  }

  /**
   * Catalog for the picker: the live Command Code listing when reachable, the
   * shipped fallback otherwise, narrowed by the user's enabled selection.
   */
  private async catalog(): Promise<CommandCodeCatalogModel[]> {
    const load = this.options.loadCatalog
      ?? (() => loadProviderModels({ fetchFn: this.options.fetchFn, apiEnv: resolveApiEnv() }))
    const live = await load().catch(() => [])
    if (live.length > 0) return live
    return FALLBACK_MODELS.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
    }))
  }

  private contextWindowFor(
    modelId: string,
    entry: CommandCodeCatalogModel | undefined,
    overrides: Record<string, number>,
  ): number {
    const override = overrides[modelId]
    if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override
    return entry?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.settings()
    if (settings.enabled === false) return []
    const catalog = await this.catalog()
    const enabled = new Set(settings.enabledModelIds)
    const available = catalog.filter((model) => enabled.has(model.id))

    return available.map((model) => ({
      provider: prov,
      id: model.id,
      name: model.name ?? model.id,
      inputModalities: inputModalitiesFor(model.id),
    }))
  }

  async resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError('Command Code model resolution aborted', 'ABORTED')
    const settings = await this.settings()
    const catalog = await this.catalog()
    const entry = catalog.find((model) => model.id === modelId)
    const efforts = reasoningEffortsFor(modelId)
    const defaultEffortId = resolveDefaultReasoningEffort(efforts, settings.defaultReasoningEffort)
    // The reservation follows the officially DECLARED cap. A model that
    // declares none reserves nothing and advertises no default: the provider
    // decides that model's cap, and a request that carried a number invented
    // here would be capped by a number nobody published.
    const declaredMaxTokens = declaredMaxOutputTokens(modelId)
    const contextWindow = this.contextWindowFor(modelId, entry, settings.contextWindowOverrides)

    return {
      provider,
      id: modelId,
      name: entry?.name ?? modelId,
      inputModalities: inputModalitiesFor(modelId),
      context: { contextWindow },
      ...(declaredMaxTokens === undefined ? {} : outputReservation(contextWindow, declaredMaxTokens)),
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
      stream: (options) => this.stream(options),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const settings = await this.settings()
    // Give an auxiliary request the session's main-turn effort before the default
    // is applied, so a compaction body matches the conversation it summarizes.
    const followed = this.effortMemory.follow(options)
    const effort = followed.reasoningEffort ?? settings.defaultReasoningEffort ?? undefined
    const effectiveOptions: GenerateOptions = effort === undefined || effort === null
      ? followed
      : { ...followed, reasoningEffort: ReasoningEffortId(String(effort)) }

    // A stored default is a per-route preference, not a per-model promise: the
    // settings card offers one ladder for the whole line, and a value chosen
    // for one model can be invalid for the model this turn actually uses. When
    // the model advertises a ladder and the level is not on it, the model's own
    // default wins — otherwise the service answers 400 and the turn fails.
    const advertised = reasoningEffortsFor(options.model)
    const effectiveEffort = effectiveOptions.reasoningEffort === undefined
      ? undefined
      : String(effectiveOptions.reasoningEffort)
    const resolvedOptions: GenerateOptions = effectiveEffort === undefined
      || advertised.length === 0
      || advertised.includes(effectiveEffort)
      ? effectiveOptions
      : { ...effectiveOptions, reasoningEffort: undefined }

    yield* wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.requestStream(resolvedOptions, watchdogSignal, activity),
      options.signal,
      STREAM_IDLE_TIMEOUT_MS,
      STREAM_IDLE_TIMEOUT_CODE,
      PROVIDER_NAME,
    )
  }

  private async *requestStream(options: GenerateOptions, signal: AbortSignal, activity?: StreamActivity): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch

    // The provider's listing states which endpoint serves this model, and the
    // wrong endpoint is a 400 rather than a slower answer, so the listing wins
    // and the shipped table is only the fallback.
    const catalogEntry = (await this.catalog()).find(entry => entry.id === options.model)
    const wire = (catalogEntry === undefined ? undefined : wireForCatalogEntry(catalogEntry)) ?? wireForModel(options.model)

    // ZDR is resolved once at request start and preserved across retries.
    // Explicit adapter option takes precedence over env; false overrides env.
    const isZdr = resolveZeroDataRetention(this.options.zeroDataRetention, (await this.settings()).zeroDataRetention)
    if (isZdr) {
      requireCapability({
        provider: PROVIDER_ID,
        wire,
        model: options.model,
        authMode: 'api-key',
        capability: 'zdr',
      })
    }
    // DSH delivers pasted images as durable references because this route
    // declares image input; both wires need bytes, so resolve them once up
    // front and reuse the result for every attempt below.
    const requestOptions = offloadOldestRequestImages(normalizeGenerateOptions(options))
    const images = await resolveRequestImages(requestOptions, this.options.attachments, signal)
    const body = JSON.stringify(buildRequest(requestOptions, wire, images))

    // Account rotation. The payload is key-independent, so it is built once and
    // replayed unchanged while another key in the pool can still serve it: a
    // rate-limited or rejected key ends its part of the turn, not the turn.
    const pool = this.accountPool
    const tried = new Set<string>()
    let response: Response | undefined
    let detail = ''
    let accountId: string | undefined

    while (true) {
      let apiKey: string
      let apiEnv: CommandCodeApiEnv
      if (pool === null) {
        const credentials = await this.store.read()
        if (credentials === null) {
          throw new LlmError(
            `Not signed in to ${PROVIDER_NAME}. Sign in from Settings > Command Code, or paste an API key there.`,
            'MISSING_CREDENTIAL',
          )
        }
        apiKey = credentials.apiKey
        apiEnv = credentials.apiEnv ?? resolveApiEnv()
      } else {
        const effective = await pool.getEffectiveCredential(tried, fetchFn)
        accountId = effective.account.id
        tried.add(accountId)
        apiKey = effective.credentials.apiKey
        apiEnv = effective.apiEnv
      }

      const endpoint = `${providerUrl(apiEnv)}${endpointPathFor(wire)}`
      const baseHeaders: Record<string, string> = {
        ...commandCodeHeaders(apiKey),
        'user-agent': PLUGIN_USER_AGENT,
        accept: 'text/event-stream',
        ...(isZdr ? { [HEADER_ZDR]: '1' } : {}),
      }
      const headers = wire === 'anthropic'
        ? {
            ...baseHeaders,
            'anthropic-version': '2023-06-01',
          }
        : baseHeaders

      try {
        response = await fetchWithContextBudgetRecovery(fetchFn)(endpoint, { method: 'POST', headers, body, signal })
        // Headers are transport activity: the streaming idle budget starts at
        // the hand-off, so a slow prefill is not spent from it.
        activity?.pulse()
      } catch (error) {
        if (signal.aborted) throw new LlmError('Command Code request aborted', 'ABORTED', { cause: error })
        // A connection that never produced a response is a transport failure, not
        // a verdict from the provider: the same request is eligible for the
        // bounded backoff above instead of failing the turn outright.
        throw new LlmError(
          `Command Code request failed: ${error instanceof Error ? error.message : String(error)}`,
          'TRANSPORT',
          { cause: error },
        )
      }

      if (response.ok) break
      // The body is read here rather than later: a retried attempt needs the
      // detail of the attempt that actually failed.
      detail = (await response.text().catch(() => '')).slice(0, 600)

      // 422 status handling: only cmd_zdr_no_providers is a ZDR failure; generic 422 is normal validation error without rotation.
      if (response.status === 422) {
        if (detail.includes('cmd_zdr_no_providers')) {
          throw new LlmError(
            `${PROVIDER_NAME} rejected request under Zero Data Retention: no ZDR-capable upstream is available for this model (${detail || 'cmd_zdr_no_providers'}).`,
            'PROVIDER_ERROR',
            { status: 422 },
          )
        }
        break
      }

      // Without a pool there is nothing to rotate to; the classification below
      // reports the failure exactly as it did before the pool existed.
      if (pool === null || accountId === undefined) break

      // Model entitlement or plan permission denied: permanent for this model,
      // not a bad credential. Avoid whole-account rotation and do not mark key invalid.
      if (isCommandCodeModelAccessDenied(response.status, detail)) {
        break
      }

      if (isCommandCodeCredentialInvalid(response.status, detail)) {
        // A rejected key is a permanent verdict for that account alone: keep the
        // account (signing in again restores it) but take it out of rotation.
        await pool.markAuthFailed(
          accountId,
          `${PROVIDER_NAME} rejected the stored API key (${response.status}).`,
          'invalid',
        ).catch(() => undefined)
        if (await pool.hasAnotherAvailableAccount(tried)) continue
        break
      }
      if (response.status === 429) {
        const after = retryAfterMs(response.headers)
        await pool.markCooldown(accountId, after ?? POOL_COOLDOWN_MS, `${PROVIDER_NAME} 429`).catch(() => undefined)
        if (await pool.hasAnotherAvailableAccount(tried)) continue
        break
      }
      break
    }

    if (response === undefined || !response.ok) {
      const status = response?.status ?? 500
      // One classifier decides every code below, so the in-band reclassification
      // further down runs the SAME chain and cannot drift from what a status
      // carrying the same failure produces. Only the messages stay per branch:
      // they are what the user reads, and the entitlement and key refusals are
      // the ones that can name a remedy.
      const { code } = classifyCommandCodeFailure(status, detail)

      if (status === 422) {
        if (detail.includes('cmd_zdr_no_providers')) {
          throw new LlmError(
            `${PROVIDER_NAME} rejected request under Zero Data Retention: no ZDR-capable upstream is available for this model (${detail || 'cmd_zdr_no_providers'}).`,
            code,
            { status: 422 },
          )
        }
        throw new LlmError(
          `${PROVIDER_NAME} validation error (422): ${detail || 'Unprocessable Entity'}`,
          code,
          { status: 422 },
        )
      }

      if (isCommandCodeModelAccessDenied(status, detail)) {
        throw new LlmError(
          `${PROVIDER_NAME} access denied for model ${options.model}: this model is not included in the plan or requires higher entitlement (${status}).${detail ? ` ${detail}` : ''}`,
          code,
          { status },
        )
      }

      if (isCommandCodeCredentialInvalid(status, detail) || status === 401) {
        throw new LlmError(
          `${PROVIDER_NAME} rejected the stored API key (${status}). Sign in again from Settings > Command Code.${detail ? ` ${detail}` : ''}`,
          code,
          { status },
        )
      }
      if (status === 429) {
        // A provider-requested delay is honored verbatim by the DSH retry
        // policy; omitting it leaves the bounded local backoff in charge.
        const after = response === undefined ? undefined : retryAfterMs(response.headers)
        throw new LlmError(
          `${PROVIDER_NAME} rate limit or plan quota reached (429). Check the quota card in Settings > Command Code.${detail ? ` ${detail}` : ''}`,
          code,
          { status: 429, ...(after === undefined ? {} : { providerRetryAfterMs: after }) },
        )
      }
      if (status >= 500) {
        // The API fronts several upstream model providers, so a 502/503/504
        // ("Upstream model provider is temporarily unavailable") says nothing
        // about this request or this credential: it is a transient server-side
        // failure and is retried under the bounded policy above.
        throw new LlmError(
          `${PROVIDER_NAME} upstream server error (${status}): ${detail || 'No response'}`,
          code,
          { status },
        )
      }
      throw new LlmError(
        `${PROVIDER_NAME} API error (${status}): ${detail || 'No response'}`,
        code,
        { status },
      )
    }

    if (response.body === null) throw new LlmError('Command Code returned an empty response body', 'PROVIDER_ERROR')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = createStreamState(wire)
    let buffer = ''
    /**
     * Set the moment ANY chunk reaches the caller, and never cleared.
     *
     * Deliberately broader than `a text delta or a tool call`: a retry would repeat
     * a block-start the caller has already seen just as surely, and could re-issue
     * a tool call the agent has already run, so the conservative reading is the
     * one that cannot be wrong. It is what keeps the in-band reclassification
     * below pre-output only, and before that point a fresh request is still free.
     */
    let outputStarted = false

    try {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          // Transport received bytes, whether or not a parser turns them into a
          // visible chunk: a heartbeat frame is proof the connection is alive.
          if (value !== undefined && value.byteLength > 0) activity?.pulse()
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            // One complete frame arrived. A ': ping' comment yields no chunk at
            // all and must still re-time the watchdog.
            if (line.trim() !== '') activity?.pulse()
            for (const chunk of processLine(line, state, wire)) {
              outputStarted = true
              yield chunk
            }
            if (state.finished) return
          }
        }

        buffer += decoder.decode()
        if (buffer.trim() !== '') {
          for (const line of buffer.split('\n')) {
            for (const chunk of processLine(line, state, wire)) {
              outputStarted = true
              yield chunk
            }
          }
        }
        if (state.finished) return

        // A connection that ends without a terminal event is a truncated stream,
        // not a completed answer; the watchdog turns a stalled one into an abort.
        assertStreamComplete(state)
        for (const chunk of closeStream(state)) {
          outputStarted = true
          yield chunk
        }
      } catch (error) {
        // A verdict the mapper already typed (a truncated stream, an in-band error
        // event) is passed through - except an in-band error event that arrived
        // before anything reached the caller, which is classified through this
        // line's OWN failure classifier so every rule the HTTP path owns still owns
        // it. After the first chunk the mapper's verdict stands: a retry would
        // repeat output the user has already seen.
        const inBand = state.streamError
        // `error.code === PROVIDER_ERROR` is part of the condition and not an extra:
        // it says the mapper had nothing MORE SPECIFIC to say. A context overflow is
        // a verdict of its own, about the request rather than the server, and no
        // retry fixes it - so a body that also happens to read transiently must not
        // be turned into a retryable server error here.
        if (error instanceof LlmError
          && !outputStarted
          && inBand !== undefined
          && error.code === 'PROVIDER_ERROR') {
          const reclassified = reclassifyInBandStreamError(error, inBand)
          // The account that served this stream is the one whose window a rate
          // limit spent, and the harness is about to repeat this request, so that
          // account leaves rotation by the same call and with the same fallback its
          // own 429 above uses: repeating against it would fail identically. The
          // rotation itself cannot happen here because the body is already open,
          // and an overload leaves the pool untouched because the HTTP path
          // owns no rule that spreads one across it.
          if (reclassified.code === 'RATE_LIMIT' && pool !== null && accountId !== undefined) {
            const after = retryAfterMs(response.headers)
            await pool.markCooldown(
              accountId,
              after ?? POOL_COOLDOWN_MS,
              `${PROVIDER_NAME} in-stream 429`,
            ).catch(() => undefined)
          }
          throw reclassified
        }
        throw streamFailure(error, signal)
      }
    } finally {
      void reader.cancel().catch(() => undefined)
    }
  }
}

/**
 * A body severed mid-stream arrives as undici's bare `TypeError: terminated`,
 * which the harness otherwise normalizes to non-retryable UNKNOWN. Preserve
 * existing LlmError verdicts and caller cancellation; classify every other
 * body-read failure as TRANSPORT and retain its cause chain in the message.
 */
function streamFailure(error: unknown, signal: AbortSignal): LlmError {
  if (error instanceof LlmError) return error
  if (signal.aborted) return new LlmError('Command Code stream aborted', 'ABORTED', { cause: error })
  const chain = errorChain(error).trim()
  const detail = chain === '' ? 'the response stream ended unexpectedly' : chain.slice(0, 500)
  return new LlmError(`Command Code stream failed: ${detail}`, 'TRANSPORT', { cause: error })
}

/**
 * The error one recorded in-band failure becomes, or the mapper's own verdict.
 *
 * Two rules, because this line speaks three in-band vocabularies and they do
 * not carry the same evidence. The messages wire names a transient failure with
 * a `type` that STANDS FOR A STATUS - an `overloaded_error` is the 529 it would
 * have sent - so its envelope is answered by the status table. The
 * chat-completions and Responses wires have no such type: their evidence is a
 * `code`, a `type` in the looser `server_error` sense, or plain prose, and the
 * status-reading helper is what turns that into the question this line's own
 * classifier answers.
 *
 * The switch is exhaustive on purpose. A fourth vocabulary must be a compile
 * error here rather than a silent fall into the rule above, which is the one
 * shape of this bug that cannot be caught by a test.
 */
function reclassifyInBandStreamError(thrown: LlmError, inBand: InBandStreamError): LlmError {
  switch (inBand.vocabulary) {
    case 'anthropic':
      return reclassifyInBandError(thrown, inBand.error, classifyCommandCodeFailure)
    case 'openai':
    case 'responses':
      return reclassifyInBandResponsesError(
        thrown,
        inBand.error,
        inBand.message,
        classifyCommandCodeFailure,
      )
  }
}
/** Path suffix the chosen route answers on. */
function endpointPathFor(wire: CommandCodeWire): string {
  if (wire === 'anthropic') return '/messages'
  if (wire === 'responses') return '/responses'
  return '/chat/completions'
}

function processLine(line: string, state: CommandCodeStreamState, wire: CommandCodeWire): StreamChunk[] {
  if (wire === 'anthropic') return processAnthropicStreamLine(line, state)
  if (wire === 'responses') return processResponsesStreamLine(line, state)
  return processOpenAIStreamLine(line, state)
}
