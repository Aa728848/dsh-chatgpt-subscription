/** DSH LlmAdapter for Doubao Work, reusing the shared single-key adapter shell. */
import {
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
} from '@deepseek-ai/dsh-llm'
import {
  SingleKeyChatAdapter,
  createSingleKeyAdapterRuntime,
  type SingleKeyAdapterDriver,
  type SingleKeyAdapterOptions,
  type SingleKeyAdapterRuntime,
} from '../_openai-chat/adapter.ts'
import type { StreamActivity } from '../../common/idle-watchdog.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { outputReservation } from '../../common/output-reservation.ts'
import { readStreamLines } from '../../common/sse-reader.ts'
import type { StreamTimingRecord } from '../../common/stream-timing.ts'
import type { DoubaoWorkReasoningEffort, DoubaoWorkSettingsDto } from '../../../shared/doubao-work-contracts.ts'
import {
  DOUBAO_WORK_FALLBACK_MODELS,
  type DoubaoWorkModelEntry,
} from './model-catalog.ts'
import {
  DOUBAO_WORK_RATE_LIMIT_COOLDOWN_MS,
  DoubaoWorkClient,
  hasDoubaoWorkExplicitZeroRetryAfter,
  isDoubaoWorkAuthFailure,
  isDoubaoWorkRateLimitFailure,
  type DoubaoWorkFetch,
} from './client.ts'
import type { DoubaoWorkAccountLease, DoubaoWorkAccountPool } from './account-pool.ts'
import {
  assertDoubaoWorkStreamComplete,
  buildDoubaoWorkRequest,
  closeDoubaoWorkStream,
  createDoubaoWorkStreamState,
  flushDoubaoWorkSse,
  processDoubaoWorkSseLine,
  takeNextDoubaoWorkHandoff,
} from './mapper.ts'
import { PROVIDER_ID, PROVIDER_NAME, STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS } from './types.ts'
import { doubaoWorkText } from './messages.ts'

export type DoubaoWorkAdapterSettings = Pick<
  DoubaoWorkSettingsDto,
  'enabled' | 'enabledModelIds' | 'contextWindowOverrides' | 'defaultReasoningEffort'
>

export interface DoubaoWorkAdapterOptions {
  readonly pool: DoubaoWorkAccountPool
  readonly readSettings: () => Promise<DoubaoWorkAdapterSettings>
  /** Catalog selection owned by the integration layer (live > snapshot > bundled). */
  readonly readCatalog?: () => Promise<readonly DoubaoWorkModelEntry[]>
  readonly client?: DoubaoWorkClient
  readonly fetchFn?: DoubaoWorkFetch
  readonly runtime?: SingleKeyAdapterRuntime
  readonly timing?: (record: StreamTimingRecord) => void
}

function inputModalities(): Array<'text'> {
  return ['text']
}

function catalogOf(options: DoubaoWorkAdapterOptions): Promise<readonly DoubaoWorkModelEntry[]> {
  return options.readCatalog === undefined
    ? Promise.resolve(DOUBAO_WORK_FALLBACK_MODELS)
    : options.readCatalog()
}

function selectedModels(
  settings: DoubaoWorkAdapterSettings,
  catalog: readonly DoubaoWorkModelEntry[],
): readonly DoubaoWorkModelEntry[] {
  if (settings.enabledModelIds === null) return catalog
  const selected = new Set(settings.enabledModelIds)
  return catalog.filter(entry => selected.has(entry.id))
}

/** Resolve only an exact id/wire id in the current catalog; never a stale or fallback row. */
function findCatalogModel(
  catalog: readonly DoubaoWorkModelEntry[],
  model: string | undefined,
): DoubaoWorkModelEntry | undefined {
  if (model === undefined || typeof model !== 'string') return undefined
  return catalog.find(item => item.id === model)
    ?? catalog.find(item => item.id === model.trim())
    ?? catalog.find(item => item.wireId === model)
}

function retryableBeforeStream(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false
  // A generic 5xx/transport failure may be a length problem; never hide it by
  // switching accounts. Only credential and explicit rate-limit refusals rotate.
  return error.code === 'AUTH' || error.code === 'RATE_LIMIT'
}

