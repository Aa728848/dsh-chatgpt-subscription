/**
 * The Antigravity (ACP) LLM adapter: one DSH model call, translated into one ACP turn on the official
 * `agy` process.
 */

import { randomUUID } from 'node:crypto'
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
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import {
  normalizeGenerateOptions,
  type ContentBlock,
  type GenerateOptions,
  type ToolResultBlock,
} from '../../common/llm-compat.ts'
import {
  STREAM_IDLE_TIMEOUT_CODE,
  STREAM_IDLE_TIMEOUT_MS,
  abortedByIdleTimeout,
  wrapStreamWithWatchdog,
} from '../../common/idle-watchdog.ts'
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
import { AcpClient, AcpError, type AcpClientHandlers } from './acp-client.ts'
import {
  BRIDGE_SERVER_NAME,
  McpBridge,
  type BridgeDescriptor,
  type ToolCallImage,
  type ToolCallOutcome,
} from './mcp-bridge.ts'
import { acpError } from './errors.ts'
import {
  normalizeAcpUsage,
  readAcpUsage,
  type AcpUsageCursor,
} from './usage.ts'
import {
  ACP_MAX_INLINE_IMAGE_BYTES,
  buildPrompt,
  canContinue,
  canContinueInterrupted,
  fingerprintMessages,
  fingerprintTools,
  interruptionNotice,
  isHumanMessage,
  recoveryTextSequence,
  restoredPromptStart,
  type AcpPrompt,
  type AcpPromptBlock,
} from './history.ts'
import type { AntigravityAcpSettings, AntigravityAcpSettingsStore } from './settings.ts'
import type { AcpInterruption, AcpPendingTurnRef, AcpSessionRef, AcpSessionStateStore } from './session-state.ts'
import type { AcpUpstreamCooldownStore } from './cooldown.ts'
import {
  AUTH_REQUIRED_MESSAGE,
  ACP_AUTH_REQUIRED_CODE,
  PROVIDER_ID,
  PROVIDER_NAME,
  findModel,
  preferAuthMethod,
  toModelInfo,
  toResolvedModelInfo,
} from './types.ts'
import { asRecord } from '../../common/json-utils.ts'

/** Retry policy: transport faults are worth another attempt; a refusal or an auth wall is not. */
const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 2,
  // The line's own codes are the retry choices now: a dropped agent process is
  // exactly what another attempt fixes, while a refusal, an auth wall or a
  // missing binary is not. TRANSPORT stays for anything raised before this
  // classification runs.
  retryableCodes: ['ACP_DISCONNECTED', 'ACP_RPC_ERROR', 'TRANSPORT', 'SERVER', 'TIMEOUT', 'STREAM_CLOSED'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.antigravity-acp.retry')

/**
 * First-output budget. The agent may think for minutes before its first byte: a thinking model
 * accepts the prompt and then stays silent. 240 s covers that think time and still fails a dead
 * stream before the caller gives up.
 */
export const ACP_FIRST_OUTPUT_TIMEOUT_MS = 240_000

/**
 * Default idle budget between protocol messages once the agent has started answering. The line's
 * `streamIdleTimeoutMs` setting replaces it; this value applies only when the settings cannot be read.
 */
export const ACP_STREAM_IDLE_TIMEOUT_MS = STREAM_IDLE_TIMEOUT_MS

/**
 * How long a cancelled prompt may take to confirm. After `session/cancel` the agent stops, flushes its
 * updates and answers the original `session/prompt` with `stopReason: "cancelled"`; only that answer
 * proves the conversation is in a known state again. Past this budget the turn fails closed and the
 * next one rebuilds from DSH history.
 */
export const ACP_CANCEL_CONFIRM_TIMEOUT_MS = 10_000

/**
 * How long a turn the idle watchdog gave up on keeps working without a generation attached. The
 * harness retries a timed-out request after a few seconds; a turn nobody re-attaches to within this
 * window - the retries ran out, or the conversation moved on - is interrupted with its context kept.
 */
export const DETACHED_TURN_GRACE_MS = 60_000

/** How many finished processes stay warm for the next turn. */
export const DEFAULT_IDLE_PROCESS_LIMIT = 2

/** How long a warm process may sit unused. */
export const DEFAULT_IDLE_PROCESS_TIMEOUT_MS = 300_000

/** How many turns may be in flight at once before this line refuses rather than queueing forever. */
export const DEFAULT_MAX_ACTIVE_TURNS = 4

/**
 * How many ACP sessions one agent process may open before it is recycled. Every turn that cannot be
 * continued on an existing conversation creates a fresh ACP session, so a warm process that is reused
 * indefinitely accumulates sessions and whatever the agent keeps beside each of them - including
 * conversations whose process outlived their parked session.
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
  cwd?(): string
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
  /** How long a cancelled prompt may take to confirm; see {@link ACP_CANCEL_CONFIRM_TIMEOUT_MS}. */
  cancelConfirmTimeoutMs?: number
  /** How long a timed-out turn waits for a retry to re-attach; see {@link DETACHED_TURN_GRACE_MS}. */
  detachedTurnGraceMs?: number
  /** Durable pointers for resuming across process restarts; omitted disables it. */
  sessionState?: AcpSessionStateStore
  /** Durable cooldown after an upstream refusal; omitted disables it. */
  cooldown?: AcpUpstreamCooldownStore
  now?(): number
}

/** One in-flight ACP prompt, kept alive across the tool round trip. */
interface LiveTurn {
  dshSessionId: string
  client: AcpClient
  bridge: McpBridge
  acpSessionId: string
  /** Identity used by the durable in-flight marker. */
  turnId: string
  /** True once the marker was durably written before `session/prompt`. */
  journaled: boolean
  /** How many leading DSH messages this prompt already covers. */
  covered: number
  /** Digest of that covered range. */
  fingerprint: string
  model: string
  effort: string | undefined
  queue: UpdateQueue
  /** Settlement of the `session/prompt` request. */
  settled: { stopReason?: string; usage?: TokenUsage; error?: Error } | undefined
  /** Resolves once `session/prompt` has answered, whatever the answer; set when the prompt is sent. */
  prompting?: Promise<void>
  /** The interruption in progress, so a second request to interrupt joins it instead of racing it. */
  interruption?: Promise<void>
  /** What the current step has streamed so far; see {@link StepStream}. Cleared when the step ends. */
  step?: StepStream
  /**
   * Set while the turn keeps working with no generation attached: the idle watchdog gave up on it and
   * the harness's retry has not re-attached yet. The timer interrupts it when the grace period ends.
   */
  detached?: { timer: ReturnType<typeof setTimeout> }
  /**
   * Set when this client cut the turn short and the agent confirmed the cancellation. The parked
   * session then continues with a note about the interruption, see {@link interruptionNotice}.
   */
  interrupted?: AcpInterruption
  /** Bridge calls already surfaced to the harness, by call id. */
  surfaced: Set<string>
  /** Native tool calls already reported to the user, by call id. */
  notedNative: Set<string>
  /** Decided at turn start: report native tool use, or fail the turn at the first one. */
  nativeToolPolicy: AntigravityAcpNativeToolPolicy
  startedAt: number
  /** Set once the turn has emitted a tool call and is waiting for the harness. */
  awaitingHarness: boolean
  /**
   * Last cumulative output counters seen on this ACP session.
   *
   * Null means the session was resumed without a trustworthy previous sample;
   * the next prompt can only establish the baseline and must not report usage.
   */
  usageCursor: AcpUsageCursor | null
  /** ACP sessions this client has opened so far, carried into the idle pool. */
  sessionsUsed: number
  /** Digest of the tool catalogue this turn's bridge exposes. */
  tools: string
  /**
   * Whether this turn may leave its session parked for the next one.
   *
   * False for auxiliary requests. A session-title or compaction call runs on the
   * same DSH session id but carries a history of its own; parking it would replace
   * the real conversation with a transcript nobody is talking to.
   */
  parkable: boolean
  /**
   * Set once this turn's process has been handed back. Releasing is not idempotent - it closes the
   * bridge and may park the process - so every ending goes through {@link finishTurn}, which checks
   * this flag first. A turn whose session entry was overwritten by another turn must still be parked
   * or released exactly once, or the process, its bridge and its `activeTurns` slot leak.
   */
  closed: boolean
}

/**
 * One finished ACP session, kept alive between the harness's generations.
 *
 * Parked rather than released: the conversation inside the agent is the whole
 * point. The process is held with it because ACP binds a session to a connection,
 * and the bridge is held because its endpoint is what the agent's own tool list
 * points at.
 */
