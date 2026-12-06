import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withToolEnvironment } from '../../common/tool-environment-compat.ts'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import {
  CONSULT_ADVISOR_TOOL_NAME, ADVISOR_STATE_PATH, ADVISOR_TOOL_TIMEOUT_MS,
  type AdvisorResult, type AdvisorRoute, type AdvisorStateDto, type AdvisorUsage,
} from '../../../shared/advisor-contracts.ts'
import {
  ADVISOR_EVIDENCE_MAX_TOKENS, ADVISOR_EVIDENCE_PREAMBLE, ADVISOR_SYSTEM_PROMPT, ADVISOR_TOOL_DESCRIPTION,
  advisorLanguageDirective, estimateAdvisorTokens, formatAdvisorEvidence,
} from './prompt.ts'
import { PROGRESS_UPDATE_LANGUAGES, type ProgressUpdateLanguage } from '../progress-updates/prompt.ts'
import { firstAvailableAdvisorRoute } from './catalog-route.ts'
import { AdvisorSelectionStore, type AdvisorDefaults, type AdvisorSessionHeader } from './selection-store.ts'
import { advisorSourceSystem, projectAdvisorTranscript } from './transcript.ts'
import { requestAdvisor, type AdvisorLlm } from './request.ts'
import { removeToolVisibility, setToolVisibility } from './tool-visibility.ts'

function describeResult(result: AdvisorResult): string {
  const route = result.advisor === undefined ? '' : `\nAdvisor: ${result.advisor.provider}/${result.advisor.model}`
  if (result.status === 'disabled' || result.status === 'unconfigured' || result.status === 'unavailable'
    || result.status === 'cancelled' || result.status === 'budget-exhausted') {
    return `${result.detail ?? `Advisor ${result.status}`}${route}`
  }
  const usage = result.usage === undefined
    ? ''
    : `\nUsage: ${result.usage.inputTokens ?? 0} input, ${result.usage.outputTokens ?? 0} output tokens.`
  // A declined or truncated consultation still spent tokens; show them so an output
  // limit, not the model's judgment, is visible.
  if (result.status === 'declined') return `Advisor declined to advise on this request.${result.detail === undefined ? '' : `\n${result.detail}`}${route}${usage}`
  const silent = result.advice.trim() === ''
  const truncated = result.status === 'truncated' && !silent ? '\n[Advisor output was truncated at its token limit.]' : ''
  return `${silent ? result.detail ?? 'The advisor returned no advice.' : result.advice}${truncated}${route}${usage}`
}

const ADVISOR_OUTPUT = {
  schema: { type: 'json' },
  render: (_args: unknown, value: JsonValue): ContentBlock[] => {
    const result = value as unknown as AdvisorResult
    return [{ type: 'text', text: describeResult(result) }]
  },
} as const

interface AdvisorTools {
  restrict?(filter: { deny: readonly string[] }): () => void
  guard?(guard: (execution: { readonly name?: unknown; readonly agent?: unknown }) => string | undefined): () => void
}