function preferredEffort(settings: DoubaoWorkAdapterSettings, entry: DoubaoWorkModelEntry): DoubaoWorkReasoningEffort | undefined {
  const configured = settings.defaultReasoningEffort
  if (configured !== null && entry.reasoningEfforts.includes(configured)) return configured
  return entry.defaultReasoningEffort ?? undefined
}

function makeDriver(
  options: DoubaoWorkAdapterOptions,
  runtime: SingleKeyAdapterRuntime,
): SingleKeyAdapterDriver {
  const pool = options.pool
  const client = options.client ?? new DoubaoWorkClient({
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
  return {
    providerName: PROVIDER_NAME,
    retryPolicy: runtime.retryPolicy,
    async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
      const settings = await options.readSettings()
      if (!settings.enabled) return []
      const data = await pool.read().catch(() => null)
      if (data === null || data.accounts.length === 0) return []
      const catalog = await catalogOf(options)
      return selectedModels(settings, catalog).map(entry => ({
        provider: provider || PROVIDER_ID,
        id: entry.id,
        name: entry.name,
        inputModalities: inputModalities(),
      }))
    },
    async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
      if (signal?.aborted) throw new LlmError(doubaoWorkText('adapter.resolveAborted'), 'ABORTED')
      const settings = await options.readSettings()
      const catalog = await catalogOf(options)
      const entry = findCatalogModel(catalog, model)
      if (entry === undefined) throw new LlmError(doubaoWorkText('adapter.modelNotFound', { model }), 'INVALID_REQUEST')
      const contextWindow = settings.contextWindowOverrides[entry.id] === undefined
        ? entry.defaultContextWindow
        : Math.max(1, Math.min(settings.contextWindowOverrides[entry.id]!, entry.maxContextWindow))
      const configured = preferredEffort(settings, entry)
      const defaultEffort = configured !== undefined && entry.reasoningEfforts.includes(configured)
        ? ReasoningEffortId(configured) : undefined
      return {
        provider,
        id: model,
        name: entry.name,
        inputModalities: inputModalities(),
        toolUpdate: 'in-history',
        context: { contextWindow },
        ...outputReservation(contextWindow, entry.maxOutputTokens),
        ...(entry.reasoningEfforts.length === 0 ? {} : {
          reasoning: {
            efforts: entry.reasoningEfforts.map(effort => ({
              id: ReasoningEffortId(effort), name: effort,
            })),
            ...(defaultEffort === undefined ? {} : { defaultEffort }),
          },
        }),
      }
    },
    async *requestStream(
      requestOptions: GenerateOptions,
      signal: AbortSignal,
      adapterOptions: SingleKeyAdapterOptions,
      activity?: StreamActivity,
    ): AsyncGenerator<import('../../common/llm-compat.ts').StreamChunk> {
      const settings = await options.readSettings()
      if (!settings.enabled) throw new LlmError(doubaoWorkText('adapter.disabled'), 'INVALID_REQUEST')
      const catalog = await catalogOf(options)
      const entry = findCatalogModel(catalog, requestOptions.model)
      if (entry === undefined) throw new LlmError(doubaoWorkText('adapter.modelNotFound', { model: requestOptions.model }), 'INVALID_REQUEST')
      const normalized = normalizeGenerateOptions(requestOptions)
      const tried = new Set<string>()
      let attempts = 0
      let lease: DoubaoWorkAccountLease | undefined
      let response: Response | undefined
      let built: ReturnType<typeof buildDoubaoWorkRequest> | undefined
      const activeClient = options.client ?? new DoubaoWorkClient({
        ...(adapterOptions.fetchFn === undefined ? {} : { fetchFn: adapterOptions.fetchFn }),
        ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      })
      while (response === undefined) {
        attempts += 1
        // Build before taking a lease so unsupported images, budget refusals or
        // invalid projections cannot leak an account lease. Each retry still
        // receives fresh local ids because this runs inside the loop.
        built = buildDoubaoWorkRequest(normalized, entry, {
          contextWindowOverrides: settings.contextWindowOverrides,
          defaultReasoningEffort: settings.defaultReasoningEffort,
        })
        lease = await pool.acquireLease({ ...(signal === undefined ? {} : { signal }), excludeIds: tried })
        try {
          response = await activeClient.openChat(lease.credentials, built.body, signal)
        } catch (error) {
          if (signal.aborted || (error instanceof LlmError && error.code === 'ABORTED')) {
            lease.release()
            throw new LlmError(doubaoWorkText('adapter.requestAborted'), 'ABORTED', { cause: error })
          }
          const accountId = lease.accountId
          tried.add(accountId)
          if (isDoubaoWorkAuthFailure(error)) {
            await lease.markAuthFailed(doubaoWorkText('adapter.authFailedReason')).catch(() => undefined)
          } else if (isDoubaoWorkRateLimitFailure(error)) {
            const after = (error as { failure?: { providerRetryAfterMs?: unknown } }).failure?.providerRetryAfterMs
            const explicitZero = hasDoubaoWorkExplicitZeroRetryAfter(error)
            await lease.markCooldown(
              explicitZero
                ? 0
                : typeof after === 'number' && Number.isFinite(after) && after >= 0 ? after : DOUBAO_WORK_RATE_LIMIT_COOLDOWN_MS,
              doubaoWorkText('adapter.rateLimitReason'),
            ).catch(() => undefined)
          }
          lease.release()
          if (!retryableBeforeStream(error) || attempts >= 2) throw error
          if (!(await pool.hasAnotherAvailableAccount(tried).catch(() => false))) throw error
        }
      }
      if (lease === undefined || built === undefined || response === undefined) {
        lease?.release()
        throw new LlmError(doubaoWorkText('adapter.noSession'), 'PROVIDER_ERROR')
      }
      const heldLease = lease
      const releaseLeaseOnAbort = (): void => { heldLease.release() }
      signal.addEventListener('abort', releaseLeaseOnAbort, { once: true })
      if (signal.aborted) releaseLeaseOnAbort()
      const state = createDoubaoWorkStreamState({
        model: entry.id,
        promptText: built.promptText,
        tools: (normalized.tools ?? []).map(tool => ({ name: tool.name })),
      })
      let current = response
      try {
        while (true) {
          if (current.body === null) throw new LlmError(doubaoWorkText('client.emptyStream'), 'PROVIDER_ERROR')
          for await (const line of readStreamLines(current.body, { activity, cancelOnEarlyReturn: true })) {
            for (const chunk of processDoubaoWorkSseLine(line, state)) yield chunk
            if (state.ended) break
          }
          if (!state.ended) {
            for (const chunk of flushDoubaoWorkSse(state)) yield chunk
          }
          const handoff = takeNextDoubaoWorkHandoff(state)
          if (handoff === undefined) break
          current = await activeClient.openContinuation(lease.credentials, {
            taskId: handoff.taskId,
            seqStart: 0,
            appendScene: handoff.appendScene,
          }, signal)
        }
        assertDoubaoWorkStreamComplete(state)
        for (const chunk of closeDoubaoWorkStream(state)) yield chunk
      } finally {
        signal.removeEventListener('abort', releaseLeaseOnAbort)
        heldLease.release()
        void current.body?.cancel().catch(() => undefined)
      }
    },
  }
}

export class DoubaoWorkAdapter extends SingleKeyChatAdapter {
  constructor(options: DoubaoWorkAdapterOptions, adapterOptions: Omit<SingleKeyAdapterOptions, 'fetchFn'> & { fetchFn?: DoubaoWorkFetch } = {}) {
    const runtime = options.runtime ?? createSingleKeyAdapterRuntime(PROVIDER_ID)
    const fetchFn = options.fetchFn ?? adapterOptions.fetchFn
    super(makeDriver(options, runtime), {
      ...adapterOptions,
      ...(fetchFn === undefined ? {} : { fetchFn }),
      ...(options.timing === undefined ? {} : { timing: options.timing }),
    })
  }
}

export { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS }
