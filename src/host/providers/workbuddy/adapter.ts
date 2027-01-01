import { readStreamLines } from '../../common/sse-reader.ts'
import { fetchWithContextBudgetRecovery } from '../../common/context-budget-fetch.ts'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
import { appendImageRejectionGuidance } from '../../common/image-input-guidance.ts'
import { openAiGptReservedOutputTokens } from '../../common/openai-gpt-defaults.ts'
import { outputReservation } from '../../common/output-reservation.ts'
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
import type {} from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  CHAT_PATH,
  DEFAULT_CONTEXT_WINDOW,
  ERROR_CODE,
  MESSAGES_PATH,
  PROVIDER_ID,
  RESPONSES_PATH,
  generateContentPath,
  PROVIDER_NAME,
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
} from './types.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  type WorkBuddyModelSettings,
  type WorkBuddyPreferenceStore,
} from './token-store.ts'
import {
  FALLBACK_MODELS,
  defaultContextWindowFor,
  isUntouchedModelSelection,
  maxOutputTokensFor,
  modelsForRegion,
  resolveWorkBuddyModel,
  workBuddyReasoningEfforts,
  type WorkBuddyModelEntry,
} from './model-catalog.ts'
import {
  GZIP_CONTENT_ENCODING,
  encodedBodyHeaders,
  getCachedQuotaFor,
  gzipChatBody,
  loadConfigCatalog,
  refreshCredentials,
  workBuddyHeaders,
} from './client.ts'
import {
  MAX_REQUEST_IMAGE_BYTES,
  assertMessagesStreamComplete,
  assertStreamComplete,
  buildChatRequest,
  buildMessagesRequest,
  chatSystemKey,
  closeMessagesStream,
  closeStream,
  createMessagesStreamState,
  createStreamState,
  isChannelRefusal11128,
  offloadOldestRequestImages,
  processMessagesStreamLine,
  processStreamLine,
  relocateSystemToInstructions,
  resolveRequestImages,
  userTurnKey,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from './mapper.ts'
import { buildWorkBuddyGenerateContentRequest, streamWorkBuddyGenerateContent } from './mapper-gemini.ts'
import { buildWorkBuddyResponsesRequest, createWorkBuddyResponsesState, streamWorkBuddyResponses } from './mapper-responses.ts'
import {
  WORKBUDDY_PROTOCOL_REASONING,
  WORKBUDDY_RESTRICTED_ACCOUNT_CODE,
  workBuddyModelRoute,
  type WorkBuddyAccountRestrictionDto,
  type WorkBuddyModelProtocol,
  type WorkBuddyModelRouteDto,
} from '../../../shared/workbuddy-contracts.ts'
import { lockedProtocolMessage, resolveProtocol } from '../../../shared/protocol-preference.ts'
import { requestImageTargetOrOriginal } from '../../common/request-images.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import { wrapStreamWithWatchdog, type StreamActivity } from '../../common/idle-watchdog.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import { workBuddyAccountId, workBuddyAccountProtocolMode, type WorkBuddyCredentials } from './token-store.ts'
import { accountOutboundProduct } from './outbound-identity.ts'
import { refusesPromptCacheKey, withPromptCacheKey, workBuddyPromptCacheKey } from './cache-key.ts'
import type { MessagesStreamState, WorkBuddyStreamState } from './mapper.ts'
import type { WorkBuddyResponsesState } from './mapper-responses.ts'
import {
  evaluateGuardrails,
  guardrailsArmed,
  type WorkBuddyUsageLedger,
} from './guardrails.ts'

/**
 * Backends that refused `prompt_cache_key` by name. The refusal describes ONE endpoint, and the
 * pool can hold accounts on different deployments (CN and international), so it is scoped by
 * backend instead of disabling the field for every account in the process.
 */
const promptCacheKeyRefused = new Set<string>()

/** A refusal that says this endpoint shape is not served here, not a model or context error. */
export function isWorkBuddyProtocolUnsupported(status: number, detail: string): boolean {
  if (status === 404) return !/(?:model|deployment).*(?:not found|does not exist|unknown)|unknown model/i.test(detail)
  if (status === 405 || status === 415) return true
  if (status !== 400 && status !== 422) return false
  if (/context length|maximum context|too many tokens|max_tokens|max_output_tokens/i.test(detail)) return false
  return /unsupported (?:api|protocol|endpoint)|not supported|unknown (?:api|protocol|endpoint)|no route|route not found|method not allowed/i.test(detail)
}

/**
 * Attach the locked protocol and upstream verdict to a final refusal. 401 and 429 keep their existing
 * classification untouched; every other explicit failure preserves its code and cause but must not
 * report a protocol refusal as an invalid credential.
 */
function lockedProtocolFailure(
  error: LlmError,
  protocol: WorkBuddyModelProtocol,
  status: number,
  detail: string,
): LlmError {
  if (status === 401 || status === 429) return error
  return new LlmError(
    lockedProtocolMessage(protocol, status, detail),
    error.code === 'INVALID_CREDENTIAL' ? 'PROVIDER_ERROR' : error.code,
    { cause: error, status },
  )
}

/**
 * Transient-failure retry policy for the `workbuddy` route. The subscription proxies to several
 * upstream vendors, so a call can fail with an upstream 5xx while the account stays perfectly usable.
 * Those are classified as `SERVER` and given bounded backoff. Deliberately outside the set:
 * `INVALID_CREDENTIAL` (a rejected token fails identically every attempt) and `ABORTED` (the caller
 * already cancelled).
 */
const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.workbuddy.retry')

/**
 * Effort this route materializes when the caller names none. A configured level the model does not
 * accept is ignored rather than sent, since the endpoint rejects an unsupported level with `code
 * 11150`.
 */
export function resolveDefaultReasoningEffort(
  efforts: readonly string[],
  configuredEffort?: string | null,
  modelDefaultEffort?: string | null,
): ReasoningEffortId | undefined {
  if (configuredEffort && efforts.includes(configuredEffort)) {
    return ReasoningEffortId(configuredEffort)
  }
  if (modelDefaultEffort && efforts.includes(modelDefaultEffort)) {
    return ReasoningEffortId(modelDefaultEffort)
  }
  return undefined
}

/** Cooldown a 429 imposes when the service names no reset instant. */
export const POOL_COOLDOWN_MS = 5 * 60 * 1000
/** Short single-account cooldown for a 401 that did not confirm a dead refresh token. */
export const BARE_401_COOLDOWN_MS = 60_000
/** Concurrent in-flight requests hitting one 401 session burst share one cooldown write per window. */
export const BARE_401_MERGE_WINDOW_MS = 8_000

/**
 * Four meanings a 401 can carry on this line:
 * - rt-revoked: body names 12153 / refresh revoked (only kind that marks renew_dead persistently);
 * - session-revoked: response header or body says Session has been revoked (edge session verdict);
 * - token-refused: WWW-Authenticate says invalid_token or body carries a WorkBuddy error code;
 * - bare: HTML page, empty body or codeless answer — never a reason to spend a refresh token.
 */
export type WorkBuddy401Kind = 'bare' | 'session-revoked' | 'rt-revoked' | 'token-refused'

export function classify401Refusal(detail: string, headers?: Headers): WorkBuddy401Kind {
  const challenge = headers?.get('www-authenticate') ?? ''
  if (
    readErrorCode(detail) === 12153
    || /offline user session not found|refresh token revoked/i.test(detail)
  ) return 'rt-revoked'
  if (/session has been revoked/i.test(challenge) || /session has been revoked/i.test(detail)) {
    return 'session-revoked'
  }
  if (/invalid_token/i.test(challenge)) return 'token-refused'
  const code = readErrorCode(detail)
  if ((code !== null && code !== 0) || /invalid_token|invalid_grant|invalid credential/i.test(detail)) {
    return 'token-refused'
  }
  return 'bare'
}

/**
 * The account pool this adapter drives, declared STRUCTURALLY. Declaring the shape it calls has one
 * property that matters here: this file is typechecked against the CONTRACT, so a method renamed on
 * the pool side fails the build instead of failing at run time in the middle of a rotation loop.
 */
export interface WorkBuddyAccountPool {
  listAccounts(): Promise<readonly { id: string }[]>
  getEffectiveCredential(
    tried: ReadonlySet<string>,
    fetchFn: typeof fetch,
    model?: string,
  ): Promise<{ account: { id: string }; credentials: WorkBuddyCredentials }>
  renewCredential(
    accountId: string,
    fetchFn: typeof fetch,
    current: WorkBuddyCredentials,
  ): Promise<WorkBuddyCredentials>
  hasAnotherAvailableAccount(tried: ReadonlySet<string>): Promise<boolean>
  hasAnotherAvailableAccountFor(tried: ReadonlySet<string>, model: string): Promise<boolean>
  markCooldown(accountId: string, ms: number, reason: string): Promise<unknown>
  markModelCooldown(accountId: string, model: string, until: number): void
  /** Freeze this account out of every model after code 11140. */
  markAccountRestriction(accountId: string, restriction: WorkBuddyAccountRestrictionDto): Promise<void>
  markAuthFailed?(accountId: string, reason: string, status?: 'ok' | 'expired' | 'invalid'): Promise<unknown>
}

/**
 * The pool's own "everything is paused" error.
 *
 * Read structurally (by `name`) rather than by `instanceof`: the class lives in
 * the pool module this file may not import, and a plugin build that loaded the
 * pool and the adapter through two module instances would fail an `instanceof`
 * check that the name comparison passes.
 */
export interface WorkBuddyPoolPausedErrorLike extends Error {
  name: 'WorkBuddyPoolPausedError'
  /** Why the whole pool is paused; composed by the host, never a token. */
  pauseReason?: string
  /** Unix milliseconds the pause lifts on its own, when it does. */
  pausedUntil?: number
}

/** Whether one thrown value is the pool's whole-pool pause. */
export function isPoolPausedError(error: unknown): error is WorkBuddyPoolPausedErrorLike {
  return error instanceof Error && error.name === 'WorkBuddyPoolPausedError'
}

/**
 * Which of the account's models the picker may offer. The stored list is kept relative to what the
 * ACCOUNT can serve, and the shipped default is not a stored preference: a user who never visited the
 * picker has exactly the shipped defaults stored, and that state has to mean "everything this account
 * can serve" — otherwise a model the catalog gained after the last visit would be hidden from someone
 * who never hid it.
 */
export function resolveEnabledModelIds(
  stored: readonly string[],
  available: readonly string[],
  enabled = true,
): string[] {
  if (!enabled) return []
  if (isUntouchedModelSelection(stored)) return [...available]
  const known = new Set(available)
  return stored.filter((id) => known.has(id))
}

/**
 * System prompts this process has already seen refused as an unapproved channel, keyed by the system TEXT
 * (`chatSystemKey`). One refusal per process is enough for every later conversation of the same agent: the second
 * conversation has a different message list but the same opening, so it is relocated up front instead of paying the
 * refusal again. Bounded at {@link REFUSED_SYSTEM_MEMORY_LIMIT} with FIFO eviction, because an unbounded set on a
 * long-lived host is a leak and the oldest entry is by construction the one least likely to recur.
 */
const refusedSystemKeys = new Set<string>()

/** Most system texts this process remembers (FIFO beyond it). */
export const REFUSED_SYSTEM_MEMORY_LIMIT = 256

/** Remember one refused system text, evicting the oldest past the limit. */
export function rememberRefusedSystemKey(key: string): void {
  if (key === '') return
  refusedSystemKeys.delete(key)
  refusedSystemKeys.add(key)
  while (refusedSystemKeys.size > REFUSED_SYSTEM_MEMORY_LIMIT) {
    const oldest = refusedSystemKeys.values().next().value
    if (oldest === undefined) break
    refusedSystemKeys.delete(oldest)
  }
}

/** Whether this process has already been refused for that system text. */
export function refusedSystemKeyKnown(key: string): boolean {
  return key !== '' && refusedSystemKeys.has(key)
}

/** How many system texts are remembered (test and diagnostics seam). */
export function refusedSystemKeyCount(): number {
  return refusedSystemKeys.size
}

/** Forget every remembered refusal (test seam; never called by the adapter). */
export function clearRefusedSystemKeys(): void {
  refusedSystemKeys.clear()
}

export interface WorkBuddyAdapterOptions {
  /**
   * Per-account daily token counters behind the local guardrails.
   *
   * Absent means the guardrails cannot be evaluated, so a deployment without it
   * never refuses a request for a reason nothing is counting.
   */
  usageLedger?: WorkBuddyUsageLedger
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  /** Live catalog loader seam; defaults to the gateway `/v3/config` call. */
  loadCatalog?: (credentials: WorkBuddyCredentials) => Promise<WorkBuddyModelEntry[]>
  /**
   * Multi-account pool this adapter rotates through.
   *
   * Absent leaves the line on its single-credential path, which is what the
   * headless tests and any caller that predates the pool use.
   */
  accountPool?: WorkBuddyAccountPool
}

export class WorkBuddyAdapter extends LlmAdapter {
  /** Null keeps the pre-pool single-credential path. */
  private readonly accountPool: WorkBuddyAccountPool | null

  /** Follows the session's main-turn effort onto auxiliary (compaction/timeline/review) requests. */
  private readonly effortMemory = new SessionEffortMemory()

  constructor(
    private readonly store = new FileCredentialStore(),
    private readonly modelSettings = new FileModelSettingsStore(),
    private readonly preferences?: WorkBuddyPreferenceStore,
    private readonly options: WorkBuddyAdapterOptions = {},
  ) {
    super()
    this.accountPool = options.accountPool ?? null
  }

  /** Last short-cooldown write per account; collapses a burst of concurrent 401s into one. */
  private readonly recent401Cooldowns = new Map<string, number>()

  private async coolDown401(
    accountId: string | undefined,
    pool: WorkBuddyAccountPool | null,
    reason: string,
  ): Promise<void> {
    if (pool === null || accountId === undefined) return
    const now = Date.now()
    const last = this.recent401Cooldowns.get(accountId)
    if (last !== undefined && now - last < BARE_401_MERGE_WINDOW_MS) return
    this.recent401Cooldowns.set(accountId, now)
    for (const [id, at] of this.recent401Cooldowns) {
      if (now - at > BARE_401_COOLDOWN_MS) this.recent401Cooldowns.delete(id)
    }
    await pool.markCooldown(accountId, BARE_401_COOLDOWN_MS, reason).catch(() => undefined)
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

  /**
   * Request version the harness should hand this route for one image. The target and budget come
   * from the same shared policy on this path, including a byte-bounded version when the stored
   * image alone cannot fit, so the mapper and the harness never choose different projections.
   */
  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTargetOrOriginal(image, undefined, MAX_REQUEST_IMAGE_BYTES)
  }

  private settings(): Promise<WorkBuddyModelSettings> {
    return this.preferences ? Promise.resolve(this.preferences.status()) : this.modelSettings.read()
  }

  private async credentials(settings?: WorkBuddyModelSettings): Promise<WorkBuddyCredentials | null> {
    const current = settings ?? await this.settings()
    return this.store.read({
      accountId: current.selectedAccountId,
      hiddenAccountIds: current.hiddenAccountIds,
    })
  }

  /**
   * Catalog for the picker: the live gateway listing when reachable, the
   * shipped table otherwise.
   *
   * The gateway is the authority on capabilities, so its answer replaces the
   * fallback rather than merging with it — a model whose context window changed
   * upstream must not keep a stale local value.
   */
  private async catalog(credentials: WorkBuddyCredentials): Promise<readonly WorkBuddyModelEntry[]> {
    const load = this.options.loadCatalog
      ?? (async (current: WorkBuddyCredentials) => {
        const settings = await this.settings()
        return loadConfigCatalog(current, {
          fetchFn: this.options.fetchFn,
          product: accountOutboundProduct(current, settings.outboundIdentity, workBuddyAccountId(current)),
        })
      })
    const live = await load(credentials).catch(() => [])
    return live.length > 0 ? live : FALLBACK_MODELS
  }

  /**
   * Models the picker may offer.
   *
   * The catalog is filtered by the account's own region: asking a region for a
   * model it does not serve answers 400 `code 11102`, so offering one would
   * hand the user a model that cannot work.
   */
  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const prov = provider || PROVIDER_ID
    const settings = await this.settings()
    if (settings.enabled === false) return []
    const credentials = await this.credentials(settings)
    if (credentials === null) return []

    const catalog = await this.catalog(credentials)
    const available = modelsForRegion(credentials.region, catalog)
    const enabled = new Set(resolveEnabledModelIds(
      settings.enabledModelIds,
      available.map((model) => model.id),
      true,
    ))

    return available
      .filter((model) => enabled.has(model.id))
      .map((model) => ({
        provider: prov,
        id: model.id,
        name: model.name,
        // No `description`: the other four routes advertise a name only, and a
        // description here made the shared composer model picker show a second
        // capability line for this route alone.
        inputModalities: ['text', 'image'] as const,
      }))
  }

  async resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError('WorkBuddy model resolution aborted', 'ABORTED')
    const settings = await this.settings()
    const credentials = await this.credentials(settings)
    const catalog = credentials === null ? FALLBACK_MODELS : await this.catalog(credentials)
    const entry = resolveWorkBuddyModel(modelId, catalog)
    const efforts = workBuddyReasoningEfforts(modelId, catalog)
    const defaultEffortId = resolveDefaultReasoningEffort(
      efforts,
      settings.defaultReasoningEffort,
      entry.defaultReasoningEffort,
    )
    const override = settings.contextWindowOverrides[modelId]
    const contextWindow = typeof override === 'number' && Number.isFinite(override) && override > 0
      ? override
      : defaultContextWindowFor(modelId, catalog)
    const reservedOutputTokens = openAiGptReservedOutputTokens(modelId, maxOutputTokensFor(modelId, catalog))
      ?? maxOutputTokensFor(modelId, catalog)

    return {
      provider,
      id: modelId,
      name: entry.id === modelId ? entry.name : modelId,
      inputModalities: ['text', 'image'],
      context: { contextWindow: contextWindow || DEFAULT_CONTEXT_WINDOW },
      ...outputReservation(contextWindow || DEFAULT_CONTEXT_WINDOW, reservedOutputTokens),
      // No `systemPromptUpdate: 'in-history'`: the wire carries the system
      // prompt as the mandatory first message, never inside the history, so this
      // route cannot read a later system message as the effective prompt.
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
    // Give an auxiliary request the session's main-turn effort before this line
    // resolves any default, so a compaction body matches the cached conversation.
    const followed = this.effortMemory.follow(options)
    // The effort is resolved INSIDE the request, per protocol: the chat endpoint
    // wants a ladder-filtered reasoning_effort, the Messages endpoint wants the
    // caller's level verbatim in output_config.effort, and which one applies
    // depends on the protocol resolved for the effective account's settings.

    yield* wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.requestStream(followed, watchdogSignal, activity),
      options.signal,
      STREAM_IDLE_TIMEOUT_MS,
      STREAM_IDLE_TIMEOUT_CODE,
      PROVIDER_NAME,
    )
  }

  /**
   * Accounts the LOCAL guardrails refuse for this model right now.
   *
   * Reads only numbers this plugin already owns — the billing snapshot's
   * remaining credits and this line's own token counters — so it never becomes a
   * second, disagreeing source of truth about the upstream allowance.
   */
  private async guardrailBlockedAccounts(
    settings: WorkBuddyModelSettings,
    model: string,
  ): Promise<ReadonlySet<string>> {
    const blocked = new Set<string>()
    const ledger = this.options.usageLedger
    const pool = this.accountPool
    if (pool === null) return blocked
    if (ledger === undefined || !guardrailsArmed(settings.guardrails)) return blocked
    for (const account of await pool.listAccounts()) {
      const verdict = evaluateGuardrails({
        guardrails: settings.guardrails,
        tokensToday: ledger.tokensToday(account.id),
        modelTokensToday: ledger.modelTokensToday(account.id, model),
        creditsToday: ledger.creditsToday(account.id),
        // Undefined when this account's billing snapshot was never read: an
        // unmeasured balance is not a low one.
        remainingCredits: getCachedQuotaFor(account.id)?.remainingCredits,
      })
      if (!verdict.allowed) blocked.add(account.id)
    }
    return blocked
  }

  /**
   * Resolve effort from the caller, user setting, then catalog default. Only a level the model
   * publishes is returned; omitting the field can suppress `reasoning_content` entirely.
   */
  private async effortFor(options: GenerateOptions): Promise<string | undefined> {
    const settings = await this.settings()
    const credentials = await this.credentials(settings)
    const catalog = credentials === null ? FALLBACK_MODELS : await this.catalog(credentials)
    const efforts = workBuddyReasoningEfforts(options.model, catalog)
    if (efforts.length === 0) return undefined

    const candidates = [
      options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
      settings.defaultReasoningEffort ?? undefined,
      resolveWorkBuddyModel(options.model, catalog).defaultReasoningEffort ?? undefined,
    ]
    return candidates.find((candidate): candidate is string => candidate !== undefined && efforts.includes(candidate))
  }

  private async *requestStream(
    options: GenerateOptions,
    signal: AbortSignal,
    activity?: StreamActivity,
  ): AsyncGenerator<StreamChunk> {
    const fetchFn = this.options.fetchFn ?? fetch
    // Resolve images before budgeting, and measure that same resolution: the request is bounded
    // by bytes on the wire, not by stored bytes.
    const normalizedOptions = normalizeGenerateOptions(options)
    const images = await resolveRequestImages(normalizedOptions, this.options.attachments, signal, undefined, MAX_REQUEST_IMAGE_BYTES)
    // The budget is this route's own 1.5 MB, named rather than inherited.
    const requestOptions = offloadOldestRequestImages(normalizedOptions, MAX_REQUEST_IMAGE_BYTES, images)
    const settings = await this.settings()
    const initial = await this.credentials(settings)
    const catalog = initial === null ? FALLBACK_MODELS : await this.catalog(initial)
    const efforts = workBuddyReasoningEfforts(options.model, catalog)
    const modelEntry = resolveWorkBuddyModel(options.model, catalog)

    // The CHAT endpoint's level is ladder-filtered (an unsupported value is
    // refused with 11150). The Messages endpoint's is not: it carries the
    // caller's pick verbatim in `output_config.effort`, and 'max' is a legal
    // rung of that ladder — filtering it through the chat rule is exactly the
    // bug that made the top level behave like the bottom one.
    const chatEffort = await this.effortFor(options)
    const messagesEffort = options.reasoningEffort !== undefined
      ? String(options.reasoningEffort)
      : String(resolveDefaultReasoningEffort(
          efforts,
          settings.defaultReasoningEffort,
          resolveWorkBuddyModel(options.model, catalog).defaultReasoningEffort,
        ) ?? '')
    const messagesEffortValue = messagesEffort === '' ? undefined : messagesEffort

    // ONE user send, however many requests it takes: every tool step, retry and
    // renewal replay of this turn repeats this key, and the user's next message
    // is what changes it.
    const turnKey = userTurnKey(requestOptions)
    const maxTokens = requestOptions.maxTokens ?? maxOutputTokensFor(options.model, catalog)

    // Bodies are built per PROTOCOL and memoized: the protocol can differ by
    // the effective account's settings, region and any user override, so a
    // rotation across accounts must not re-serialize the whole history.
    const bodies = new Map<string, { body: string; encoding: string | undefined }>()
    const bodyFor = (route: WorkBuddyModelRouteDto): { body: string; encoding: string | undefined } => {
      const cached = bodies.get(route.protocol)
      if (cached !== undefined) return cached
      let built: { body: string; encoding: string | undefined }
      if (route.protocol === 'anthropic-messages') {
        built = {
          body: JSON.stringify(buildMessagesRequest(requestOptions, {
            images,
            efforts,
            ...(messagesEffortValue === undefined ? {} : { effort: messagesEffortValue }),
            defaultMaxTokens: maxTokens,
          })),
          // The Messages surface keeps plain JSON: the gzip form was verified
          // on the chat endpoint, and a body coding is not something to guess
          // on a surface that answers 400 for a shape it did not expect.
          encoding: undefined,
        }
      } else if (route.protocol === 'responses') {
        built = {
          body: JSON.stringify(buildWorkBuddyResponsesRequest(requestOptions, images, modelEntry, chatEffort)),
          encoding: undefined,
        }
      } else if (route.protocol === 'generate-content') {
        built = {
          body: JSON.stringify(buildWorkBuddyGenerateContentRequest(requestOptions, images, modelEntry)),
          encoding: undefined,
        }
      } else {
        built = {
          body: JSON.stringify(buildChatRequest({
            ...requestOptions,
            maxTokens,
            reasoningEffort: chatEffort === undefined ? undefined : ReasoningEffortId(chatEffort),
          }, images)),
          encoding: GZIP_CONTENT_ENCODING,
        }
      }
      bodies.set(route.protocol, built)
      return built
    }

    const pool = this.accountPool
    const tried = new Set<string>()
    let response: Response | undefined
    // The account that ends up serving, kept outside the rotation block so the
    // usage recorded at the end of the stream is attributed to the right row.
    let servedAccountId: string | undefined
    // Which protocol the serving account ended up on, for the stream reader.
    let servedProtocol: WorkBuddyModelProtocol = 'chat-completions'
    // Guardrail-blocked accounts are excluded exactly like a tried one: the pool
    // skips them, and `hasAnotherAvailableAccount` sees them, so a pool whose
    // every account is blocked fails here rather than hammering the upstream.
    if (pool !== null) {
      for (const blockedId of await this.guardrailBlockedAccounts(settings, options.model)) tried.add(blockedId)
    }

    rotation: while (true) {
      let credentials: WorkBuddyCredentials
      let accountId: string | undefined

      if (pool === null) {
        const currentSettings = await this.settings()
        const stored = await this.credentials(currentSettings)
        if (stored === null) {
          throw new LlmError(
            `Not signed in to ${PROVIDER_NAME}. Sign in with the CodeBuddy desktop client; `
            + 'this route reads its credential from the local auth directory.',
            'MISSING_CREDENTIAL',
          )
        }
        // The refresh token rotates, so an expired token is renewed through the
        // store's shared path rather than here; a concurrent call reuses the same
        // refresh instead of invalidating it.
        credentials = await this.store.ensureFresh(stored, (current) => refreshCredentials(current, {
          fetchFn,
          product: accountOutboundProduct(current, settings.outboundIdentity, workBuddyAccountId(current)),
        }))
      } else {
        let effective: { account: { id: string }; credentials: WorkBuddyCredentials }
        try {
          effective = await pool.getEffectiveCredential(tried, fetchFn, options.model)
        } catch (error) {
          // The pool's whole-pool pause is a decision about the POOL: nothing is
          // routable, so it is presented as it is. Rotating or retrying here
          // would ask again for an answer the pool has already given.
          if (isPoolPausedError(error)) throw error
          // The pool's own verdict (an exhausted rotation) is already typed; a
          // plain error means no account is signed in at all.
          if (error instanceof LlmError) throw error
          throw new LlmError(
            error instanceof Error ? error.message : `Not signed in to ${PROVIDER_NAME}.`,
            'MISSING_CREDENTIAL',
            { cause: error },
          )
        }
        accountId = effective.account.id
        servedAccountId = accountId
        tried.add(accountId)
        credentials = effective.credentials
      }

      const autoRoute = workBuddyModelRoute(options.model, credentials.region)
      // A user lock changes the wire shape only: it never widens the catalog or rewrites the model's route.
      const resolvedProtocol = resolveProtocol(
        autoRoute.protocol,
        settings.protocol,
        settings.accountProtocols === undefined ? undefined : workBuddyAccountProtocolMode(settings.accountProtocols, credentials, accountId),
      )
      let route: WorkBuddyModelRouteDto = {
        ...autoRoute,
        protocol: resolvedProtocol.protocol,
        reasoning: WORKBUDDY_PROTOCOL_REASONING[resolvedProtocol.protocol],
      }
      const strictProtocol = resolvedProtocol.strict
      servedProtocol = route.protocol
      let built = bodyFor(route)
      // A system prompt this process already saw refused goes as the user's
      // words at once, so the second conversation does not pay the same refusal.
      if (route.protocol === 'chat-completions') {
        const key = chatSystemKey(built.body)
        if (refusedSystemKeyKnown(key)) {
          const moved = relocateSystemToInstructions(built.body)
          if (moved !== null) built.body = moved
        }
      }

      // The cache key is per ACCOUNT, so it is spliced in here rather than in the
      // memoized body that every account of a rotation shares.
      const cacheKey = workBuddyPromptCacheKey(
        credentials.uid ?? accountId ?? '',
        requestOptions.sessionId === undefined ? undefined : String(requestOptions.sessionId),
      )
      let cacheKeyScope = `${credentials.backend}\u0000${route.protocol}`
      const encode = (text: string): string | Uint8Array => {
        const keyed = route.protocol === 'chat-completions' && !promptCacheKeyRefused.has(cacheKeyScope)
          ? withPromptCacheKey(text, cacheKey)
          : text
        return built.encoding === GZIP_CONTENT_ENCODING ? gzipChatBody(keyed) : keyed
      }
      let payload: string | Uint8Array = encode(built.body)

      // Same-account replays happen in this inner loop (protocol fallback, cache-key removal,
      // 11128 system move, and at most one 401 renewal or newer-token adoption). Only non-401
      // account faults such as credits, 11158 and 429 ever continue the outer rotation loop.
      let renewed = false
      let relocated = false
      let refusedDetail = ''
      let refusedStatus = 0
      while (true) {
        const headers = workBuddyHeaders(credentials, {
          accept: 'text/event-stream',
          ...encodedBodyHeaders(built.encoding),
        }, {
          ...(requestOptions.sessionId === undefined ? {} : { sessionId: String(requestOptions.sessionId) }),
          // One product per account across chat, refresh and catalog: an account never flips
          // between client personas mid-turn.
          product: accountOutboundProduct(credentials, settings.outboundIdentity, accountId ?? workBuddyAccountId(credentials)),
          accountKey: accountId ?? credentials.uid ?? '',
          turnKey,
          ...(route.protocol === 'anthropic-messages' ? { messages: true } : {}),
        })
        const path = route.protocol === 'anthropic-messages'
          ? MESSAGES_PATH
          : route.protocol === 'responses'
            ? RESPONSES_PATH
            : route.protocol === 'generate-content'
              ? generateContentPath(options.model)
              : CHAT_PATH

        try {
          response = await fetchWithContextBudgetRecovery(fetchFn)(`${credentials.backend}${path}`, {
            method: 'POST',
            headers,
            body: payload,
            // The idle watchdog owns the deadline: it resets while tokens flow, so a
            // long but active generation is not cut off by a wall-clock cap.
            signal,
          })
          // Headers are transport activity: the streaming idle budget starts at
          // the hand-off, so a slow prefill is not spent from it.
          activity?.pulse()
        } catch (error) {
          if (signal.aborted) throw new LlmError('WorkBuddy request aborted', 'ABORTED', { cause: error })
          throw new LlmError(
            `WorkBuddy request failed: ${error instanceof Error ? error.message : String(error)}`,
            'TRANSPORT',
            { cause: error },
          )
        }

        if (response.ok) break
        refusedStatus = response.status
        refusedDetail = (await response.text().catch(() => '')).slice(0, 600)

        // Automatic routing may try the model's native protocol first. An endpoint that says the
        // shape is not served here (not a context or model failure) falls back to Chat once on the
        // same account. A manually selected protocol is strict and never takes this path.
        if (!strictProtocol && route.protocol !== 'chat-completions' && isWorkBuddyProtocolUnsupported(refusedStatus, refusedDetail)) {
          route = { ...route, protocol: 'chat-completions', reasoning: WORKBUDDY_PROTOCOL_REASONING['chat-completions'] }
          servedProtocol = route.protocol
          built = bodyFor(route)
          cacheKeyScope = `${credentials.backend}\u0000${route.protocol}`
          payload = encode(built.body)
          continue
        }

        // The refusal is scoped to this backend: another deployment in the same pool may still
        // accept the field. `refusesPromptCacheKey` also requires a rejection word, so a 400 that
        // merely echoes the body cannot disable it.
        if (
          !promptCacheKeyRefused.has(cacheKeyScope)
          && route.protocol === 'chat-completions'
          && refusesPromptCacheKey(refusedStatus, refusedDetail)
        ) {
          promptCacheKeyRefused.add(cacheKeyScope)
          payload = encode(built.body)
          continue
        }

        // 11128, chat only, and ONLY the channel wording: the same code also
        // reports a missing conversation header group and a first-message check,
        // neither of which a message move can repair. Spending the one retry on
        // those would leave the real cause unreported.
        if (
          !relocated
          && refusedStatus === 400
          && route.protocol === 'chat-completions'
          && isChannelRefusal11128(refusedDetail)
        ) {
          const key = chatSystemKey(built.body)
          if (key !== '') {
            const moved = relocateSystemToInstructions(built.body)
            if (moved !== null) {
              relocated = true
              // Remembered before the replay: the NEXT conversation of the same
              // agent relocates up front instead of being refused first.
              rememberRefusedSystemKey(key)
              built.body = moved
              payload = encode(moved)
              continue
            }
          }
        }

        // 401 is handled entirely on the refused account: never rotate to the next account and replay
        // the same request there, and never spend a single-use refresh token on a bare edge 401.
        if (refusedStatus === 401) {
          const kind = classify401Refusal(refusedDetail, response.headers)
          if (kind === 'rt-revoked') {
            // Confirmed 12153: the token family is already dead server-side.
            if (pool !== null && accountId !== undefined) {
              await pool.markAuthFailed?.(accountId, t('wb.auth.renewDead'), 'expired').catch(() => undefined)
            }
            throw new LlmError(
              `${PROVIDER_NAME} sign-in session was revoked by the server (12153); its refresh token is no longer usable. `
              + 'Do not sign in repeatedly in quick succession: check that no other tool or device is refreshing this same account, then sign in once.',
              'INVALID_CREDENTIAL',
              { status: 401 },
            )
          }
          if (kind === 'session-revoked') {
            await this.coolDown401(accountId, pool, `${PROVIDER_NAME} 401 Session has been revoked`)
            throw new LlmError(
              `${PROVIDER_NAME} Session has been revoked (401): the gateway reports this session family as revoked. `
              + 'No refresh token was spent and the sign-in was NOT marked invalid from an edge response alone.'
              + `${refusedDetail ? ` ${refusedDetail}` : ''}`,
              'PROVIDER_ERROR',
              { status: 401 },
            )
          }
          if (kind === 'bare') {
            // Bare 401 (HTML page, empty body or codeless JSON): never spend a refresh token on it.
            // Only a newer access token another holder already wrote may be adopted and replayed once.
            if (!renewed) {
              const reread = await this.rereadCredential(accountId)
              if (reread !== null && reread.accessToken !== credentials.accessToken) {
                credentials = reread
                renewed = true
                continue
              }
            }
            await this.coolDown401(accountId, pool, `${PROVIDER_NAME} 401`)
            throw nonCredential401Failure(refusedDetail, false)
          }
          if (!renewed) {
            const reread = await this.rereadCredential(accountId)
            if (reread !== null && reread.accessToken !== credentials.accessToken) {
              credentials = reread
              renewed = true
              continue
            }
            try {
              credentials = pool !== null && accountId !== undefined
                ? await pool.renewCredential(accountId, fetchFn, credentials)
                : await this.store.renew(credentials, (current) => refreshCredentials(current, {
                    fetchFn,
                    product: accountOutboundProduct(current, settings.outboundIdentity, accountId ?? workBuddyAccountId(current)),
                  }))
              renewed = true
              continue
            } catch (error) {
              if (isPoolPausedError(error)) throw error
              if (error instanceof LlmError && error.code === 'INVALID_CREDENTIAL') {
                // Confirmed token-service refusal (12153 / invalid_grant). The pool already records
                // it on pool renewals; record here too so single-credential and test pools converge.
                if (pool !== null && accountId !== undefined) {
                  await pool.markAuthFailed?.(accountId, t('wb.auth.renewDead'), 'expired').catch(() => undefined)
                }
                throw new LlmError(
                  `${PROVIDER_NAME} token refresh was refused by the token service and this sign-in needs a fresh login. `
                  + 'Before signing in again, make sure no other tool or device is refreshing this same account; '
                  + 'repeated rapid sign-ins can trigger an account ban.'
                  + ` ${error.message}`,
                  'INVALID_CREDENTIAL',
                  { cause: error, status: 401 },
                )
              }
              await this.coolDown401(accountId, pool, `${PROVIDER_NAME} 401`)
              if (error instanceof LlmError && error.code === 'ABORTED') throw error
              // Transient or unconfirmed refresh failure: keep the sign-in, surface a non-retryable
              // error so neither the route nor the host loops back into spending tokens.
              throw new LlmError(
                `${PROVIDER_NAME} credential was refused (401) and renewal did not complete; the sign-in was NOT marked invalid and no other account was tried: `
                + `${error instanceof Error ? error.message : String(error)}`,
                'PROVIDER_ERROR',
                { cause: error, status: 401 },
              )
            }
          }
          // The replay after a successful renewal also met 401: never renew a second time.
          await this.coolDown401(accountId, pool, `${PROVIDER_NAME} 401`)
          throw nonCredential401Failure(refusedDetail, false, true)
        }
        break
      }

      if (response.ok) break

      // Code 11140 is an ACCOUNT verdict: the gateway barred who is asking, not
      // one model. The pool freezes the account out of everything, and the
      // request stops here: the same request replayed on the next account is
      // what spreads a risk-control flag across the whole pool.
      if (isAccountRestriction(refusedDetail)) {
        const failure = accountRestrictedFailure(refusedDetail, refusedStatus)
        if (pool !== null && accountId !== undefined) {
          await pool.markAccountRestriction(accountId, {
            code: WORKBUDDY_RESTRICTED_ACCOUNT_CODE,
            ...(refusedDetail === '' ? {} : { message: refusedDetail }),
          })
        }
        throw failure
      }

      const failure = classifyFailure(refusedStatus, refusedDetail, response.headers)
      const finalFailure = strictProtocol
        ? lockedProtocolFailure(failure, route.protocol, refusedStatus, refusedDetail)
        : failure

      if (pool !== null && accountId !== undefined) {
        // A full queue or an overloaded vendor is a fact about the CHANNEL: every
        // account meets the same queue, so nothing is parked and nothing rotates.
        if (isUpstreamBusy(refusedDetail)) throw finalFailure
        // Exhausted credits are an ACCOUNT fact that lifts with the next daily
        // grant, not a model window: the whole account rests until then.
        if (isCreditExhausted(refusedStatus, refusedDetail)) {
          await pool.markCooldown(accountId, failure.failure.providerRetryAfterMs ?? POOL_COOLDOWN_MS, `${PROVIDER_NAME} credits exhausted`)
            .catch(() => undefined)
          if (await pool.hasAnotherAvailableAccountFor(tried, options.model)) continue
          throw finalFailure
        }
        // 11158: this account's TYPE may not use the model, while another account
        // type may. Park the pair, keep the account for every other model.
        if (readErrorCode(refusedDetail) === MODEL_NOT_ENTITLED_CODE) {
          pool.markModelCooldown(accountId, options.model, MODEL_NOT_ENTITLED_PARK_MS)
          if (await pool.hasAnotherAvailableAccountFor(tried, options.model)) continue
          throw finalFailure
        }
        // The classifier already resolved this: header first, then the reset
        // instant the body named. Reading the header alone would park a 24h
        // allowance for the five-minute default and retry into the same wall.
        const after = failure.failure.providerRetryAfterMs ?? retryAfterMs(response.headers)
        if (failure.code === 'RATE_LIMIT') {
          // Two different refusals arrive as 429. A SHORT one (a transient rate
          // limit, seconds) belongs to the account, exactly as before. A LONG
          // one — the 24h account x model window that `code 6004` names a reset
          // for — parks only that model, so the account keeps serving the rest of
          // its catalog instead of leaving the pool for a day.
          const longWindow = after !== undefined && after > POOL_COOLDOWN_MS
          if (longWindow) {
            pool.markModelCooldown(accountId, options.model, after)
            if (await pool.hasAnotherAvailableAccountFor(tried, options.model)) continue
          } else {
            await pool.markCooldown(accountId, after ?? POOL_COOLDOWN_MS, `${PROVIDER_NAME} 429`)
              .catch(() => undefined)
            if (await pool.hasAnotherAvailableAccountFor(tried, options.model)) continue
          }
        } else if (failure.code === 'INVALID_CREDENTIAL' && refusedStatus !== 401) {
          // Non-401 credential verdict (e.g. a credential-worded 403); 401 paths returned above.
          if (await pool.hasAnotherAvailableAccountFor(tried, options.model)) continue
        }
      }

      throw finalFailure
    }

    if (response === undefined) throw new LlmError('WorkBuddy produced no response', 'PROVIDER_ERROR')
    if (response.body === null) throw new LlmError('WorkBuddy returned an empty response body', 'PROVIDER_ERROR')

    const recorded = { tokens: 0 }
    let chatState: WorkBuddyStreamState | undefined
    let messagesState: MessagesStreamState | undefined
    let responsesState: WorkBuddyResponsesState | undefined
    try {
      if (servedProtocol === 'anthropic-messages') {
        const state = createMessagesStreamState()
        messagesState = state
        yield* this.countedChunks(
          this.drainStream(
            response.body,
            state,
            processMessagesStreamLine,
            closeMessagesStream,
            assertMessagesStreamComplete,
            (current) => current.finished,
            activity,
          ),
          recorded,
        )
      } else if (servedProtocol === 'responses') {
        const state = createWorkBuddyResponsesState()
        responsesState = state
        yield* this.countedChunks(
          streamWorkBuddyResponses(response, signal, options.model, state, activity),
          recorded,
        )
      } else if (servedProtocol === 'generate-content') {
        yield* this.countedChunks(
          streamWorkBuddyGenerateContent(response, signal, options.model, activity),
          recorded,
        )
      } else {
        const state = createStreamState(options.model)
        chatState = state
        yield* this.countedChunks(
          this.drainStream(
            response.body,
            state,
            processStreamLine,
            closeStream,
            assertStreamComplete,
            (current) => current.finished,
            activity,
          ),
          recorded,
        )
      }
    } finally {
      const usageState = chatState ?? messagesState ?? responsesState
      const credit = usageState?.credit ?? 0
      if (servedAccountId !== undefined && (recorded.tokens > 0 || credit > 0)) {
        // Fire-and-forget: a counter that fails to persist must not fail a
        // request the user already paid for.
        void this.options.usageLedger?.record(servedAccountId, options.model, recorded.tokens, credit)
      }
      const quota = usageState?.quota ?? null
      if (pool !== null && servedAccountId !== undefined && quota !== null) {
        const delay = quotaSkipDelay(settings.guardrails.quotaSkipPercent, quota.percent, quota.resetAt, Date.now())
        // Park the model the quota actually names when the gateway names one; the
        // requested id may be an alias of the served id.
        if (delay !== undefined) pool.markModelCooldown(servedAccountId, quota.model ?? options.model, delay)
      }
    }
  }

  /**
   * Re-read the stored credential, for a token another process may have written.
   *
   * The desktop app and any sibling plugin share this directory, and a token
   * written there is already the newest one available: refreshing over it would
   * rotate the account's refresh token out from under whoever signed in last.
   * A failed read answers null — it is a fallback, not a verdict.
   */
  private async rereadCredential(accountId?: string): Promise<WorkBuddyCredentials | null> {
    try {
      const settings = await this.settings()
      return await this.store.read({
        // A pooled retry may belong to any account, not the single-credential
        // selection. Never adopt a token written for a different account.
        force: true,
        accountId: accountId ?? settings.selectedAccountId,
        hiddenAccountIds: settings.hiddenAccountIds,
      })
    } catch {
      return null
    }
  }

  /**
   * Count this request's billed tokens off its usage frame.
   *
   * Both protocols send exactly one usage frame at the end; the cache counts are
   * added back because the aggregate the surfaces report excludes them, so a
   * cached turn would otherwise be recorded as almost free.
   */
  private async *countedChunks(
    source: AsyncIterable<StreamChunk>,
    recorded: { tokens: number },
  ): AsyncGenerator<StreamChunk> {
    for await (const chunk of source) {
      if (chunk.type === 'usage') {
        recorded.tokens = chunk.usage.inputTokens
          + chunk.usage.outputTokens
          + (chunk.usage.cacheReadTokens ?? 0)
          + (chunk.usage.cacheWriteTokens ?? 0)
      }
      yield chunk
    }
  }

  /**
   * Read one SSE body into chunks, protocol-agnostically.
   *
   * Bytes on the wire are the liveness signal: a heartbeat or status frame that
   * produces no displayable chunk still proves the connection is alive, so the
   * watchdog timer is reset at the transport layer, not at the parser.
   */
  private async *drainStream<State>(
    body: ReadableStream<Uint8Array>,
    state: State,
    parse: (line: string, state: State) => StreamChunk[],
    close: (state: State) => StreamChunk[],
    assertComplete: (state: State) => void,
    isFinished: (state: State) => boolean,
    activity: StreamActivity | undefined,
  ): AsyncGenerator<StreamChunk> {
    for await (const line of readStreamLines(body, { activity, cancelOnEarlyReturn: true })) {
      for (const chunk of parse(line, state)) yield chunk
      if (isFinished(state)) return
    }
    if (isFinished(state)) return
    assertComplete(state)
    for (const chunk of close(state)) yield chunk
  }

}


