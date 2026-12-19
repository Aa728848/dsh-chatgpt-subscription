/**
 * The Antigravity (ACP) LLM adapter: one DSH model call, translated into one ACP turn on the official
 * `agy` process.
 */

import { randomUUID } from 'node:crypto'
import { timeoutOf } from '@deepseek-ai/dsh-timeout'
import {
  LlmAdapter,
  LlmError,
  resolveRetryPolicy,
  type GenerateOptions as HarnessGenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import {
  normalizeGenerateOptions,
  type ContentBlock,
  type GenerateOptions,
  type Message,
  type ToolResultBlock,
} from '../../common/llm-compat.ts'
import { STREAM_IDLE_TIMEOUT_CODE, STREAM_IDLE_TIMEOUT_MS, wrapStreamWithWatchdog } from '../../common/idle-watchdog.ts'
import {
  NO_RESOLVED_IMAGES,
  imageBlockToInline,
  resolveRequestImages,
  type AttachmentImageReader,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'
import type {
  AntigravityAcpModelDto,
  AntigravityAcpNativeToolPolicy,
  AntigravityAcpRecoveryDto,
  AntigravityAcpRecoveryOutcome,
  AntigravityAcpRecoverySource,
  AntigravityAcpUsageDto,
} from '../../../shared/antigravity-acp-contracts.ts'
import { AcpClient, AcpError, closeAcpSession, initializeAcpClient, type AcpClientHandlers, type AcpFeatures } from './acp-client.ts'
import { McpBridge, type ToolCallImage, type ToolCallOutcome } from './mcp-bridge.ts'
import { acpError } from './errors.ts'
import { AcpPromptText, readChunkText } from './prompt-text.ts'
import {
  normalizeAcpUsage,
  readAcpUsage,
  type AcpUsageCursor,
} from './usage.ts'
import {
  ACP_MAX_INLINE_IMAGE_BYTES,
  buildPrompt,
  canContinue,
  fingerprintMessages,
  isDeliverableMessage,
  isHumanMessage,
  recoveryTextSequence,
  renderDeliverable,
  restoredPromptStart,
  type AcpPromptBlock,
} from './history.ts'
import type { AntigravityAcpSettings, AntigravityAcpSettingsStore } from './settings.ts'
import type { AcpSessionRef, AcpSessionStateStore } from './session-state.ts'
import type { AcpUpstreamCooldownStore } from './cooldown.ts'
import {
  ACP_AUTH_REQUIRED_CODE,
  PROVIDER_ID,
  PROVIDER_NAME,
  findModel,
  preferAuthMethod,
  toModelInfo,
  toResolvedModelInfo,
} from './types.ts'
import { asRecord } from '../../common/json-utils.ts'
import { sessionScope, type SessionScope } from './session-identity.ts'
import { sessionSetup, checkImages } from './session-setup.ts'
import { AcpProcessPool } from './session-pool.ts'
import { TurnEvents } from './turn-events.ts'
import { AuxiliaryRequests } from './auxiliary.ts'
import { asLlmError, checkActive, configureModel, promptFailure, terminalReason, type TurnOutcome } from './turn-engine.ts'
import { isBridgeToolCall, permissionOption } from './tool-policy.ts'

/** Retry policy: transport faults are worth another attempt; a refusal or an auth wall is not. */
const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 2,
  // A generic RPC error after dispatch does not prove that no tool ran.
  retryableCodes: ['ACP_DISCONNECTED', 'TRANSPORT', 'SERVER', 'TIMEOUT', 'STREAM_CLOSED'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.antigravity-acp.retry')

/**
 * First-output budget. The agent may think for minutes before its first byte: a thinking model
 * accepts the prompt and then stays silent. 240 s covers that think time and still fails a dead
 * stream before the caller gives up.
 */
export const ACP_FIRST_OUTPUT_TIMEOUT_MS = 240_000

/** Idle budget between protocol messages once the agent has started answering. */
export const ACP_STREAM_IDLE_TIMEOUT_MS = STREAM_IDLE_TIMEOUT_MS

/** How long a timed-out native prompt waits for a DSH retry before it is cancelled. */
export const DEFAULT_DETACHED_TURN_TIMEOUT_MS = 60_000

/** Cancellation is complete only when the original prompt acknowledges its terminal result. */
export const DEFAULT_CANCEL_CONFIRMATION_TIMEOUT_MS = 10_000

const INTERRUPTED_TURN_INSTRUCTION = 'The previous ACP turn was interrupted. Its partial work may be incomplete; continue from this conversation and answer the new input below.'

/** How many finished processes stay warm for the next turn. */
export const DEFAULT_IDLE_PROCESS_LIMIT = 2

/** How long a warm process may sit unused. */
export const DEFAULT_IDLE_PROCESS_TIMEOUT_MS = 300_000

/** How many turns may be in flight at once before this line refuses rather than queueing forever. */
export const DEFAULT_MAX_ACTIVE_TURNS = 4

/**
 * Recycle a warm process even when an older agent cannot close individual sessions
 * or keeps resources for conversations that must remain resumable.
 */
export const DEFAULT_MAX_SESSIONS_PER_PROCESS = 100

/**
 * How many finished ACP sessions stay parked for reuse. Two matches the conversations a
 * person realistically switches between; beyond that the parked session is recycled and
 * its process returns to the idle pool.
 */
export const DEFAULT_DORMANT_SESSION_LIMIT = 2

/** How long one parked session stays ready before its process is recycled. */
export const DEFAULT_DORMANT_SESSION_TIMEOUT_MS = 300_000

/** Where the executable comes from. */
export interface AcpLaunch {
  /** Absolute path of the executable. */
  command: string
  /** Arguments that select ACP stdio mode (`acp` plus any flags). */
  args: string[]
  /** Version string when the resolver could read one. */
  version?: string
}

/** The catalog view this adapter advertises. */
export interface AcpCatalogView {
  models: AntigravityAcpModelDto[]
  imageSupported?: boolean
  /** True when this is a rehydrated snapshot rather than a live read. */
  synced: boolean
}

/** Options this adapter is constructed with. */
export interface AntigravityAcpAdapterOptions {
  /** This line's own preferences. */
  settings: AntigravityAcpSettingsStore
  /** Resolve the executable; rejects with a user-readable message when none is usable. */
  resolveLaunch(): Promise<AcpLaunch>
  /** Read the live catalogue, or undefined while the line cannot reach the agent. */
  loadCatalog(options?: { signal?: AbortSignal }): Promise<AcpCatalogView | undefined>
  /** Durable image reader for prompt images. */
  attachments?: AttachmentImageReader
  /** Working directory each ACP session is created in. */
  cwd?(sessionId?: string): string
  /** Test seam: construct the protocol client for one process. */
  spawnClient?(launch: AcpLaunch, cwd: string, handlers: AcpClientHandlers): AcpClient
  /** Idle warm processes to keep for the next turn. */
  idleProcessLimit?: number
  /** How long one warm process may sit idle. */
  idleProcessTimeoutMs?: number
  /** Turns allowed in flight at once. */
  maxActiveTurns?: number
  /** ACP sessions one warm process may open before it is recycled. */
  maxSessionsPerProcess?: number
  /** Finished ACP sessions kept ready for the next user message. */
  dormantSessionLimit?: number
  /** How long one parked session may sit unused. */
  dormantSessionTimeoutMs?: number
  /** Test seam for the detached-turn reattachment window. */
  detachedTurnTimeoutMs?: number
  /** Test seam for waiting on the cancelled prompt's terminal response. */
  cancelConfirmationTimeoutMs?: number
  /** Durable pointers for resuming across process restarts; omitted disables it. */
  sessionState?: AcpSessionStateStore
  /** Durable cooldown after an upstream refusal; omitted disables it. */
  cooldown?: AcpUpstreamCooldownStore
  now?(): number
}

interface PumpReplay {
  chunks: StreamChunk[]
  textIndex: number | undefined
  text: string
  reasoningIndex: number | undefined
  reasoning: string
  nextIndex: number
  yieldedUsage: boolean
}

interface Restore { entry: AcpSessionRef; method: 'resume' | 'load' }

interface Call {
  scope: SessionScope
  options: GenerateOptions
  settings: AntigravityAcpSettings
  images: ResolvedRequestImages
  effort: string | undefined
  signal: AbortSignal
  activity: { pulse(): void }
}

interface BoundSession {
  scope: SessionScope
  client: AcpClient
  bridge: McpBridge
  features: AcpFeatures
  acpSessionId: string
  sessionsUsed: number
  model: string
  effort: string | undefined
  usageCursor: AcpUsageCursor | null
  covered: number
  fingerprint: string
  lossy: boolean
}

interface LiveTurn extends BoundSession {
  turnId: string
  journaled: boolean
  queue: TurnEvents
  settled: TurnOutcome | undefined
  consumer: number
  /** Original prompt request, whose terminal response confirms cancellation. */
  promptDone: Promise<void> | undefined
  /** Set while only the DSH consumer detached; the native prompt is still running. */
  detached: boolean
  detachTimer: ReturnType<typeof setTimeout> | undefined
  /** Ordered output and open block positions needed by a reattached consumer. */
  replay: PumpReplay | undefined
  /** Shared by concurrent close paths so cancellation is awaited only once. */
  closing: Promise<void> | undefined
  /** Bridge calls already surfaced to the harness, by call id. */
  surfaced: Set<string>
  /** Native tool calls already reported to the user, by call id. */
  notedNative: Set<string>
  /** Decided at turn start: report native tool use, or fail the turn at the first one. */
  nativeToolPolicy: AntigravityAcpNativeToolPolicy
  /** Set once the turn has emitted a tool call and is waiting for the harness. */
  awaitingHarness: boolean
  parkable: boolean
  closed: boolean
}

interface DormantTurn extends BoundSession {
  /** Whether the next increment needs an interruption boundary. */
  interrupted: boolean
  /** Idle timer that recycles the process. */
  timer: ReturnType<typeof setTimeout> | undefined
}

interface SessionBinding { acpSessionId?: string; turn?: LiveTurn }

/** A load replay larger than this cannot be compared safely in memory. */
const RECOVERY_REPLAY_MAX_CHARS = 2 * 1024 * 1024

export class AntigravityAcpAdapter extends LlmAdapter {
  private readonly live = new Map<string, LiveTurn>()
  /** Finished sessions, keyed by DSH session, waiting for the next user message. */
  private readonly dormant = new Map<string, DormantTurn>()
  private readonly pool: AcpProcessPool
  private readonly auxiliary = new AuxiliaryRequests()
  private readonly running = new Set<LiveTurn>()
  private readonly starting = new Set<string>()
  private readonly lifetime = new AbortController()
  private epoch = new AbortController()
  private generation = 0
  private readonly imagesByModel = new Map<string, boolean>()
  private activeTurns = 0
  private lastUsage: AntigravityAcpUsageDto | undefined
  /** Latest user-actionable recovery decision, without session or prompt data. */
  private lastRecovery: AntigravityAcpRecoveryDto | undefined
  /**
   * Context occupancy reported by `usage_update`, when the server sends it.
   *
   * Kept apart from {@link lastUsage} on purpose: occupancy is how full the
   * context window is, not how many tokens a turn billed, and collapsing the two
   * is how a card ends up showing a fabricated cost.
   */
  private lastOccupancy: { used: number; size: number; at: number } | undefined
  /**
   * Context window the server reported for each model through `usage_update`.
   *
   * The handshake's model list carries no capacity, so this is the only live
   * window the line ever learns. It is per model and lasts for the process: the
   * shipped table covers the models nobody has run yet, this overrides it once
   * the agent has told us how full the window really was.
   */
  private readonly observedContextWindows = new Map<string, number>()
  /**
   * Remembers the last main turn's effort so an unnamed auxiliary request sets
   * the same thought_level instead of the settings default on the ACP session.
   */
  private readonly effortMemory = new SessionEffortMemory()

  private readonly options: AntigravityAcpAdapterOptions

  constructor(options: AntigravityAcpAdapterOptions) {
    super()
    this.options = options
    this.pool = new AcpProcessPool(
      options.idleProcessLimit ?? DEFAULT_IDLE_PROCESS_LIMIT,
      options.idleProcessTimeoutMs ?? DEFAULT_IDLE_PROCESS_TIMEOUT_MS,
      options.maxSessionsPerProcess ?? DEFAULT_MAX_SESSIONS_PER_PROCESS,
    )
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }

  providerRetryPolicy(): ResolvedRetryPolicy {
    return RETRY_POLICY
  }

  /** Token counts of the last completed turn, for the status card. */
  usage(): AntigravityAcpUsageDto | undefined {
    return this.lastUsage
  }

  /** Latest durable-session recovery decision, for the settings card. */
  recovery(): AntigravityAcpRecoveryDto | undefined {
    return this.lastRecovery
  }

  /** Context occupancy of the live turn, when the server reported it. */
  occupancy(): { used: number; size: number; at: number } | undefined {
    return this.lastOccupancy
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    // The switch is read first, like every other line in this repository: a line
    // the user switched off must not spawn the agent just to answer with an empty
    // list. Reading the catalogue first meant a disabled line still paid a whole
    // `agy` process on every picker refresh.
    const settings = await this.options.settings.read()
    if (!settings.enabled) return []
    const view = await this.options.loadCatalog().catch(() => undefined)
    return this.visibleModels(view?.models ?? [], settings).map((model) =>
      toModelInfo(provider, model, this.imagesByModel.get(model.id) ?? view?.imageSupported ?? false))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (!(await this.options.settings.read()).enabled) throw acpError('ACP_DISABLED')
    const view = await this.options.loadCatalog({ signal }).catch(() => undefined)
    return toResolvedModelInfo(provider, findModel(view?.models ?? [], model), this.observedContextWindows.get(model),
      this.imagesByModel.get(model) ?? view?.imageSupported ?? false)
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  stream(options: HarnessGenerateOptions): AsyncIterable<StreamChunk> {
    return (async function* (this: AntigravityAcpAdapter) {
      const settings = await this.options.settings.read()
      if (!settings.enabled) throw acpError('ACP_DISABLED')
      yield* wrapStreamWithWatchdog(
        (watchdogSignal, activity) => this.runAsIterable(options, watchdogSignal, activity),
        options.signal,
        settings.streamIdleTimeoutMs,
        STREAM_IDLE_TIMEOUT_CODE,
        PROVIDER_NAME,
        ACP_FIRST_OUTPUT_TIMEOUT_MS,
      )
    }).call(this)
  }

  /** A changed login or launch configuration must never reissue a pointer from its predecessor. */
  async forgetConversations(): Promise<void> {
    this.generation++
    this.epoch.abort()
    this.epoch = new AbortController()
    this.lastRecovery = undefined
    this.lastUsage = undefined
    this.lastOccupancy = undefined
    this.imagesByModel.clear()
    this.observedContextWindows.clear()
    // An orphaned tool round has no consumer to stop it after a settings reset.
    const stale = [...this.running]
    for (const turn of stale) turn.parkable = false
    await Promise.all([this.pool.drain(), this.options.sessionState?.clear(),
      ...stale.map(turn => this.closeTurn(turn)),
      ...[...this.dormant.values()].map(entry => this.closeDormant(entry))])
  }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.all([this.pool.drain(true),
      ...[...this.dormant.values()].map(entry => this.closeDormant(entry, true)),
      ...[...this.running].map(turn => this.closeTurn(turn))])
  }

  private async *runAsIterable(
    options: HarnessGenerateOptions,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): AsyncGenerator<StreamChunk> {
    const lifecycle = AbortSignal.any([signal, this.lifetime.signal, this.epoch.signal])
    const cooldown = this.options.cooldown
    if (cooldown !== undefined) {
      const remaining = await cooldown.remaining().catch(() => 0)
      if (remaining > 0) {
        throw acpError('ACP_UPSTREAM_BLOCKED',
          `A previous upstream refusal is cooling down for another ${Math.ceil(remaining / 1_000)}s.`)
      }
    }
    try {
      yield* await this.run(options, lifecycle, activity)
    } catch (error) {
      if (isUpstreamBlocked(error)) await cooldown?.block().catch(() => undefined)
      throw error
    }
  }

  private async run(
    rawOptions: HarnessGenerateOptions,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): Promise<AsyncGenerator<StreamChunk>> {
    checkActive(signal)
    const options = this.effortMemory.follow(normalizeGenerateOptions(rawOptions))
    assertNoSamplingControls(options)
    const owner = String(options.sessionId ?? '')
    const auxiliary = options.purpose !== undefined && options.purpose !== 'assistant'
    const reusable = !auxiliary && owner.length > 0
    const id = auxiliary ? randomUUID() : owner || this.anonymousContinuation(options.messages) || randomUUID()
    // Title, report and compaction requests are text transformations, not tool continuations.
    const projected = auxiliary ? { ...options, tools: [] } : options
    const generation = this.generation
    const settings = await this.options.settings.read()
    if (!settings.enabled) throw acpError('ACP_DISABLED')
    checkActive(signal)
    const launch = await this.options.resolveLaunch().catch(error => { throw asLlmError(error) })
    const directory = this.options.cwd?.(owner || undefined) ?? process.cwd()
    const scope = sessionScope(projected, id, directory, launch, generation, reusable)
    const images = await resolveRequestImages(options, this.options.attachments, signal)
      .catch((): ResolvedRequestImages => NO_RESOLVED_IMAGES)
    const effort = options.reasoningEffort === undefined
      ? settings.defaultReasoningEffort ?? undefined
      : String(options.reasoningEffort)
    const call = { scope, options: projected, settings, images, effort, signal, activity }
    this.checkScope(scope, signal)
    if (auxiliary && owner && options.purpose !== 'compaction') {
      return this.auxiliary.run(projected, scope.connection, effort, signal, () => this.acquire(call))
    }
    return this.acquire(call)
  }

  /** No session id: only an outstanding randomly issued tool id can identify a continuation. */
  private anonymousContinuation(messages: readonly Message[]): string | undefined {
    for (const turn of this.live.values()) {
      if (turn.scope.reusable || !turn.awaitingHarness) continue
      const reply = messages.slice(turn.covered).some(message => message.content.some(block =>
        block.type === 'tool-result' && turn.surfaced.has(String(block.toolCallId))))
      if (reply && canContinue(messages, turn.covered, turn.fingerprint)) return turn.scope.id
    }
    return undefined
  }

  private async acquire(call: Call): Promise<AsyncGenerator<StreamChunk>> {
    const { scope, options, signal, activity, effort, images } = call
    const { id, generation, reusable } = scope
    this.checkScope(scope, signal)
    if (this.starting.has(id)) throw acpError('ACP_SESSION_LIMIT')
    this.starting.add(scope.id)
    try {
      if (reusable || this.live.has(id)) {
        const live = this.live.get(id)
        if (live?.closing) await live.closing
        else if (live) {
          if (scope.identity === live.scope.identity && generation === live.scope.generation
            && live.model === options.model && live.effort === effort) {
            if (live.detached && live.covered === options.messages.length
              && fingerprintMessages(options.messages, 0, live.covered) === live.fingerprint) {
              return this.reattachTurn(live, signal, activity)
            }
            if (canContinue(options.messages, live.covered, live.fingerprint)) {
              const continuation = await this.continueTurn(live, options, images, signal, activity)
              if (continuation) return continuation
            }
          }
          await this.closeTurn(live)
        }
        this.lastRecovery = undefined
      }
      if (this.activeTurns >= (this.options.maxActiveTurns ?? DEFAULT_MAX_ACTIVE_TURNS)) {
        throw acpError('ACP_SESSION_LIMIT')
      }
      this.activeTurns++
      try {
        return await this.startTurn(call)
      } catch (error) {
        this.activeTurns--
        checkActive(signal)
        throw asLlmError(error)
      }
    } finally {
      this.starting.delete(scope.id)
    }
  }

  private checkScope(scope: SessionScope, signal: AbortSignal): void {
    checkActive(signal)
    checkActive(this.lifetime.signal)
    if (scope.generation !== this.generation) throw new LlmError('Antigravity session changed.', 'ABORTED')
  }

  private async startTurn(call: Call): Promise<AsyncGenerator<StreamChunk>> {
    const { scope, options, signal } = call
    const { id } = scope
    const state = scope.reusable ? this.options.sessionState : undefined
    const pending = await state?.readPending(id).catch(() => true)
    const parked = this.dormant.get(id)
    this.checkScope(scope, signal)
    if (pending) {
      if (parked) await this.closeDormant(parked)
      await state?.delete(id).catch(() => undefined)
      return this.recoveryStream(await this.open(call), 'replay', 'interrupted')
    }
    if (parked) {
      if (parked.client.alive && parked.scope.identity === scope.identity && parked.scope.generation === scope.generation
        && !parked.lossy && canContinue(options.messages, parked.covered, parked.fingerprint)) {
        this.dormant.delete(id)
        clearTimeout(parked.timer)
        try {
          return this.recoveryStream(await this.open(call, parked), 'parked', 'restored')
        } catch (error) {
          this.checkScope(scope, signal)
          if (!(error instanceof LlmError && error.code === 'UNSUPPORTED_OPTION')) throw error
        }
      } else await this.closeDormant(parked)
    } else {
      const entry = await state?.read(id).catch(() => undefined)
      if (entry) {
        if (this.usablePersisted(entry, options, scope)) {
          for (const method of ['resume', 'load'] as const) {
            const stream = await this.open(call, undefined, { entry, method })
            if (stream) return this.recoveryStream(stream, method, 'restored')
          }
        }
        await state?.delete(id, entry.acpSessionId).catch(() => undefined)
      }
    }
    const stream = await this.open(call)
    return scope.reusable && options.messages.some(m => m.role === 'assistant')
      ? this.recoveryStream(stream, 'replay', 'replayed') : stream
  }

  private usablePersisted(entry: AcpSessionRef, options: GenerateOptions, scope: SessionScope): boolean {
    if (entry.unverified || entry.lossy || entry.identity !== scope.identity || entry.cwd !== scope.cwd) return false
    // The pointer covers the request, not its answer. A saved warning in that answer
    // identifies a bad session even before the first resume after an upgrade.
    const answer = options.messages[entry.covered]
    if (answer?.role === 'assistant') {
      const text = new AcpPromptText()
      for (const block of answer.content) if (block.type === 'text') text.push(block.text)
      if (text.invalidArgument) return false
    }
    return canContinue(options.messages, entry.covered, entry.fingerprint)
  }

  /** Cold start, durable restore and parked reuse share one pre-dispatch ownership boundary. */
  private async open(call: Call, parked?: DormantTurn): Promise<AsyncGenerator<StreamChunk>>
  private async open(call: Call, parked: undefined, restore: Restore): Promise<AsyncGenerator<StreamChunk> | undefined>
  private async open(call: Call, parked?: DormantTurn, restore?: Restore): Promise<AsyncGenerator<StreamChunk> | undefined> {
    const { scope, signal, options, images, settings, effort, activity } = call
    this.checkScope(scope, signal)
    const queue = new TurnEvents()
    const bridge = parked?.bridge ?? new McpBridge(options.tools ?? [])
    bridge.suspend()
    const binding: SessionBinding = {}
    const handlers = this.handlers(queue, activity, binding)
    const warm = parked || restore ? undefined : this.pool.take(scope.connection)
    const client = parked?.client ?? warm?.client ?? this.spawn(scope, handlers)
    let handedOff = false
    let recovering = restore !== undefined
    try {
      let features: AcpFeatures
      let systemInSession = parked !== undefined
      let sessionId: string
      if (parked) {
        sessionId = parked.acpSessionId
        features = parked.features
      } else {
        if (warm) client.rebind(handlers)
        const init = await initializeAcpClient(client, signal)
        this.checkScope(scope, signal)
        if (restore && !(restore.method === 'resume' ? client.supportsSessionResume : client.supportsSessionLoad)) return undefined
        const setup = await sessionSetup(init, scope, bridge, restore ? restore.entry.gateway === true : undefined)
        this.checkScope(scope, signal)
        features = setup.features
        systemInSession = setup.systemInSession
        if (restore) {
          sessionId = await this.restoreSession(client, restore, setup.params, call)
        } else {
          sessionId = await this.createSession(client, setup.params, init, signal)
        }
      }
      binding.acpSessionId = sessionId
      client.rebind(handlers)
      if (!parked || parked.model !== options.model || parked.effort !== effort) {
        await configureModel(client, sessionId, options.model, effort, signal)
      }
      recovering = false
      this.checkScope(scope, signal)
      this.imagesByModel.set(options.model, features.image)
      const previous = parked ?? restore?.entry
      const start = previous ? restoredPromptStart(options.messages, previous.covered) : 0
      const preamble: AcpPromptBlock[] = []
      if (!parked && bridge.hasTools && !bridge.usesGateway) preamble.push({ type: 'text', text: BRIDGE_ONLY_INSTRUCTION })
      if (parked?.interrupted) preamble.push({ type: 'text', text: INTERRUPTED_TURN_INSTRUCTION })
      const prompt = buildPrompt(options, images, start, { preamble, systemInSession })
      checkImages(prompt, features)
      const turn: LiveTurn = {
        scope, client, bridge, features, acpSessionId: sessionId, queue,
        turnId: randomUUID(), journaled: false, consumer: 0,
        covered: prompt.coveredMessages, fingerprint: prompt.fingerprint, lossy: prompt.lossy,
        model: options.model, effort, nativeToolPolicy: settings.nativeToolPolicy,
        settled: undefined, promptDone: undefined, detached: false, detachTimer: undefined,
        replay: undefined, closing: undefined, surfaced: new Set(), notedNative: new Set(),
        awaitingHarness: false, closed: false, parkable: scope.reusable,
        usageCursor: parked ? parked.usageCursor : restore ? null : { outputTokens: 0, thoughtTokens: 0 },
        sessionsUsed: parked ? parked.sessionsUsed : (warm?.sessions ?? 0) + 1,
      }
      await this.startPrompt(turn, prompt.blocks, signal, binding)
      this.running.add(turn)
      if (turn.parkable) this.live.set(scope.id, turn)
      handedOff = true
      return this.pump(turn, signal, activity)
    } catch (error) {
      this.checkScope(scope, signal)
      if (recovering) return undefined
      throw error
    } finally {
      if (!handedOff) {
        queue.close()
        if (binding.acpSessionId && !restore) await closeAcpSession(client, binding.acpSessionId)
        await bridge.close().catch(() => undefined)
        await client.dispose().catch(() => undefined)
      }
    }
  }

  private async createSession(
    client: AcpClient, params: Record<string, unknown>, init: Record<string, unknown> | undefined, signal: AbortSignal,
  ): Promise<string> {
    const authMethods = Array.isArray(init?.authMethods)
      ? init.authMethods
        .map((entry) => String((entry as Record<string, unknown>).id ?? ''))
        .filter((id) => id !== '')
      : []
    const create = async (): Promise<string> => {
      checkActive(signal)
      const result = asRecord(await client.request('session/new', params, signal))
      const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : undefined
      if (!sessionId?.trim()) throw new LlmError('Antigravity ACP did not return a session id.', 'INVALID_RESPONSE')
      return sessionId
    }
    try {
      return await create()
    } catch (error) {
      if (!needsAuth(error, authMethods)) throw error
      // The agent answers `Authentication required` when it holds no credentials.
      // `authenticate` hands the sign-in to the official process, which is the
      // only thing that ever sees a token.
      checkActive(signal)
      await client.request('authenticate', { methodId: preferAuthMethod(authMethods) }, signal)
      return create()
    }
  }

  private async restoreSession(client: AcpClient, restore: Restore, params: Record<string, unknown>, call: Call): Promise<string> {
    const { method, entry } = restore
    const replay = new ReplayTranscript()
    client.rebind({
      onSessionUpdate: (sessionId, update) => {
        if (method === 'load' && sessionId === entry.acpSessionId) replay.push(update)
        call.activity.pulse()
      },
      onActivity: () => call.activity.pulse(),
    })
    const result = asRecord(await client.request(`session/${method}`, { ...params, sessionId: entry.acpSessionId }, call.signal))
    if (!result || (result.sessionId !== undefined && result.sessionId !== entry.acpSessionId)) {
      throw new Error('ACP returned an unexpected session id.')
    }
    if (method === 'load') {
      const end = restoredPromptStart(call.options.messages, entry.covered)
      const expected = call.options.messages.slice(0, end).flatMap(message =>
        recoveryTextSequence([message]).map(text => ({ role: message.role, text })))
      if (replay.overflow || !replay.matches(expected)) {
        throw new Error('ACP load did not prove the saved conversation.')
      }
    }
    return entry.acpSessionId
  }

  private spawn(scope: SessionScope, handlers: AcpClientHandlers): AcpClient {
    const { cwd, launch } = scope
    if (this.options.spawnClient !== undefined) return this.options.spawnClient(launch, cwd, handlers)
    return new AcpClient({ command: launch.command, args: launch.args, cwd }, handlers)
  }

  private handlers(queue: TurnEvents, activity: Call['activity'], binding: SessionBinding): AcpClientHandlers {
    return {
      onSessionUpdate: (sessionId, update) => {
        if (!binding.turn || binding.turn.settled || !ownsSession(binding, sessionId)) return
        queue.update(update)
        activity.pulse()
      },
      onPermissionRequest: async (id, params) => {
        const current = () => binding.turn && binding.turn.scope.generation === this.generation
          && !binding.turn.settled && !binding.turn.closing && !queue.cancelled && ownsSession(binding, id)
        if (!binding.turn || !current()) return undefined
        if (isBridgeToolCall(asRecord(params.toolCall), binding.turn.bridge)) return permissionOption(params, true)
        if (binding.turn.scope.auxiliary) return permissionOption(params, false)
        const settings = await this.options.settings.read()
        if (!current()) return undefined
        return permissionOption(params, settings.enabled && settings.nativeToolPolicy === 'allow' && settings.permissionPolicy === 'allow')
      },
      onExit: (detail) => {
        queue.push({
          sessionUpdate: 'process_exit',
          detail: { code: detail.code ?? null, signal: detail.signal ?? null },
        })
      },
      onActivity: () => activity.pulse(),
    }
  }

  /** Deliver results to the outstanding native prompt rather than issuing a second one. */
  private async continueTurn(
    turn: LiveTurn,
    options: GenerateOptions,
    images: ResolvedRequestImages,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): Promise<AsyncGenerator<StreamChunk> | undefined> {
    this.checkScope(turn.scope, signal)
    const added = options.messages.slice(turn.covered)
    const results = collectToolResults(added, images)
    const lastResult = [...results.entries()].reverse().find(([callId]) => turn.surfaced.has(callId))
    const imageBudget = lastResult === undefined ? ACP_MAX_INLINE_IMAGE_BYTES : ACP_MAX_INLINE_IMAGE_BYTES
      - (lastResult[1].images ?? []).reduce((sum, image) => sum + Math.ceil(image.data.length * 0.75), 0)
    // Everything DSH appended since the agent's last step reaches it on the last result: human
    // messages and the harness's own notices/relay messages alike.
    const arrived = added.filter(isDeliverableMessage)
    const arrival = collectArrivals(arrived, images, Math.max(0, imageBudget))
    if (arrival !== undefined && lastResult !== undefined) {
      lastResult[1].text = `${lastResult[1].text}${lastResult[1].text === '' ? '' : '\n\n'}${arrival.text}`
      lastResult[1].images = [...(lastResult[1].images ?? []), ...arrival.images]
    }
    for (const callId of [...turn.surfaced]) {
      const outcome = results.get(callId)
      turn.bridge.settle(callId, outcome === undefined
        ? { text: 'The harness did not return a result for this tool call.', isError: true }
        : outcome)
      turn.surfaced.delete(callId)
    }
    if (arrival !== undefined && lastResult === undefined) {
      // Only use native steering on a connection explicitly advertising it. Legacy servers
      // need a confirmed cancellation before the caller can send the new increment.
      if (!turn.features.steering || turn.settled || turn.awaitingHarness) return undefined
      // Only newly delivered instructions go to the running turn, not its own partial answer.
      const { system: _alreadySent, ...increment } = options
      const steering = buildPrompt({ ...increment, messages: arrived }, images, 0)
      checkImages(steering, turn.features)
      turn.consumer++
      turn.queue.bridgeReady()
      if (turn.detachTimer) clearTimeout(turn.detachTimer)
      turn.replay = undefined
      try {
        const result = asRecord(await turn.client.request('session/prompt', {
          sessionId: turn.acpSessionId, prompt: steering.blocks,
        }, signal))
        if (result?.stopReason !== undefined) terminalReason(result)
        turn.lossy ||= steering.lossy
      } catch (error) {
        turn.parkable = false
        await this.closeTurn(turn)
        throw promptFailure(error).error
      }
    }
    turn.awaitingHarness = false
    turn.covered = options.messages.length
    turn.fingerprint = fingerprintMessages(options.messages, 0, options.messages.length)
    return this.reattachTurn(turn, signal, activity)
  }

  /** Reconnect a retry to the same native prompt and replay what the failed consumer already saw. */
  private reattachTurn(
    turn: LiveTurn,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): AsyncGenerator<StreamChunk> {
    if (turn.detachTimer !== undefined) clearTimeout(turn.detachTimer)
    turn.detachTimer = undefined
    turn.detached = false
    turn.client.rebind(this.handlers(turn.queue, activity, { acpSessionId: turn.acpSessionId, turn }))
    return this.pump(turn, signal, activity)
  }

  /** Drain one turn's updates, yielding harness chunks as they arrive. */
  private async *pump(
    turn: LiveTurn,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): AsyncGenerator<StreamChunk> {
    const consumer = ++turn.consumer
    turn.queue.bridgeReady()
    const replay = turn.replay
    turn.replay = undefined
    let textIndex = replay?.textIndex
    let text = replay?.text ?? ''
    let reasoningIndex = replay?.reasoningIndex
    let reasoning = replay?.reasoning ?? ''
    let nextIndex = replay?.nextIndex ?? 0
    let finished = false
    let yieldedUsage = replay?.yieldedUsage ?? false
    const chunks = replay?.chunks ?? []

    const emit = function* (chunk: StreamChunk): Generator<StreamChunk> {
      chunks.push(chunk)
      yield chunk
    }

    const closeBlocks = function* (): Generator<StreamChunk> {
      if (textIndex !== undefined) {
        yield* emit({ type: 'block-end', index: textIndex, block: { type: 'text', text } })
        textIndex = undefined
      }
      if (reasoningIndex !== undefined) {
        yield* emit({ type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoning } })
        reasoningIndex = undefined
      }
    }

    try {
      if (replay !== undefined) {
        for (const chunk of replay.chunks) yield chunk
      }
      for (;;) {
        if (turn.closed || turn.closing || consumer !== turn.consumer) return
        checkActive(signal)
        const update = turn.queue.take()
        if (update !== undefined) {
          activity.pulse()
          const type = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
          if (type === 'process_exit') {
            const detail = asRecord(update.detail)
            throw acpError(
              'ACP_PROMPT_INTERRUPTED',
              `(code ${String(detail?.code ?? 'null')}, signal ${String(detail?.signal ?? 'none')}).`,
            )
          }
          if (type === 'compaction_update' && update.status === 'completed') {
            // Native compaction resets the counter baseline, not the DSH transcript.
            if (turn.scope.reusable) this.lastOccupancy = undefined
            continue
          }
          if (type === 'usage_update') {
            // Context pressure is not billable usage. One-shot calls must not move the main meter.
            if (!turn.scope.reusable) continue
            const occupancy = readOccupancy(update)
            if (occupancy !== undefined) {
              this.lastOccupancy = { ...occupancy, at: this.now() }
              this.observedContextWindows.set(turn.model, occupancy.size)
            }
            continue
          }
          if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
            const chunk = readChunkText(update)
            if (chunk !== '') {
              if (type === 'agent_message_chunk') {
                if (reasoningIndex !== undefined) {
                  yield* emit({ type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoning } })
                  reasoningIndex = undefined
                  reasoning = ''
                }
                if (textIndex === undefined) {
                  textIndex = nextIndex
                  nextIndex += 1
                  yield* emit({ type: 'block-start', index: textIndex, blockType: 'text' })
                }
                text += chunk
                yield* emit({ type: 'text-delta', index: textIndex, text: chunk })
              } else {
                if (reasoningIndex === undefined) {
                  reasoningIndex = nextIndex
                  nextIndex += 1
                  yield* emit({ type: 'block-start', index: reasoningIndex, blockType: 'reasoning' })
                }
                reasoning += chunk
                yield* emit({ type: 'reasoning-delta', index: reasoningIndex, text: chunk })
              }
            }
            continue
          }
          // Native tool calls bypass DSH permissions. ACP cannot unload them, so policy either rejects
          // at the permission boundary without killing the turn, or records and permits the call.
          if (type === 'tool_call' || type === 'tool_call_update') {
            const native = readNativeToolCall(update, turn.bridge)
            if (native !== undefined) {
              // Strict mode denies the call at the ACP permission boundary; it deliberately does not throw here,
              // because killing the turn leaves the user with an interrupted answer and no tool result. A server
              // that runs a native tool without asking for permission can only be interrupted by cancelling the
              // turn, so the note makes that residual boundary visible instead of pretending it was blocked.
              if (type === 'tool_call' && !turn.notedNative.has(native.callId)) {
                turn.notedNative.add(native.callId)
                const note = turn.nativeToolPolicy === 'cancel'
                  ? nativeToolDeniedNote(native, readNativeToolArguments(update))
                  : nativeToolNote(native, readNativeToolArguments(update))
                if (textIndex === undefined) {
                  textIndex = nextIndex
                  nextIndex += 1
                  yield* emit({ type: 'block-start', index: textIndex, blockType: 'text' })
                }
                text += note
                yield* emit({ type: 'text-delta', index: textIndex, text: note })
              }
            }
          }
          continue
        }

        // A rejected prompt must not dispatch outstanding bridge work.
        if (turn.settled?.error !== undefined) throw turn.settled.error
        if (turn.bridge.pendingCount > 0 && turn.queue.finishText()) continue
        const parked = turn.settled ? [] : turn.bridge.takeParked()
        if (parked.length > 0) {
          for (const call of parked) {
            turn.surfaced.add(call.callId)
            const id = toToolCallId(call.callId)
            const index = nextIndex
            nextIndex += 1
            yield* emit({ type: 'block-start', index, blockType: 'tool-call' })
            yield* emit({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.argumentsText })
            yield* emit({ type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.argumentsText } })
          }
          turn.awaitingHarness = true
          yield* closeBlocks()
          finished = true
          yield* emit({ type: 'finish', reason: { kind: 'tool-calls' } })
          break
        }

        const settled = turn.settled
        if (settled !== undefined) {
          if (settled.usage !== undefined && !yieldedUsage) {
            yieldedUsage = true
            yield* emit({ type: 'usage', usage: settled.usage })
          }
          yield* closeBlocks()
          finished = true
          yield* emit({
            type: 'finish',
            reason: settled.status === 'cancelled'
              ? { kind: 'aborted', failure: { code: 'ABORTED', message: 'Antigravity ACP turn was cancelled.' } }
              : { kind: settled.stopReason === 'max_tokens' ? 'max-tokens' : 'stop' },
          })
          break
        }
        await turn.queue.wait(signal)
      }
    } finally {
      if (consumer !== turn.consumer || turn.closed || turn.closing) {
        // A steering consumer or the close path owns the turn now.
      } else if (!finished && turn.parkable && timeoutOf(signal, STREAM_IDLE_TIMEOUT_CODE) !== undefined && turn.client.alive
        && turn.settled?.error === undefined) {
        // A silent long generation is not a dead local process. Keep the native prompt
        // alive briefly so DSH's retry can consume the same output instead of restarting.
        turn.detached = true
        turn.replay = { chunks, textIndex, text, reasoningIndex, reasoning, nextIndex, yieldedUsage }
        turn.detachTimer = setTimeout(() => {
          void this.closeTurn(turn)
        }, this.options.detachedTurnTimeoutMs ?? DEFAULT_DETACHED_TURN_TIMEOUT_MS)
        turn.detachTimer.unref?.()
      } else if (!finished) {
        await this.closeTurn(turn)
      } else if (turn.awaitingHarness && !turn.parkable) {
        this.live.set(turn.scope.id, turn)
        turn.detachTimer = setTimeout(() => { void this.closeTurn(turn) }, DEFAULT_DETACHED_TURN_TIMEOUT_MS)
        turn.detachTimer.unref?.()
      } else if (!turn.awaitingHarness) {
        turn.closing ??= this.finishTurn(turn)
        await turn.closing
      }
    }
  }

  /** Write the uncertain marker before dispatch, then check cancellation again after disk I/O. */
  private async startPrompt(
    turn: LiveTurn, blocks: AcpPromptBlock[], signal: AbortSignal, binding: SessionBinding,
  ): Promise<void> {
    this.checkScope(turn.scope, signal)
    const state = this.options.sessionState
    if (turn.parkable && state !== undefined) {
      await state.begin(turn.scope.id, {
        identity: turn.scope.identity,
        turnId: turn.turnId,
        acpSessionId: turn.acpSessionId,
        cwd: turn.scope.cwd,
        covered: turn.covered,
        fingerprint: turn.fingerprint,
        tools: turn.scope.tools,
        model: turn.model,
        ...(turn.effort === undefined ? {} : { effort: turn.effort }),
      })
      turn.journaled = true
    }
    try {
      this.checkScope(turn.scope, signal)
    } catch (error) {
      if (turn.journaled) await state?.settle(turn.scope.id, turn.turnId).catch(() => undefined)
      throw error
    }
    binding.turn = turn
    turn.bridge.activate(turn.queue.bridgeReady)
    turn.promptDone = this.sendPrompt(turn, blocks)
  }

  /** Remember only the user-actionable part of one recovery decision. */
  private noteRecovery(
    source: AntigravityAcpRecoverySource,
    outcome: AntigravityAcpRecoveryOutcome,
  ): void {
    this.lastRecovery = {
      source,
      outcome,
      at: this.now(),
    }
  }

  /**
   * Publish one recovery result only after its stream proves usable. A setup or
   * connection failure must leave the card without a success claim.
   */
  private recoveryStream(
    stream: AsyncGenerator<StreamChunk>,
    source: AntigravityAcpRecoverySource,
    outcome: AntigravityAcpRecoveryOutcome,
  ): AsyncGenerator<StreamChunk> {
    const note = (): void => this.noteRecovery(source, outcome)
    return (async function* () {
      let noted = false
      for await (const chunk of stream) {
        if (!noted) {
          note()
          noted = true
        }
        yield chunk
      }
      if (!noted) note()
    })()
  }

  private async sendPrompt(turn: LiveTurn, blocks: AcpPromptBlock[]): Promise<void> {
    const startedAt = this.now()
    try {
      const result = asRecord(await turn.client.request('session/prompt', {
        sessionId: turn.acpSessionId,
        prompt: blocks,
      }))
      const stopReason = terminalReason(result)
      // Classify at RPC settlement, even when a timeout has detached the stream consumer.
      turn.queue.finishText(stopReason)
      const rawUsage = asRecord(result?.usage)
      const sample = rawUsage === undefined ? undefined : readAcpUsage(rawUsage)
      if (turn.queue.compacted) turn.usageCursor = null
      const normalized = sample === undefined ? undefined : normalizeAcpUsage(sample, turn.usageCursor)
      if (normalized !== undefined) turn.usageCursor = normalized.cursor
      const usage = normalized?.usage
      turn.settled = {
        status: stopReason === 'cancelled' ? 'cancelled' : 'completed',
        stopReason,
        ...(usage === undefined ? {} : { usage }),
      }
      if (sample !== undefined && turn.scope.reusable && turn.scope.generation === this.generation) {
        const at = this.now()
        // The status card receives ACP's own counters, not the per-step
        // increments used for token metering. Its cache values are therefore
        // shown as ACP-reported values and never become context pressure.
        this.lastUsage = {
          inputTokens: sample.inputTokens,
          outputTokens: sample.outputTokens,
          ...(sample.cachedReadTokens === undefined ? {} : { cacheReadTokens: sample.cachedReadTokens }),
          ...(sample.cachedWriteTokens === undefined ? {} : { cacheWriteTokens: sample.cachedWriteTokens }),
          at,
          durationMs: at - startedAt,
        }
      }
    } catch (error) {
      turn.usageCursor = null
      turn.settled = promptFailure(error)
    } finally {
      turn.queue.push({ sessionUpdate: 'prompt_settled' })
    }
  }

  /** Cancel one live prompt, parking its session only after ACP confirms a terminal result. */
  private closeTurn(turn: LiveTurn): Promise<void> {
    if (turn.closed) return turn.closing ?? Promise.resolve()
    turn.closing ??= this.confirmClose(turn)
    return turn.closing
  }

  private async confirmClose(turn: LiveTurn): Promise<void> {
    if (turn.detachTimer !== undefined) clearTimeout(turn.detachTimer)
    turn.detachTimer = undefined
    turn.detached = false
    turn.replay = undefined
    turn.queue.close()
    turn.bridge.suspend()
    if (!turn.settled) this.cancelTurn(turn)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (turn.promptDone !== undefined && turn.settled === undefined && turn.client.alive) {
        await Promise.race([
          turn.promptDone,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.options.cancelConfirmationTimeoutMs ?? DEFAULT_CANCEL_CONFIRMATION_TIMEOUT_MS)
          }),
        ])
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    // A rejection is conclusive too; only an unresolved/ambiguous RPC keeps the marker.
    await this.finishTurn(turn)
  }

  /** Only the explicit terminal policy can authorize reuse, never JSON-RPC success alone. */
  private async finishTurn(turn: LiveTurn): Promise<void> {
    if (turn.closed) return
    turn.closed = true
    try {
      await this.finalize(turn)
    } finally {
      this.running.delete(turn)
      if (this.live.get(turn.scope.id) === turn) this.live.delete(turn.scope.id)
    }
  }

  private async finalize(turn: LiveTurn): Promise<void> {
    const { id, generation } = turn.scope
    const owned = this.live.get(id) === turn
    this.activeTurns--
    turn.queue.close()
    turn.bridge.suspend()
    const outcome = turn.settled
    const reusable = outcome?.status === 'completed' || outcome?.status === 'cancelled'
    if (owned && turn.scope.reusable && generation === this.generation) {
      if (!reusable) this.lastRecovery = undefined
      if (reusable && turn.parkable && !turn.lossy) {
        await this.park(turn)
        return
      }
      // An uncertain prompt keeps its marker, including after a process crash.
      if (turn.journaled && outcome && outcome.status !== 'interrupted') {
        await this.options.sessionState?.settle(id, turn.turnId, 'discard').catch(() => undefined)
      }
    }
    await closeAcpSession(turn.client, turn.acpSessionId)
    await this.release(turn, !outcome || outcome.status === 'interrupted' || (!turn.scope.reusable && !turn.scope.auxiliary))
  }

  /**
   * Ask the agent to stop the prompt this turn left running.
   *
   * `session/cancel` is a notification; the matching prompt response, awaited by
   * `confirmClose`, is what proves the native turn actually terminated.
   */
  private cancelTurn(turn: LiveTurn): void {
    if (!turn.client.alive) return
    turn.client.notify('session/cancel', { sessionId: turn.acpSessionId })
  }

  private async park(turn: LiveTurn): Promise<void> {
    const { scope, client, bridge, acpSessionId } = turn
    const canResume = client.supportsSessionResume || client.supportsSessionLoad
    const state = this.options.sessionState
    let durable = false
    try {
      if (state && turn.journaled) {
        if (canResume) {
          const ref = { acpSessionId, cwd: scope.cwd, identity: scope.identity, tools: scope.tools,
            covered: turn.covered, fingerprint: turn.fingerprint, model: turn.model,
            ...(bridge.usesGateway ? { gateway: true } : {}),
            ...(turn.effort === undefined ? {} : { effort: turn.effort }) }
          if (state.commit) durable = await state.commit(scope.id, turn.turnId, ref)
          else {
            await state.write(scope.id, ref)
            await state.settle(scope.id, turn.turnId)
            durable = true
          }
          if (!durable) return this.release(turn, true)
        } else await state.settle(scope.id, turn.turnId, 'discard')
      }
    } catch {
      // A failed commit cannot clear the marker or authorize in-memory continuation.
      return this.release(turn, true)
    }
    const limit = this.options.dormantSessionLimit ?? DEFAULT_DORMANT_SESSION_LIMIT
    if (limit <= 0 || !client.alive || this.lifetime.signal.aborted || scope.generation !== this.generation) {
      if (!durable) await closeAcpSession(client, acpSessionId)
      return this.release(turn)
    }
    const previous = this.dormant.get(scope.id)
    if (previous) await this.closeDormant(previous, true)
    const entry: DormantTurn = {
      scope, client, bridge, acpSessionId, features: turn.features, sessionsUsed: turn.sessionsUsed,
      covered: turn.covered, fingerprint: turn.fingerprint, lossy: turn.lossy,
      model: turn.model, effort: turn.effort, usageCursor: turn.usageCursor,
      interrupted: turn.settled?.status === 'cancelled', timer: undefined,
    }
    entry.timer = setTimeout(() => {
      void this.closeDormant(entry, true)
    }, this.options.dormantSessionTimeoutMs ?? DEFAULT_DORMANT_SESSION_TIMEOUT_MS)
    entry.timer.unref?.()
    this.dormant.set(scope.id, entry)
    while (this.dormant.size > limit) {
      const oldest = this.dormant.values().next().value
      if (!oldest) break
      await this.closeDormant(oldest, true)
    }
  }

  private async closeDormant(entry: DormantTurn, preserve = false): Promise<void> {
    if (this.dormant.get(entry.scope.id) !== entry) return
    this.dormant.delete(entry.scope.id)
    clearTimeout(entry.timer)
    if (!preserve) {
      await closeAcpSession(entry.client, entry.acpSessionId)
      await this.options.sessionState?.delete(entry.scope.id, entry.acpSessionId).catch(() => undefined)
    }
    await this.release(entry)
  }

  private async release(session: BoundSession, retire = false): Promise<void> {
    await session.bridge.close().catch(() => undefined)
    if (retire || session.scope.generation !== this.generation) {
      await session.client.dispose().catch(() => undefined)
    } else await this.pool.release(session.scope.connection, session.client, session.sessionsUsed)
  }

  private visibleModels(
    models: readonly AntigravityAcpModelDto[],
    settings: AntigravityAcpSettings,
  ): AntigravityAcpModelDto[] {
    const enabled = settings.enabledModelIds
    if (enabled === null) return [...models]
    const allowed = new Set(enabled)
    return models.filter((model) => allowed.has(model.id))
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }
}

/** Routing guidance only. Native tools remain subject to the CLI's own policy. */
export const BRIDGE_ONLY_INSTRUCTION = [
  'This turn runs inside an external coding harness.',
  'Your own file-editing, file-writing and shell tools are NOT available and will not be executed by the client.',
  'For every file read, file change, command or other action, call one of the provided tools instead.',
  'If no provided tool covers what you need, stop and say so rather than acting directly.',
].join(' ')

/**
 * Tool results keyed by the call id they answer, from the newly appended messages. A result is not always text.
 * `read_image` and a screenshot tool answer with an image block, and keeping only the text half of that handed the
 * agent an empty string - a successful call it could not tell from a tool that returned nothing. Image blocks are
 * therefore resolved and carried back as MCP `image` content; the byte budget is the same one the prompt uses,
 * because both paths end up inline in the agent's context.
 */
function collectToolResults(
  messages: readonly { content: readonly ContentBlock[] }[],
  images: ResolvedRequestImages,
): Map<string, ToolCallOutcome> {
  const results = new Map<string, ToolCallOutcome>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'tool-result') continue
      const result = block as ToolResultBlock
      const text = result.content
        .map((entry) => (entry.type === 'text' ? entry.text : ''))
        .filter((part) => part !== '')
        .join('\n')
      const carried: ToolCallImage[] = []
      let budget = ACP_MAX_INLINE_IMAGE_BYTES
      for (const entry of result.content) {
        if (entry.type !== 'image') continue
        const inline = imageBlockToInline(entry as unknown as Record<string, unknown>, images)
        if (inline === undefined) continue
        const bytes = Math.ceil(inline.data.length * 0.75)
        // Over budget means the picture is described, not silently dropped: the
        // agent has to know something was there and did not fit.
        if (bytes > budget) continue
        budget -= bytes
        carried.push({ mediaType: inline.mediaType, data: inline.data })
      }
      results.set(result.toolCallId, {
        text,
        ...(carried.length === 0 ? {} : { images: carried }),
        isError: result.isError === true,
      })
    }
  }
  return results
}

