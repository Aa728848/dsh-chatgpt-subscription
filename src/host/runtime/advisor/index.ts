import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { t } from '../../common/i18n/index.ts'
import {
  CONSULT_ADVISOR_TOOL_NAME, ADVISOR_STATE_PATH, ADVISOR_TOOL_TIMEOUT_MS,
  ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET, isSameAdvisorModel,
  type AdvisorResult, type AdvisorRoute, type AdvisorStateDto, type AdvisorUsage,
} from '../../../shared/advisor-contracts.ts'
import {
  ADVISOR_EVIDENCE_MAX_TOKENS, ADVISOR_EVIDENCE_PREAMBLE, ADVISOR_SYSTEM_PROMPT, ADVISOR_TOOL_DESCRIPTION,
  advisorFocusDirective, advisorFocusOf, advisorLanguageDirective, estimateAdvisorTokens, formatAdvisorEvidence,
} from './prompt.ts'
import { PROGRESS_UPDATE_LANGUAGES, type ProgressUpdateLanguage } from '../progress-updates/prompt.ts'
import { firstAvailableAdvisorRoute } from './catalog-route.ts'
import { AdvisorSelectionStore, type AdvisorDefaults, type AdvisorSessionHeader } from './selection-store.ts'
import { advisorSourceSystem, estimateAdvisorTranscript, projectAdvisorTranscript, type AdvisorTranscriptProjection } from './transcript.ts'
import { requestAdvisor, type AdvisorAttemptAccounting, type AdvisorLlm } from './request.ts'
import { advisorJobs } from './jobs.ts'
import { listImages, pinImages } from './images.ts'
import type { AttachmentImageSource } from '../../common/request-images.ts'
import { isFiberReady, isInactiveEffectError } from '../../common/fiber-lifecycle.ts'
import { AdvisorUsageLedger } from './usage-ledger.ts'
import { removeToolVisibility, setToolVisibility } from './tool-visibility.ts'

export function describeAdvisorResult(result: AdvisorResult): string {
  const route = result.advisor === undefined ? '' : `\nAdvisor: ${result.advisor.provider}/${result.advisor.model}`
  if (result.status === 'running' || result.status === 'disabled' || result.status === 'unconfigured' || result.status === 'unavailable'
    || result.status === 'cancelled' || result.status === 'budget-exhausted') {
    return `${result.detail ?? `Advisor ${result.status}`}${route}`
  }
  const usage = result.usage === undefined
    ? ''
    : `\nUsage: ${result.usage.inputTokens ?? 0} input, ${result.usage.outputTokens ?? 0} output tokens.`
  // A consultation without advice can still spend tokens; show them so an output
  // limit, not the model's judgment, is visible.
  if (result.status === 'declined' || result.status === 'empty-output') return `${result.detail ?? `Advisor ${result.status}`}${route}${usage}`
  const silent = result.advice.trim() === ''
  const truncated = result.status === 'truncated' && !silent ? '\n[Advisor output was truncated at its token limit.]' : ''
  const detail = result.detail === undefined ? '' : `\n${result.detail}`
  return `${silent ? result.detail ?? 'The advisor returned no advice.' : result.advice}${truncated}${detail}${route}${usage}`
}

const ADVISOR_OUTPUT = {
  schema: { type: 'json' },
  render: (_args: unknown, value: JsonValue): ContentBlock[] => {
    const result = value as unknown as AdvisorResult
    const prefix = result.consultationId ? '[advisor consultationId=' + result.consultationId + ' status=' + result.status + ']\n' : ''
    return [{ type: 'text', text: prefix + describeAdvisorResult(result) }]
  },
} as const

interface AdvisorTools {
  restrict?(filter: { deny: readonly string[] }): () => void
  guard?(guard: (execution: { readonly name?: unknown; readonly agent?: unknown }) => string | undefined): () => void
}

interface AdvisorAgent {
  id?: unknown
  ctx?: { tools?: AdvisorTools; fiber?: unknown }
  model?: { current?: () => { provider?: unknown; model?: unknown } | undefined }
  options?: { provider?: unknown; model?: unknown }
  session?: {
    id?: unknown
    header?: AdvisorSessionHeader
    deriveMessages?: () => Parameters<typeof projectAdvisorTranscript>[0]
    requestHeader?: () => { config?: { provider?: unknown; model?: unknown } } | undefined
  }
}

function advisorIdentityOf(input: unknown): { id: string; header?: AdvisorSessionHeader } {
  if (typeof input !== 'object' || input === null) return { id: '' }
  const record = input as Record<string, unknown>
  const session = typeof record['session'] === 'object' && record['session'] !== null
    ? record['session'] as Record<string, unknown>
    : record
  const id = String(session['id'] ?? record['id'] ?? '')
  const header = session['header']
  return { id, ...(typeof header === 'object' && header !== null ? { header: header as AdvisorSessionHeader } : {}) }
}

/**
 * Cache the effective switch per session for synchronous visibility; refreshed on
 * Agent creation and whenever the state route changes a switch.
 */
interface AdvisorObservation {
  readonly sessionId: string
  readonly enabled: boolean
}