interface DormantTurn {
  dshSessionId: string
  client: AcpClient
  bridge: McpBridge
  acpSessionId: string
  /** How many leading DSH messages the agent already knows about. */
  covered: number
  /** Digest of that covered range, as it was when the agent was told. */
  fingerprint: string
  /**
   * Select the model, then the thinking level, falling back to the model variant the server
   * publishes for a level the current model does not list. `thought_level` is scoped to the
   * selected model, so it is applied after the model. Some models publish a level as a variant
   * (`gemini-4-hydrogen-xhigh`): selecting that variant is what makes the server accept the level.
   */
  tools: string
  model: string
  effort: string | undefined
  sessionsUsed: number
  /** Cumulative output counters to carry into the next generation. */
  usageCursor: AcpUsageCursor | null
  /** Set when the turn that parked this session was interrupted; see {@link LiveTurn.interrupted}. */
  interrupted?: AcpInterruption
  /** Idle timer that recycles the process. */
  timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * The ACP session one turn owns, held mutably. A process that is reused keeps receiving frames for as
 * long as its previous conversation lives, and the handlers are installed before `session/new` answers
 * (on a warm process they are installed before `session/prompt`). This holder is how a handler knows
 * which session id is current, so it can drop anything that belongs to the conversation it replaced.
 */
interface SessionBinding {
  acpSessionId?: string
}

/**
 * What one step of a turn has streamed - everything between the generation that starts it and its
 * `finish` chunk. It is kept on the turn so a generation that re-attaches to a detached turn can replay
 * the step and continue it with the same block indices and accumulated text.
 */
interface StepStream {
  /** Every chunk the step produced, in order. */
  chunks: StreamChunk[]
  textIndex: number | undefined
  text: string
  reasoningIndex: number | undefined
  reasoning: string
  nextIndex: number
  yieldedUsage: boolean
  /** True once the step's closing chunks, through `finish`, are recorded. */
  complete: boolean
}

function newStepStream(): StepStream {
  return {
    chunks: [],
    textIndex: undefined,
    text: '',
    reasoningIndex: undefined,
    reasoning: '',
    nextIndex: 0,
    yieldedUsage: false,
    complete: false,
  }
}

/** The parts of a turn that outlive it, for handing the process back. */
interface ReleasableTurn {
  client: AcpClient
  bridge: McpBridge
  queue?: UpdateQueue
  sessionsUsed?: number
}

/** One durable session that became usable again, plus the path that restored it. */
interface RecoveredTurn {
  stream: AsyncGenerator<StreamChunk>
  source: 'resume' | 'load'
}

/** A load replay larger than this cannot be compared safely in memory. */
const RECOVERY_REPLAY_MAX_CHARS = 2 * 1024 * 1024

/** A tiny async queue of ACP updates with wake-on-push semantics. */
class UpdateQueue {
  private readonly items: Record<string, unknown>[] = []
  private waiter: (() => void) | undefined
  private closed = false

  push(update: Record<string, unknown>): void {
    if (this.closed) return
    this.items.push(update)
    this.wake()
  }

  close(): void {
    this.closed = true
    this.wake()
  }

  take(): Record<string, unknown> | undefined {
    return this.items.shift()
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (this.items.length > 0 || this.closed) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = (): void => {
        this.waiter = undefined
        signal?.removeEventListener('abort', done)
        resolve()
      }
      this.waiter = done
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  private wake(): void {
    const waiter = this.waiter
    this.waiter = undefined
    waiter?.()
  }
}

export class AntigravityAcpAdapter extends LlmAdapter {
  private readonly live = new Map<string, LiveTurn>()
  /** Finished sessions, keyed by DSH session, waiting for the next user message. */
  private readonly dormant = new Map<string, DormantTurn>()
  /**
   * Interruptions still waiting for the agent to confirm its cancellation, keyed by DSH session. The
   * next generation of that session waits for the outcome, which decides whether it continues the
   * parked conversation or rebuilds one.
   */
  private readonly interrupting = new Map<string, Promise<void>>()
  private readonly idle: Array<{ client: AcpClient; timer: ReturnType<typeof setTimeout>; sessions: number }> = []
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

