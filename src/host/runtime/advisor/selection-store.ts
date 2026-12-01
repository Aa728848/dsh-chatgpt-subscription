import path from 'node:path'
import type z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { FilePreferencesStore } from '../../common/file-preferences.ts'
import { dshHomeDir } from '../../common/home.ts'
import type { AdvisorLimits, AdvisorRoute, AdvisorStateDto, AdvisorUsage } from '../../../shared/advisor-contracts.ts'

const ROUTE_SCHEMA = zod.object({
  provider: zod.string(),
  model: zod.string(),
  reasoningEffort: zod.string().optional(),
})
const USAGE_SCHEMA = zod.object({
  inputTokens: zod.number().default(0),
  outputTokens: zod.number().default(0),
  cacheReadTokens: zod.number().default(0),
  cacheWriteTokens: zod.number().default(0),
  calls: zod.number().default(0),
})
const SESSION_SCHEMA = zod.object({
  // Absent means "inherit the user-level default"; present (including false) is an explicit choice.
  enabled: zod.boolean().optional(),
  route: ROUTE_SCHEMA.optional(),
  usage: USAGE_SCHEMA.default({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }),
  updatedAt: zod.number().default(0),
})
const DOCUMENT_SCHEMA = zod.object({
  defaults: zod.object({
    enabled: zod.boolean().optional(),
    route: ROUTE_SCHEMA.optional(),
    // The model the user picked most recently, shared by every conversation
    // that has not made a selection of its own.
    recentRoute: ROUTE_SCHEMA.optional(),
  }).default({}),
  sessions: zod.record(zod.string(), SESSION_SCHEMA).default({}),
})
const validateDocument = ((input: unknown) => DOCUMENT_SCHEMA.parse(input) as AdvisorDocument) as z<AdvisorDocument>

interface SessionDocument {
  enabled?: boolean
  route?: AdvisorRoute
  usage: AdvisorUsage
  updatedAt: number
}
interface AdvisorDocument {
  defaults: { enabled?: boolean; route?: AdvisorRoute; recentRoute?: AdvisorRoute }
  sessions: Record<string, SessionDocument>
}

export interface AdvisorDefaults extends AdvisorLimits {
  enabled: boolean
  selection: AdvisorRoute | null
}

const ZERO_USAGE: AdvisorUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }

/** The one part of a Session header the lineage walk reads. */
export interface AdvisorSessionHeader {
  readonly parentSession?: unknown
}

/**
 * Resolve one session's header by id. The host passes the Session registry;
 * without it (tests, a rosterless deployment) every session stands alone.
 */
export type AdvisorLineage = (sessionId: string) => AdvisorSessionHeader | undefined