export function createAdvisorVisibility(store: AdvisorSelectionStore) {
  const enabled = new Map<string, boolean>()
  const revisions = new Map<string, number>()
  const remember = (state: Pick<AdvisorStateDto, 'sessionId' | 'enabled'>): void => {
    revisions.set(state.sessionId, (revisions.get(state.sessionId) ?? 0) + 1)
    enabled.set(state.sessionId, state.enabled)
  }
  return {
    remember,
    isVisible: (agent: unknown): boolean => enabled.get(advisorIdentityOf(agent).id) ?? false,
    commit: (observation: AdvisorObservation): void => {
      remember(observation)
    },
    /**
     * Read one Agent's effective state without mutating the shared cache. The caller
     * commits the snapshot only after its lifecycle generation still matches, so a
     * stale read cannot advertise the tool for a newer state.
     */
    async observe(agent: unknown, main?: AdvisorRoute | null): Promise<AdvisorObservation | undefined> {
      const identity = advisorIdentityOf(agent)
      const revision = revisions.get(identity.id) ?? 0
      try {
        const state = await store.state(identity.id, identity.header)
        // A newer switch owns the cache; this read must not report or write its value.
        if ((revisions.get(identity.id) ?? 0) !== revision) return undefined
        const currentMain = main === undefined ? mainRouteOf(agent as AdvisorAgent | undefined) : main
        // Same-route consultation adds cost without an independent perspective, so it is
        // effectively off without overwriting the stored preference for a later route change.
        return { sessionId: identity.id, enabled: state.enabled && !isSameAdvisorModel(currentMain, state.selection) }
      } catch {
        // A broken preference read must not advertise a tool that may be disabled.
        if ((revisions.get(identity.id) ?? 0) !== revision) return undefined
        return { sessionId: identity.id, enabled: false }
      }
    },
    clear(): void {
      enabled.clear()
      revisions.clear()
    },
  }
}

const UNKNOWN_CONTEXT_WINDOW = 32_000

export interface AdvisorHostConfig {
  advisorFeatureEnabled?: unknown
  advisorEnabled?: unknown
  advisorProvider?: unknown
  advisorModel?: unknown
  advisorReasoningEffort?: unknown
  advisorMaxTokens?: unknown
  advisorTimeoutMs?: unknown
  advisorMaxRetries?: unknown
  advisorContextTokenBudget?: unknown
  advisorSessionTokenBudget?: unknown
  progressUpdatesLanguage?: unknown
}

interface AdvisorSessionRegistry {
  get?(id: string): { readonly header?: AdvisorSessionHeader } | undefined
}

/**
 * Resolve one hop of delegation lineage. An absent registry or an id it refuses is
 * a missing ancestor, never a failed consult.
 */
function sessionHeaderOf(ctx: Context, sessionId: string): AdvisorSessionHeader | undefined {
  try {
    const registry = ctx.get('sessions') as AdvisorSessionRegistry | undefined
    return registry?.get?.(sessionId)?.header
  } catch {
    return undefined
  }
}

function value<T>(input: unknown, fallback: T): T {
  const resolved = typeof input === 'object' && input !== null && 'get' in input && typeof (input as { get?: unknown }).get === 'function'
    ? (input as { get: () => unknown }).get() : input
  return (resolved ?? fallback) as T
}

function routeOf(config: AdvisorHostConfig): AdvisorRoute | null {
  const provider = value(config.advisorProvider, '').trim()
  const model = value(config.advisorModel, '').trim()
  if (provider === '' || model === '') return null
  const reasoningEffort = value(config.advisorReasoningEffort, 'auto').trim()
  return { provider, model, ...(reasoningEffort === '' || reasoningEffort === 'auto' ? {} : { reasoningEffort }) }
}

function progressLanguageOf(config: AdvisorHostConfig): ProgressUpdateLanguage {
  const language = value(config.progressUpdatesLanguage, 'auto')
  return typeof language === 'string' && (PROGRESS_UPDATE_LANGUAGES as readonly string[]).includes(language)
    ? language as ProgressUpdateLanguage
    : 'auto'
}

function mainRouteOf(agent: AdvisorAgent | undefined): AdvisorRoute | null {
  let current: { provider?: unknown; model?: unknown } | undefined
  let config: { provider?: unknown; model?: unknown } | undefined
  try { current = agent?.model?.current?.() } catch { /* fall through to the recorded request */ }
  try { config = agent?.session?.requestHeader?.()?.config } catch { /* fall through to creation options */ }
  // The live model selection wins over the last request and creation defaults, so a
  // pending switch to the advisor route suppresses the advisor before its next request.
  for (const candidate of [current, config, agent?.options]) {
    if (candidate === undefined) continue
    const provider = typeof candidate.provider === 'string' ? candidate.provider : ''
    const model = typeof candidate.model === 'string' ? candidate.model : ''
    if (provider !== '' && model !== '') return { provider, model }
  }
  return null
}

const SAME_MODEL_DISABLED_DETAIL = 'Advisor is off because it uses the same model as this conversation. Choose a different advisor model to use the advisor.'

function sameModelDisabledResult(selection: AdvisorRoute): AdvisorResult {
  return { status: 'disabled', advice: '', advisor: selection, detail: SAME_MODEL_DISABLED_DETAIL }
}

function spentTokens(usage: AdvisorUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

interface UsageOutcome {
  settled: boolean
  total?: AdvisorUsage
}

interface PreparedConsultation {
  state: AdvisorStateDto
  route: AdvisorRoute
  transcript: AdvisorTranscriptProjection
  question: string
  maxTokens: number
  retryMaxTokens: number
  retryTokenBudget?: number
  timeoutMs: number
  maxRetries: number
  language: ProgressUpdateLanguage
  focusKind: ReturnType<typeof advisorFocusOf>
  budgetSessionId: string
  chargeId: string
  reservedUsage: AdvisorUsage
  attemptInputTokens: number
}

type Preparation = { result: AdvisorResult } | { prepared: PreparedConsultation }

function capped(value: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, value))
}

