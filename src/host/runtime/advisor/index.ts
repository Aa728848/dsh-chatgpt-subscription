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

/** Human-facing one-liner for one result, shared by the tool renderer and the log. */
function describeResult(result: AdvisorResult): string {
  const route = result.advisor === undefined ? '' : `\nAdvisor: ${result.advisor.provider}/${result.advisor.model}`
  if (result.status === 'disabled' || result.status === 'unconfigured' || result.status === 'unavailable'
    || result.status === 'cancelled' || result.status === 'budget-exhausted') {
    return `${result.detail ?? `Advisor ${result.status}`}${route}`
  }
  const usage = result.usage === undefined
    ? ''
    : `\nUsage: ${result.usage.inputTokens ?? 0} input, ${result.usage.outputTokens ?? 0} output tokens.`
  // A declined or truncated consultation spent tokens too: showing them is the only way to
  // see that the output limit, and not the model's judgment, ended the answer.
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

interface AdvisorAgent {
  id?: unknown
  session?: {
    id?: unknown
    header?: AdvisorSessionHeader
    deriveMessages?: () => Parameters<typeof projectAdvisorTranscript>[0]
    requestHeader?: () => { config?: { provider?: unknown; model?: unknown } } | undefined
  }
}

/** The assembly fields that can identify the session receiving one tool list. */
interface AdvisorAssemblyContext {
  scope?: unknown
  session?: unknown
}

/** One session identity plus the header needed for its delegation lineage. */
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
 * Cache the effective switch per session for synchronous catalog lookups.
 * Assembly refreshes it before a model step; the state route refreshes it as
 * soon as the user changes the switch.
 */
export function createAdvisorVisibility(store: AdvisorSelectionStore) {
  const enabled = new Map<string, boolean>()
  const remember = (state: Pick<AdvisorStateDto, 'sessionId' | 'enabled'>): void => {
    enabled.set(state.sessionId, state.enabled)
  }
  return {
    remember,
    isVisible: (agent: unknown): boolean => enabled.get(advisorIdentityOf(agent).id) ?? false,
    async observe(context: AdvisorAssemblyContext): Promise<boolean> {
      const identity = advisorIdentityOf(context.scope ?? context.session ?? context)
      let visible = false
      try {
        const state = await store.state(identity.id, identity.header)
        visible = state.enabled
        remember(state)
      } catch {
        // A broken preference read must not advertise a tool that may be disabled.
        enabled.set(identity.id, false)
      }
      return visible
    },
  }
}

/** Context assumed for an advisor model whose real window could not be resolved. */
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

/** The one method of the Host Session registry this module reads. */
interface AdvisorSessionRegistry {
  get?(id: string): { readonly header?: AdvisorSessionHeader } | undefined
}

/**
 * The Session registry answers one hop of the delegation lineage. A registry
 * that is absent or refuses the id is a missing ancestor, never a failed consult.
 * @param ctx - host context the Advisor was installed on.
 * @param sessionId - session whose parent link is wanted.
 * @returns that session's header, when the registry knows it.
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

/** 顾问回复跟随进展更新的语言档位；配置写错时按 auto 处理。 */
function progressLanguageOf(config: AdvisorHostConfig): ProgressUpdateLanguage {
  const language = value(config.progressUpdatesLanguage, 'auto')
  return typeof language === 'string' && (PROGRESS_UPDATE_LANGUAGES as readonly string[]).includes(language)
    ? language as ProgressUpdateLanguage
    : 'auto'
}

/** Which model the conversation itself runs on, used only for the weaker-advisor warning. */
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
    // The provider reports its own output cap, and that is the only ceiling a model whose
    // reasoning shares max_tokens can be trusted with: a configured answer budget smaller than
    // the room its thinking needs buys a silent empty answer (the claude-api case: 4096 token
    // ceiling, all of it spent reasoning). The projection below still reserves only the answer
    // budget, so a wide ceiling never squeezes the transcript out of the window.
    const answerBudget = info?.maxTokens === undefined ? state.limits.maxTokens : Math.min(state.limits.maxTokens, info.maxTokens)
    const maxTokens = info?.maxTokens ?? state.limits.maxTokens
    // An unknown window is treated as the smaller one: a request sized for the configured
    // budget reaches an advisor model whose real window is narrower than that, and the
    // consultation is lost to an upstream context error before it says anything.
    const contextTokenBudget = Math.min(state.limits.contextTokenBudget, info?.contextWindow ?? UNKNOWN_CONTEXT_WINDOW)
    const messages = agent.session.deriveMessages()
    const sourceSystem = advisorSourceSystem(messages)
    const language = this.languageOf()
    const directive = advisorLanguageDirective(language)
    const focus = `Review focus: ${args.focus ?? 'other'}\nQuestion: ${args.question}`
    // Reserve the evidence before the transcript takes its share of the window.
    // The envelope and a minimal transcript keep a large issue from crowding out
    // every prior step, while the cap still prevents a huge argument from
    // consuming the whole context. `answerBudget` is the same output reserve used
    // by the projection; the provider's wider ceiling is not an allocation.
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
    // Only an answered consultation spends budget; a failed or cancelled attempt is free.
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
  setToolVisibility(tool, visibility.isVisible)
  const disposeTool = ctx.tools.register(tool)
  const disposeAssembly = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const assembled = await next()
    if (await visibility.observe(context)) return assembled
    // Some assemblies legitimately carry no tool list (compaction, titles, and
    // child turns that never consult an advisor). Stripping from an absent list
    // used to throw and fail the whole turn, and it only ran while the advisor
    // was OFF, because the visibility branch above returns early when it is on.
    const tools = (assembled as unknown as { readonly tools?: readonly { readonly name: string }[] }).tools
    if (!Array.isArray(tools)) return assembled
    return { ...assembled, tools: tools.filter((entry) => entry.name !== CONSULT_ADVISOR_TOOL_NAME) }
  })
  const disposeRoute = ctx.webServer?.register({
    kind: 'exact', path: ADVISOR_STATE_PATH, handler: createAdvisorStateHandler(store, visibility.remember),
  })
  return () => {
    disposeRoute?.()
    disposeAssembly()
    removeToolVisibility(tool)
    disposeTool()
  }
}

export function createAdvisorStateHandler(
  store: AdvisorSelectionStore,
  remember: (state: AdvisorStateDto) => void = () => undefined,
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
        remember(state)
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
        // The same endpoint also moves the user-level default, so the composer pane
        // can offer "use for new conversations" without a second route.
        if (body.default === true) {
          const state = await store.update(body.sessionId, patch)
          await store.setDefault(state.selection, state.enabled)
          remember(state)
          return send(200, { ok: true, value: await store.state(body.sessionId) })
        }
        const value: AdvisorStateDto = await store.update(body.sessionId, patch)
        remember(value)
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