interface ArrivalUpdate {
  text: string
  images: ToolCallImage[]
}

/**
 * Render everything that reached the conversation while the agent worked, using the same rendering
 * and labels as the next prompt. The note keeps it from being mistaken for tool output.
 */
function collectArrivals(
  messages: readonly Message[],
  images: ResolvedRequestImages,
  initialImageBudget: number,
): ArrivalUpdate | undefined {
  if (messages.length === 0) return undefined
  const lines = [
    '[arrived while you were working]',
    'The following reached this conversation while you were working. It is not part of the tool result above.',
    'Read it and take it into account before you continue.',
  ]
  const carried: ToolCallImage[] = []
  let imageBudget = initialImageBudget
  const admitImage = (bytes: number): boolean => {
    if (bytes > imageBudget) return false
    imageBudget -= bytes
    return true
  }
  for (const message of messages) {
    lines.push(isHumanMessage(message) ? '[from the user]' : '[from DSH]')
    for (const block of renderDeliverable(message, images, admitImage)) {
      if (block.type === 'text') lines.push(block.text)
      else carried.push({ mediaType: block.mimeType, data: block.data })
    }
  }
  return { text: lines.join('\n'), images: carried }
}

/**
 * Refuse sampling controls ACP cannot express. `temperature` and `stop` change generated
 * output, so silently ignoring them would answer a different request. `maxTokens` stays
 * accepted because it only bounds an answer the caller still reads in full.
 */