/**
 * How long to park a model whose promotional quota crossed the user's threshold, or undefined to keep
 * serving it. The park ends at the reset the gateway named, so nothing is parked without one.
 */
export function quotaSkipDelay(
  thresholdPercent: number,
  usedPercent: number,
  resetAt: number | null,
  now: number,
): number | undefined {
  if (!(thresholdPercent > 0) || usedPercent < thresholdPercent || resetAt === null) return undefined
  const delay = resetAt - now
  return delay > 0 ? delay : undefined
}

/** The gateway's code for a thinking signature it did not make. */
const SIGNATURE_REFUSED_CODE = 11159

/** "This account type may not use this model": another account type may. */
export const MODEL_NOT_ENTITLED_CODE = 11158

/** How long an account × model pair stays parked after 11158; an entitlement rarely changes within a day. */
export const MODEL_NOT_ENTITLED_PARK_MS = 24 * 60 * 60 * 1000

/** Longest wait a queue or overload body may name before it is treated as a parse artefact. */
const MAX_QUEUE_RETRY_AFTER_MS = 10 * 60 * 1000

/**
 * Wording the gateway pairs with 11140 when it bars an account. The code alone is not enough: the
 * same number has been seen on bodies that are not a ban, and a false positive freezes a healthy
 * account and may pause the whole pool. `restrict` must name the ACCOUNT; a content-policy refusal
 * ("request restricted") is a request problem, not an account verdict.
 */