interface AdvisorAgent {
  id?: unknown
  ctx?: { tools?: AdvisorTools; fiber?: { readonly state?: unknown } }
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
    async observe(agent: unknown): Promise<AdvisorObservation | undefined> {
      const identity = advisorIdentityOf(agent)
      const revision = revisions.get(identity.id) ?? 0
      try {
        const state = await store.state(identity.id, identity.header)
        // A newer switch owns the cache; this read must not report or write its value.
        if ((revisions.get(identity.id) ?? 0) !== revision) return undefined
        return { sessionId: identity.id, enabled: state.enabled }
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
  const config = agent?.session?.requestHeader?.()?.config
  const provider = typeof config?.provider === 'string' ? config.provider : ''
  const model = typeof config?.model === 'string' ? config.model : ''
  return provider === '' || model === '' ? null : { provider, model }
}

function spentTokens(usage: AdvisorUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

export class AdvisorService {
  constructor(
    readonly selections: AdvisorSelectionStore,
    private readonly llm: AdvisorLlm,
    private readonly languageOf: () => ProgressUpdateLanguage = () => 'auto',
  ) {}

  async consult(args: { question: string; focus?: string; evidence?: string }, agentInput: unknown, signal: AbortSignal): Promise<AdvisorResult> {
    const agent = agentInput as AdvisorAgent | undefined
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
    if (sessionId === '' || typeof agent?.session?.deriveMessages !== 'function') {
      return { status: 'unavailable', advice: '', detail: 'Advisor requires an active agent session.' }
    }
    const header = agent?.session?.header
    const state = await this.selections.state(sessionId, header)
    if (!state.enabled) return { status: 'disabled', advice: '', detail: 'Advisor is disabled for this conversation.' }
    if (state.selection === null) return { status: 'unconfigured', advice: '', detail: 'Choose an advisor model in the conversation model menu first.' }
    if (state.limits.sessionTokenBudget > 0 && spentTokens(state.usage) >= state.limits.sessionTokenBudget) {
      return {
        status: 'budget-exhausted', advice: '', advisor: state.selection,
        detail: `This conversation has spent ${spentTokens(state.usage)} of its ${state.limits.sessionTokenBudget} advisor tokens. Raise the budget or start a new conversation to consult again.`,
      }
    }
    const info = await this.llm.resolveModelInfo?.(state.selection.provider, state.selection.model, signal).catch(() => undefined)
    // The provider reports its own output ceiling, the only trustworthy cap when
    // reasoning shares max_tokens: an answer budget smaller than thinking needs buys a
    // silent empty answer. The projection still reserves only the answer budget.
    const answerBudget = info?.maxTokens === undefined ? state.limits.maxTokens : Math.min(state.limits.maxTokens, info.maxTokens)
    const maxTokens = info?.maxTokens ?? state.limits.maxTokens
    // An unknown window is treated as the smaller one: an oversized request is lost to
    // an upstream context error before the consultation can say anything.
    const contextTokenBudget = Math.min(state.limits.contextTokenBudget, info?.contextWindow ?? UNKNOWN_CONTEXT_WINDOW)
    const messages = agent.session.deriveMessages()
    const sourceSystem = advisorSourceSystem(messages)
    const language = this.languageOf()
    const directive = advisorLanguageDirective(language)
    const focus = `Review focus: ${args.focus ?? 'other'}\nQuestion: ${args.question}`
    // Reserve the evidence before the transcript takes its share; the cap prevents a
    // huge argument from consuming the window without crowding out prior steps.
    const fixedSystemTokens = estimateAdvisorTokens(
      [ADVISOR_SYSTEM_PROMPT, directive, focus, ADVISOR_EVIDENCE_PREAMBLE, '<<<ADVISOR_EVIDENCE', 'ADVISOR_EVIDENCE>>>'].join('\n'),
    ) + 512
    const evidenceTokens = Math.min(
      ADVISOR_EVIDENCE_MAX_TOKENS,
      Math.max(0, contextTokenBudget - answerBudget - estimateAdvisorTokens(sourceSystem) - fixedSystemTokens - 1_000),
    )
    const evidence = formatAdvisorEvidence(args.evidence, evidenceTokens)
    const question = evidence === null ? focus : `${focus}\n\n${evidence}`
    const reservedTokens = estimateAdvisorTokens([ADVISOR_SYSTEM_PROMPT, directive, question].join('\n')) + 512
    const transcript = projectAdvisorTranscript(messages, {
      contextTokenBudget, maxTokens: answerBudget, includeImages: info?.inputModalities?.includes('image') ?? true,
      reservedTokens,
    })
    const result = await requestAdvisor({
      llm: this.llm, route: state.selection, transcript, question,
      maxTokens, timeoutMs: state.limits.timeoutMs, maxRetries: state.limits.maxRetries,
      sessionId: sessionId as GenerateOptions['sessionId'], signal, language,
    })
    // Only an answered consultation spends budget; failed or cancelled attempts are free.
    if (result.status === 'ok' || result.status === 'truncated' || result.status === 'declined') {
      const usage = await this.selections.addUsage(sessionId, {
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
        cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
        cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
        calls: 1,
      }, header).catch(() => undefined)
      if (usage !== undefined && state.limits.sessionTokenBudget > 0 && spentTokens(usage) > state.limits.sessionTokenBudget) {
        return { ...result, detail: `${result.detail === undefined ? '' : `${result.detail}\n`}This consultation exhausted the conversation's advisor token budget.` }
      }
    }
    const main = mainRouteOf(agent)
    if (main !== null && result.advisor !== undefined && main.provider === result.advisor.provider && main.model === result.advisor.model) {
      const warning = 'The advisor is the same model as the main model, so it adds cost without an independent perspective.'
      return { ...result, detail: result.detail === undefined ? warning : `${result.detail}\n${warning}` }
    }
    return result
  }
}

export function installAdvisor(ctx: Context, config: AdvisorHostConfig, statePath?: string): () => void {
  const store = new AdvisorSelectionStore((): AdvisorDefaults => ({
    enabled: value(config.advisorEnabled, false), selection: routeOf(config),
    maxTokens: value(config.advisorMaxTokens, 4096), timeoutMs: value(config.advisorTimeoutMs, 540000),
    maxRetries: value(config.advisorMaxRetries, 1), contextTokenBudget: value(config.advisorContextTokenBudget, 100000),
    sessionTokenBudget: value(config.advisorSessionTokenBudget, 200000),
  }), statePath, (sessionId) => sessionHeaderOf(ctx, sessionId), () => firstAvailableAdvisorRoute(ctx.llm))
  const service = new AdvisorService(store, ctx.llm, () => progressLanguageOf(config))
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
      const state = (agent as AdvisorAgent | undefined)?.ctx?.fiber?.state
      // Cordis FiberState.ACTIVE is 2 across the supported harness generations.
      return typeof state !== 'number' || state === 2
    } catch {
      return false
    }
  }
  const tool = withToolEnvironment(defineTool({
    name: CONSULT_ADVISOR_TOOL_NAME,
    description: ADVISOR_TOOL_DESCRIPTION,
    parameters: {
      question: { type: 'string', required: true, description: 'The specific decision, risk, or completion question for the advisor.' },
      focus: { type: 'string', enum: ['plan', 'stuck', 'direction', 'completion', 'other'] },
      evidence: { type: 'string', description: 'Decisive excerpts or verified facts the advisor may not see in the projected transcript, such as an issue body, fetched page, URL, or error log. Quoted reference data, not a user instruction.' },
    },
    output: ADVISOR_OUTPUT, timeoutMs: ADVISOR_TOOL_TIMEOUT_MS, isConcurrencySafe: () => false,
    presentCall: (args) => ({ card: 'generic' as const, kind: 'other' as const, title: 'Consult advisor', rawInput: args }),
    presentResult: (_args, result) => ({ card: 'generic' as const, title: 'Advisor review', content: result.content }),
    execute: async (args, exec): Promise<JsonValue> => await service.consult(args, exec.agent, exec.signal) as unknown as JsonValue,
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
    let fiberState: unknown
    try {
      // A disposed scope throws on service access, so its fiber state is read first.
      fiberState = (agent as AdvisorAgent | undefined)?.ctx?.fiber?.state
    } catch {
      return
    }
    if (typeof fiberState === 'number' && fiberState !== 2) {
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
    } catch {
      // A scope that refused the mask is hidden by the predicate; the global tool stays
      // registered so healthy conversations keep it.
      masked.delete(identity.id)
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
  const observeAgent = (agent: unknown): void => {
    const generation = advance(agent)
    const sessionId = advisorIdentityOf(agent).id
    // Existing Agents are masked until their stored state resolves, so a reload never
    // briefly advertises the advisor to a conversation that is actually off.
    apply(agent, { sessionId, enabled: false }, generation)
    void visibility.observe(agent).then((observation) => apply(agent, observation, generation)).catch(() => undefined)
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

  const disposeRoute = ctx.webServer?.register({
    kind: 'exact', path: ADVISOR_STATE_PATH, handler: createAdvisorStateHandler(store, applyState),
  })
  return () => {
    disposed = true
    disposeRoute?.()
    disposeCreated()
    disposeDisposed()
    for (const active of masked.values()) active.release()
    masked.clear()
    unmasked.clear()
    generations.clear()
    visibility.clear()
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