/** Bound on the ancestor walk: lineage is finite, this only stops a corrupt log. */
const LINEAGE_DEPTH_LIMIT = 16

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function spentTokens(usage: AdvisorUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

/**
 * Per-session Advisor choices plus the user-level default and the cumulative
 * advisor spend. A session with no choice of its own follows its nearest
 * ancestor, so enabling the advisor in a conversation also enables it for the
 * subagents that conversation delegates to. The JSON document contains routes,
 * booleans and token counts only: never credentials and never transcript content.
 */
export class AdvisorSelectionStore {
  private readonly store: FilePreferencesStore<AdvisorDocument>
  /** Usage writes queue here: they share one conversation total. */
  private pendingUsage: Promise<unknown> = Promise.resolve()
  /** A catalog fallback is a seed, not a user choice: resolve it once per process. */
  private catalogRoute: AdvisorRoute | null | undefined
  constructor(
    private readonly defaults: () => AdvisorDefaults,
    filePath?: string,
    private readonly lineage?: AdvisorLineage,
    /** The first model the live LLM registry can serve, used only when no route was ever chosen. */
    private readonly firstRoute?: () => Promise<AdvisorRoute | null>,
  ) {
    this.store = new FilePreferencesStore(validateDocument, filePath ?? path.join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-advisor.json'))
  }

  /** The user-level default: an explicit saved choice, else the configured seed. */
  private base(fallback: AdvisorDefaults): { enabled: boolean; route: AdvisorRoute | null; recentRoute: AdvisorRoute | null } {
    const saved = this.store.get().defaults
    return {
      // The project-wide switch is authoritative for new conversations. A
      // stale "off" saved by an older default must not outlive it.
      enabled: fallback.enabled || (saved.enabled ?? false),
      route: saved.route ?? fallback.selection,
      recentRoute: saved.recentRoute ?? null,
    }
  }

  /** Resolve the first routable model only when an enabled session has no selection. */
  private async firstAvailableRoute(): Promise<AdvisorRoute | null> {
    if (this.catalogRoute !== undefined) return this.catalogRoute
    const route = await this.firstRoute?.().catch(() => null) ?? null
    // A successful answer is stable enough for this process. An empty catalog
    // is not cached: providers may still be registering when the first read lands.
    if (route !== null) this.catalogRoute = route
    return route
  }

  /**
   * The effective state for one session: its own choice first, then each
   * ancestor's, field by field, and finally the user-level default.
   * @param sessionId - the session whose seats are being read.
   * @param header - that session's own header when the caller already holds it.
   */
  async state(sessionId: string, header?: AdvisorSessionHeader): Promise<AdvisorStateDto> {
    await this.store.hydrate()
    const fallback = this.defaults()
    const userDefault = this.base(fallback)
    const saved = this.store.get().sessions
    const chain = this.chain(sessionId, header)
    // Nearest explicit choice wins, one field at a time: a session that turned
    // only the switch on still takes its advisor model from its parent.
    let enabled: boolean | undefined
    let route: AdvisorRoute | undefined
    for (const id of chain) {
      const entry = saved[id]
      if (entry === undefined) continue
      if (enabled === undefined) enabled = entry.enabled
      if (route === undefined) route = entry.route
      if (enabled !== undefined && route !== undefined) break
    }
    const effectiveEnabled = enabled ?? userDefault.enabled
    // An explicit session/ancestor route always wins. Only a session that has
    // never selected a model follows the most recent user choice, then the
    // configured default, and finally the first model the registry can serve.
    const userRoute = userDefault.recentRoute ?? userDefault.route
    const catalogRoute = effectiveEnabled && userRoute === null ? await this.firstAvailableRoute() : null
    const selection = route ?? (effectiveEnabled ? userRoute ?? catalogRoute : userDefault.route)
    return {
      sessionId,
      enabled: effectiveEnabled,
      selection,
      defaultEnabled: userDefault.enabled,
      defaultSelection: userRoute ?? catalogRoute,
      inherited: enabled === undefined && route === undefined,
      limits: {
        maxTokens: fallback.maxTokens, timeoutMs: fallback.timeoutMs,
        maxRetries: fallback.maxRetries, contextTokenBudget: fallback.contextTokenBudget,
        sessionTokenBudget: fallback.sessionTokenBudget,
      },
      // One budget per conversation: a delegated session reports the spend of the
      // conversation it belongs to, so a fan-out cannot multiply the allowance.
      usage: saved[chain[chain.length - 1]!]?.usage ?? { ...ZERO_USAGE },
    }
  }

  /** Write one session's override. `null` reverts that field to the user-level default. */
  async update(sessionId: string, patch: { enabled?: boolean | null; selection?: AdvisorRoute | null }): Promise<AdvisorStateDto> {
    await this.store.hydrate()
    const sessions = { ...this.store.get().sessions }
    const previous: SessionDocument = sessions[sessionId] ?? {
      usage: { ...ZERO_USAGE }, updatedAt: 0,
    }
    const next: SessionDocument = {
      ...previous,
      usage: previous.usage,
      updatedAt: Date.now(),
    }
    if (patch.enabled !== undefined) {
      if (patch.enabled === null) delete next.enabled
      else next.enabled = patch.enabled
    }
    if (patch.selection !== undefined) {
      if (patch.selection === null) delete next.route
      else next.route = patch.selection
    }
    sessions[sessionId] = next
    // Remember the most recent model choice at user level as well, so a new
    // conversation starts on the model the user just used.
    const recent = patch.selection === undefined || patch.selection === null
      ? undefined
      : { ...this.store.get().defaults, recentRoute: patch.selection }
    await this.commit(sessions, recent)
    return this.state(sessionId)
  }

  /** Move the user-level default; a later session that never overrode it follows this. */
  async setDefault(route: AdvisorRoute | null, enabled?: boolean): Promise<void> {
    await this.store.hydrate()
    const defaults: AdvisorDocument['defaults'] = { ...this.store.get().defaults }
    if (route === null) {
      delete defaults.route
      delete defaults.recentRoute
    } else {
      defaults.route = route
      defaults.recentRoute = route
    }
    if (enabled !== undefined) defaults.enabled = enabled
    await this.store.update({ defaults })
  }

  /**
   * Add one consultation's spend and return the conversation's new running total.
   * The spend lands on the lineage root whichever member of the tree consulted.
   */
  async addUsage(sessionId: string, usage: AdvisorUsage, header?: AdvisorSessionHeader): Promise<AdvisorUsage> {
    // Siblings can consult at the same instant, and the total they share is a
    // read-modify-write: queue it so one consultation cannot overwrite another.
    const operation = this.pendingUsage.then(() => this.recordUsage(sessionId, usage, header))
    this.pendingUsage = operation.then(() => undefined, () => undefined)
    return operation
  }

  private async recordUsage(sessionId: string, usage: AdvisorUsage, header?: AdvisorSessionHeader): Promise<AdvisorUsage> {
    const state = await this.state(sessionId, header)
    const chain = this.chain(sessionId, header)
    const budgetSessionId = chain[chain.length - 1]!
    const sessions = { ...this.store.get().sessions }
    // Spend saved on a delegated session before this lineage walk existed still
    // belongs to the conversation: fold it in once and zero that record.
    const own = budgetSessionId === sessionId ? undefined : sessions[sessionId]?.usage
    const folded = own !== undefined && spentTokens(own) > 0 ? own : undefined
    const merged: AdvisorUsage = {
      inputTokens: state.usage.inputTokens + (folded?.inputTokens ?? 0) + usage.inputTokens,
      outputTokens: state.usage.outputTokens + (folded?.outputTokens ?? 0) + usage.outputTokens,
      cacheReadTokens: state.usage.cacheReadTokens + (folded?.cacheReadTokens ?? 0) + usage.cacheReadTokens,
      cacheWriteTokens: state.usage.cacheWriteTokens + (folded?.cacheWriteTokens ?? 0) + usage.cacheWriteTokens,
      calls: state.usage.calls + (folded?.calls ?? 0) + usage.calls,
    }
    if (folded !== undefined) {
      sessions[sessionId] = { ...sessions[sessionId]!, usage: { ...ZERO_USAGE }, updatedAt: Date.now() }
    }
    const previous: SessionDocument = sessions[budgetSessionId] ?? { usage: { ...ZERO_USAGE }, updatedAt: 0 }
    sessions[budgetSessionId] = { ...previous, usage: merged, updatedAt: Date.now() }
    await this.commit(sessions)
    return merged
  }

  /**
   * This session's id followed by each resolvable ancestor. The caller-supplied
   * header seeds the walk, so a delegated session still reaches its parent when
   * the registry no longer holds that session.
   */
  private chain(sessionId: string, header?: AdvisorSessionHeader): string[] {
    const chain = [sessionId]
    const seen = new Set(chain)
    let resolved = header ?? this.headerOf(sessionId)
    for (let depth = 0; depth < LINEAGE_DEPTH_LIMIT; depth += 1) {
      const parent = stringOf(resolved?.parentSession)
      if (parent === undefined || seen.has(parent)) return chain
      seen.add(parent)
      chain.push(parent)
      resolved = this.headerOf(parent)
    }
    return chain
  }

  private headerOf(sessionId: string): AdvisorSessionHeader | undefined {
    try {
      return this.lineage?.(sessionId)
    } catch {
      // A registry that cannot answer is a missing ancestor, never a failure.
      return undefined
    }
  }

  /** Bounded map: the 512 most recently touched sessions survive. */
  private async commit(sessions: Record<string, SessionDocument>, defaults?: AdvisorDocument['defaults']): Promise<void> {
    const retained = Object.entries(sessions).sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, 512)
    await this.store.update(defaults === undefined
      ? { sessions: Object.fromEntries(retained) }
      : { sessions: Object.fromEntries(retained), defaults })
  }
}