const ACCOUNT_RESTRICTED_WORDING = /request illegal|unusual activity|"(?:msg|message)"\s*:\s*"restricted"|account[^.]{0,60}restrict|restrict(?:ed|ion)?[^.]{0,60}account|账号存在异常行为|账号[^。]{0,20}限制|已被限制使用/i

/** Whether a refusal is the account-barring 11140, judged on code AND wording. */
export function isAccountRestriction(detail: string): boolean {
  return readErrorCode(detail) === ERROR_CODE.ACCOUNT_RESTRICTED && ACCOUNT_RESTRICTED_WORDING.test(detail)
}

/** Whether a refusal is the channel's queue (6020 waiting, 6021 full) rather than anything about the account. */
export function isUpstreamBusy(detail: string): boolean {
  const code = readErrorCode(detail)
  return code === 6020 || code === 6021
}

/** Whether a refusal says the account's credits are spent: 402, or 429 with business code 14018. */
export function isCreditExhausted(status: number, detail: string): boolean {
  return status === 402 || (status === 429 && readErrorCode(detail) === 14018)
}

/**
 * Seconds-based wait a queue (`data.retry_after`) or overload (`retry_policy.retry_after`) body names, as
 * milliseconds. These bodies carry no Retry-After header, so the structured field is the only source.
 */