  constructor(private readonly options: AntigravityAcpAdapterOptions) {
    super()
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
    return this.visibleModels(view?.models ?? [], settings).map((model) => toModelInfo(provider, model))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const view = await this.options.loadCatalog({ signal }).catch(() => undefined)
    return toResolvedModelInfo(provider, findModel(view?.models ?? [], model), this.observedContextWindows.get(model))
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  stream(options: HarnessGenerateOptions): AsyncIterable<StreamChunk> {
    return this.watchedStream(options)
  }

  /**
   * The answer stream under its watchdogs. The idle budget is the user's setting: the agent sends
   * nothing while the model writes a long tool call or runs a long command, so a budget shorter than
   * that silence ends this generation with `TIMEOUT`. The agent's turn is not cancelled for it - it is
   * detached and keeps working, and the harness's retry re-attaches to it (see `pump`). The budget
   * therefore decides how soon a stuck agent is noticed, not whether work is lost. The first-output
   * budget never undercuts it.
   */
  private async *watchedStream(options: HarnessGenerateOptions): AsyncIterable<StreamChunk> {
    const configured = await this.options.settings.read().then(
      (settings) => settings.streamIdleTimeoutMs,
      () => undefined,
    )
    const idleMs = configured ?? ACP_STREAM_IDLE_TIMEOUT_MS
    yield* wrapStreamWithWatchdog(
      (watchdogSignal, activity) => this.runAsIterable(options, watchdogSignal, activity),
      options.signal,
      idleMs,
      STREAM_IDLE_TIMEOUT_CODE,
      PROVIDER_NAME,
      Math.max(ACP_FIRST_OUTPUT_TIMEOUT_MS, idleMs),
    )
  }

  /**
   * Drop parked conversations without interrupting live answers. In-flight turns finish
   * unparked so they cannot write a fresh session pointer after the reset.
   */
  async forgetConversations(): Promise<void> {
    this.lastRecovery = undefined
    for (const entry of [...this.dormant.values()]) await this.closeDormant(entry)
    for (const turn of this.live.values()) turn.parkable = false
  }

  /** Close every process this adapter owns. */
  async dispose(): Promise<void> {
    // Keep the durable pointers: a normal host restart is exactly when resume is
    // most useful. The processes still go away with the adapter.
    for (const entry of [...this.dormant.values()]) await this.closeDormant(entry, true)
    for (const turn of [...this.live.values()]) {
      if (this.live.get(turn.dshSessionId) === turn) this.live.delete(turn.dshSessionId)
      // A pump that is still running exits through `closeTurn`; marking the turn
      // closed here keeps that second path from releasing the same process again.
      this.clearDetached(turn)
      turn.closed = true
      this.activeTurns = Math.max(0, this.activeTurns - 1)
      turn.queue.close()
      this.cancelTurn(turn)
      await turn.bridge.close().catch(() => undefined)
      await turn.client.dispose().catch(() => undefined)
    }
    this.live.clear()
    // Dormant sessions parked their processes here on the way out; dispose drains
    // the pool last so nothing is left listening after the adapter is gone.
    for (const entry of this.idle.splice(0)) {
      clearTimeout(entry.timer)
      await entry.client.dispose().catch(() => undefined)
    }
  }

  /**
   * Resolve which turn this generation belongs to, then hand back its stream.
   *
   * Setup is `await`ed before the first chunk on purpose: a failure to resolve
   * the executable or create the ACP session must surface as a rejected stream,
   * not as an empty answer.
   */
  private async *runAsIterable(
    options: HarnessGenerateOptions,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): AsyncGenerator<StreamChunk> {
    const cooldown = this.options.cooldown
    if (cooldown !== undefined) {
      const remaining = await cooldown.remaining().catch(() => 0)
      if (remaining > 0) {
        throw acpError('ACP_UPSTREAM_BLOCKED',
          `A previous upstream refusal is cooling down for another ${Math.ceil(remaining / 1_000)}s.`)
      }
    }
    try {
      yield* await this.run(options, signal, activity)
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
    // Follow the session's remembered effort before the settings default fills
    // one in, so an unnamed compaction/report reuses the main turn's thought level.
    const options = this.effortMemory.follow(normalizeGenerateOptions(rawOptions))
    // ACP accepts content only: reject temperature and stop sequences instead of silently dropping
    // them. `maxTokens` is dropped and recorded because auxiliary title/compaction calls require it,
    // but downstream must not mistake their answers for capped ones.
    assertNoSamplingControls(options)
    const dshSessionId = String(options.sessionId ?? 'unscoped-session')
    const settings = await this.options.settings.read()
    const images = await resolveRequestImages(options, this.options.attachments, signal)
      .catch((): ResolvedRequestImages => NO_RESOLVED_IMAGES)
    const effort = options.reasoningEffort === undefined
      ? settings.defaultReasoningEffort ?? undefined
      : String(options.reasoningEffort)

    // Auxiliary requests - session titles, compaction - reuse this DSH session id while carrying a history
    // of their own. They must neither consume the parked conversation, nor be parked over it, nor touch
    // the live one: this decision therefore comes *first*.
    const auxiliary = options.purpose !== undefined
    if (!auxiliary) {
      // A turn this client just interrupted is still waiting for the agent to confirm. Its outcome
      // decides what this generation finds below: a parked session to continue, or a marker that
      // forces a rebuild. The wait is bounded by the confirmation budget.
      await this.interrupting.get(dshSessionId)
      const live = this.live.get(dshSessionId)
      // The retry of a step the idle watchdog gave up on: the agent never stopped working on it.
      if (live?.detached !== undefined && this.reattachable(live, options, effort)) {
        return this.reattachTurn(live, options, signal, activity)
      }
      if (live !== undefined && live.detached === undefined
        && live.model === options.model && live.effort === effort
        && canContinue(options.messages, live.covered, live.fingerprint)
        // A person's message can only reach a running prompt on a tool result it is waiting for;
        // without one, the turn is interrupted below and the message goes out as the next prompt.
        && (live.surfaced.size > 0 || !options.messages.slice(live.covered).some(isHumanMessage))) {
        return this.continueTurn(live, options, images, signal, activity)
      }
      // A live turn this generation does not continue is interrupted rather than dropped: once the
      // agent confirms, its session is parked and the checks below decide whether it can be reused.
      if (live !== undefined) await this.interruptTurn(live, live.detached !== undefined ? 'timeout' : 'stopped')
      // A new main turn supersedes the previous recovery result. The replacement is
      // recorded only after its recovered stream actually produces output.
      this.lastRecovery = undefined
    }
    const state = this.options.sessionState
    const dormant = auxiliary ? undefined : this.dormant.get(dshSessionId)
    // A prompt that reached ACP without a settled result leaves the server session
    // in an unknown state. Resuming or loading it could repeat work whose outcome
    // DSH never observed, so the next turn rebuilds from committed DSH history.
    let pending: AcpPendingTurnRef | undefined
    let pendingUnknown = false
    if (!auxiliary && state !== undefined) {
      try {
        pending = await state.readPending(dshSessionId)
      } catch {
        // An unreadable marker is as unsafe as a present one: fail closed.
        pendingUnknown = true
      }
    }
    if (pending !== undefined || pendingUnknown) {
      if (dormant !== undefined) await this.closeDormant(dormant)
      await state?.delete(dshSessionId).catch(() => undefined)
      return this.recoveryStream(
        await this.startTurn(dshSessionId, options, settings, images, effort, signal, activity, true),
        'replay',
        'interrupted',
      )
    }

    // A session parked by the previous turn is both the cheapest and the most
    // faithful continuation available: the agent already holds this conversation,
    // so only what the harness appended since is sent. It is used only while the
    // two transcripts still agree - see `usableDormant`.
    let dormantAttemptFailed = false
    if (dormant !== undefined) {
      if (this.usableDormant(dormant, options)) {
        const resumed = await this.resumeDormant(dormant, options, settings, effort, images, signal, activity)
        if (resumed !== undefined) return this.recoveryStream(resumed, 'parked', 'restored')
        // A session that could not be reconfigured or prompted has already been
        // handed back inside `resumeDormant`; the turn falls through to a cold one.
        dormantAttemptFailed = true
      } else {
        await this.closeDormant(dormant)
      }
    }
    // The process is gone or this DSH session was not parked in this host run.
    // Ask the durable pointer next: resume restores context without replay, load
    // restores it with a replay this client verifies, and only then comes a rebuild.
    const persisted = auxiliary || dormantAttemptFailed || state === undefined
      ? undefined
      : await state.read(dshSessionId).catch(() => undefined)
    if (persisted !== undefined) {
      if (this.usablePersisted(persisted, options)) {
        const recovered = await this.recoverPersisted(persisted, dshSessionId, options, settings, effort, images, signal, activity)
        if (recovered !== undefined) return this.recoveryStream(recovered.stream, recovered.source, 'restored')
      } else {
        await state?.delete(dshSessionId).catch(() => undefined)
      }
    }
    const stream = await this.startTurn(dshSessionId, options, settings, images, effort, signal, activity, !auxiliary)
    if (auxiliary || !options.messages.some((message) => message.role === 'assistant')) return stream
    return this.recoveryStream(stream, 'replay', 'replayed')
  }

  /** Start a fresh ACP session for one generation and stream its answer. */
  private async startTurn(
    dshSessionId: string,
    options: GenerateOptions,
    settings: AntigravityAcpSettings,
    images: ResolvedRequestImages,
    effort: string | undefined,
    signal: AbortSignal,
    activity: { pulse(): void },
    parkable: boolean,
  ): Promise<AsyncGenerator<StreamChunk>> {
    const limit = this.options.maxActiveTurns ?? DEFAULT_MAX_ACTIVE_TURNS
    if (this.activeTurns >= limit) {
      throw new LlmError(
        `${PROVIDER_NAME} already has ${this.activeTurns} turns in flight; wait for one to finish before starting another.`,
        'RATE_LIMIT',
      )
    }
    this.activeTurns += 1
    const queue = new UpdateQueue()
    const bridge = new McpBridge(options.tools ?? [])
    // Which ACP session this turn owns, once it has one. The handlers are
    // installed before `session/new` answers, so they read it through a holder.
    const binding: SessionBinding = {}
    let client: AcpClient | undefined
    let reusedSessions = 0
    try {
      const launch = await this.options.resolveLaunch()
      // Check out a warm process instead of spawning one per turn. The pool used
      // to be write-only (processes were parked and then expired unused), which
      // made every generation pay a cold start.
      const warm = this.checkoutIdle()
      if (warm !== undefined) {
        client = warm.client
        reusedSessions = warm.sessions
        this.attachHandlers(client, queue, activity, binding)
      } else {
        client = this.spawn(launch, queue, activity, binding)
      }
      const sessionId = await this.openSession(client, options, bridge, settings)
      binding.acpSessionId = sessionId
      await this.applyModelAndEffort(client, sessionId, options.model, effort)
      const prompt = buildPrompt(options, images, 0)
      // When a bridge is attached the agent must not touch the workspace itself.
      // see BRIDGE_ONLY_INSTRUCTION for why this is said in the prompt rather than
      // enforced by the protocol.
      if ((options.tools ?? []).length > 0) {
        prompt.blocks.unshift({ type: 'text', text: BRIDGE_ONLY_INSTRUCTION })
      }
      const turn: LiveTurn = {
        dshSessionId,
        client,
        bridge,
        acpSessionId: sessionId,
        turnId: randomUUID(),
        journaled: false,
        covered: prompt.coveredMessages,
        fingerprint: prompt.fingerprint,
        model: options.model,
        effort,
        queue,
        settled: undefined,
        surfaced: new Set(),
        notedNative: new Set(),
        nativeToolPolicy: settings.nativeToolPolicy,
        startedAt: this.now(),
        awaitingHarness: false,
        usageCursor: { outputTokens: 0, thoughtTokens: 0 },
        sessionsUsed: reusedSessions + 1,
        tools: fingerprintTools(options.tools),
        parkable,
        closed: false,
      }
      await this.startPrompt(turn, prompt.blocks)
      // An auxiliary request never owns the session's live entry: registering it
      // would hide the turn the user is actually reading from `run()`, and that
      // turn would then be neither parked nor released when it ended.
      if (parkable) this.live.set(dshSessionId, turn)
      return this.pump(turn, signal, activity, options.signal)
    } catch (error) {
      this.activeTurns = Math.max(0, this.activeTurns - 1)
      await bridge.close().catch(() => undefined)
      await client?.dispose().catch(() => undefined)
      throw asLlmError(error)
    }
  }

  /** Whether a durable pointer still describes this conversation. */
  private usablePersisted(entry: AcpSessionRef, options: GenerateOptions): boolean {
    if (entry.unverified === true) return false
    if (entry.cwd !== this.cwd()) return false
    if (entry.tools !== fingerprintTools(options.tools)) return false
    return entry.interrupted === undefined
      ? canContinue(options.messages, entry.covered, entry.fingerprint)
      : canContinueInterrupted(options.messages, entry.covered, entry.fingerprint)
  }

  /**
   * Restore one durable session, preferring the no-replay `session/resume` path and falling
   * back to `session/load`. Each attempt owns a fresh process so a failed or timed-out
   * recovery can never leak state into the next one.
   */
  private async recoverPersisted(
    entry: AcpSessionRef,
    dshSessionId: string,
    options: GenerateOptions,
    settings: AntigravityAcpSettings,
    effort: string | undefined,
    images: ResolvedRequestImages,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): Promise<RecoveredTurn | undefined> {
    const limit = this.options.maxActiveTurns ?? DEFAULT_MAX_ACTIVE_TURNS
    if (this.activeTurns >= limit) return undefined
    // Reserve one slot for the whole resume -> load chain so concurrent
    // recoveries cannot pass the limit between attempts. A successful attempt
    // transfers the reservation to its live turn.
    this.activeTurns += 1
    let transferred = false
    try {
      const resumed = await this.tryRecoverPersisted('resume', entry, dshSessionId, options, settings, effort, images, signal, activity)
      if (resumed !== undefined) {
        transferred = true
        return resumed
      }
      const loaded = await this.tryRecoverPersisted('load', entry, dshSessionId, options, settings, effort, images, signal, activity)
      if (loaded !== undefined) {
        transferred = true
        return loaded
      }
      await this.options.sessionState?.delete(dshSessionId).catch(() => undefined)
      return undefined
    } finally {
      if (!transferred) this.activeTurns = Math.max(0, this.activeTurns - 1)
    }
  }

  /** Try exactly one official recovery method on a fresh ACP process. */
  private async tryRecoverPersisted(
    method: 'resume' | 'load',
    entry: AcpSessionRef,
    dshSessionId: string,
    options: GenerateOptions,
    settings: AntigravityAcpSettings,
    effort: string | undefined,
    images: ResolvedRequestImages,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): Promise<RecoveredTurn | undefined> {
    const queue = new UpdateQueue()
    // The session's system prompt already says how its tools are called, so the new bridge has to
    // present them the same way.
    const bridge = new McpBridge(options.tools ?? [], entry.toolMode ?? 'native')
    const binding: SessionBinding = {}
    let client: AcpClient | undefined
    let handedOff = false
    let replayUpdates = 0
    const replay = new ReplayTranscript()
    try {
      const launch = await this.options.resolveLaunch()
      client = this.spawn(launch, queue, activity, binding)
      // Recovery notifications are history, not a live answer. They are counted for
      // diagnostics and discarded so a load replay can never surface as new output.
      client.rebind({
        onSessionUpdate: (_sessionId, update) => {
          replayUpdates += 1
          replay.push(update)
          activity.pulse()
        },
        onPermissionRequest: async (_sessionId, params) => this.answerPermission(params),
        onActivity: () => activity.pulse(),
      })
      const descriptor = await bridge.start()
      const init = asRecord(await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dsh-chatgpt-subscription', version: '1.0.0' },
      }, signal))
      client.noteAgentCapabilities?.(init)
      const supported = method === 'resume' ? client.supportsSessionResume : client.supportsSessionLoad
      if (supported !== true) {
        throw new Error(`The Antigravity ACP server does not advertise session ${method}.`)
      }
      const result = asRecord(await client.request(`session/${method}`, {
        sessionId: entry.acpSessionId,
        cwd: this.cwd(),
        mcpServers: [descriptor],
      }, signal))
      // A load that restores no history cannot prove that the pointer still names the
      // conversation DSH recorded. Treat it as a failed recovery, not as an empty one.
      if (method === 'load' && entry.covered > 0 && replayUpdates === 0) {
        throw new Error('The Antigravity ACP server loaded the session without replaying its history.')
      }
      if (method === 'load') {
        const coveredEnd = restoredPromptStart(options.messages, entry.covered)
        const expected = recoveryTextSequence(options.messages.slice(0, coveredEnd))
        if (replay.overflow || expected.length === 0 || !replay.contains(expected)) {
          throw new Error('The Antigravity ACP server replayed a different conversation.')
        }
        const loadedSessionId = typeof result?.sessionId === 'string' ? result.sessionId : entry.acpSessionId
        if (loadedSessionId !== entry.acpSessionId) {
          throw new Error('The Antigravity ACP server returned a different session identity.')
        }
      }
      const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : entry.acpSessionId
      binding.acpSessionId = sessionId
      this.attachHandlers(client, queue, activity, binding)
      await this.applyModelAndEffort(client, sessionId, options.model, effort)
      const prompt = continuationPrompt(options, images, entry.covered, entry.interrupted)
      if ((options.tools ?? []).length > 0) {
        prompt.blocks.unshift({ type: 'text', text: BRIDGE_ONLY_INSTRUCTION })
      }
      const turn: LiveTurn = {
        dshSessionId,
        client,
        bridge,
        acpSessionId: sessionId,
        turnId: randomUUID(),
        journaled: false,
        covered: prompt.coveredMessages,
        fingerprint: prompt.fingerprint,
        model: options.model,
        effort,
        queue,
        settled: undefined,
        surfaced: new Set(),
        notedNative: new Set(),
        nativeToolPolicy: settings.nativeToolPolicy,
        startedAt: this.now(),
        awaitingHarness: false,
        usageCursor: null,
        sessionsUsed: 1,
        tools: fingerprintTools(options.tools),
        parkable: true,
        closed: false,
      }
      await this.startPrompt(turn, prompt.blocks)
      this.live.set(dshSessionId, turn)
      handedOff = true
      return {
        stream: this.pump(turn, signal, activity, options.signal),
        source: method,
      }
    } catch {
      if (signal.aborted) throw abortError()
      return undefined
    } finally {
      if (!handedOff) {
        queue.close()
        await bridge.close().catch(() => undefined)
        await client?.dispose().catch(() => undefined)
      }
    }
  }