function addUsage(left: AdvisorUsage, right: AdvisorUsage): AdvisorUsage {
  return {
    inputTokens: capped(left.inputTokens + right.inputTokens),
    outputTokens: capped(left.outputTokens + right.outputTokens),
    cacheReadTokens: capped(left.cacheReadTokens + right.cacheReadTokens),
    cacheWriteTokens: capped(left.cacheWriteTokens + right.cacheWriteTokens),
    calls: capped(left.calls + right.calls),
  }
}

/** Non-serializable call id marker used to strip only the current in-flight consult_advisor block from transcript projection. */
export const ADVISOR_CONSULT_CALL_ID = Symbol('advisorConsultCallId')

export interface AdvisorQuestion {
  question: string
  focus?: string
  evidence?: string
  imageIds?: readonly string[]
  readonly [ADVISOR_CONSULT_CALL_ID]?: string
}

type AdvisorTranscriptMessages = Parameters<typeof projectAdvisorTranscript>[0]

function stripPendingConsultCall(
  messages: AdvisorTranscriptMessages,
  callId: string | undefined,
): AdvisorTranscriptMessages {
  if (!callId) return messages
  const settled = messages.some((message) => {
    const top = message as { readonly role?: unknown; readonly toolCallId?: unknown }
    if (top.role === 'tool' && top.toolCallId === callId) return true
    return message.content.some((block) => {
      const record = block as { readonly type?: unknown; readonly toolCallId?: unknown }
      return record.type === 'tool-result' && record.toolCallId === callId
    })
  })
  if (settled) return messages
  const filtered: AdvisorTranscriptMessages[number][] = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      const content = message.content.filter(
        (block) => !(block.type === 'tool-call' && block.name === CONSULT_ADVISOR_TOOL_NAME && block.id === callId),
      )
      if (content.length !== message.content.length) {
        if (content.some((block) => block.type !== 'reasoning')) {
          filtered.push({ ...message, content })
        }
        continue
      }
    }
    filtered.push(message)
  }
  return filtered
}

export class AdvisorService {
  private readonly imageReader: Pick<AttachmentImageSource, 'readImage'> | undefined
  readonly selections: AdvisorSelectionStore
  private readonly llm: AdvisorLlm
  private readonly languageOf: () => ProgressUpdateLanguage
  private readonly ledger: AdvisorUsageLedger

  constructor(
    selections: AdvisorSelectionStore,
    llm: AdvisorLlm,
    languageOf: () => ProgressUpdateLanguage = () => 'auto',
    imageReader?: Pick<AttachmentImageSource, 'readImage'>,
  ) {
    this.imageReader = imageReader
    this.selections = selections
    this.llm = llm
    this.languageOf = languageOf
    this.ledger = new AdvisorUsageLedger(`${selections.filePath}.ledger`)
  }

  /** Replay durable charges before any model call; one failure keeps consultations blocked. */
  private async settleUsage(): Promise<boolean> {
    let entries
    try {
      entries = await this.ledger.entries()
    } catch {
      return false
    }
    for (const entry of entries) {
      // A live consultation owns its reservation; only ended or crashed attempts replay.
      if (this.ledger.isActive(entry.id)) continue
      try {
        await this.selections.addUsage(entry.sessionId, entry.usage, undefined, entry.id)
        await this.ledger.remove(entry.id)
      } catch {
        return false
      }
    }
    let remaining
    try {
      remaining = await this.ledger.entries()
    } catch {
      return false
    }
    // Stale idempotency keys are harmless, so cleanup never reopens the budget gate.
    await this.selections.pruneCharges(new Set(remaining.map((entry) => entry.id))).catch(() => undefined)
    return true
  }