export function readQueueRetryAfter(detail: string): number | undefined {
  const matched = /"retry_after"\s*:\s*(\d+)/.exec(detail)
  if (matched === null) return undefined
  const seconds = Number(matched[1])
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  return Math.min(seconds * 1000, MAX_QUEUE_RETRY_AFTER_MS)
}

/**
 * Delay until the next 04:00 Beijing time, when the daily credit grant lands. Computed on a fixed
 * UTC+8 clock rather than the host's zone: the grant follows the service's day, not the user's.
 */
export function untilNextCreditReset(now = Date.now()): number {
  const offsetMs = 8 * 60 * 60 * 1000
  const shifted = now + offsetMs
  const dayStart = shifted - (((shifted % 86_400_000) + 86_400_000) % 86_400_000)
  let target = dayStart + 4 * 60 * 60 * 1000
  if (target <= shifted) target += 86_400_000
  return target - shifted
}

/**
 * The failure a 11140 is reported as.
 *
 * Account-scoped, so it is classified apart from every model-scoped refusal: the
 * message says the ACCOUNT is barred (not that a model is unavailable, not that
 * a quota window is full), because the remedy is a different account or a release
 * from the service, and no retry can help.
 */
export function accountRestrictedFailure(detail: string, status: number): LlmError {
  return new LlmError(
    `${PROVIDER_NAME} barred this account (11140): the subscription refused to serve it at all, `
    + `which is not a model park and not a usage window. Every model of this account is affected; `
    + `use another account or have this one released by the service.${detail ? ` ${detail}` : ''}`,
    'ACCOUNT_RESTRICTED',
    { status },
  )
}