  /**
   * Continue the live turn after the harness executed its tools.
   *
   * The harness may also have appended what a person wrote while the agent was working: DSH splices a
   * message sent during a turn in after the tool results of the step it arrived in. A running ACP
   * prompt cannot take a new user message, so the message rides on the last tool result the agent is
   * waiting for, marked as the user's words. Dropping it - which is what happened before - left the
   * agent working on as if nothing had been said. Context the harness injects on its own (reminders,
   * time snapshots) is still not forwarded mid-turn.
   */
  private continueTurn(
    turn: LiveTurn,
    options: GenerateOptions,
    images: ResolvedRequestImages,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): AsyncGenerator<StreamChunk> {
    const appended = options.messages.slice(turn.covered)
    const results = collectToolResults(appended, images)
    const said = collectHumanMessages(appended, images)
    const callIds = [...turn.surfaced]
    callIds.forEach((callId, index) => {
      const outcome = results.get(callId)
        ?? { text: 'The harness did not return a result for this tool call.', isError: true }
      turn.bridge.settle(callId, index === callIds.length - 1 ? withHumanMessages(outcome, said) : outcome)
      turn.surfaced.delete(callId)
    })
    turn.awaitingHarness = false
    turn.covered = options.messages.length
    turn.fingerprint = fingerprintMessages(options.messages, 0, options.messages.length)
    return this.pump(turn, signal, activity, options.signal)
  }

  /**
   * Drain one turn's updates, yielding harness chunks as they arrive.
   *
   * What the current step has streamed lives on the turn, not in this generator: when the idle
   * watchdog gives up on a silent agent the turn is detached rather than cancelled, and the harness's
   * retry re-attaches to it. That generation replays the step from its first chunk - the harness
   * discarded the abandoned attempt's partial answer and expects the retry's to be whole - and then
   * goes on with whatever the agent produced in the meantime.
   *
   * `signal` is the stream's own signal, which the idle watchdog also aborts; `callerSignal` is the
   * caller's alone. Telling them apart is how an abandoned turn learns why it was abandoned.
   */
  private async *pump(
    turn: LiveTurn,
    signal: AbortSignal,
    activity: { pulse(): void },
    callerSignal?: AbortSignal,
  ): AsyncGenerator<StreamChunk> {
    const step = turn.step ?? (turn.step = newStepStream())
    let finished = false
    /** Set when the turn itself failed - a dead process, an error answer - rather than being abandoned. */
    let failure: unknown

    const emit = (chunk: StreamChunk): StreamChunk => {
      step.chunks.push(chunk)
      return chunk
    }
    const closeBlocks = (): StreamChunk[] => {
      const closing: StreamChunk[] = []
      if (step.textIndex !== undefined) {
        closing.push({ type: 'block-end', index: step.textIndex, block: { type: 'text', text: step.text } })
        step.textIndex = undefined
      }
      if (step.reasoningIndex !== undefined) {
        closing.push({ type: 'block-end', index: step.reasoningIndex, block: { type: 'reasoning', text: step.reasoning } })
        step.reasoningIndex = undefined
      }
      return closing
    }
    /**
     * Record a step's closing chunks before yielding any of them. A generation abandoned halfway
     * through them leaves a complete step behind, which the next one replays to the end.
     */
    const conclude = (closing: StreamChunk[]): StreamChunk[] => {
      step.chunks.push(...closing)
      step.complete = true
      return closing
    }

    try {
      for (const chunk of step.chunks.slice()) {
        if (signal.aborted) throw abortError()
        yield chunk
      }
      if (step.complete) {
        finished = true
        return
      }
      for (;;) {
        if (signal.aborted) throw abortError()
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
          if (type === 'usage_update') {
            // The ACP schema defines `usage_update` as CONTEXT OCCUPANCY (`used` / `size`), not as a billable
            // token count, and the live server this line was written against does not send it at all. It is
            // recorded as an occupancy reading when it appears and never converted into a token count that was not
            // measured. `size` is the window the agent itself is working against, so it is also the one capacity
            // fact this line can learn at runtime.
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
                if (step.reasoningIndex !== undefined) {
                  yield emit({ type: 'block-end', index: step.reasoningIndex, block: { type: 'reasoning', text: step.reasoning } })
                  step.reasoningIndex = undefined
                  step.reasoning = ''
                }
                if (step.textIndex === undefined) {
                  step.textIndex = step.nextIndex
                  step.nextIndex += 1
                  yield emit({ type: 'block-start', index: step.textIndex, blockType: 'text' })
                }
                step.text += chunk
                yield emit({ type: 'text-delta', index: step.textIndex, text: chunk })
              } else {
                if (step.reasoningIndex === undefined) {
                  step.reasoningIndex = step.nextIndex
                  step.nextIndex += 1
                  yield emit({ type: 'block-start', index: step.reasoningIndex, blockType: 'reasoning' })
                }
                step.reasoning += chunk
                yield emit({ type: 'reasoning-delta', index: step.reasoningIndex, text: chunk })
              }
            }
            continue
          }
          // Native tool calls bypass DSH permissions. ACP cannot unload them, so policy either rejects
          // at the permission boundary without killing the turn, or records and permits the call.
          if (type === 'tool_call' || type === 'tool_call_update') {
            const native = readNativeToolCall(update)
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
                if (step.textIndex === undefined) {
                  step.textIndex = step.nextIndex
                  step.nextIndex += 1
                  yield emit({ type: 'block-start', index: step.textIndex, blockType: 'text' })
                }
                step.text += note
                yield emit({ type: 'text-delta', index: step.textIndex, text: note })
              }
            }
          }
          continue
        }