function assertNoSamplingControls(options: GenerateOptions): void {
  const unsupported: string[] = []
  if (options.temperature !== undefined) unsupported.push('temperature')
  if (options.stop !== undefined && options.stop.length > 0) unsupported.push('stop')
  if (unsupported.length === 0) return
  throw acpError(
    'ACP_UNSUPPORTED_OPTION',
    `Unsupported: ${unsupported.join(', ')}. Antigravity through ACP has no sampling controls; choose a model variant instead of a stop sequence.`,
  )
}

function readNativeToolCall(update: Record<string, unknown>, bridge: McpBridge): { callId: string; name: string } | undefined {
  if (isBridgeToolCall(update, bridge)) return undefined
  const name = typeof update.name === 'string' ? update.name : ''
  const callId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
  return { callId, name }
}

/**
 * The transcript line that records one native tool call. Written into the answer rather than logged,
 * because the user is the one who has to know the action did not pass through DSH. It names the tool
 * and its arguments and nothing else: a note that paraphrased the arguments would be a second,
 * unverified account of what the agent did.
 */
function nativeToolNote(native: { name: string }, args: string): string {
  const call = args === '' ? native.name : `${native.name} ${args}`
  return t('antigravityAcp.nativeTool', { call })
}

/** One visible note for a native call this client will reject, without ending the turn. */
function nativeToolDeniedNote(native: { name: string }, args: string): string {
  const call = args === '' ? native.name : `${native.name} ${args}`
  return t('antigravityAcp.nativeToolDenied', { call })
}