  private async activeUsage(sessionId: string): Promise<AdvisorUsage> {
    const entries = await this.ledger.entries()
    let total: AdvisorUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }
    for (const entry of entries) {
      if (entry.sessionId === sessionId && this.ledger.isActive(entry.id)) total = addUsage(total, entry.usage)
    }
    return total
  }

  private chargeFor(
    usage: AdvisorUsage | undefined,
    accounting: AdvisorAttemptAccounting,
    attemptInputTokens: number,
    reserved: AdvisorUsage,
  ): AdvisorUsage | undefined {
    if (accounting.started === 0) return usage
    if (usage === undefined && accounting.missingMaxTokens.length === 0) return reserved
    const known = usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }
    const missing = accounting.missingMaxTokens
    return {
      inputTokens: capped(known.inputTokens + attemptInputTokens * missing.length),
      outputTokens: capped(known.outputTokens + missing.reduce((sum, value) => sum + value, 0)),
      // Cache counters are budgeted separately, so an unreported attempt reserves the
      // same input bound for both directions instead of assuming zero.
      cacheReadTokens: capped(known.cacheReadTokens + attemptInputTokens * missing.length),
      cacheWriteTokens: capped(known.cacheWriteTokens + attemptInputTokens * missing.length),
      calls: 1,
    }
  }

  private async finishUsage(
    id: string,
    sessionId: string,
    reserved: AdvisorUsage,
    charge: AdvisorUsage | undefined,
  ): Promise<UsageOutcome> {
    this.ledger.release(id)
    if (charge === undefined) {
      try {
        await this.ledger.remove(id)
        return { settled: true }
      } catch {
        return { settled: false }
      }
    }
    let amount = charge
    try {
      await this.ledger.replace(id, charge)
    } catch {
      // The pre-call reservation remains durable and is charged conservatively.
      amount = reserved
    }
    try {
      const total = await this.selections.addUsage(sessionId, amount, undefined, id)
      await this.ledger.remove(id)
      return { settled: true, total }
    } catch {
      return { settled: false }
    }
  }

  /**
   * Preflight for asynchronous submissions, before a job is queued: a matching main
   * and advisor route is off without touching budgets, ledgers, or the model.
   */
  async sameModelDisabled(agentInput: unknown): Promise<AdvisorResult | undefined> {
    const agent = agentInput as AdvisorAgent | undefined
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
    if (sessionId === '') return undefined
    try {
      const state = await this.selections.state(sessionId, agent?.session?.header)
      if (state.enabled && state.selection !== null && isSameAdvisorModel(mainRouteOf(agent), state.selection)) {
        return sameModelDisabledResult(state.selection)
      }
    } catch { /* consult() reports storage failures with its own result */ }
    return undefined
  }

  private async prepare(
    args: AdvisorQuestion,
    session: NonNullable<AdvisorAgent['session']>,
    sessionId: string,
    header: AdvisorSessionHeader | undefined,
    main: AdvisorRoute | null,
    signal: AbortSignal,
  ): Promise<Preparation> {
    if (!(await this.settleUsage())) {
      return { result: { status: 'unavailable', advice: '', detail: t('advisor.usageAccountingBlocked') } }
    }
    const state = await this.selections.state(sessionId, header)
    if (!state.enabled) return { result: { status: 'disabled', advice: '', detail: 'Advisor is disabled for this conversation.' } }
    if (state.selection === null) return { result: { status: 'unconfigured', advice: '', detail: 'Choose an advisor model in the conversation model menu first.' } }
    if (isSameAdvisorModel(main, state.selection)) return { result: sameModelDisabledResult(state.selection) }
    const selection = state.selection
    const budgetSessionId = this.selections.budgetSessionId(sessionId, header)
    let active: AdvisorUsage
    try {
      active = await this.activeUsage(budgetSessionId)
    } catch {
      return { result: { status: 'unavailable', advice: '', detail: t('advisor.usageAccountingBlocked') } }
    }
    const committed = addUsage(state.usage, active)
    if (state.limits.sessionTokenBudget > 0 && spentTokens(committed) >= state.limits.sessionTokenBudget) {
      return {
        result: {
          status: 'budget-exhausted', advice: '', advisor: state.selection,
          detail: `This conversation has spent ${spentTokens(committed)} of its ${state.limits.sessionTokenBudget} advisor tokens. Raise the budget or start a new conversation to consult again.`,
        },
      }
    }
    const info = await this.llm.resolveModelInfo?.(selection.provider, selection.model, signal).catch(() => undefined)
    // The provider reports its own output ceiling, the only trustworthy cap when
    // reasoning shares max_tokens: an answer budget smaller than thinking needs buys a
    // silent empty answer. The projection still reserves only the answer budget.
    const answerBudget = info?.maxTokens === undefined ? state.limits.maxTokens : Math.min(state.limits.maxTokens, info.maxTokens)
    const maxTokens = info?.maxTokens ?? state.limits.maxTokens
    const retryMaxTokens = info?.maxTokens ?? Math.min(state.limits.maxTokens * 2, 32_768)
    // An unknown model window must reserve the larger retry ceiling up front, or the
    // second request can exceed the conservative window the first one was projected for.
    const projectionMaxTokens = info?.maxTokens === undefined ? Math.max(answerBudget, retryMaxTokens) : answerBudget
    // An unknown window is treated as the smaller one: an oversized request is lost to
    // an upstream context error before the consultation can say anything.
    const contextTokenBudget = Math.min(state.limits.contextTokenBudget, info?.contextWindow ?? UNKNOWN_CONTEXT_WINDOW)
    const messages = stripPendingConsultCall(session.deriveMessages!(), args[ADVISOR_CONSULT_CALL_ID])
    const sourceSystem = advisorSourceSystem(messages)
    const language = this.languageOf()
    const directive = advisorLanguageDirective(language)
    const focusKind = advisorFocusOf(args.focus)
    const focusDirective = advisorFocusDirective(focusKind)
    const focus = `Review focus: ${focusKind}\nQuestion: ${args.question}`
    // Reserve the evidence before the transcript takes its share; the cap prevents a
    // huge argument from consuming the window without crowding out prior steps.
    const fixedSystemTokens = estimateAdvisorTokens(
      [ADVISOR_SYSTEM_PROMPT, directive, focusDirective, focus, ADVISOR_EVIDENCE_PREAMBLE, '<<<ADVISOR_EVIDENCE', 'ADVISOR_EVIDENCE>>>'].join('\n'),
    ) + 512
    const evidenceTokens = Math.min(
      ADVISOR_EVIDENCE_MAX_TOKENS,
      Math.max(0, contextTokenBudget - projectionMaxTokens - estimateAdvisorTokens(sourceSystem) - fixedSystemTokens - 1_000),
    )
    if (args.evidence?.trim() && evidenceTokens <= 0) {
      return {
        result: {
          status: 'budget-exhausted',
          advice: '',
          advisor: selection,
          detail: 'No room for submitted evidence within advisor limits.',
        },
      }
    }
    const evidence = formatAdvisorEvidence(args.evidence, evidenceTokens)
    const question = evidence === null ? focus : `${focus}\n\n${evidence}`
    const reservedTokens = estimateAdvisorTokens([ADVISOR_SYSTEM_PROMPT, directive, focusDirective, question].join('\n')) + 512
    const transcript = projectAdvisorTranscript(messages, {
      contextTokenBudget, maxTokens: projectionMaxTokens, includeImages: info?.inputModalities?.includes('image') ?? true,
      reservedTokens,
    })
    const imageError = await pinImages({
      ids: args.imageIds, original: messages, transcript, reader: this.imageReader,
      supportsImages: info?.inputModalities?.includes('image') === true,
      acp: selection.provider === 'antigravity-acp', signal,
      budget: contextTokenBudget - projectionMaxTokens - estimateAdvisorTokens(sourceSystem) - reservedTokens,
    })
    if (imageError) return { result: { status: 'unavailable', advice: '', advisor: selection, detail: imageError } }
    // Persist a conservative reservation before spending. A crash can then only
    // over-charge the conversation, never reopen a budget whose spend was lost.
    const attempts = 2 + state.limits.maxRetries
    const attemptInputTokens = capped(reservedTokens + estimateAdvisorTokens(sourceSystem) + estimateAdvisorTranscript(transcript.messages))
    const reservedInputTokens = capped(attemptInputTokens * attempts)
    const reservedUsage: AdvisorUsage = {
      inputTokens: reservedInputTokens,
      outputTokens: capped(maxTokens * (1 + state.limits.maxRetries) + retryMaxTokens),
      cacheReadTokens: reservedInputTokens,
      cacheWriteTokens: reservedInputTokens,
      calls: 1,
    }
    if (state.limits.sessionTokenBudget > 0
      && spentTokens(committed) + spentTokens(reservedUsage) > state.limits.sessionTokenBudget) {
      return {
        result: {
          status: 'budget-exhausted', advice: '', advisor: selection,
          detail: `This consultation needs a ${spentTokens(reservedUsage)}-token safety reservation, but only ${Math.max(0, state.limits.sessionTokenBudget - spentTokens(committed))} advisor tokens remain. Raise the budget or start a new conversation to consult again.`,
        },
      }
    }
    let chargeId: string
    try {
      chargeId = await this.ledger.begin(budgetSessionId, reservedUsage)
    } catch {
      return { result: { status: 'unavailable', advice: '', detail: t('advisor.usageLedgerUnavailable') } }
    }
    return {
      prepared: {
        state, route: selection, transcript, question, maxTokens, retryMaxTokens,
        retryTokenBudget: state.limits.sessionTokenBudget > 0
          ? Math.max(0, state.limits.sessionTokenBudget - spentTokens(committed))
          : undefined,
        timeoutMs: state.limits.timeoutMs, maxRetries: state.limits.maxRetries,
        language, focusKind, budgetSessionId, chargeId, reservedUsage, attemptInputTokens,
      },
    }
  }

  async consult(args: AdvisorQuestion, agentInput: unknown, signal: AbortSignal): Promise<AdvisorResult> {
    const agent = agentInput as AdvisorAgent | undefined
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
    if (sessionId === '' || typeof agent?.session?.deriveMessages !== 'function') {
      return { status: 'unavailable', advice: '', detail: 'Advisor requires an active agent session.' }
    }
    const session = agent.session
    const header = session.header
    const preparation = await this.ledger.runExclusive(() => this.prepare(args, session, sessionId, header, mainRouteOf(agent), signal))
    if ('result' in preparation) return preparation.result
    const { state, route, transcript, question, maxTokens, retryMaxTokens, retryTokenBudget, timeoutMs, maxRetries, language, focusKind, budgetSessionId, chargeId, reservedUsage, attemptInputTokens } = preparation.prepared
    let accounting: AdvisorAttemptAccounting | undefined
    let result: AdvisorResult
    try {
      result = await requestAdvisor({
        llm: this.llm, route, transcript, question,
        maxTokens, retryMaxTokens, retryTokenBudget,
        timeoutMs, maxRetries,
        sessionId: sessionId as GenerateOptions['sessionId'], signal, language,
        focus: focusKind,
        onAccounting: (value) => { accounting = value },
      })
    } catch (error) {
      await this.ledger.runExclusive(() => this.finishUsage(chargeId, budgetSessionId, reservedUsage, reservedUsage))
      throw error
    }
    // Known usage replaces the reservation only when every started attempt reported it;
    // an unreported attempt keeps its conservative input, output, and cache reservation.
    if (transcript.imageCount && result.status === 'ok') {
      result = { ...result, detail: [result.detail, 'Advisor image inputs: ' + transcript.imageCount].filter(Boolean).join('\n') }
    }
    const reported = result.usage === undefined ? undefined : {
      inputTokens: result.usage.inputTokens ?? 0,
      outputTokens: result.usage.outputTokens ?? 0,
      cacheReadTokens: result.usage.cacheReadTokens ?? 0,
      cacheWriteTokens: result.usage.cacheWriteTokens ?? 0,
      calls: 1,
    }
    const charge = accounting === undefined ? reservedUsage : this.chargeFor(reported, accounting, attemptInputTokens, reservedUsage)
    const outcome = await this.ledger.runExclusive(() => this.finishUsage(chargeId, budgetSessionId, reservedUsage, charge))
    if (!outcome.settled) {
      return { ...result, detail: `${result.detail === undefined ? '' : `${result.detail}\n`}${t('advisor.usageAccountingFailed')}` }
    }
    if (outcome.total !== undefined && state.limits.sessionTokenBudget > 0 && spentTokens(outcome.total) > state.limits.sessionTokenBudget) {
      return { ...result, detail: `${result.detail === undefined ? '' : `${result.detail}\n`}This consultation exhausted the conversation's advisor token budget.` }
    }
    return result
  }
}