        const parked = turn.bridge.takeParked()
        if (parked.length > 0) {
          const closing: StreamChunk[] = []
          for (const call of parked) {
            turn.surfaced.add(call.callId)
            const id = toToolCallId(call.callId)
            const index = step.nextIndex
            step.nextIndex += 1
            closing.push(
              { type: 'block-start', index, blockType: 'tool-call' },
              { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.argumentsText },
              { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.argumentsText } },
            )
          }
          closing.push(...closeBlocks(), { type: 'finish', reason: { kind: 'tool-calls' } })
          turn.awaitingHarness = true
          for (const chunk of conclude(closing)) yield chunk
          finished = true
          break
        }

        const settled = turn.settled
        if (settled !== undefined) {
          if (settled.error !== undefined) throw asLlmError(settled.error)
          const reason = settleReason(settled.stopReason)
          if (reason.kind === 'error') throw new LlmError(reason.failure.message, reason.failure.code as never)
          const closing: StreamChunk[] = []
          if (settled.usage !== undefined && !step.yieldedUsage) {
            step.yieldedUsage = true
            closing.push({ type: 'usage', usage: settled.usage })
          }
          closing.push(...closeBlocks(), {
            type: 'finish',
            reason: reason.kind === 'aborted'
              ? { kind: 'aborted', failure: reason.failure }
              : { kind: reason.kind },
          })
          for (const chunk of conclude(closing)) yield chunk
          finished = true
          break
        }

        await Promise.race([
          turn.queue.wait(signal),
          turn.bridge.waitForWork(signal),
          delay(200),
        ])
      }
    } catch (error) {
      if (!isAbortError(error)) failure = error
      throw error
    } finally {
      if (finished) turn.step = undefined
      if (!finished && failure === undefined) {
        const timedOut = callerSignal?.aborted !== true && abortedByIdleTimeout(signal)
        if (timedOut && this.canDetach(turn)) {
          // The agent went quiet for longer than the idle budget. Silence is what a model writing one
          // long tool call looks like, so the agent keeps working: the turn is detached, and the
          // harness's retry re-attaches to it instead of throwing that work away.
          this.detachTurn(turn)
        } else {
          // Stopped by the caller, or a timeout on a turn that cannot be kept for a retry. The prompt is
          // cancelled before anything else races it; once the agent confirms, the session is parked
          // so the next generation continues it instead of rebuilding the conversation.
          await this.interruptTurn(turn, timedOut ? 'timeout' : 'stopped')
        }
      } else if (!finished) {
        // The turn itself failed - a dead process or an error answer. Its outcome is unknown, so it
        // is closed and the uncertain marker makes the next turn rebuild from DSH history.
        await this.closeTurn(turn)
      } else if (!turn.awaitingHarness) {
        // A turn that ended without a tool round is complete. Its ACP session is
        // parked instead of dropped, so the next user message is an increment on
        // the conversation the agent already has - or released when it may not be
        // parked (an auxiliary request owns no conversation of the user's). A tool
        // round keeps it live.
        await this.finishTurn(turn, true)
      }
    }
  }

  /** Whether a turn the idle watchdog gave up on can wait, still working, for the harness's retry. */
  private canDetach(turn: LiveTurn): boolean {
    return !turn.closed
      && turn.parkable
      && turn.client.alive
      && turn.settled?.error === undefined
      && this.live.get(turn.dshSessionId) === turn
  }

  /**
   * Leave a silent turn running for the harness's retry. If no generation re-attaches within the grace
   * period - the harness ran out of retries, or nobody asked again - the turn is interrupted, which still
   * keeps its conversation for the next message.
   */
  private detachTurn(turn: LiveTurn): void {
    this.clearDetached(turn)
    const timer = setTimeout(() => {
      if (turn.detached?.timer !== timer) return
      turn.detached = undefined
      void this.interruptTurn(turn, 'timeout').catch(() => undefined)
    }, this.options.detachedTurnGraceMs ?? DETACHED_TURN_GRACE_MS)
    timer.unref?.()
    turn.detached = { timer }
  }

  private clearDetached(turn: LiveTurn): void {
    if (turn.detached === undefined) return
    clearTimeout(turn.detached.timer)
    turn.detached = undefined
  }

  /**
   * Whether this generation is the retry of the step a detached turn is still working on: same model
   * and thinking level, the same history, and nothing a person wrote since - a new message needs a new
   * prompt, which the interruption path provides.
   */
  private reattachable(turn: LiveTurn, options: GenerateOptions, effort: string | undefined): boolean {
    return turn.model === options.model
      && turn.effort === effort
      && canContinueInterrupted(options.messages, turn.covered, turn.fingerprint)
      && !options.messages.slice(turn.covered).some(isHumanMessage)
  }

  /** Pick a detached turn back up: replay its step so far, then stream on. */
  private reattachTurn(
    turn: LiveTurn,
    options: GenerateOptions,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): AsyncGenerator<StreamChunk> {
    this.clearDetached(turn)
    // The handlers still pulse the abandoned generation's watchdog; point them at this one.
    this.attachHandlers(turn.client, turn.queue, activity, { acpSessionId: turn.acpSessionId })
    return this.pump(turn, signal, activity, options.signal)
  }

  /**
   * Answer one `session/request_permission`. Two different requests arrive here and they do not deserve
   * the same answer. A request for a call the agent makes on the bridge is the agent asking to run a DSH
   * tool; the bridge already hands that call to the harness, which applies its own permission presets,
   * so refusing it here would deny the very route this line exists to provide. A request for the agent's
   * own tool is answered by `permissionPolicy`, because nothing downstream of it is governed by DSH.
   */
  private async answerPermission(params: Record<string, unknown>): Promise<string | undefined> {
    const options = readPermissionOptions(params)
    const answer = (): string | undefined =>
      options.find((option) => option.kind === 'allow_once')?.optionId
        ?? options.find((option) => option.kind === 'allow_always')?.optionId
    // Prefer an explicit reject option over a bare cancellation: a rejected call
    // lets the agent adapt and continue, while a cancelled permission often ends
    // the whole prompt.
    const deny = (): string | undefined =>
      options.find((option) => option.kind === 'reject_once')?.optionId
        ?? options.find((option) => option.kind === 'reject_always')?.optionId
    const toolCall = asRecord(params.toolCall)
    // A bridge call is a DSH tool call wearing an MCP identity: the harness applies its own permission
    // preset after the bridge hands it over, so answering "cancelled" here would refuse the route instead
    // of governing it. Permission requests may omit `name`; `title` / `_meta` / `rawInput` can
    // still identify the bridge, so a nameless request must not fall through to `nativeToolPolicy`.
    if (isBridgeToolCall(toolCall)) return answer()
    const settings = await this.options.settings.read()
    if (settings.nativeToolPolicy === 'cancel') return deny()
    return settings.permissionPolicy === 'allow' ? answer() : deny()
  }

  private spawn(
    launch: AcpLaunch,
    queue: UpdateQueue,
    activity: { pulse(): void },
    binding: SessionBinding,
  ): AcpClient {
    const handlers: AcpClientHandlers = {
      onSessionUpdate: (sessionId, update) => {
        if (!ownsSession(binding, sessionId)) return
        queue.push(update)
        activity.pulse()
      },
      onPermissionRequest: async (_sessionId, params) => this.answerPermission(params),
      onExit: (detail) => {
        queue.push({
          sessionUpdate: 'process_exit',
          detail: { code: detail.code ?? null, signal: detail.signal ?? null },
        })
      },
      onActivity: () => activity.pulse(),
    }
    const cwd = this.cwd()
    if (this.options.spawnClient !== undefined) return this.options.spawnClient(launch, cwd, handlers)
    return new AcpClient({ command: launch.command, args: launch.args, cwd }, handlers)
  }

  private cwd(): string {
    return this.options.cwd?.() ?? process.cwd()
  }

  /**
   * Initialize the agent and open one session for this turn's bridge.
   *
   * Where the agent can append to a session's system prompt, the bridge works as a gateway: it declares
   * one tool and the session's system prompt carries every DSH tool, unabridged (see `BridgeToolMode`).
   * Declaring each tool separately ran into the agent's customization budget, which silently drops the
   * largest tools - `bash`, `edit`, `subagent` among them.
   */
  private async openSession(
    client: AcpClient,
    options: GenerateOptions,
    bridge: McpBridge,
    settings: AntigravityAcpSettings,
  ): Promise<string> {
    const init = asRecord(await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dsh-chatgpt-subscription', version: '1.0.0' },
    }, options.signal))
    client.noteAgentCapabilities?.(init)
    if (client.supportsSystemPromptAppend === true && bridge.toolCount > 0) bridge.useGateway()
    const descriptor = await bridge.start()
    const authMethods = Array.isArray(init?.authMethods)
      ? init.authMethods
        .map((entry) => String((entry as Record<string, unknown>).id ?? ''))
        .filter((id) => id !== '')
      : []
    const params: Record<string, unknown> = { cwd: this.cwd(), mcpServers: [descriptor] }
    if (bridge.mode === 'gateway') {
      params._meta = { antigravity: { systemPrompt: { append: bridge.manual() } } }
    }
    const create = async (): Promise<string> => {
      const result = asRecord(await client.request('session/new', params, options.signal))
      const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : undefined
      if (sessionId === undefined) throw new LlmError('Antigravity ACP did not return a session id.', 'INVALID_RESPONSE')
      return sessionId
    }
    try {
      return await create()
    } catch (error) {
      if (!needsAuth(error, authMethods)) throw error
      // The agent answers `Authentication required` when it holds no credentials.
      // `authenticate` hands the sign-in to the official process, which is the
      // only thing that ever sees a token.
      await client.request('authenticate', { methodId: preferAuthMethod(authMethods) }, options.signal)
      return create()
    }
  }

  private async applyConfig(client: AcpClient, sessionId: string, configId: string, value: string): Promise<Record<string, unknown> | undefined> {
    try {
      return asRecord(await client.request('session/set_config_option', { sessionId, configId, value }))
    } catch (error) {
      throw new LlmError(
        `Antigravity ACP rejected ${configId} "${value}": ${error instanceof Error ? error.message : String(error)}`,
        'UNSUPPORTED_OPTION',
      )
    }
  }

  /**
   * Select the model first, then its thinking level. `thought_level` is scoped to the
   * selected model; when a level is published only as a model variant, select that variant
   * so the server accepts the requested level.
   */
  private async applyModelAndEffort(
    client: AcpClient,
    sessionId: string,
    model: string,
    effort: string | undefined,
  ): Promise<void> {
    const afterModel = await this.applyConfig(client, sessionId, 'model', model)
    if (effort === undefined) return
    const levels = configOptionValues(afterModel, 'thought_level')
    // No options in the answer means the server said nothing about the ladder.

    if (levels === undefined || levels.includes(effort)) {
      await this.applyConfigQuietly(client, sessionId, 'thought_level', effort)
      return
    }
    // A level the model does not list as an option but does publish as a variant
    // is selected as that variant; one it publishes nowhere stays unapplied.
    await this.applyConfigQuietly(client, sessionId, 'model', `${model}-${effort}`)
  }

  /**
   * Journal one prompt before it reaches ACP, then start it.
   *
   * The marker contains metadata only. Its purpose is ordering: once the prompt is
   * on the wire, every crash, cancellation and lost response leaves the old server
   * session in an unknown state until a later turn rebuilds from DSH history.
   */
  private async startPrompt(turn: LiveTurn, blocks: AcpPromptBlock[]): Promise<void> {
    const state = this.options.sessionState
    if (turn.parkable && state !== undefined) {
      await state.begin(turn.dshSessionId, {
        turnId: turn.turnId,
        acpSessionId: turn.acpSessionId,
        cwd: this.cwd(),
        covered: turn.covered,
        fingerprint: turn.fingerprint,
        tools: turn.tools,
        model: turn.model,
        ...(turn.effort === undefined ? {} : { effort: turn.effort }),
      })
      turn.journaled = true
    }
    // `sendPrompt` records every outcome on the turn and never rejects; keeping its promise lets an
    // interruption wait for the agent's answer to the cancellation.
    turn.prompting = this.sendPrompt(turn, blocks)
  }

  /** Clear one turn's uncertain marker without ever touching a newer turn's marker. */
  private async settleTurn(turn: LiveTurn): Promise<void> {
    if (!turn.journaled) return
    await this.options.sessionState?.settle(turn.dshSessionId, turn.turnId).catch(() => undefined)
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

  private async applyConfigQuietly(client: AcpClient, sessionId: string, configId: string, value: string): Promise<void> {
    // A thinking level the account does not publish for this model is dropped
    // rather than failing the turn: the caller's level is a preference, and the
    // agent has its own default to fall back to.
    await client.request('session/set_config_option', { sessionId, configId, value }).catch(() => undefined)
  }

  private async sendPrompt(turn: LiveTurn, blocks: AcpPromptBlock[]): Promise<void> {
    const startedAt = this.now()
    try {
      const result = asRecord(await turn.client.request('session/prompt', {
        sessionId: turn.acpSessionId,
        prompt: blocks,
      }))
      const rawUsage = asRecord(result?.usage)
      const sample = rawUsage === undefined ? undefined : readAcpUsage(rawUsage)
      const normalized = sample === undefined ? undefined : normalizeAcpUsage(sample, turn.usageCursor)
      if (normalized !== undefined) turn.usageCursor = normalized.cursor
      const usage = normalized?.usage
      turn.settled = {
        stopReason: typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn',
        ...(usage === undefined ? {} : { usage }),
      }
      if (sample !== undefined) {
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
      const failure = asLlmError(error)
      // A failed prompt may have consumed tokens without reporting a sample.
      // Drop the cursor so the next cumulative value cannot be attributed to
      // this failed step; the next prompt will establish a fresh baseline.
      turn.usageCursor = null
      // Once `session/prompt` is on the wire, an automatic retry can repeat real
      // workspace actions. Only setup failures keep the reconnectable code.
      turn.settled = {
        error: failure.code === 'ACP_DISCONNECTED'
          ? acpError('ACP_PROMPT_INTERRUPTED', failure.message)
          : failure,
      }
    } finally {
      turn.queue.push({ sessionUpdate: 'prompt_settled' })
    }
  }

  /**
   * Abandon one live turn. The turn cannot be resumed, so its prompt is cancelled and its process is
   * handed back to the pool. Reusing the process keeps the agent's start-up wait off the next
   * message.
   */
  private async closeTurn(turn: LiveTurn): Promise<void> {
    if (turn.closed) return
    turn.queue.close()
    this.cancelTurn(turn)
    await this.finishTurn(turn, false)
  }

  /**
   * Cut short a turn the agent is still working on - a stop, a timed-out turn no retry re-attached to,
   * or a generation that does not continue it - without losing its conversation.
   *
   * ACP defines this exchange: after `session/cancel` the agent stops, flushes its updates and answers
   * the original `session/prompt` with `stopReason: "cancelled"`, and the session stays usable for the
   * next prompt. Closing the turn without waiting for that answer left the session's state unknown,
   * so the next generation rebuilt the whole conversation in a new session, where a long history only
   * survives as a bounded transcript. Once the answer arrives the state is known: the session is parked
   * like a finished one and continues with a note about the interruption. Without it - a dead process,
   * an error answer, a server that never confirms - the turn closes as before and fails closed.
   */
  private async interruptTurn(turn: LiveTurn, reason: AcpInterruption): Promise<void> {
    if (turn.closed) return
    this.clearDetached(turn)
    if (turn.interruption !== undefined) {
      await turn.interruption
      return
    }
    // Only the user's conversation is worth keeping: an auxiliary turn is released as before, and a
    // turn that no longer owns the session's live entry, or whose process is gone, has nothing to park.
    if (!turn.parkable || !turn.client.alive || this.live.get(turn.dshSessionId) !== turn) {
      await this.closeTurn(turn)
      return
    }
    const work = (async (): Promise<void> => {
      this.cancelTurn(turn)
      const confirmed = await this.awaitPromptAnswer(turn)
      // Whatever the agent had asked the bridge for, it stopped waiting for with the turn.
      turn.bridge.refuseOutstanding('The client interrupted this turn before the call was answered.')
      turn.surfaced.clear()
      turn.awaitingHarness = false
      if (!confirmed || turn.closed || !turn.client.alive) {
        await this.closeTurn(turn)
        return
      }
      turn.interrupted = reason
      await this.finishTurn(turn, true)
    })()
    turn.interruption = work
    this.interrupting.set(turn.dshSessionId, work)
    try {
      await work
    } finally {
      if (this.interrupting.get(turn.dshSessionId) === work) this.interrupting.delete(turn.dshSessionId)
    }
  }

  /**
   * Wait, within the confirmation budget, for `session/prompt` to answer. True when it answered with
   * a stop reason - `cancelled`, or a turn that happened to finish first - and false when it failed or
   * never answered, which leaves the session's state unknown.
   */
  private async awaitPromptAnswer(turn: LiveTurn): Promise<boolean> {
    if (turn.settled === undefined && turn.prompting !== undefined) {
      await Promise.race([
        turn.prompting,
        delay(this.options.cancelConfirmTimeoutMs ?? ACP_CANCEL_CONFIRM_TIMEOUT_MS),
      ])
    }
    const settled = turn.settled
    return settled !== undefined && settled.error === undefined
  }

  /**
   * Account for one turn exactly once, then park or release its process. `closed` makes
   * cancellation and pump completion safe to race: the first ending wins, and auxiliary
   * turns are released because their transcript must not replace the user's parked session.
   */
  private async finishTurn(turn: LiveTurn, parkAllowed: boolean): Promise<void> {
    if (turn.closed) return
    this.clearDetached(turn)
    turn.closed = true
    const owned = this.live.get(turn.dshSessionId) === turn
    if (owned) this.live.delete(turn.dshSessionId)
    this.activeTurns = Math.max(0, this.activeTurns - 1)
    turn.queue.close()
    if (parkAllowed && turn.parkable && owned) await this.park(turn)
    else await this.release(turn)
  }

  /**
   * Ask the agent to stop the prompt this turn left running.
   *
   * `session/cancel` is an ACP notification, not a request, so it is written
   * without waiting for an answer: a prompt that already settled ignores it, and a
   * client that waited would hang on a server that never replies.
   */
  private cancelTurn(turn: LiveTurn): void {
    if (!turn.client.alive) return
    turn.client.notify('session/cancel', { sessionId: turn.acpSessionId })
  }

  /**
   * Whether the parked session is still a prefix of the history about to be sent. Three questions, and
   * every one of them must answer yes: the process is alive, the bridge still exposes the tool catalogue
   * the agent listed (the bridge publishes no change feed, so a different set cannot reach a resumed
   * session), and the harness history still begins with exactly what the agent was told.
   */
  private usableDormant(entry: DormantTurn, options: GenerateOptions): boolean {
    if (!entry.client.alive) return false
    if (entry.tools !== fingerprintTools(options.tools)) return false
    // An interrupted session may be asked for exactly what it was cut off answering: that is the
    // retry of the interrupted generation, and it continues where the cancelled turn stopped.
    return entry.interrupted === undefined
      ? canContinue(options.messages, entry.covered, entry.fingerprint)
      : canContinueInterrupted(options.messages, entry.covered, entry.fingerprint)
  }

  /**
   * Continue a parked session with only what the harness added since. that path the process has already
   * been handed back, so the caller starts a cold turn rather than failing the generation.
   */
  private async resumeDormant(
    entry: DormantTurn,
    options: GenerateOptions,
    settings: AntigravityAcpSettings,
    effort: string | undefined,
    images: ResolvedRequestImages,
    signal: AbortSignal,
    activity: { pulse(): void },
  ): Promise<AsyncGenerator<StreamChunk> | undefined> {
    const limit = this.options.maxActiveTurns ?? DEFAULT_MAX_ACTIVE_TURNS
    if (this.activeTurns >= limit) return undefined
    this.dormant.delete(entry.dshSessionId)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    const queue = new UpdateQueue()
    this.activeTurns += 1
    let handedOff = false
    try {
      // A model is a config option of the conversation, not a property of the
      // process: switching it here keeps the transcript the agent already has
      // (verified against agy: carbon -> hydrogen -> carbon still answers a number
      // it was told earlier in the conversation).
      if (entry.model !== options.model || entry.effort !== effort) {
        await this.applyModelAndEffort(entry.client, entry.acpSessionId, options.model, effort)
      }
      this.attachHandlers(entry.client, queue, activity, { acpSessionId: entry.acpSessionId })
      const prompt = continuationPrompt(options, images, entry.covered, entry.interrupted)
      const turn: LiveTurn = {
        dshSessionId: entry.dshSessionId,
        client: entry.client,
        bridge: entry.bridge,
        acpSessionId: entry.acpSessionId,
        turnId: randomUUID(),
        journaled: false,
        covered: prompt.coveredMessages,
        fingerprint: prompt.fingerprint,
        model: options.model,
        effort,
        queue,
        settled: undefined,
        surfaced: new Set(),
        notedNative: new Set(),
        nativeToolPolicy: settings.nativeToolPolicy,
        startedAt: this.now(),
        awaitingHarness: false,
        usageCursor: entry.usageCursor,
        sessionsUsed: entry.sessionsUsed,
        tools: entry.tools,
        parkable: true,
        closed: false,
      }
      await this.startPrompt(turn, prompt.blocks)
      this.live.set(turn.dshSessionId, turn)
      handedOff = true
      return this.pump(turn, signal, activity, options.signal)
    } catch {
      queue.close()
      await this.release({ client: entry.client, bridge: entry.bridge, sessionsUsed: entry.sessionsUsed })
      return undefined
    } finally {
      if (!handedOff) this.activeTurns = Math.max(0, this.activeTurns - 1)
    }
  }

  /**
   * Keep a finished turn's session ready for the next user message.
   *
   * The bridge stays open on purpose: its endpoint is what the parked session's
   * tool list points at, and closing it would leave the agent calling a port
   * nobody answers.
   */
  private async park(turn: LiveTurn): Promise<void> {
    turn.queue.close()
    // The completed pointer is durable before the uncertain marker is cleared. A
    // crash between the two leaves the marker in force and therefore fails closed.
    if (await this.rememberSession(turn)) await this.settleTurn(turn)
    const limit = this.options.dormantSessionLimit ?? DEFAULT_DORMANT_SESSION_LIMIT
    if (limit <= 0 || !turn.client.alive) {
      await this.release(turn)
      return
    }
    const previous = this.dormant.get(turn.dshSessionId)
    // The new pointer is already durable. Releasing an older parked process must
    // never delete it while that process is being retired.
    if (previous !== undefined) await this.closeDormant(previous, true)
    const entry: DormantTurn = {
      dshSessionId: turn.dshSessionId,
      client: turn.client,
      bridge: turn.bridge,
      acpSessionId: turn.acpSessionId,
      covered: turn.covered,
      fingerprint: turn.fingerprint,
      tools: turn.tools,
      model: turn.model,
      effort: turn.effort,
      sessionsUsed: turn.sessionsUsed,
      usageCursor: turn.usageCursor,
      ...(turn.interrupted === undefined ? {} : { interrupted: turn.interrupted }),
      timer: undefined,
    }
    const timer = setTimeout(() => {
      // Release the process but keep the durable pointer: the next message may
      // arrive long after this host run, which is exactly what resume is for.
      void this.closeDormant(entry, true)
    }, this.options.dormantSessionTimeoutMs ?? DEFAULT_DORMANT_SESSION_TIMEOUT_MS)
    timer.unref?.()
    entry.timer = timer
    this.dormant.set(turn.dshSessionId, entry)
    // Oldest first: the map keeps insertion order, and the conversation nobody is
    // in any more is the one worth giving up.
    while (this.dormant.size > limit) {
      const oldest = this.dormant.values().next().value
      if (oldest === undefined) break
      await this.closeDormant(oldest, true)
    }
  }

  /**
   * Remember the completed conversation for the next host process.
   *
   * Only a parkable turn is stored: auxiliary title/compaction requests carry a
   * different history and must never replace the user's conversation pointer.
   */
  private async rememberSession(turn: LiveTurn): Promise<boolean> {
    const state = this.options.sessionState
    if (!turn.parkable || state === undefined) return true
    if (turn.client.supportsSessionResume !== true && turn.client.supportsSessionLoad !== true) return true
    try {
      await state.write(turn.dshSessionId, {
        acpSessionId: turn.acpSessionId,
        cwd: this.cwd(),
        covered: turn.covered,
        fingerprint: turn.fingerprint,
        tools: turn.tools,
        model: turn.model,
        ...(turn.effort === undefined ? {} : { effort: turn.effort }),
        ...(turn.interrupted === undefined ? {} : { interrupted: turn.interrupted }),
        ...(turn.bridge.mode === 'gateway' ? { toolMode: 'gateway' as const } : {}),
      })
      return true
    } catch {
      // Keeping the uncertain marker forces one cold replay later instead of
      // trusting a pointer that was never durably replaced.
      return false
    }
  }

  /**
   * Drop a parked session and hand its process back to the pool. The conversation is closed with
   * `session/close` when the agent advertises that capability, then its process is pooled or disposed.
   * `preserve` is used only by adapter shutdown, where the durable pointer must outlive this process.
   */
  private async closeDormant(entry: DormantTurn, preserve = false): Promise<void> {
    if (this.dormant.get(entry.dshSessionId) === entry) this.dormant.delete(entry.dshSessionId)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (!preserve) {
      await this.closeAcpSession(entry.client, entry.acpSessionId)
      await this.options.sessionState?.delete(entry.dshSessionId).catch(() => undefined)
    }
    await this.release({ client: entry.client, bridge: entry.bridge, sessionsUsed: entry.sessionsUsed })
  }

  /**
   * Release one ACP session before its process is pooled or disposed.
   *
   * Official servers advertise `sessionCapabilities.close`; older ones do not,
   * and the ACP specification forbids calling the method without that bit. The
   * short abort keeps a wedged optional request from occupying a protocol slot.
   */
  private async closeAcpSession(client: AcpClient, acpSessionId: string): Promise<void> {
    if (!client.alive || !client.supportsSessionClose) return
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 2_000)
    timer.unref?.()
    try {
      await client.request('session/close', { sessionId: acpSessionId }, abort.signal)
    } catch {
      // Disposal still owns the process; failure to close is not worth failing a turn.
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Take one warm process out of the pool. A process that has opened its session budget is disposed here
   * rather than handed back: the cap exists so a long-lived process does not accumulate agent-side
   * session state forever.
   */
  private checkoutIdle(): { client: AcpClient; sessions: number } | undefined {
    const cap = this.options.maxSessionsPerProcess ?? DEFAULT_MAX_SESSIONS_PER_PROCESS
    while (this.idle.length > 0) {
      const entry = this.idle.shift()
      if (entry === undefined) return undefined
      clearTimeout(entry.timer)
      if (!entry.client.alive || entry.sessions >= cap) {
        void entry.client.dispose().catch(() => undefined)
        continue
      }
      return { client: entry.client, sessions: entry.sessions }
    }
    return undefined
  }

  /** Re-install per-turn handlers on a reused client. */
  private attachHandlers(
    client: AcpClient,
    queue: UpdateQueue,
    activity: { pulse(): void },
    binding: SessionBinding,
  ): void {
    client.rebind({
      onSessionUpdate: (sessionId, update) => {
        if (!ownsSession(binding, sessionId)) return
        queue.push(update)
        activity.pulse()
      },
      onPermissionRequest: async (_sessionId, params) => this.answerPermission(params),
      onExit: (detail) => {
        queue.push({ sessionUpdate: 'process_exit', detail: { code: detail.code ?? null, signal: detail.signal ?? null } })
      },
      onActivity: () => activity.pulse(),
    })
  }

  /** Hand one turn's process back to the idle pool, disposing it when it is spent. */
  private async release(turn: ReleasableTurn): Promise<void> {
    turn.queue?.close()
    await turn.bridge.close().catch(() => undefined)
    const limit = this.options.idleProcessLimit ?? DEFAULT_IDLE_PROCESS_LIMIT
    const cap = this.options.maxSessionsPerProcess ?? DEFAULT_MAX_SESSIONS_PER_PROCESS
    const sessionsUsed = turn.sessionsUsed ?? 1
    if (limit <= 0 || !turn.client.alive || sessionsUsed >= cap) {
      await turn.client.dispose().catch(() => undefined)
      return
    }
    const client = turn.client
    const timer = setTimeout(() => {
      const index = this.idle.findIndex((entry) => entry.client === client)
      if (index >= 0) this.idle.splice(index, 1)
      void client.dispose().catch(() => undefined)
    }, this.options.idleProcessTimeoutMs ?? DEFAULT_IDLE_PROCESS_TIMEOUT_MS)
    timer.unref?.()
    this.idle.push({ client, timer, sessions: sessionsUsed })
    while (this.idle.length > limit) {
      const oldest = this.idle.shift()
      if (oldest === undefined) break
      clearTimeout(oldest.timer)
      await oldest.client.dispose().catch(() => undefined)
    }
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

/**
 * The instruction prepended to every prompt while a bridge is attached. The bridge cannot unload them,
 * so the only defence that costs nothing is to say so: the agent is told that its own filesystem and
 * terminal tools are unavailable for this turn and that every action must go through the provided
 * tool. This is a protocol-level guardrail, not an OS sandbox: an agent that ignores it can still act.
 */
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

/**
 * The line that introduces a person's message carried on a tool result. It says plainly that the
 * words are the user's and not the tool's, so the agent neither ignores them as output nor mistakes
 * tool output for an instruction.
 */
export const HUMAN_MESSAGE_DURING_TURN_NOTE = [
  '[message from the user]',
  'The user sent the following while you were working. It is not part of the tool result above.',
  'Read it and take it into account before you continue.',
].join(' ')

/** What a person wrote in the newly appended messages: their text, and the images they attached. */
interface HumanMessages {
  texts: string[]
  images: ToolCallImage[]
  /** Images that could not be carried, so the note can say something was left out. */
  omittedImages: number
}

/**
 * The messages a person wrote among the newly appended ones, in order. Tool results and context the
 * harness injected are left out; see {@link isHumanMessage}. Images share the inline budget a single
 * tool result has, because both end up in the same answer to the agent.
 */
function collectHumanMessages(
  messages: readonly GenerateOptions['messages'][number][],
  images: ResolvedRequestImages,
): HumanMessages {
  const said: HumanMessages = { texts: [], images: [], omittedImages: 0 }
  for (const message of messages) {
    if (!isHumanMessage(message)) continue
    const text = message.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .filter((part) => part.trim() !== '')
      .join('\n')
    if (text !== '') said.texts.push(text)
    for (const block of message.content) {
      if (block.type !== 'image') continue
      const inline = imageBlockToInline(block as unknown as Record<string, unknown>, images)
      if (inline === undefined) {
        said.omittedImages += 1
        continue
      }
      said.images.push({ mediaType: inline.mediaType, data: inline.data })
    }
  }
  return said
}

/**
 * One tool outcome with a person's messages appended after the tool's own text. Their images join
 * the outcome's images while the inline budget lasts; the rest are counted in the note instead of
 * being dropped without a word.
 */
function withHumanMessages(outcome: ToolCallOutcome, said: HumanMessages): ToolCallOutcome {
  if (said.texts.length === 0 && said.images.length === 0 && said.omittedImages === 0) return outcome
  const carried: ToolCallImage[] = [...(outcome.images ?? [])]
  let budget = ACP_MAX_INLINE_IMAGE_BYTES - carried.reduce((sum, image) => sum + Math.ceil(image.data.length * 0.75), 0)
  let omitted = said.omittedImages
  for (const image of said.images) {
    const bytes = Math.ceil(image.data.length * 0.75)
    if (bytes > budget) {
      omitted += 1
      continue
    }
    budget -= bytes
    carried.push(image)
  }
  const lines = [HUMAN_MESSAGE_DURING_TURN_NOTE, ...said.texts]
  if (omitted > 0) lines.push(`[${omitted} attached image(s) could not be forwarded]`)
  const note = lines.join('\n')
  return {
    ...outcome,
    text: outcome.text === '' ? note : `${outcome.text}\n\n${note}`,
    ...(carried.length === 0 ? {} : { images: carried }),
  }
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

/** Recursively detect the bridge server name in one tool-call field. */
function mentionsBridge(value: unknown): boolean {
  if (typeof value === 'string') return /dsh[-_]bridge/i.test(value)
  if (Array.isArray(value)) return value.some(mentionsBridge)
  if (typeof value !== 'object' || value === null) return false
  return Object.values(value as Record<string, unknown>).some(mentionsBridge)
}

function rawInputNamesBridgeServer(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(rawInputNamesBridgeServer)
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  for (const key of ['ServerName', 'serverName', 'server_name', 'mcpServerName', 'mcp_server_name']) {
    if (mentionsBridge(record[key])) return true
  }
  return Object.values(record).some(rawInputNamesBridgeServer)
}

/**
 * Classify one `tool_call`/`tool_call_update`. Bridge identity may appear in `name`,
 * `title`, `_meta`, or `rawInput` server fields; an empty name is treated as bridge so a
 * permission request is not misrouted to the native-tool policy.
 */
function isBridgeToolCall(record: Record<string, unknown> | undefined): boolean {
  if (record === undefined) return false
  const name = typeof record.name === 'string' ? record.name : ''
  if (name.startsWith(`mcp_${BRIDGE_SERVER_NAME}_`) || name === 'call_mcp_tool' || name === '') return true
  return mentionsBridge(record.title) || mentionsBridge(record._meta) || rawInputNamesBridgeServer(record.rawInput)
}

function readNativeToolCall(update: Record<string, unknown>): { callId: string; name: string } | undefined {
  if (isBridgeToolCall(update)) return undefined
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
  if (used === undefined || size === undefined || size <= 0) return undefined
  return { used, size }
}

function readChunkText(update: Record<string, unknown>): string {
  const content = update.content
  if (typeof content === 'string') return content
  if (typeof content === 'object' && content !== null) {
    const text = (content as Record<string, unknown>).text
    if (typeof text === 'string') return text
  }
  return ''
}

/** Ordered user and agent messages reconstructed from one bounded load replay. */
class ReplayTranscript {
  private readonly messages: string[] = []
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

  /** Whether every expected text appears in order inside one replayed message. */
  contains(expected: readonly string[]): boolean {
    this.flush()
    let next = 0
    for (const text of expected) {
      const index = this.messages.findIndex((message, candidate) => candidate >= next && message.includes(text))
      if (index < 0) return false
      next = index + 1
    }
    return true
  }

  private flush(): void {
    const text = this.text.trim()
    if (text !== '') this.messages.push(text)
    this.text = ''
  }
}

function readPermissionOptions(params: Record<string, unknown>): Array<{ optionId: string; kind: string }> {
  const raw = params.options
  if (!Array.isArray(raw)) return []
  const options: Array<{ optionId: string; kind: string }> = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.optionId !== 'string') continue
    options.push({ optionId: record.optionId, kind: typeof record.kind === 'string' ? record.kind : '' })
  }
  return options
}

function needsAuth(error: unknown, authMethods: readonly string[]): boolean {
  if (error instanceof AcpError && error.code === ACP_AUTH_REQUIRED_CODE) return true
  const message = error instanceof Error ? error.message : String(error)
  return /authentication required/i.test(message) && authMethods.length > 0
}

/**
 * Text that means the *service* declined the account rather than the agent failing.
 *
 * ACP carries upstream failures inside a JSON-RPC error message, so the sentence
 * is the only place that distinction survives. The list is deliberately about
 * what a user can act on - a quota, a policy or verification block, a rate limit -
 * and a match is reported as {@link ACP_UPSTREAM_BLOCKED}, which is not retried.
 */
const UPSTREAM_DECLINED = /\b(?:429|403)\b|rate.?limit|too many requests|quota|resource[_ ]exhausted|terms of service|\btos\b|violat|valid(?:ation)?[_ ]required|permission[_ ]denied|account[_ ](?:disabled|suspended)|policy[_ ]violation|verification|verify your|unusual activity|risk|suspended|forbidden/i

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

type SettleReason =
  | { kind: 'stop' | 'max-tokens' }
  | { kind: 'aborted'; failure: { message: string; code: string } }
  | { kind: 'error'; failure: { message: string; code: string } }

function settleReason(stopReason: string | undefined): SettleReason {
  switch (stopReason) {
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'cancelled':
      return { kind: 'aborted', failure: { message: 'Antigravity ACP turn was cancelled.', code: 'ABORTED' } }
    case 'refusal':
      return { kind: 'error', failure: { message: 'The Antigravity agent refused this prompt.', code: 'ACP_REFUSAL' } }
    case 'max_turn_requests':
      return { kind: 'error', failure: { message: 'The Antigravity agent reached its turn request limit.', code: 'ACP_SESSION_LIMIT' } }
    case 'end_turn':
    case undefined:
      return { kind: 'stop' }
    default:
      return {
        kind: 'error',
        failure: { message: `The Antigravity agent stopped for an unrecognised reason: ${stopReason}`, code: 'ACP_UNKNOWN_STOP' },
      }
  }
}

/**
 * Whether one `session/update` frame belongs to the current turn. A recycled process can flush late
 * frames carrying the previous session id; appending them would leak another conversation into this
 * answer. When an id is present it decides. A frame with no id keeps the older permissive behaviour,
 * while a frame that names a session before this turn has created one is a leftover from the prior
 * conversation.
 */
function ownsSession(binding: SessionBinding, sessionId: string): boolean {
  if (sessionId === '') return true
  if (binding.acpSessionId === undefined) return false
  return sessionId === binding.acpSessionId
}

function isUpstreamBlocked(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { code?: unknown }).code === 'ACP_UPSTREAM_BLOCKED'
}

function asLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  // A cancellation is not a disconnect.
  // `ACP_DISCONNECTED`, which is a retryable code: a turn the caller had just
  // cancelled was classified as a transport fault. The watchdog and the retry
  // policy both check the caller's signal, so nothing actually re-ran - but the
  // classification was wrong, and it was one heuristic away from being harmful.
  if (error instanceof Error && error.name === 'AbortError') {
    return new LlmError('The Antigravity ACP turn was cancelled.', 'ABORTED')
  }
  if (error instanceof AcpError) {
    // `needsAuth` already treats the sentence as proof, so the classification
    // does too instead of reporting a retryable transport fault.
    if (error.code === ACP_AUTH_REQUIRED_CODE || /authentication required/i.test(error.message)) {
      return acpError('ACP_AUTH_REQUIRED')
    }
    // Local transport failures have no JSON-RPC code. A server refusal does.
    if (error.code === undefined) return acpError('ACP_DISCONNECTED', error.message)
    // JSON-RPC's own reserved codes: the server understood the shape and said no.
    if (error.code === -32602) return acpError('ACP_INVALID_PARAMS')
    if (error.code === -32601) return acpError('ACP_METHOD_UNSUPPORTED')
    // A refusal, a
    // quota wall, a policy block or a verification challenge is not a transport
    // fault, so it is reported once and left alone.
    if (UPSTREAM_DECLINED.test(error.message)) return acpError('ACP_UPSTREAM_BLOCKED', error.message)
    return acpError('ACP_RPC_ERROR', error.message)
  }
  const message = error instanceof Error ? error.message : String(error)
  // A dead pipe, a killed child, or an unreachable executable all land here; the
  // code names the one thing the user can act on (retry vs install).
  if (/ENOENT|not found|cannot find/i.test(message)) return acpError('ACP_BINARY_UNAVAILABLE', message)
  return acpError('ACP_DISCONNECTED', message)
}


function abortError(): Error {
  const error = new Error('Antigravity ACP turn was cancelled')
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * The prompt that continues a session the agent already holds: only what DSH appended since the agent
 * last heard from it, opened by a note when this client interrupted the session's last turn. After an
 * interruption the appended part may be empty - the retry of the interrupted generation - and the note
 * is then the whole prompt.
 */
function continuationPrompt(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  covered: number,
  interrupted: AcpInterruption | undefined,
): AcpPrompt {
  const start = restoredPromptStart(options.messages, covered)
  const prompt = buildPrompt(options, images, start)
  if (interrupted !== undefined) {
    const followedByHumanMessage = options.messages.slice(start).some(isHumanMessage)
    prompt.blocks.unshift({ type: 'text', text: interruptionNotice(interrupted, followedByHumanMessage) })
  }
  return prompt
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * The values one `session/set_config_option` result lists for a config option.
 */
function configOptionValues(result: Record<string, unknown> | undefined, configId: string): string[] | undefined {
  const options = result?.configOptions
  if (!Array.isArray(options)) return undefined
  for (const entry of options) {
    const record = asRecord(entry)
    if (record?.id !== configId) continue
    const values = record.options
    if (!Array.isArray(values)) return undefined
    return values.flatMap((option) => {
      const value = asRecord(option)?.value
      return typeof value === 'string' ? [value] : []
    })
  }
  return undefined
}

export { PROVIDER_ID }