/**
 * The raw argument text one native call was reported with. ACP spells the arguments `rawInput` on
 * `tool_call`, and the live server also sends `title` (a one-line description of the action) rather
 * than a JSON body. Both are read, in that order, and neither is invented: a call reported without
 * either is shown by name alone.
 */
function readNativeToolArguments(update: Record<string, unknown>): string {
  const raw = update.rawInput
  if (typeof raw === 'string' && raw !== '') return raw
  if (typeof raw === 'object' && raw !== null) {
    try {
      return JSON.stringify(raw)
    } catch {
      return ''
    }
  }
  const title = update.title
  return typeof title === 'string' ? title : ''
}

/**
 * Read one `usage_update` as context occupancy.
 */
function readOccupancy(update: Record<string, unknown>): { used: number; size: number } | undefined {
  const used = numberField(update.used)
  const size = numberField(update.size)
  if (used === undefined || used < 0 || size === undefined || size <= 0) return undefined
  return { used, size }
}

/** Ordered user and agent messages reconstructed from one bounded load replay. */
class ReplayTranscript {
  private readonly messages: Array<{ role: string; text: string }> = []
  private key = ''
  private text = ''
  private chars = 0
  overflow = false

  push(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate
    if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') {
      this.flush()
      this.key = ''
      return
    }
    const text = readChunkText(update)
    if (text === '') return
    const rawId = update.messageId ?? update.message_id
    const key = `${kind}:${typeof rawId === 'string' ? rawId : ''}`
    if (key !== this.key) {
      this.flush()
      this.key = key
    }
    this.chars += text.length
    if (this.chars > RECOVERY_REPLAY_MAX_CHARS) {
      this.overflow = true
      this.text = ''
      return
    }
    this.text += text
  }

  /** A plausible substring or an extra agent turn is not proof of identity. */
  matches(expected: readonly { role: string; text: string }[]): boolean {
    this.flush()
    return expected.length > 0 && expected.length === this.messages.length
      && this.messages.every(({ role, text }, i) => role === expected[i]?.role && text === expected[i]?.text)
  }

  private flush(): void {
    const text = this.text.trim()
    if (text) this.messages.push({ role: this.key.startsWith('user_message_chunk:') ? 'user' : 'assistant', text })
    this.text = ''
  }
}

function needsAuth(error: unknown, authMethods: readonly string[]): boolean {
  if (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED_CODE) return true
  const message = error instanceof Error ? error.message : String(error)
  return /authentication required/i.test(message) && authMethods.length > 0
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/** A pooled client can flush unbound or stale frames before session setup completes. */
function ownsSession(binding: SessionBinding, sessionId: string): boolean {
  return sessionId !== '' && sessionId === binding.acpSessionId
}

function isUpstreamBlocked(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { code?: unknown }).code === 'ACP_UPSTREAM_BLOCKED'
}

export { PROVIDER_ID }