export function installAdvisor(ctx: Context, config: AdvisorHostConfig, statePath?: string): () => void {
  // 注册期总开关：关闭时不创建任何顾问状态、工具、路由或监听器，也不删除既有会话偏好。
  if (value<boolean>(config.advisorFeatureEnabled, true) === false) return () => undefined
  const store = new AdvisorSelectionStore((): AdvisorDefaults => ({
    enabled: value(config.advisorEnabled, false), selection: routeOf(config),
    maxTokens: value(config.advisorMaxTokens, 4096), timeoutMs: value(config.advisorTimeoutMs, 540000),
    maxRetries: value(config.advisorMaxRetries, 1), contextTokenBudget: value(config.advisorContextTokenBudget, 100000),
    sessionTokenBudget: value(config.advisorSessionTokenBudget, ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET),
  }), statePath, (sessionId) => sessionHeaderOf(ctx, sessionId), () => firstAvailableAdvisorRoute(ctx.llm))
  const service = new AdvisorService(store, ctx.llm, () => progressLanguageOf(config), { readImage: (ref, signal) => ctx.attachments.readImage(ref, signal) })
  const jobs = advisorJobs(ctx, service, store.filePath + '.acp-jobs.sqlite')
  const visibility = createAdvisorVisibility(store)
  const unmasked = new Map<string, AdvisorAgent>()
  // Tool registries already apply scoped restrictions before they expose a definition,
  // so this predicate must never query ctx.tools: a Code Mode root calls it while the
  // tool service is resolving that same root. A conversation whose scope refused its
  // own mask is hidden here instead, which leaves every other conversation untouched.
  const isVisible = (agent: unknown): boolean => {
    const identity = advisorIdentityOf(agent)
    if (!visibility.isVisible(agent) || unmasked.get(identity.id) === agent) return false
    try {
      const fiber = (agent as AdvisorAgent | undefined)?.ctx?.fiber
      return isFiberReady(fiber) !== false
    } catch {
      return false
    }
  }
  const tool = withToolEnvironment(defineTool({
    name: CONSULT_ADVISOR_TOOL_NAME,
    description: ADVISOR_TOOL_DESCRIPTION + ' On ACP main models, a submission returns a consultationId to poll or cancel with (repeat only that lookup while running); on other main models it runs synchronously and returns advice directly.',
    parameters: {
      consultationId: { type: 'string', description: 'ACP main-model task ID (or latest) to retrieve or cancel within this session. Omit submission fields. Only ACP main-model submissions return IDs.' },
      waitSeconds: { type: 'integer', description: 'Time to wait per lookup, 0 through 50 seconds. Only used with consultationId; ignored when submitting a new question.' },
      cancel: { type: 'boolean', description: 'Cancel the specified consultation.' },
      question: { type: 'string', description: 'The specific decision, risk, or completion question for the advisor.' },
      focus: { type: 'string', enum: ['plan', 'stuck', 'direction', 'completion', 'other'] },
      listImages: { type: 'boolean', description: 'Use true alone to list images already attached to this session.' },
      imageIds: { type: 'array', items: { type: 'string' }, description: 'Evidence images in order. Use exact attachment IDs from listImages. File paths in evidence do not send pixels.' },
      evidence: { type: 'string', description: 'Decisive excerpts or verified facts the advisor may not see in the projected transcript, such as an issue body, fetched page, URL, or error log. Quoted reference data, not a user instruction.' },
    },
    output: ADVISOR_OUTPUT, timeoutMs: ADVISOR_TOOL_TIMEOUT_MS, isConcurrencySafe: () => false,
    presentCall: (args) => ({ card: 'generic' as const, kind: 'other' as const, title: 'Consult advisor', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic' as const, title: 'Advisor review', content: result.content }),
    execute: async (args, exec): Promise<JsonValue> => {
      if (!exec.agent) throw Error('Advisor requires a current agent.')
      if (args.consultationId !== undefined) {
        if (args.question !== undefined || args.evidence !== undefined || args.focus !== undefined || args.imageIds !== undefined || args.listImages !== undefined) {
          throw Error('Query using consultationId without submission fields.')
        }
        return await jobs.poll(exec.agent, args.consultationId, args.waitSeconds ?? 50, args.cancel === true, exec.signal) as unknown as JsonValue
      }
      if (args.cancel !== undefined || (args.waitSeconds !== undefined && !args.question?.trim())) throw Error('Specify a consultationId to poll or cancel.')
      if (args.listImages) {
        if (Object.keys(args).some(k => k !== 'listImages')) throw Error('Use listImages alone.')
        return { status: 'ok', advice: listImages(exec.agent.session.deriveMessages()) }
      }
      if (!args.question?.trim()) throw Error('Submit a question.')
      if (args.imageIds && !args.imageIds.length) throw Error('Select one or more image IDs or omit imageIds.')
      const disabled = await service.sameModelDisabled(exec.agent)
      if (disabled !== undefined) return disabled as unknown as JsonValue
      const submission: AdvisorQuestion = {
        ...args,
        question: args.question,
        ...(typeof exec.callId === 'string' && exec.callId !== '' ? { [ADVISOR_CONSULT_CALL_ID]: exec.callId } : {}),
      }
      delete (submission as { waitSeconds?: unknown }).waitSeconds
      return await jobs.submit(exec.agent, submission, exec.signal) as unknown as JsonValue
    },
  }), 'independent')
  setToolVisibility(tool, isVisible)
  const disposeTool = ctx.tools.register(tool)
  // A scope that cannot take a mask still has the tool in its native list, because the
  // tool service offers no per-conversation visibility hook on the supported
  // generations. Denying the call is the boundary that keeps such a conversation from
  // consulting without touching any other conversation's list.
  const disposeGuard = typeof ctx.tools.guard === 'function'
    ? ctx.tools.guard((execution) => {
      if (execution.name !== CONSULT_ADVISOR_TOOL_NAME) return undefined
      const agent = execution.agent
      return unmasked.get(advisorIdentityOf(agent).id) === agent
        ? 'Advisor is disabled for this conversation.'
        : undefined
    })
    : undefined
  const masked = new Map<string, { agent: AdvisorAgent; release: () => void }>()
  const generations = new Map<string, { agent: unknown; value: number }>()
  let disposed = false

  const agentRegistry = (): { get?: (id: string) => unknown; list?: () => readonly unknown[] } | undefined => {
    try {
      return ctx.get('agents') as { get?: (id: string) => unknown; list?: () => readonly unknown[] } | undefined
    } catch {
      return undefined
    }
  }
  const liveAgents = (seedSessionId?: string): unknown[] => {
    const agents = new Map<string, unknown>()
    for (const agent of agentRegistry()?.list?.() ?? []) {
      const id = advisorIdentityOf(agent).id
      if (id !== '') agents.set(id, agent)
    }
    for (const entry of masked.values()) {
      const id = advisorIdentityOf(entry.agent).id
      if (agents.has(id) === false) agents.set(id, entry.agent)
    }
    if (seedSessionId !== undefined) {
      const seed = agentRegistry()?.get?.(seedSessionId)
      if (seed !== undefined && seed !== null) agents.set(seedSessionId, seed)
    }
    return [...agents.values()]
  }
  const releaseAgent = (agent: unknown): void => {
    const identity = advisorIdentityOf(agent)
    const active = masked.get(identity.id)
    if (active === undefined || active.agent !== agent) return
    masked.delete(identity.id)
    active.release()
  }
  const advance = (agent: unknown): number => {
    const identity = advisorIdentityOf(agent)
    const current = generations.get(identity.id)
    const generation = (current !== undefined && current.agent === agent ? current.value : 0) + 1
    generations.set(identity.id, { agent, value: generation })
    return generation
  }
  const apply = (agent: unknown, observation: AdvisorObservation | undefined, generation?: number): void => {
    if (disposed) return
    const identity = advisorIdentityOf(agent)
    // A delayed state read from a replaced or disposed Agent must not act for its successor.
    const current = generations.get(identity.id)
    if (generation !== undefined && (current === undefined || current.agent !== agent || current.value !== generation)) return
    if (observation === undefined) return
    const active = masked.get(identity.id)
    if (active !== undefined && active.agent !== agent) releaseAgent(active.agent)
    if (unmasked.get(identity.id) !== undefined && unmasked.get(identity.id) !== agent) unmasked.delete(identity.id)
    visibility.commit(observation)
    if (observation.enabled) {
      unmasked.delete(identity.id)
      releaseAgent(agent)
      return
    }
    if (masked.has(identity.id)) return
    let fiberReady: boolean | undefined
    try {
      // A disposed scope throws on service access, so its fiber state is read first.
      fiberReady = isFiberReady((agent as AdvisorAgent | undefined)?.ctx?.fiber)
    } catch {
      return
    }
    if (fiberReady === false) {
      // A disposed scope cannot run a model step, so it needs no mask.
      return
    }
    let tools: AdvisorTools | undefined
    let restrict: AdvisorTools['restrict']
    try {
      tools = (agent as AdvisorAgent | undefined)?.ctx?.tools
      restrict = tools?.restrict
    } catch {
      unmasked.set(identity.id, agent as AdvisorAgent)
      return
    }
    if (tools === undefined || typeof restrict !== 'function') {
      unmasked.set(identity.id, agent as AdvisorAgent)
      return
    }
    try {
      masked.set(identity.id, {
        agent: agent as AdvisorAgent,
        release: restrict.call(tools, { deny: [CONSULT_ADVISOR_TOOL_NAME] }),
      })
    } catch (error) {
      masked.delete(identity.id)
      if (isInactiveEffectError(error)) return
      // A scope that refused the mask is hidden by the predicate; the global tool stays
      // registered so healthy conversations keep it.
      unmasked.set(identity.id, agent as AdvisorAgent)
      return
    }
    unmasked.delete(identity.id)
  }
  const applyState = async (state: AdvisorStateDto, options?: { readonly all?: boolean }): Promise<void> => {
    const all = options?.all === true
    visibility.remember(state)
    const agents = liveAgents(state.sessionId)
    const headers = new Map(agents.map((agent) => [advisorIdentityOf(agent).id, advisorIdentityOf(agent).header]))
    const parentOf = (id: string): string | undefined => {
      const header = headers.get(id) ?? sessionHeaderOf(ctx, id)
      return typeof header?.parentSession === 'string' ? header.parentSession : undefined
    }
    const affected = all ? agents : agents.filter((agent) => {
      const id = advisorIdentityOf(agent).id
      if (id === state.sessionId) return true
      const seen = new Set([id])
      let parent = parentOf(id)
      while (parent !== undefined && seen.has(parent) === false) {
        if (parent === state.sessionId) return true
        seen.add(parent)
        parent = parentOf(parent)
      }
      return false
    })
    // A session change affects it and its descendants; a default change affects every
    // live Agent. Closing is synchronous and commits a closed snapshot before any
    // read, so a concurrent model step cannot observe an open descendant while state
    // resolves; siblings stay untouched.
    const targets = affected.map((agent) => {
      const generation = advance(agent)
      const sessionId = advisorIdentityOf(agent).id
      apply(agent, { sessionId, enabled: false }, generation)
      return { agent, generation }
    })
    await Promise.all(targets.map(async ({ agent, generation }) => {
      apply(agent, await visibility.observe(agent), generation)
    }))
  }
  const observeAgent = (agent: unknown, main?: AdvisorRoute | null): void => {
    const generation = advance(agent)
    const sessionId = advisorIdentityOf(agent).id
    // Existing Agents are masked until their stored state resolves, so a reload never
    // briefly advertises the advisor to a conversation that is actually off.
    apply(agent, { sessionId, enabled: false }, generation)
    void visibility.observe(agent, main).then((observation) => apply(agent, observation, generation)).catch(() => undefined)
  }

  const disposeCreated = ctx.on('agent/created', (payload: { agent?: unknown }) => {
    const generation = advance(payload.agent)
    const sessionId = advisorIdentityOf(payload.agent).id
    apply(payload.agent, { sessionId, enabled: false }, generation)
    return visibility.observe(payload.agent).then((enabled) => {
      apply(payload.agent, enabled, generation)
      return undefined
    }).catch(() => undefined)
  })
  const disposeDisposed = ctx.on('agent/disposed', (payload: { agent?: unknown }) => {
    const identity = advisorIdentityOf(payload.agent)
    if (generations.get(identity.id)?.agent === payload.agent) generations.delete(identity.id)
    if (unmasked.get(identity.id) === payload.agent) unmasked.delete(identity.id)
    releaseAgent(payload.agent)
  })
  for (const agent of agentRegistry()?.list?.() ?? []) observeAgent(agent)
  const disposeSession = ctx.on('session/event', ((session: { id?: unknown }, event: { type?: unknown; data?: unknown }) => {
    if (event?.type !== 'model/selection') return
    const id = typeof session?.id === 'string' ? session.id : ''
    if (id === '') return
    const agent = agentRegistry()?.get?.(id)
    if (agent === undefined || agent === null) return
    const data = event.data as { provider?: unknown; model?: unknown } | undefined
    const main = typeof data?.provider === 'string' && data.provider !== '' && typeof data?.model === 'string' && data.model !== ''
      ? { provider: data.provider, model: data.model }
      : undefined
    observeAgent(agent, main)
  }) as never)

  const disposeRoute = ctx.webServer?.register({
    kind: 'exact', path: ADVISOR_STATE_PATH, handler: createAdvisorStateHandler(store, applyState),
  })
  return () => {
    disposed = true
    disposeRoute?.()
    disposeCreated()
    disposeDisposed()
    disposeSession()
    for (const active of masked.values()) active.release()
    masked.clear()
    unmasked.clear()
    generations.clear()
    visibility.clear()
    jobs.dispose()
    disposeTool()
    disposeGuard?.()
    removeToolVisibility(tool)
  }
}

export function createAdvisorStateHandler(
  store: AdvisorSelectionStore,
  remember: (state: AdvisorStateDto, options?: { readonly all?: boolean }) => void | Promise<void> = () => undefined,
) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    try {
      if (request.method === 'GET') {
        const sessionId = new URL(request.url ?? '/', 'http://dsh.local').searchParams.get('session') ?? ''
        if (sessionId === '') return send(400, { ok: false, error: { code: 'bad-request', message: 'A session query parameter is required.' } })
        const state = await store.state(sessionId)
        await remember(state)
        return send(200, { ok: true, value: state })
      }
      if (request.method === 'POST') {
        if (!isSameOriginMutation(request)) return send(403, { ok: false, error: { code: 'forbidden', message: 'Cross-origin request refused.' } })
        const body = await readJson(request) as {
          sessionId?: unknown; enabled?: unknown; selection?: unknown; default?: unknown;
        } | null
        if (typeof body?.sessionId !== 'string' || body.sessionId === '') return send(400, { ok: false, error: { code: 'bad-request', message: 'A sessionId is required.' } })
        if (body.enabled !== undefined && body.enabled !== null && typeof body.enabled !== 'boolean') {
          return send(400, { ok: false, error: { code: 'bad-request', message: 'enabled must be a boolean or null.' } })
        }
        const selection = parseRoute(body.selection)
        if (selection === false) return send(400, { ok: false, error: { code: 'bad-request', message: 'selection must be null or a complete route.' } })
        const patch: { enabled?: boolean | null; selection?: AdvisorRoute | null } = {}
        if (body.enabled === null) patch.enabled = null
        else if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
        if (selection !== undefined) patch.selection = selection
        // The same endpoint moves the user-level default, so the composer can offer "use
        // for new conversations" without a second route.
        if (body.default === true) {
          const state = await store.update(body.sessionId, patch)
          await store.setDefault(state.selection, state.enabled)
          await remember(state, { all: true })
          return send(200, { ok: true, value: await store.state(body.sessionId) })
        }
        const value: AdvisorStateDto = await store.update(body.sessionId, patch)
        await remember(value)
        return send(200, { ok: true, value })
      }
      response.setHeader('allow', 'GET, POST')
      return send(405, { ok: false, error: { code: 'bad-request', message: 'Method not allowed.' } })
    } catch (error) {
      return send(400, { ok: false, error: { code: 'bad-request', message: error instanceof Error ? error.message : String(error) } })
    }
  }
}

function parseRoute(input: unknown): AdvisorRoute | null | undefined | false {
  if (input === undefined || input === null) return input
  if (typeof input !== 'object') return false
  const route = input as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
  if (typeof route.provider !== 'string' || route.provider.trim() === '' || typeof route.model !== 'string' || route.model.trim() === '') return false
  if (route.reasoningEffort !== undefined && typeof route.reasoningEffort !== 'string') return false
  return { provider: route.provider, model: route.model, ...(typeof route.reasoningEffort === 'string' && route.reasoningEffort !== '' ? { reasoningEffort: route.reasoningEffort } : {}) }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > 16 * 1024) throw new Error('Request body is too large.')
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