/** Non-retryable 401 that neither spends a refresh token nor marks the sign-in dead. */
function nonCredential401Failure(detail: string, sessionRevoked: boolean, refreshSpent = false): LlmError {
  const message = refreshSpent
    ? `${PROVIDER_NAME} refused the renewed credential too (401); the sign-in was NOT marked invalid and no other account was tried.`
    : sessionRevoked
      ? `${PROVIDER_NAME} Session has been revoked (401); no refresh token was spent and the sign-in was NOT marked invalid.`
      : `${PROVIDER_NAME} refused this request once (401); no refresh token was spent and the sign-in was NOT marked invalid: a bare 401 is not proof of a dead sign-in.`
  return new LlmError(
    `${message}${detail ? ` ${detail}` : ''}`,
    'PROVIDER_ERROR',
    { status: 401 },
  )
}

/**
 * Map one failed HTTP response onto a DSH failure.
 *
 * The subscription reports its own conditions inside a JSON `code` while the
 * status line stays generic, so the body is read for the specific cases the
 * status alone cannot express — notably the quota signal, whose message carries
 * the instant the allowance resets.
 */
export function classifyFailure(
  status: number,
  detail: string,
  headers?: Headers,
): LlmError {
  const code = readErrorCode(detail)

  // 401/403 are not credential verdicts here: intermediaries and lane policy can refuse a valid bearer.
  if (status === 401) {
    const kind = classify401Refusal(detail, headers)
    if (kind !== 'rt-revoked' && kind !== 'token-refused') {
      return nonCredential401Failure(detail, kind === 'session-revoked')
    }
    return new LlmError(
      `${PROVIDER_NAME} rejected the stored credential (401)${kind === 'rt-revoked' ? ' (token revoked / 12153)' : ''}. `
      + `Sign in again with the CodeBuddy desktop client.${detail ? ` ${detail}` : ''}`,
      'INVALID_CREDENTIAL',
      { status },
    )
  }

  if (status === 403) {
    if (refusalIsNotCredential(detail)) {
      return new LlmError(
        `${PROVIDER_NAME} refused this request (403) before it reached the model: `
        + `the refusal did not name a rejected credential, so it most likely came from a proxy, `
        + `a gateway rule or another component on this lane rather than from the subscription. `
        + `The stored credential was left untouched.${detail ? ` ${detail}` : ''}`,
        // PROVIDER_ERROR, deliberately OUTSIDE this route's retry set: the same
        // request meets the same rule, so retrying only spends quota to hear it
        // again. It is also NOT a credential verdict, which is what keeps the
        // pool's accounts out of the `markAuthFailed` path.
        'PROVIDER_ERROR',
        { status },
      )
    }
    return new LlmError(
      `${PROVIDER_NAME} rejected the stored credential (${status}). `
      + `Sign in again with the CodeBuddy desktop client.${detail ? ` ${detail}` : ''}`,
      'INVALID_CREDENTIAL',
      { status },
    )
  }

  if (isCreditExhausted(status, detail)) {
    return new LlmError(
      `${PROVIDER_NAME} credits are used up on this account; it rests until the next daily grant (04:00 Beijing time).`
      + `${detail ? ` ${detail}` : ''}`,
      'RATE_LIMIT',
      { status: status === 429 ? 429 : undefined, providerRetryAfterMs: untilNextCreditReset() },
    )
  }

  // The channel's own queue, not this account: the body names how long to wait.
  if (isUpstreamBusy(detail)) {
    const after = readQueueRetryAfter(detail)
    return new LlmError(
      `${PROVIDER_NAME} is queueing requests for this model right now (${code}); try again shortly or pick another model.`
      + `${detail ? ` ${detail}` : ''}`,
      'RATE_LIMIT',
      { status: 429, ...(after === undefined ? {} : { providerRetryAfterMs: after }) },
    )
  }

  // Quota exhaustion and rate limiting both arrive as 429, and the body says
  // which; either way the account cannot serve this request right now, so the
  // failure is retryable under the bounded policy with the reset instant the
  // service reported.
  if (status === 429 || code === 6004 || code === 14003) {
    // A structured Retry-After is authoritative; otherwise the body's reset
    // wall clock is the only thing that says how long the account is out.
    const after = (headers ? retryAfterMs(headers) : undefined) ?? readRateLimitReset(detail)
    return new LlmError(
      `${PROVIDER_NAME} rate limit or plan quota reached. Check the quota card in Settings > WorkBuddy.`
      + `${detail ? ` ${detail}` : ''}`,
      'RATE_LIMIT',
      { status: status === 429 ? 429 : undefined, ...(after === undefined ? {} : { providerRetryAfterMs: after }) },
    )
  }

  // `code 11102` covers two measured conditions that share one code: the model is not served in
  // this account's region, or the account's plan is not entitled to it. Retrying cannot help
  // either way, and the remedy is the same — pick a different model — so both are reported
  // together rather than guessed apart.
  if (code === 11102) {
    return new LlmError(
      `${PROVIDER_NAME} does not serve this model for the signed-in account: it is either `
      + `unavailable in the account's region or not included in its plan. `
      + `Pick a different model in Settings > WorkBuddy.${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  if (code === MODEL_NOT_ENTITLED_CODE) {
    return new LlmError(
      `${PROVIDER_NAME} does not let this account type use the model (11158); an account of another type may.`
      + `${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  // Request-level refusals: the same body fails on every account, so none rotates.
  if (code === 11103) {
    return new LlmError(
      `${PROVIDER_NAME} has not enabled the backend this model runs on (11103). Pick a different model.`
      + `${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }
  if (code === 11101) {
    return new LlmError(
      `${PROVIDER_NAME} could not parse the request body (11101). This is a request-shape problem, not an account problem.`
      + `${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }
  if (code === 11151) {
    return new LlmError(
      `${PROVIDER_NAME} rejected a message with empty content (11151).${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  // An unreadable or unsupported image is a request problem, not a transient
  // one; the caller must drop or replace the attachment.
  if (code === 11135 || code === 11133) {
    return new LlmError(
      `${PROVIDER_NAME} rejected the request parameters (${code}). `
      + `An image may be unsupported by this model or unreadable.${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }


  // Code 11140 is an ACCOUNT verdict, not a model park: the gateway barred who
  // is asking, so every model of that account is refused at once and no
  // per-model cooldown can express it.
  if (isAccountRestriction(detail)) return accountRestrictedFailure(detail, status)

  // 11159 is a REFUSED THINKING SIGNATURE, and it must never be read as 11128.
  // the repair is different (drop the block that cannot be verified, never move
  // the system prompt), and the chat endpoint's 11128 branch would send the next
  // request down a path that cannot help. The two codes are matched whole, so a
  // numeric prefix cannot alias either.
  if (code === SIGNATURE_REFUSED_CODE) {
    return new LlmError(
      `${PROVIDER_NAME} refused a thinking block's signature (11159). A replayed reasoning block `
      + `whose signature this route did not produce cannot be verified, so it has to be dropped `
      + `rather than replayed.${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  if (code === 11128) {
    // The code is overloaded upstream and the message says which reading is
    // meant: "conversation id missing" or "Illegal API invocation from an
    // unapproved channel" is the gateway refusing the request's channel or
    // client-fingerprint verification, while the system-first wording is the
    // history check. Naming only the latter sends the reader down the wrong path.
    const channelRejected = /conversation id|unapproved channel/i.test(detail)
    return new LlmError(
      channelRejected
        ? `${PROVIDER_NAME} blocked the request at its channel check (11128): the gateway did not `
          + 'accept it as an official client request. This is a plugin-side gap, not an account problem.'
          + `${detail ? ` ${detail}` : ''}`
        : `${PROVIDER_NAME} rejected the message history: the conversation must open with a system prompt.`
          + `${detail ? ` ${detail}` : ''}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  if (status >= 500 || code === 11134) {
    // An overloaded vendor names its own wait in `retry_policy.retry_after`.
    const after = code === 11134 ? readQueueRetryAfter(detail) : undefined
    return new LlmError(
      `${PROVIDER_NAME} upstream server error (${status}): ${detail || 'No response'}`,
      'SERVER',
      { status, ...(after === undefined ? {} : { providerRetryAfterMs: after }) },
    )
  }

  const failure = `${PROVIDER_NAME} API error (${status}): ${detail || 'No response'}`
  return new LlmError(
    isHttpContextOverflow(status, detail) ? failure : appendImageRejectionGuidance(failure, status, detail),
    isHttpContextOverflow(status, detail) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
    { status },
  )
}

/**
 * Whether a 403 body carries POSITIVE evidence that the refusal was not a credential verdict. The test is deliberately one-sided. A body this function cannot
 * read — empty, HTML from a gateway, malformed JSON, a JSON envelope with nothing decisive in it — answers FALSE, which keeps the long-standing
 * `INVALID_CREDENTIAL` behaviour. Failing closed that way is right for a credential gate: unreadable evidence must never be the reason a rejected token stays in
 * rotation. What flips the verdict is the shape this route's own subscriptions do NOT use. The service speaks NUMERIC codes (`readErrorCode`); an
 * application-layer refusal from a proxy or another plugin in the lane speaks a STRING code, and says so in its own field names.
 */
function refusalIsNotCredential(detail: string): boolean {
  const text = detail.trim()
  if (text === '' || !text.startsWith('{')) return false

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  if (typeof parsed !== 'object' || parsed === null) return false

  const envelope = parsed as Record<string, unknown>
  const inner = typeof envelope.error === 'object' && envelope.error !== null
    ? envelope.error as Record<string, unknown>
    : envelope

  // A numeric code is this subscription's own vocabulary, so its verdict stands.
  if (typeof inner.code === 'number' || typeof envelope.code === 'number') return false

  // A string code is a different layer speaking: the subscription never sends one.
  if (typeof inner.code === 'string' && inner.code !== '') return true

  // Otherwise require the explicit "do not retry" statement, paired with a
  // message, so a JSON object carrying neither a code nor a message (an empty
  // envelope) is not read as evidence of anything.
  const retryable = inner.retryable ?? envelope.retryable
  const hasMessage = typeof inner.message === 'string' || typeof envelope.message === 'string'
  if (retryable === false && hasMessage) return true

  const type = inner.type ?? envelope.type
  return typeof type === 'string' && type === 'server_error' && hasMessage
}

/** How far out a reset instant may be and still be treated as one. */
const MAX_RESET_HORIZON_MS = 7 * 24 * 60 * 60 * 1000

const RESET_STAMP_RE = /(?:resets?\s+at|reset\s+at|将在)\s*(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/
const RESET_TZ_RE = /UTC([+-])(\d{1,2})(?::?(\d{2}))?/

/**
 * The reset instant a quota refusal names, as a delay from now. A 24h allowance that is exhausted
 * answers 429 / `code 6004` with the wall clock it lifts — but only in the MESSAGE, never in a header,
 * and in two realm-specific wordings (measured: intl "… resets at 2026-09-20 10:50:48 UTC+8", cn "… 将在
 * 2026-10-09 14:44:59 UTC+8 重置"). An absent `UTC±h` marker means UTC, which is how the sibling
 * implementation reads it too.
 */
export function readRateLimitReset(detail: string, now = Date.now()): number | undefined {
  const stamp = RESET_STAMP_RE.exec(detail)
  if (stamp === null) return undefined
  const [, date, clock] = stamp
  const parts = `${date} ${clock}`.split(/[- :]/).map((part) => Number(part))
  const [year, month, day, hour, minute, second] = parts
  if (parts.length !== 6 || parts.some((part) => !Number.isFinite(part))) return undefined

  const zone = RESET_TZ_RE.exec(detail)
  let offsetMs = 0
  if (zone !== null) {
    const hours = Number(zone[2] ?? '0')
    const minutes = Number(zone[3] ?? '0')
    const sign = zone[1] === '-' ? -1 : 1
    offsetMs = sign * (hours * 60 + minutes) * 60_000
  }

  // The stamp is a wall clock expressed at that offset, so the instant is the
  // UTC reading minus the offset.
  const at = Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0, second ?? 0) - offsetMs
  if (!Number.isFinite(at)) return undefined
  const delay = at - now
  // A past instant says the window already lifted; an absurdly distant one is
  // a parse artefact, not a 24h allowance. Either way the caller's default wins.
  if (delay <= 0 || delay > MAX_RESET_HORIZON_MS) return undefined
  return delay
}

/** Read the subscription's own numeric error code out of a response body. */
export function readErrorCode(detail: string): number | null {
  const matched = /"code"\s*:\s*(\d+)/.exec(detail)
  if (matched === null) return null
  const parsed = Number(matched[1])
  return Number.isFinite(parsed) ? parsed : null
}

export { PROVIDER_ID, PROVIDER_NAME }
