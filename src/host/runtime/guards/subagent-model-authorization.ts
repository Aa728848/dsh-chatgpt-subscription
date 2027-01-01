// Built-in delegation only rejects an explicit bad route; this guard also enforces omitted and half routes against the allowlist in force for the Session, before the child starts.

import { asString } from '../../common/json-utils.ts'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { hasRegister } from '../../common/settings-compat.ts'
import { SUBAGENT_ROLE_IDS, type SubagentRole, type SubagentRoleModelsDto } from '../../../shared/contracts.ts'
import { DISPATCH_REPAIR_HINT, parseMandateHeader } from '../dispatch-ledger/header.ts'
import { sessionAgentPreset } from '../prompt-injection.ts'

export const SUBAGENT_MODEL_SELECTION_NAMESPACE = 'subagent-model-selection'

export const SUBAGENT_POLICY_EVENT = 'subagent/model-selection-policy'

const NO_COMPATIBLE_ROUTES_REASON = 'subagent model selection: none of the configured child routes match this Session’s recorded policy. '
  + 'Save the desired models in Subagents settings and start a new Session to use them.'

export const DEFAULT_DELEGATION_TOOLS: readonly string[] = ['subagent']

// Inherit-mode tools cannot choose a route; they still face the allowlist because cannot choose is not authorized.
export const DEFAULT_SUBAGENT_INHERIT_TOOLS: readonly string[] = ['subagent_fork', 'spawn_teammate']

// Parent-fork tools reuse the caller's conversation on the caller's route; the same-route switch alone governs them.
export const DEFAULT_PARENT_FORK_TOOLS: readonly string[] = ['subagent_fork']

// explicit: the call must name an allowed pair; inherit: no route parameters, but the effective inherited route still faces the allowlist.
export type DelegationToolMode = 'explicit' | 'inherit'

export interface DelegationToolPolicy {
  readonly name: string
  readonly mode: DelegationToolMode
}

export interface AllowedModelRoute {
  readonly provider: string
  readonly model: string
}

export interface SubagentRoutingOverrides {
  readonly defaultAllowedModels?: readonly AllowedModelRoute[]
  readonly byMainModel?: Readonly<Record<string, readonly AllowedModelRoute[]>>
  readonly defaultAllowParentFork?: boolean
  readonly allowParentForkByMainModel?: Readonly<Record<string, boolean>>
  readonly roleModels?: Readonly<SubagentRoleModelsDto>
}

export interface SubagentModelSelectionPreference {
  readonly enabled: boolean
  readonly allowedModels: readonly AllowedModelRoute[]
  readonly defaultModel?: AllowedModelRoute
  readonly liveService?: boolean
  readonly defaultAllowedModels?: readonly AllowedModelRoute[]
  readonly byMainModel?: Readonly<Record<string, readonly AllowedModelRoute[]>>
  readonly defaultAllowParentFork?: boolean
  readonly allowParentForkByMainModel?: Readonly<Record<string, boolean>>
  readonly roleModels?: Readonly<SubagentRoleModelsDto>
}

export interface PolicySession {
  eventAt?(seq: number): { type?: unknown; data?: unknown } | undefined
  readonly header?: {
    readonly origin?: unknown
    readonly parentSession?: unknown
    readonly agentPreset?: unknown
  }
  requestHeader?(): { readonly config?: { readonly provider?: unknown; readonly model?: unknown } } | undefined
}

export interface SessionsResolver {
  get(id: string): PolicySession | undefined
}

export interface AuthorizationAgent {
  readonly session?: PolicySession
  readonly options?: { readonly provider?: unknown; readonly model?: unknown }
  readonly model?: { current?(): { readonly provider?: unknown; readonly model?: unknown } | undefined }
}

export interface DelegationArguments {
  readonly provider?: unknown
  readonly model?: unknown
}

export interface InheritedRoute {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

export type RouteParameterProbe = (
  agent: AuthorizationAgent | undefined,
  toolName: string,
) => boolean | undefined

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function parseAllowedRoutes(data: unknown): AllowedModelRoute[] | undefined {
  const allowed = asRecord(data)?.['allowedModels']
  if (!Array.isArray(allowed)) return undefined
  const routes: AllowedModelRoute[] = []
  for (const entry of allowed) {
    const record = asRecord(entry)
    const provider = asString(record?.['provider'])
    const model = asString(record?.['model'])
    if (provider === undefined || model === undefined) continue
    if (provider.length === 0 || model.length === 0) continue
    routes.push({ provider, model })
  }
  return routes.length === 0 ? undefined : routes
}

export function policyRoutesOf(session: PolicySession | undefined): AllowedModelRoute[] | undefined {
  if (session === undefined || typeof session.eventAt !== 'function') return undefined
  // Policy events precede the first model request, so the scan stays short; the
  // bound keeps a Session without one from walking its whole log.
  for (let seq = 0; seq < 256; seq += 1) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      return undefined
    }
    if (event === undefined) return undefined
    if (event.type !== SUBAGENT_POLICY_EVENT) continue
    const routes = parseAllowedRoutes(event.data)
    if (routes !== undefined) return routes
  }
  return undefined
}

export function authorizedRoutesFor(
  agent: AuthorizationAgent | undefined,
  sessions: SessionsResolver,
): AllowedModelRoute[] | undefined {
  let session = agent?.session
  for (let depth = 0; depth < 8 && session !== undefined; depth += 1) {
    const recorded = policyRoutesOf(session)
    if (recorded !== undefined) return recorded
    const header = session.header
    if (header?.origin !== 'subagent') return undefined
    const parentId = asString(header.parentSession)
    if (parentId === undefined) return undefined
    session = sessions.get(parentId)
  }
  return undefined
}

export function subagentModelSelectionPreference(
  settings: unknown,
): SubagentModelSelectionPreference | undefined {
  if (!hasRegister(settings)) return undefined
  try {
    const scope = settings.register(SUBAGENT_MODEL_SELECTION_NAMESPACE, z.object({
      enabled: z.boolean().default(false),
      allowedModels: z.array(z.object({
        provider: z.string().min(1).required(),
        model: z.string().min(1).required(),
      })).default([]),
    }))
    const value = asRecord(scope.get())
    if (value === undefined) return undefined
    const defaultRecord = asRecord(value['defaultModel'])
    const defaultModel = routeOf(defaultRecord?.['provider'], defaultRecord?.['model'])
    return {
      enabled: asBoolean(value['enabled']) === true,
      allowedModels: parseAllowedRoutes(value) ?? [],
      ...(defaultModel === undefined ? {} : { defaultModel }),
    }
  } catch {
    // A deployment without this namespace, or with a malformed stored section,
    // leaves delegations exactly as the built-in tool resolves them.
    return undefined
  }
}

export function liveSubagentModelSelectionPreference(
  source: unknown,
  parentRoute?: AllowedModelRoute,
): SubagentModelSelectionPreference | undefined {
  let candidate: unknown = source
  if (typeof candidate === 'function') {
    try {
      candidate = (candidate as () => unknown)()
    } catch {
      return undefined
    }
  }
  // Cordis throws when reading an undeclared injected service; every probe swallows it, because a missing optional service means no live preference, never a failed tool call.
  const safeProp = (value: unknown, key: string): unknown => {
    try {
      const record = asRecord(value)
      return record === undefined ? undefined : record[key]
    } catch {
      return undefined
    }
  }
  const getter = safeProp(candidate, 'get')
  if (typeof getter === 'function' && typeof safeProp(candidate, 'allowedRoutes') !== 'function') {
    try {
      candidate = (getter as (name: string) => unknown).call(candidate, 'subagentModelSelection')
    } catch {
      return undefined
    }
  }
  const readDefaultModel = (): AllowedModelRoute | undefined => {
    const defaultRouteFn = safeProp(candidate, 'defaultRoute')
    if (typeof defaultRouteFn !== 'function') return undefined
    try {
      const rawDefault = asRecord((defaultRouteFn as () => unknown).call(candidate))
      return routeOf(rawDefault?.['provider'], rawDefault?.['model'])
    } catch {
      return undefined
    }
  }
  const defaultModel = readDefaultModel()
  const allowedRoutesFn = safeProp(candidate, 'allowedRoutes')
  if (typeof allowedRoutesFn !== 'function') return undefined
  let raw: unknown
  try {
    // DSH >=0.4.1-alpha.1 accepts an optional `parent` route for `allowParentModel`; older hosts ignore extra arguments.
    raw = parentRoute === undefined
      ? (allowedRoutesFn as () => unknown).call(candidate)
      : (allowedRoutesFn as (parent?: AllowedModelRoute) => unknown).call(candidate, parentRoute)
  } catch {
    // INVALID_MODEL_SELECTION_SETTINGS (enabled with empty/malformed routes):
    // leave the native tool in charge of surfacing its configuration error.
    return { enabled: true, allowedModels: [], liveService: true, ...(defaultModel === undefined ? {} : { defaultModel }) }
  }
  if (raw === undefined) {
    return { enabled: false, allowedModels: [], liveService: true, ...(defaultModel === undefined ? {} : { defaultModel }) }
  }
  if (!Array.isArray(raw)) return undefined
  const routes: AllowedModelRoute[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    const provider = asString(record?.['provider'])
    const model = asString(record?.['model'])
    if (provider === undefined || model === undefined) continue
    if (provider.length === 0 || model.length === 0) continue
    routes.push({ provider, model })
  }
  return {
    enabled: true,
    allowedModels: routes,
    liveService: true,
    ...(defaultModel === undefined ? {} : { defaultModel }),
  }
}

const lockedRootMainRoutes = new WeakMap<object, AllowedModelRoute>()

const lockedRootRouteFilters = new WeakMap<object, readonly AllowedModelRoute[] | null>()

const lockedRootAllowParentFork = new WeakMap<object, boolean>()

function routeOf(provider: unknown, model: unknown): AllowedModelRoute | undefined {
  const providerId = asString(provider)
  const modelId = asString(model)
  if (providerId === undefined || modelId === undefined) return undefined
  if (providerId.length === 0 || modelId.length === 0) return undefined
  return { provider: providerId, model: modelId }
}

function headerRouteOf(session: PolicySession | undefined): AllowedModelRoute | undefined {
  let header: { readonly config?: { readonly provider?: unknown; readonly model?: unknown } } | undefined
  try {
    header = session?.requestHeader?.()
  } catch {
    // A Session whose fold is unavailable simply contributes no route.
    return undefined
  }
  return routeOf(header?.config?.provider, header?.config?.model)
}

export function resolveRootSessionAndMainRoute(
  agent: AuthorizationAgent | undefined,
  sessions: SessionsResolver,
  modelSelectionHint?: { readonly provider?: unknown; readonly model?: unknown },
  lockSnapshot = false,
): { rootSession?: PolicySession; mainRoute?: AllowedModelRoute } {
  let rootSession = agent?.session
  for (let depth = 0; depth < 8 && rootSession !== undefined; depth += 1) {
    const header = rootSession.header
    if (header?.origin !== 'subagent') break
    const parentId = asString(header.parentSession)
    if (parentId === undefined) break
    const parent = sessions.get(parentId)
    if (parent === undefined) break
    rootSession = parent
  }
  if (rootSession === undefined) {
    // No Session at all (a scope-only call): the caller's own hint is the only
    // route there is, and there is nothing to lock it against.
    return { mainRoute: routeOf(modelSelectionHint?.provider, modelSelectionHint?.model) }
  }
  // A WeakMap only accepts object keys; a minimal fixture that is not an object
  // simply never gets a lock, and every read stays live.
  const lockable = typeof rootSession === 'object' && rootSession !== null
  const locked = lockable ? lockedRootMainRoutes.get(rootSession) : undefined
  if (locked !== undefined) return { rootSession, mainRoute: locked }

  let mainRoute: AllowedModelRoute | undefined
  if (agent?.session === rootSession || agent?.session === undefined) {
    // The calling agent IS the root, so its live route is the main route. The
    // header outranks the creation options for the same reason it does in
    // `inheritedRouteOf`: after a mid-session switch the options are stale.
    let live: { readonly provider?: unknown; readonly model?: unknown } | undefined
    try {
      live = agent?.model?.current?.()
    } catch {
      live = undefined
    }
    mainRoute = headerRouteOf(rootSession)
      ?? routeOf(live?.provider, live?.model)
      ?? routeOf(modelSelectionHint?.provider, modelSelectionHint?.model)
  } else {
    // A child is asking: the main model belongs to the root Session, never to
    // the child, so the root's own recorded route decides.
    const rootOptions = (rootSession as { readonly options?: { readonly provider?: unknown; readonly model?: unknown } }).options
    mainRoute = headerRouteOf(rootSession)
      ?? routeOf(rootOptions?.provider, rootOptions?.model)
  }
  if (mainRoute === undefined) return { rootSession }
  // A route observed before the Session's first request is provisional unless
  // the caller is on a path that must freeze the policy now.
  if (lockable && (lockSnapshot || headerRouteOf(rootSession) !== undefined)) {
    lockedRootMainRoutes.set(rootSession, mainRoute)
  }
  return { rootSession, mainRoute }
}

export function inheritedRouteOf(agent: AuthorizationAgent | undefined): InheritedRoute {
  const session = agent?.session
  let header: { readonly config?: { readonly provider?: unknown; readonly model?: unknown; readonly reasoningEffort?: unknown } } | undefined
  try {
    header = session?.requestHeader?.()
  } catch {
    // A session whose fold is unavailable leaves the declared options in charge,
    // exactly as the delegation seam falls back when no header exists yet.
    header = undefined
  }
  if (header?.config !== undefined) {
    // The header is authoritative only when it actually names a route. A header
    // carrying neither field says nothing, so the creation options still decide.
    const provider = asString(header.config.provider)
    const model = asString(header.config.model)
    if (provider !== undefined || model !== undefined) {
      return { provider, model, reasoningEffort: asString(header.config.reasoningEffort) }
    }
  }
  return {
    provider: asString(agent?.options?.provider),
    model: asString(agent?.options?.model),
  }
}

export function explicitRoutePair(
  provider: unknown,
  model: unknown,
): AllowedModelRoute | undefined {
  const providerId = asString(provider)
  const modelId = asString(model)
  if (providerId === undefined || modelId === undefined) return undefined
  if (providerId.length === 0 || modelId.length === 0) return undefined
  const prefix = providerId + '/'
  if (modelId.startsWith(prefix) && modelId.length > prefix.length) {
    return { provider: providerId, model: modelId.slice(prefix.length) }
  }
  return { provider: providerId, model: modelId }
}

function routesInclude(
  allowed: readonly AllowedModelRoute[],
  provider: string,
  model: string,
): boolean {
  return allowed.some(route => route.provider === provider && route.model === model)
}

export function authorizedDefaultRoute(
  defaultModel: AllowedModelRoute | undefined,
  allowed: readonly AllowedModelRoute[] | undefined,
): AllowedModelRoute | undefined {
  if (defaultModel === undefined || allowed === undefined || allowed.length === 0) return undefined
  return routesInclude(allowed, defaultModel.provider, defaultModel.model) ? defaultModel : undefined
}

function authorizedRoutesText(allowed: readonly AllowedModelRoute[]): string {
  return allowed.map(entry => `${entry.provider}/${entry.model}`).join(', ')
}

export function missingRouteReason(allowed: readonly AllowedModelRoute[]): string {
  return 'subagent model selection: this Session requires an explicit child model — this call named neither '
    + `provider nor model, and an omitted pair never falls back to a default or to the parent's route. `
    + `Call list_subagent_models and pass ${authorizedRoutesText(allowed)} with an optional reasoning_effort.`
}

export function partialRouteReason(
  missing: 'provider' | 'model',
  supplied: string,
  allowed: readonly AllowedModelRoute[],
): string {
  return `subagent model selection: this Session requires an explicit child model — this call supplied only `
    + `${missing === 'provider' ? 'model' : 'provider'} "${supplied}" and ${missing} must be named together with it. `
    + `Call list_subagent_models and pass ${authorizedRoutesText(allowed)} with an optional reasoning_effort.`
}

export function unauthorizedRouteReason(
  provider: string | undefined,
  model: string | undefined,
  allowed: readonly AllowedModelRoute[],
  explicit: boolean,
): string {
  const route = provider === undefined || model === undefined
    ? 'the inherited route'
    : `route "${provider}/${model}"`
  const origin = explicit
    ? 'the model this call selected is not on the Session allowlist'
    : 'the route this call would inherit from the parent is not on the Session allowlist'
  return `subagent model selection: ${origin} (${route}). `
    + `Provide an authorized provider and model — ${authorizedRoutesText(allowed)} — `
    + 'using list_subagent_models to inspect their reasoning efforts.'
}

export function roleRouteRequiredReason(
  role: SubagentRole,
  route: AllowedModelRoute,
  provider: string,
  model: string,
): string {
  return `subagent model selection: Dispatch role "${role}" is configured to use ${route.provider}/${route.model}, which is available for this role in this Session. This call selected "${provider}/${model}" instead. Pass provider "${route.provider}" and model "${route.model}" for this role; never substitute a generic-pool model or another role's model.`
}

function missingRoleRouteReason(role: SubagentRole, route: AllowedModelRoute): string {
  return `subagent model selection: Dispatch role "${role}" is bound to an available role model. Pass provider "${route.provider}" and model "${route.model}" explicitly (omitting route fields would run the default subagent model instead).`
}

export function strictDispatchRoleNotice(
  roleModels: Readonly<SubagentRoleModelsDto> | undefined,
  defaultModel: AllowedModelRoute | undefined,
  hostAllowed: readonly AllowedModelRoute[] | undefined,
): string {
  const lines: string[] = []
  for (const role of SUBAGENT_ROLE_IDS) {
    const route = roleModels?.[role]
    if (route === undefined) {
      lines.push(`${role}: unbound; omit provider, model, and reasoning_effort to use the default subagent model.`)
      continue
    }
    const usable = hostAllowed !== undefined && routesInclude(hostAllowed, route.provider, route.model)
    lines.push(`- ${role} -> provider: "${route.provider}", model: "${route.model}"`
      + (usable ? '' : ' (unavailable for role routing; omit provider, model, and reasoning_effort to use the default subagent model)'))
  }
  const fallbackLabel = defaultModel === undefined
    ? 'the parent route (no fixed default subagent model is set)'
    : `${defaultModel.provider}/${defaultModel.model}`
  const explicitDefault = defaultModel !== undefined && hostAllowed !== undefined
    && routesInclude(hostAllowed, defaultModel.provider, defaultModel.model)
  return 'Dispatch role routes (Dispatch delegates role subagents only; each subagent prompt must carry a Mandate role and matching Role: <role> first line):\n'
    + lines.join('\n') + '\n'
    + `Default subagent model fallback: ${fallbackLabel}. Only when your role line above is unbound or marked unavailable, omit provider, model, and reasoning_effort so that default applies`
    + (explicitDefault && defaultModel !== undefined
      ? ` (or pass provider "${defaultModel.provider}" and model "${defaultModel.model}" explicitly)`
      : '')
    + '. Never use generic-pool routes or another role\'s model; generic pool routes belong to other presets. subagent_fork is not a fallback: it keeps the parent route and is accepted only when that route matches the role\'s effective route.'
}

export function prefixedModelReason(
  pair: AllowedModelRoute,
  allowed: readonly AllowedModelRoute[],
): string {
  return `subagent model selection: this call passed a whole route as \`model\`. `
    + `Pass \`provider\` and \`model\` as two separate fields — provider "${pair.provider}", `
    + `model "${pair.model}" — because \`provider/model\` is only how list_subagent_models `
    + `prints a route, not a model id. Authorized routes: ${authorizedRoutesText(allowed)}.`
}

export function inheritOverrideReason(
  toolName: string,
  provider: string,
  model: string,
  explicitTools: readonly string[] = [],
): string {
  const instead = explicitTools.length === 0
    ? 'a tool that supports explicit child model selection'
    : explicitTools.map(name => '"' + name + '"').join(' or ')
  return `subagent model selection: "${toolName}" always runs on the calling agent's own route and accepts no `
    + `provider/model. This call named "${provider}/${model}". Remove those fields to keep the child on your own `
    + `route, or delegate through ${instead} with provider and model.`
}

export function inheritRouteDenialReason(
  toolName: string,
  provider: string | undefined,
  model: string | undefined,
  allowed: readonly AllowedModelRoute[],
  reasoningEffort?: string,
): string {
  const route = provider === undefined || model === undefined
    ? 'the calling agent\'s route'
    : `"${provider}/${model}"${reasoningEffort === undefined ? '' : ` (${reasoningEffort})`}`
  return `subagent model selection: "${toolName}" keeps its child on ${route}, which this Session's allowlist `
    + `does not authorize, so it is unavailable for now. Its child cannot be re-routed, so either delegate `
    + `through a tool that exposes provider and model — passing one of ${authorizedRoutesText(allowed)} — or `
    + `continue on an authorized model for this session, after which ${toolName} works again.`
}

function inheritedRouteDenial(
  agent: AuthorizationAgent | undefined,
  toolName: string,
  allowed: readonly AllowedModelRoute[],
): string | undefined {
  const inherited = inheritedRouteOf(agent)
  if (inherited.provider !== undefined && inherited.model !== undefined
    && routesInclude(allowed, inherited.provider, inherited.model)) return undefined
  return inheritRouteDenialReason(
    toolName, inherited.provider, inherited.model, allowed, inherited.reasoningEffort)
}

export function routeFieldsUnavailableReason(
  toolName: string,
  inherited: InheritedRoute,
  allowed: readonly AllowedModelRoute[],
): string {
  const route = inherited.provider === undefined || inherited.model === undefined
    ? 'the calling agent\'s own route'
    : `"${inherited.provider}/${inherited.model}"`
  return `subagent model selection: "${toolName}" exposes no provider/model parameter in this deployment, so no `
    + 'call can name a child route — the delegation tool is mounted without model selection enabled. '
    + `The child would run on ${route}; authorized routes are ${authorizedRoutesText(allowed)}.`
}

export type AuthorizationScope =
  | 'session'
  | 'preference'

export function delegationModeOf(
  policies: readonly DelegationToolPolicy[],
  toolName: string,
): DelegationToolMode | undefined {
  for (const policy of policies) {
    if (policy.name === toolName) return policy.mode
  }
  return undefined
}

interface HostRoutePolicy {
  readonly routes: readonly AllowedModelRoute[]
  readonly authoritative: boolean
}

/** The Host's raw route upper bound, before the plugin narrows the generic pool for this main model. */
function hostRoutePolicyFor(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  scope: AuthorizationScope,
): HostRoutePolicy | undefined {
  // An explicit "off" suspends plugin enforcement.
  if (preference?.enabled === false) return undefined
  // A host with the live service ignores policies recorded in Sessions, so its current setting
  // governs old and new Sessions alike. Only hosts without that service still rely on the record.
  if (preference?.liveService === true) return { routes: preference.allowedModels, authoritative: true }
  const recorded = authorizedRoutesFor(agent, sessions)
  const routes = recorded ?? (scope === 'preference' ? preference?.allowedModels : undefined)
  return routes === undefined ? undefined : { routes, authoritative: recorded !== undefined }
}

export function effectiveAllowedRoutes(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  scope: AuthorizationScope = 'session',
  lockSnapshot = false,
): readonly AllowedModelRoute[] | undefined {
  const hostPolicy = hostRoutePolicyFor(agent, preference, sessions, scope)
  if (hostPolicy === undefined || hostPolicy.routes.length === 0) return undefined
  return mainModelRoutesFor(
    agent,
    sessions,
    preference,
    hostPolicy.routes,
    lockSnapshot,
    hostPolicy.authoritative,
  )
}

function mainModelRoutesFor(
  agent: AuthorizationAgent | undefined,
  sessions: SessionsResolver,
  preference: SubagentModelSelectionPreference | undefined,
  baseRoutes: readonly AllowedModelRoute[],
  lockSnapshot: boolean,
  hasRecordedPolicy: boolean,
): readonly AllowedModelRoute[] {
  const { rootSession, mainRoute } = resolveRootSessionAndMainRoute(agent, sessions, undefined, lockSnapshot)
  const lockable = typeof rootSession === 'object' && rootSession !== null
  let filter = lockable ? lockedRootRouteFilters.get(rootSession) : undefined
  if (filter === undefined) {
    const override = mainRoute === undefined ? undefined : preference?.byMainModel?.[`${mainRoute.provider}/${mainRoute.model}`]
    const fallback = preference?.defaultAllowedModels
    filter = override?.length ? override : fallback?.length ? fallback : null
    if (lockable && (lockSnapshot || headerRouteOf(rootSession) !== undefined)) {
      lockedRootRouteFilters.set(rootSession, filter === null ? null : [...filter])
    }
  }
  if (filter === null) return baseRoutes
  return hasRecordedPolicy
    ? filter.filter(route => routesInclude(baseRoutes, route.provider, route.model))
    : filter
}

export function effectiveAllowParentFork(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  lockSnapshot = false,
): boolean {
  if (preference !== undefined && !preference.enabled) return true
  const inherited = inheritedRouteOf(agent)
  const { rootSession, mainRoute } = resolveRootSessionAndMainRoute(agent, sessions, inherited, lockSnapshot)
  const lockable = typeof rootSession === 'object' && rootSession !== null
  const locked = lockable ? lockedRootAllowParentFork.get(rootSession) : undefined
  const allowedForMain = locked !== undefined
    ? locked
    : (() => {
        const specific = mainRoute === undefined
          ? undefined
          : preference?.allowParentForkByMainModel?.[`${mainRoute.provider}/${mainRoute.model}`]
        const resolved = typeof specific === 'boolean' ? specific : preference?.defaultAllowParentFork === true
        if (lockable && (lockSnapshot || headerRouteOf(rootSession) !== undefined)) {
          lockedRootAllowParentFork.set(rootSession, resolved)
        }
        return resolved
      })()
  return allowedForMain
}

function isSubagentCaller(agent: AuthorizationAgent | undefined): boolean {
  return agent?.session?.header?.origin === 'subagent'
}

function parentForkDenial(
  agent: AuthorizationAgent | undefined,
  toolName: string,
  allowed: readonly AllowedModelRoute[],
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  explicitTools: readonly string[],
  lockSnapshot: boolean,
): string | undefined {
  if (!effectiveAllowParentFork(agent, preference, sessions, lockSnapshot)) {
    return parentForkDisabledReason(toolName, explicitTools, allowed)
  }
  if (isSubagentCaller(agent)) return subagentForkReason(toolName, explicitTools, allowed)
  const inherited = inheritedRouteOf(agent)
  const { mainRoute } = resolveRootSessionAndMainRoute(agent, sessions, inherited, lockSnapshot)
  if (inherited.provider !== undefined && inherited.model !== undefined && mainRoute !== undefined
    && inherited.provider === mainRoute.provider && inherited.model === mainRoute.model) {
    return undefined
  }
  return allowed.length === 0 ? NO_COMPATIBLE_ROUTES_REASON : inheritedRouteDenial(agent, toolName, allowed)
}

export function subagentForkReason(
  toolName: string,
  explicitTools: readonly string[],
  allowed: readonly AllowedModelRoute[],
): string {
  const head = `subagent model selection: "${toolName}" is available only to the main agent; a subagent cannot fork again.`
  if (allowed.length === 0) return head + ' ' + NO_COMPATIBLE_ROUTES_REASON
  return `${head} Delegate through ${explicitToolsText(explicitTools)} instead, passing one of ${authorizedRoutesText(allowed)} as separate provider and model fields.`
}

function explicitToolsText(explicitTools: readonly string[]): string {
  return explicitTools.length > 0
    ? explicitTools.map(name => '"' + name + '"').join(' or ')
    : 'a delegation tool that exposes provider and model'
}

export function parentForkAvailable(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  lockSnapshot = false,
): boolean {
  return effectiveAllowParentFork(agent, preference, sessions, lockSnapshot) && !isSubagentCaller(agent)
}

export function parentForkDisabledReason(
  toolName: string,
  explicitTools: readonly string[],
  allowed: readonly AllowedModelRoute[],
): string {
  const head = `subagent model selection: same-route forking is disabled in this Session, so "${toolName}" is unavailable.`
  if (allowed.length === 0) return head + ' ' + NO_COMPATIBLE_ROUTES_REASON
  return `${head} Delegate through ${explicitToolsText(explicitTools)} instead, passing one of ${authorizedRoutesText(allowed)} as separate provider and model fields.`
}

export function dispatchRoleRoutesNotice(
  roleModels: Readonly<SubagentRoleModelsDto> | undefined,
  genericAllowed: readonly AllowedModelRoute[] | undefined,
  hostAllowed?: readonly AllowedModelRoute[],
  fork?: ParentForkPosture,
): string {
  const lines: string[] = []
  for (const role of SUBAGENT_ROLE_IDS) {
    const route = roleModels?.[role]
    if (route === undefined) continue
    const unavailable = hostAllowed !== undefined && !routesInclude(hostAllowed, route.provider, route.model)
    lines.push(`- ${role} -> provider: "${route.provider}", model: "${route.model}"`
      + (unavailable ? ' (unavailable; use the generic pool or fork)' : ''))
  }
  if (lines.length === 0) return ''
  const fallback = genericAllowed !== undefined && genericAllowed.length === 0
    ? fork?.available === true
      ? 'The generic pool is empty; use subagent_fork after the role is unset or its route is unavailable.'
      : 'The generic pool is empty and fork is unavailable, so there is no fallback route.'
    : 'A matching Dispatch mandate must use its configured role route above while it is available. Only when the role is unset or its route is unavailable, use a generic route above; if none works, use subagent_fork.'
  return 'Dispatch role routes (required for a matching Dispatch mandate; not candidates for other presets or unroled delegation):\n'
    + lines.join('\n') + '\n' + fallback
}

function appendRoleRoutesNotice(output: string, notice: string): string {
  return notice.length === 0 || output.includes(notice) ? output : `${output}\n\n${notice}`
}

// Shared discovery feedback for every preset: teach the model to read a route's effort IDs and choose one before delegating.
export const REASONING_EFFORT_DISCOVERY_GUIDANCE = 'Reasoning effort: after choosing a route, call list_subagent_models({provider, model}) to see its effort IDs. If efforts are listed, choose a task-fit ID and pass it as reasoning_effort with provider and model to subagent instead of leaving it blank to the default; if none are listed, omit reasoning_effort.'
export const REASONING_EFFORT_DETAIL_GUIDANCE = 'Reasoning effort: if effort IDs are listed above, choose a task-fit ID and pass it as reasoning_effort with provider and model to subagent instead of leaving it blank to the default; if none are listed, omit reasoning_effort.'

function appendReasoningEffortGuidance(output: string): string {
  if (output.includes(REASONING_EFFORT_DISCOVERY_GUIDANCE) || output.includes(REASONING_EFFORT_DETAIL_GUIDANCE)) return output
  const guidance = output.includes('\nReasoning efforts:\n') ? REASONING_EFFORT_DETAIL_GUIDANCE : REASONING_EFFORT_DISCOVERY_GUIDANCE
  return output + '\n\n' + guidance
}

export function enrichListSubagentModelsOutput(
  output: string,
  allowed: readonly AllowedModelRoute[] | undefined,
  defaultModel?: AllowedModelRoute,
  fork?: ParentForkPosture,
  roleModels?: Readonly<SubagentRoleModelsDto>,
  hostAllowed?: readonly AllowedModelRoute[],
  strictDispatch = false,
): string {
  if (strictDispatch) {
    const notice = strictDispatchRoleNotice(roleModels, defaultModel, hostAllowed)
    if (output.includes('\nReasoning efforts:\n')) {
      return appendReasoningEffortGuidance(appendRoleRoutesNotice(output, notice))
    }
    return appendReasoningEffortGuidance(notice)
  }
  const roleNotice = dispatchRoleRoutesNotice(roleModels, allowed, hostAllowed, fork)
  if (allowed === undefined) {
    const enriched = output.includes(NO_ALLOWLIST_ROUTING_NOTICE)
      ? output
      : output.trim().length === 0
        ? NO_ALLOWLIST_ROUTING_NOTICE
        : `${output}\n\n${NO_ALLOWLIST_ROUTING_NOTICE}`
    return appendReasoningEffortGuidance(appendRoleRoutesNotice(enriched, roleNotice))
  }
  if (allowed.length === 0) {
    const empty = fork?.available === true
      ? 'Generic child routes for this Session: (none). Use a Dispatch role preference above or subagent_fork.'
      : 'Authorized child routes for this Session: (none)\n' + NO_COMPATIBLE_ROUTES_REASON
    return appendReasoningEffortGuidance(appendRoleRoutesNotice(empty, roleNotice))
  }
  const authorizedDefault = authorizedDefaultRoute(defaultModel, allowed)
  const header = authorizedDefault === undefined
    ? 'Authorized child routes for this Session (already filtered by the Session allowlist; '
      + 'only these routes are accepted, and `provider` and `model` must be passed as separate fields):'
    : 'Authorized child routes for this Session (already filtered by the Session allowlist; '
      + `only these routes are accepted — omit \`provider\`, \`model\`, and \`reasoning_effort\` to use the authorized default ${authorizedDefault.provider}/${authorizedDefault.model}, `
      + 'or pass `provider` and `model` as separate fields):'
  if (output.includes(header)) return appendReasoningEffortGuidance(appendRoleRoutesNotice(output, roleNotice))
  const filtered = filterListSubagentModelsOutput(output, allowed)
  const lines = allowed.map(
    route => `- ${route.provider}/${route.model} -> provider: "${route.provider}", model: "${route.model}"`,
  )
  if (fork !== undefined) lines.push(parentForkPostureLine(fork))
  const suffix = appendRoleRoutesNotice(`${header}\n${lines.join('\n')}`, roleNotice)
  const result = filtered.trim().length === 0 ? suffix : `${filtered}\n\n${suffix}`
  return appendReasoningEffortGuidance(result)
}

export interface ParentForkPosture {
  readonly tool: string
  readonly available: boolean
}

export function parentForkPostureLine(fork: ParentForkPosture): string {
  return fork.available
    ? `Same-route fork: "${fork.tool}" is available to the main agent. It keeps the main agent's model and inherits this conversation, takes no provider/model, and a subagent cannot fork again.`
    : `Same-route fork: "${fork.tool}" is unavailable to this agent; delegate with one of the routes above.`
}

const PROVIDER_LINE = /^([^/\s]+)\s+—\s+.+$/

const MODEL_LINE = /^([^/\s]+)\/([^\s]+)\s+—\s+.+$/

export function filterListSubagentModelsOutput(
  output: string,
  allowed: readonly AllowedModelRoute[],
): string {
  if (allowed.length === 0 || output.length === 0) return output
  // A model list carries a `Reasoning efforts:` block for the selected route;
  // filtering it would delete the very detail the call asked for.
  if (output.includes('\nReasoning efforts:\n')) return output
  const lines = output.split('\n')
  // The rendering is decided by the lines themselves: a provider list has no
  // slash in its first token, a model list always does.
  const modelList = lines.some(line => MODEL_LINE.test(line))
  let matched = false
  const kept: string[] = []
  for (const line of lines) {
    if (modelList) {
      const match = MODEL_LINE.exec(line)
      if (match === null) {
        kept.push(line)
        continue
      }
      matched = true
      if (routesInclude(allowed, match[1]!, match[2]!)) kept.push(line)
      continue
    }
    const match = PROVIDER_LINE.exec(line)
    if (match === null) {
      kept.push(line)
      continue
    }
    matched = true
    if (allowed.some(route => route.provider === match[1])) kept.push(line)
  }
  if (!matched) return output
  const keptText = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  if (keptText.length > 0) return keptText
  // Every candidate line was filtered out. Saying so beats returning an empty
  // answer, which reads as "this deployment has no providers at all".
  if (modelList) {
    const providerId = MODEL_LINE.exec(output)?.[1] ?? ''
    return `(no advertised models for ${providerId})`
  }
  return '(no LLM providers)'
}

export function mergePreferenceOverrides(
  base: SubagentModelSelectionPreference | undefined,
  overrides: SubagentRoutingOverrides | undefined,
): SubagentModelSelectionPreference | undefined {
  const hasDefault = overrides?.defaultAllowedModels !== undefined
  const hasByMain = overrides?.byMainModel !== undefined
  const hasDefaultFork = overrides?.defaultAllowParentFork !== undefined
  const hasForkByMain = overrides?.allowParentForkByMainModel !== undefined
  const hasRoleModels = overrides?.roleModels !== undefined
  if (base === undefined) {
    if (!hasDefault && !hasByMain && !hasDefaultFork && !hasForkByMain && !hasRoleModels) return undefined
    return {
      // Role defaults alone must not activate an empty allowlist and block every child.
      enabled: hasDefault || hasByMain || hasDefaultFork || hasForkByMain,
      allowedModels: overrides?.defaultAllowedModels ?? [],
      ...hasDefault ? { defaultAllowedModels: overrides?.defaultAllowedModels } : {},
      ...hasByMain ? { byMainModel: overrides?.byMainModel } : {},
      ...hasDefaultFork ? { defaultAllowParentFork: overrides?.defaultAllowParentFork } : {},
      ...hasForkByMain ? { allowParentForkByMainModel: overrides?.allowParentForkByMainModel } : {},
      ...hasRoleModels ? { roleModels: overrides?.roleModels } : {},
    }
  }
  if (!hasDefault && !hasByMain && !hasDefaultFork && !hasForkByMain && !hasRoleModels) return base
  return {
    ...base,
    ...hasDefault ? { defaultAllowedModels: overrides?.defaultAllowedModels } : {},
    ...hasByMain ? { byMainModel: overrides?.byMainModel } : {},
    ...hasDefaultFork ? { defaultAllowParentFork: overrides?.defaultAllowParentFork } : {},
    ...hasForkByMain ? { allowParentForkByMainModel: overrides?.allowParentForkByMainModel } : {},
    ...hasRoleModels ? { roleModels: overrides?.roleModels } : {},
  }
}

export const NO_ALLOWLIST_ROUTING_NOTICE = 'No allowlist is in force for this Session. Omitting provider/model '
  + 'follows the delegation tool\'s normal inheritance/default behavior; explicit selection may still be limited '
  + 'to the parent route by the host.'

export function rewriteAuthorizedToolDescriptions(
  text: string,
  allowed: readonly AllowedModelRoute[],
  defaultModel?: AllowedModelRoute,
): string {
  if (allowed.length === 0 || text.length === 0) return text
  const routes = authorizedRoutesText(allowed)
  const authorizedDefault = authorizedDefaultRoute(defaultModel, allowed)
  const defaultLabel = authorizedDefault === undefined
    ? undefined
    : `${authorizedDefault.provider}/${authorizedDefault.model}`
  const required = defaultLabel === undefined
    ? `Child LLM selection is required in this Session: pass an authorized \`provider\` and \`model\` from \`list_subagent_models\` (${routes}) as separate fields; omitting either field is rejected.`
    : `Child LLM selection is restricted to this Session's allowlist (${routes}): omit \`provider\`, \`model\`, and \`reasoning_effort\` to use the authorized default (${defaultLabel}), or pass an authorized \`provider\` and \`model\` from \`list_subagent_models\` as separate fields.`
  const providerDesc = defaultLabel === undefined
    ? `Required in this Session: pass an authorized provider id from list_subagent_models (${routes}).`
    : `Authorized provider id from list_subagent_models (${routes}). Omit provider, model, and reasoning_effort together to use the authorized default (${defaultLabel}), or pass provider and model together.`
  const modelDesc = defaultLabel === undefined
    ? 'Required in this Session: pass the authorized model id (without the provider/ prefix) for the selected provider.'
    : `Authorized model id (without the provider/ prefix) for the selected provider; requires provider. Omit provider, model, and reasoning_effort together to use ${defaultLabel}.`
  return text
    .replaceAll(
      'Catalog membership is advisory: an adapter may accept an unlisted model id.',
      `Output is already filtered to this Session's allowlist (${routes}); only these authorized provider/model routes are accepted.`,
    )
    .replace(
      /Child LLM selection is optional\.\s*Omit `?provider`?, `?model`?, and `?reasoning_effort`? to use configured child defaults and (?:inherit compatible missing values from the parent Agent|this provider's route defaults)\./g,
      required,
    )
    .replace(
      /(?:Supply `provider` and `model` together\.\s*Omitted values|Omit `?provider`?, `?model`?, and `?reasoning_effort`? to) use child defaults, falling back to (?:this backend's route defaults|compatible parent values)\./g,
      required,
    )
    .replace(
      /Supply together with model; omit both to use configured child defaults or (?:inherit the parent route|this provider's route defaults)\.|Omit to use the configured child default or inherit from the parent Agent\./g,
      providerDesc,
    )
    .replace(
      /Supply together with provider; omit both to use configured child defaults or (?:inherit the parent route|this provider's route defaults)\.|Omit to use the configured child default or inherit when the child provider matches the parent provider\./g,
      modelDesc,
    )
    .replace(
      /LLM provider id for the subagent\.\s*Set it with `?model`? only when the task requires a specific model\.(?:\s*Use a provider id listed by `?list_subagent_models`?\.)?/g,
      providerDesc,
    )
    .replace(
      /LLM provider id for the subagent;\s*requires `?model`?\.\s*Set only when the task needs a different model;\s*omit `?provider`?,\s*`?model`?,\s*and `?reasoning_effort`? to run the subagent on [^.]+\.(?:\s*Use a provider id listed by `?list_subagent_models`?\.)?/g,
      providerDesc,
    )
    .replace(
      /Child LLM provider id(?:; requires `?model`?)?\./g,
      providerDesc,
    )
    .replace(
      /Model id within that provider(?:; requires `?provider`?)?\./g,
      modelDesc,
    )
}

interface MutablePromptAssembly {
  readonly sections?: readonly { readonly name?: unknown; readonly text?: unknown }[]
  readonly tools?: readonly {
    readonly name?: unknown
    readonly description?: unknown
    readonly parameters?: unknown
  }[]
}

export function inheritRouteNoticeSentence(
  explicitTools: readonly string[],
  inheritTools: readonly string[],
  target: 'explicit' | 'inherit',
): string {
  if (explicitTools.length === 0 || inheritTools.length === 0) return ''
  const explicit = explicitTools.map(name => '"' + name + '"').join(' or ')
  const inherit = inheritTools.map(name => '"' + name + '"').join(' or ')
  return target === 'explicit'
    ? 'Never pass provider/model to ' + inherit + ': it always runs its child on the calling agent\'s own '
      + 'route and rejects any route field.'
    : 'This tool takes no provider/model: its child always runs on the calling agent\'s own route. '
      + 'To choose a route, call ' + explicit + ' with provider and model.'
}

export function parentForkDisabledNotice(
  forkTools: readonly string[],
  explicitTools: readonly string[],
): string {
  if (forkTools.length === 0) return ''
  const fork = forkTools.map(name => '"' + name + '"').join(' or ')
  return 'Same-route forking is unavailable to this agent: ' + fork + ' is rejected; delegate through '
    + explicitToolsText(explicitTools) + ' with an authorized provider and model.'
}

export function rewriteAuthorizedPromptAssembly<T extends MutablePromptAssembly>(
  assembly: T,
  allowed: readonly AllowedModelRoute[] | undefined,
  toolNames: readonly string[] = DEFAULT_DELEGATION_TOOLS,
  inheritToolNames: readonly string[] = DEFAULT_SUBAGENT_INHERIT_TOOLS,
  defaultModel?: AllowedModelRoute,
  disabledForkTools: readonly string[] = [],
): T {
  if (allowed === undefined) return assembly
  const noCompatibleRoutes = allowed.length === 0
  const forkNotice = parentForkDisabledNotice(
    disabledForkTools.filter(name => inheritToolNames.includes(name)), toolNames)
  let sectionsChanged = false
  const sections = Array.isArray(assembly.sections)
    ? assembly.sections.map((section) => {
        if (section?.name !== 'tools:sdk' || typeof section.text !== 'string') return section
        const rewritten = rewriteAuthorizedToolDescriptions(section.text, allowed, defaultModel)
        // In PTC mode this section IS the whole tool surface, so one sentence at its
        // end reaches the same reader the per-tool description reaches in Native mode.
        const notice = noCompatibleRoutes
          ? NO_COMPATIBLE_ROUTES_REASON
          : [inheritRouteNoticeSentence(toolNames, inheritToolNames, 'explicit'), forkNotice]
              .filter(sentence => sentence.length > 0).join(' ')
        const text = notice.length > 0 && !rewritten.includes(notice)
          ? rewritten + '\n\n' + notice
          : rewritten
        if (text === section.text) return section
        sectionsChanged = true
        return { ...section, text }
      })
    : assembly.sections

  let toolsChanged = false
  const tools = Array.isArray(assembly.tools)
    ? assembly.tools.map((tool) => {
        const name = asString(tool?.name)
        if (name === undefined) return tool
        const isExplicit = toolNames.includes(name)
        const isInherit = inheritToolNames.includes(name)
        if (name !== 'list_subagent_models' && !isExplicit && !isInherit) return tool
        const rewrittenDescription = typeof tool.description === 'string'
          ? rewriteAuthorizedToolDescriptions(tool.description, allowed, defaultModel)
          : tool.description
        // The route notice belongs on the delegation tools themselves: the explicit
        // tool carries the pair, the inherit tool carries none and now says so.
        let notice = ''
        if (noCompatibleRoutes) {
          notice = isInherit ? '' : NO_COMPATIBLE_ROUTES_REASON
        } else if (isInherit && forkNotice.length > 0 && disabledForkTools.includes(name)) {
          notice = forkNotice
        } else if (isExplicit || isInherit) {
          notice = inheritRouteNoticeSentence(toolNames, inheritToolNames, isExplicit ? 'explicit' : 'inherit')
        }
        const description = typeof rewrittenDescription === 'string' && notice.length > 0
          && !rewrittenDescription.includes(notice)
          ? rewrittenDescription + ' ' + notice
          : rewrittenDescription
        let params = tool.parameters
        const paramsRecord = asRecord(params)
        const propsRecord = asRecord(paramsRecord?.['properties'])
        if (paramsRecord !== undefined && propsRecord !== undefined) {
          let propsMutated = false
          const nextProps: Record<string, unknown> = { ...propsRecord }
          for (const field of ['provider', 'model'] as const) {
            const prop = asRecord(propsRecord[field])
            const propDesc = asString(prop?.['description'])
            if (prop !== undefined && propDesc !== undefined) {
              const nextDesc = rewriteAuthorizedToolDescriptions(propDesc, allowed, defaultModel)
              if (nextDesc !== propDesc) {
                nextProps[field] = { ...prop, description: nextDesc }
                propsMutated = true
              }
            }
          }
          if (propsMutated) {
            params = { ...paramsRecord, properties: nextProps }
          }
        }
        if (description === tool.description && params === tool.parameters) return tool
        toolsChanged = true
        return {
          ...tool,
          ...(description !== tool.description ? { description } : {}),
          ...(params !== tool.parameters ? { parameters: params } : {}),
        }
      })
    : assembly.tools

  if (!sectionsChanged && !toolsChanged) return assembly
  return {
    ...assembly,
    ...(sectionsChanged ? { sections } : {}),
    ...(toolsChanged ? { tools } : {}),
  }
}

interface ConfiguredRoleRoute {
  readonly role: SubagentRole
  readonly route: AllowedModelRoute
}

export function dispatchRoleModelsFor(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
): Readonly<SubagentRoleModelsDto> | undefined {
  const preset = sessionAgentPreset({ agent })
  // Missing preset ids only occur in legacy/test sessions; a known non-Dispatch
  // preset must never inherit Dispatch-only role preferences.
  return preset === '' || preset === 'dispatch' ? preference?.roleModels : undefined
}

export function isDispatchRoleIsolationSession(agent: AuthorizationAgent | undefined): boolean {
  return sessionAgentPreset({ agent }) === 'dispatch'
}

function configuredRoleRouteOf(
  args: unknown,
  preference: SubagentModelSelectionPreference | undefined,
  agent: AuthorizationAgent | undefined,
): ConfiguredRoleRoute | undefined {
  if (dispatchRoleModelsFor(agent, preference) === undefined) return undefined
  const request = asRecord(args)
  const parsed = parseMandateHeader(request?.['prompt'])
  if (parsed.state !== 'ok' || parsed.header?.kind !== 'dispatch' || parsed.header.role === undefined) return undefined
  const route = preference?.roleModels?.[parsed.header.role]
  return route === undefined ? undefined : { role: parsed.header.role, route }
}

function genericFilterFor(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
): readonly AllowedModelRoute[] | undefined {
  const { mainRoute } = resolveRootSessionAndMainRoute(agent, sessions, undefined, true)
  const override = mainRoute === undefined ? undefined : preference?.byMainModel?.[`${mainRoute.provider}/${mainRoute.model}`]
  const fallback = preference?.defaultAllowedModels
  return override?.length ? override : fallback?.length ? fallback : undefined
}

function genericAllowedRoutes(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  scope: AuthorizationScope,
  lockSnapshot: boolean,
): readonly AllowedModelRoute[] | undefined {
  const allowed = effectiveAllowedRoutes(agent, preference, sessions, scope, lockSnapshot)
  if (allowed === undefined) return undefined
  const generic = genericFilterFor(agent, preference, sessions)
  const roleOnly = Object.values(preference?.roleModels ?? {}).filter((route): route is AllowedModelRoute =>
    route !== undefined && (generic === undefined || !routesInclude(generic, route.provider, route.model)))
  return allowed.filter(route => !roleOnly.some(exclusive =>
    exclusive.provider === route.provider && exclusive.model === route.model))
}

function discoveryAllowedRoutesFor(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  scope: AuthorizationScope,
): readonly AllowedModelRoute[] | undefined {
  const generic = genericAllowedRoutes(agent, preference, sessions, scope, true)
  if (generic === undefined) return undefined
  const roleModels = dispatchRoleModelsFor(agent, preference)
  const hostRoutes = hostRoutePolicyFor(agent, preference, sessions, scope)?.routes
  if (roleModels === undefined || hostRoutes === undefined) return generic
  const extra = Object.values(roleModels).filter((route): route is AllowedModelRoute =>
    route !== undefined && routesInclude(hostRoutes, route.provider, route.model))
  const result = [...generic]
  for (const route of extra) {
    if (!routesInclude(result, route.provider, route.model)) result.push(route)
  }
  return result
}

/** Routes Dispatch may name explicitly: Host-allowed role bindings plus an explicitly selectable default model. */
function dispatchExplicitDiscoveryRoutesFor(
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  scope: AuthorizationScope,
): readonly AllowedModelRoute[] | undefined {
  const hostPolicy = hostRoutePolicyFor(agent, preference, sessions, scope)
  if (hostPolicy === undefined) return undefined
  const result: AllowedModelRoute[] = []
  const push = (route: AllowedModelRoute | undefined): void => {
    if (route === undefined || !routesInclude(hostPolicy.routes, route.provider, route.model)) return
    if (!routesInclude(result, route.provider, route.model)) result.push(route)
  }
  const roleModels = dispatchRoleModelsFor(agent, preference)
  for (const role of SUBAGENT_ROLE_IDS) push(roleModels?.[role])
  push(preference?.defaultModel)
  return result
}

function rewriteStrictDispatchPromptAssembly<T extends MutablePromptAssembly>(
  assembly: T,
  toolNames: readonly string[],
  inheritToolNames: readonly string[],
  notice: string,
): T {
  let sectionsChanged = false
  const sections = Array.isArray(assembly.sections)
    ? assembly.sections.map((section) => {
        if (section?.name !== 'tools:sdk' || typeof section.text !== 'string') return section
        const text = appendRoleRoutesNotice(section.text, notice)
        if (text === section.text) return section
        sectionsChanged = true
        return { ...section, text }
      })
    : assembly.sections

  const forkNote = inheritRouteNoticeSentence(toolNames, inheritToolNames, 'inherit')
  let toolsChanged = false
  const tools = Array.isArray(assembly.tools)
    ? assembly.tools.map((tool) => {
        const name = asString(tool?.name)
        const explicit = name !== undefined && toolNames.includes(name)
        const inherit = name !== undefined && inheritToolNames.includes(name)
        if (!explicit && !inherit && name !== 'list_subagent_models') return tool
        const original = typeof tool.description === 'string' ? tool.description : ''
        let next = appendRoleRoutesNotice(original, notice)
        if (inherit && forkNote.length > 0 && !next.includes(forkNote)) next = `${next}\n\n${forkNote}`
        if (next === original && typeof tool.description === 'string') return tool
        toolsChanged = true
        return { ...tool, description: next }
      })
    : assembly.tools

  if (!sectionsChanged && !toolsChanged) return assembly
  return {
    ...assembly,
    ...(sectionsChanged ? { sections } : {}),
    ...(toolsChanged ? { tools } : {}),
  }
}

function roleRouteNativeAllowed(
  configured: ConfiguredRoleRoute,
  agent: AuthorizationAgent | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  scope: AuthorizationScope,
): boolean {
  const hostPolicy = hostRoutePolicyFor(agent, preference, sessions, scope)
  return hostPolicy !== undefined && routesInclude(hostPolicy.routes, configured.route.provider, configured.route.model)
}

function nonEmptyField(value: unknown): string | undefined {
  const text = asString(value)
  return text !== undefined && text !== '' ? text : undefined
}

function allRouteFieldsOmitted(request: Record<string, unknown>): boolean {
  return nonEmptyField(request['provider']) === undefined
    && nonEmptyField(request['model']) === undefined
    && nonEmptyField(request['reasoning_effort']) === undefined
}

function dispatchRoleRequestOf(args: unknown): { role?: SubagentRole; invalidReason?: string } {
  const parsed = parseMandateHeader(asRecord(args)?.['prompt'])
  if (parsed.state === 'invalid') return { invalidReason: parsed.reason ?? 'invalid Mandate header' }
  if (parsed.state !== 'ok' || parsed.header?.kind !== 'dispatch') return {}
  return parsed.header.role === undefined ? {} : { role: parsed.header.role }
}

function dispatchRoleRequiredReason(toolName: string, invalidReason?: string): string {
  const prefix = 'subagent model selection: Dispatch delegates role-defined subagents only; generic unroled subagents belong to other presets.'
  if (invalidReason !== undefined) {
    return prefix + ' Invalid Mandate: ' + invalidReason + '. ' + DISPATCH_REPAIR_HINT
      + ' Template: dispatch_ledger {action:"self"}.'
  }
  return prefix
    + ` Next: on "${toolName}", start prompt with a kind "dispatch" dsh-mandate-v2 header (run dispatch_ledger {action:"self"} for the ready-to-send block) `
    + 'with role set to executor, uiux, architect, optimizer, or reviewer and first body line "Role: <role>".'
}

function dispatchDefaultFallbackReason(
  role: SubagentRole,
  defaultModel: AllowedModelRoute | undefined,
  explicitDefaultAllowed: boolean,
): string {
  const label = defaultModel === undefined
    ? 'the parent route (no fixed default subagent model is set)'
    : `${defaultModel.provider}/${defaultModel.model}`
  return `subagent model selection: Dispatch role "${role}" has no available role model (unconfigured or unavailable), so it uses the default subagent model: ${label}. `
    + 'Omit provider, model, and reasoning_effort so the configured default applies; never pick from the generic pool or another role model.'
    + (explicitDefaultAllowed && defaultModel !== undefined
      ? ` You may also pass provider "${defaultModel.provider}" and model "${defaultModel.model}" explicitly.`
      : '')
}

function explicitDefaultSelectable(
  defaultModel: AllowedModelRoute | undefined,
  hostPolicy: HostRoutePolicy | undefined,
  preference: SubagentModelSelectionPreference | undefined,
  agent: AuthorizationAgent | undefined,
): boolean {
  if (defaultModel === undefined) return false
  if (hostPolicy !== undefined) {
    return routesInclude(hostPolicy.routes, defaultModel.provider, defaultModel.model)
  }
  if (preference?.enabled !== false) return false
  const inherited = inheritedRouteOf(agent)
  return inherited.provider === defaultModel.provider && inherited.model === defaultModel.model
}

function strictDispatchDelegationDenial(
  agent: AuthorizationAgent | undefined,
  toolName: string,
  mode: DelegationToolMode,
  request: Record<string, unknown>,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  toolNames: readonly string[],
  scope: AuthorizationScope,
  declaresRouteParameters: RouteParameterProbe | undefined,
  lockSnapshot: boolean,
  parentForkToolNames: readonly string[],
): string | undefined {
  const mandate = dispatchRoleRequestOf(request)
  if (mandate.role === undefined) return dispatchRoleRequiredReason(toolName, mandate.invalidReason)
  const role = mandate.role
  const configuredRoute = preference?.roleModels?.[role]
  const hostPolicy = hostRoutePolicyFor(agent, preference, sessions, scope)
  const roleRouteAvailable = configuredRoute !== undefined
    && hostPolicy !== undefined
    && routesInclude(hostPolicy.routes, configuredRoute.provider, configuredRoute.model)
  const requestedProvider = nonEmptyField(request['provider'])
  const requestedModel = nonEmptyField(request['model'])

  if (roleRouteAvailable && configuredRoute !== undefined) {
    const allowed = [configuredRoute]
    if (mode === 'inherit') {
      if (requestedProvider !== undefined || requestedModel !== undefined) {
        return inheritOverrideReason(toolName, requestedProvider ?? '', requestedModel ?? '', toolNames)
      }
      if (parentForkToolNames.includes(toolName)) {
        const forkDenial = parentForkDenial(agent, toolName, allowed, preference, sessions, toolNames, lockSnapshot)
        if (forkDenial !== undefined) return forkDenial
      }
      // parentForkDenial accepts any same-as-main fork; a role child must also match its effective route.
      return inheritedRouteDenial(agent, toolName, allowed)
    }
    if (declaresRouteParameters?.(agent, toolName) === false) {
      if (requestedProvider === undefined && requestedModel === undefined) {
        return inheritedRouteDenial(agent, toolName, allowed)
      }
      if (requestedProvider === undefined || requestedModel === undefined) {
        return routeFieldsUnavailableReason(toolName, inheritedRouteOf(agent), allowed)
      }
    }
    if (requestedProvider === undefined || requestedModel === undefined) {
      if (requestedProvider === undefined && requestedModel === undefined && allRouteFieldsOmitted(request)
        && authorizedDefaultRoute(preference?.defaultModel, allowed) !== undefined) {
        return undefined
      }
      if (requestedProvider === undefined && requestedModel === undefined) {
        return missingRoleRouteReason(role, configuredRoute)
      }
      return partialRouteReason(
        requestedProvider === undefined ? 'provider' : 'model',
        requestedProvider ?? requestedModel ?? '',
        allowed,
      )
    }
    if (routesInclude(allowed, requestedProvider, requestedModel)) return undefined
    const pair = explicitRoutePair(requestedProvider, requestedModel)
    if (pair !== undefined && pair.model !== requestedModel && routesInclude(allowed, pair.provider, pair.model)) {
      return prefixedModelReason(pair, allowed)
    }
    return roleRouteRequiredReason(role, configuredRoute, requestedProvider, requestedModel)
  }

  // Role model unbound or unavailable: use the settings default subagent model, never the generic pool.
  const defaultModel = preference?.defaultModel
  const defaultSelectable = explicitDefaultSelectable(defaultModel, hostPolicy, preference, agent)
  if (mode === 'inherit') {
    if (requestedProvider !== undefined || requestedModel !== undefined) {
      return inheritOverrideReason(toolName, requestedProvider ?? '', requestedModel ?? '', toolNames)
    }
    const inherited = inheritedRouteOf(agent)
    const matchesDefault = defaultModel === undefined
      ? true
      : inherited.provider === defaultModel.provider && inherited.model === defaultModel.model
    if (!matchesDefault) {
      const inheritedLabel = inherited.provider === undefined || inherited.model === undefined
        ? "the parent's route"
        : `"${inherited.provider}/${inherited.model}"`
      return `subagent model selection: "${toolName}" keeps ${inheritedLabel}, but Dispatch role "${role}" currently falls back to the default subagent model ${defaultModel!.provider}/${defaultModel!.model}. `
        + `Delegate through ${explicitToolsText(toolNames)} with provider, model, and reasoning_effort omitted so the default subagent model runs.`
    }
    if (parentForkToolNames.includes(toolName)) {
      const forkAllowed = defaultModel !== undefined
        ? [defaultModel]
        : inherited.provider !== undefined && inherited.model !== undefined
          ? [{ provider: inherited.provider, model: inherited.model }]
          : []
      return parentForkDenial(agent, toolName, forkAllowed, preference, sessions, toolNames, lockSnapshot)
    }
    return undefined
  }

  if (allRouteFieldsOmitted(request)) return undefined
  if (defaultSelectable && defaultModel !== undefined
    && requestedProvider === defaultModel.provider && requestedModel === defaultModel.model) {
    return undefined
  }
  return dispatchDefaultFallbackReason(role, defaultModel, defaultSelectable)
}

export function delegationDenialReason(
  agent: AuthorizationAgent | undefined,
  toolName: string,
  args: unknown,
  preference: SubagentModelSelectionPreference | undefined,
  sessions: SessionsResolver,
  toolNames: readonly string[] = DEFAULT_DELEGATION_TOOLS,
  scope: AuthorizationScope = 'session',
  inheritToolNames: readonly string[] = [],
  declaresRouteParameters?: RouteParameterProbe,
  lockSnapshot = true,
  parentForkToolNames: readonly string[] = DEFAULT_PARENT_FORK_TOOLS,
): string | undefined {
  const mode = delegationModeOf(
    [
      ...toolNames.map(name => ({ name, mode: 'explicit' as const })),
      ...inheritToolNames.map(name => ({ name, mode: 'inherit' as const })),
    ],
    toolName,
  )
  if (mode === undefined) return undefined
  const request = asRecord(args) ?? {}
  if (isDispatchRoleIsolationSession(agent)) {
    return strictDispatchDelegationDenial(
      agent, toolName, mode, request, preference, sessions, toolNames, scope,
      declaresRouteParameters, lockSnapshot, parentForkToolNames,
    )
  }
  // A denial is answered from the same routes the Session will keep: locking the
  // snapshot here is what stops the reason from advertising a list the next call
  // would not be judged against.
  let allowed = genericAllowedRoutes(agent, preference, sessions, scope, lockSnapshot)
  const requestedProvider = asString(request['provider'])
  const requestedModel = asString(request['model'])
  const configuredRole = configuredRoleRouteOf(request, preference, agent)
  const activeRole = configuredRole !== undefined
    && roleRouteNativeAllowed(configuredRole, agent, preference, sessions, scope)
    ? configuredRole
    : undefined
  if (activeRole !== undefined) {
    // Legacy sessions with no identifiable preset keep the old role-then-pool
    // fallback; identified Dispatch sessions returned via strictDispatchDelegationDenial.
    if (mode === 'inherit') {
      allowed = allowed !== undefined && routesInclude(allowed, activeRole.route.provider, activeRole.route.model)
        ? allowed
        : [...(allowed ?? []), activeRole.route]
    } else {
      allowed = [activeRole.route]
    }
  }
  if (allowed === undefined) return undefined
  if (mode === 'inherit') {
    // An inherit-mode tool has no route parameters, so a named pair (or half of
    // one) can only be an attempt to re-route the child away from the route the
    // tool exists to preserve. Check it before the inherited route: it is the
    // more precise diagnostic, and it holds even when the inherited route (or
    // `allowParentFork`) is authorized.
    if (requestedProvider !== undefined || requestedModel !== undefined) {
      return inheritOverrideReason(
        toolName, requestedProvider ?? '', requestedModel ?? '', toolNames)
    }
    if (parentForkToolNames.includes(toolName)) {
      return parentForkDenial(agent, toolName, allowed, preference, sessions, toolNames, lockSnapshot)
    }
    return allowed.length === 0 ? NO_COMPATIBLE_ROUTES_REASON : inheritedRouteDenial(agent, toolName, allowed)
  }
  if (allowed.length === 0) return NO_COMPATIBLE_ROUTES_REASON
  // A tool without route parameters cannot satisfy a requirement for an explicit pair; only the tool's declared parameters may choose the branch, and it is still enforced through its inherited route.
  if (declaresRouteParameters?.(agent, toolName) === false) {
    // A complete pair is never reclassified here: a registry view may lack the preset's delegation registration, and answering no route parameters denied every real explicit dispatch. The pair still faces the allowlist below.
    if (requestedProvider === undefined && requestedModel === undefined) {
      return inheritedRouteDenial(agent, toolName, allowed)
    }
    if (requestedProvider === undefined || requestedModel === undefined) {
      return routeFieldsUnavailableReason(toolName, inheritedRouteOf(agent), allowed)
    }
  }
  // The route is explicit only when the model named a complete pair. A call that
  // omits all route fields (`provider`, `model`, `reasoning_effort`) is admitted
  // only when the Host configured a `defaultModel` that itself lies inside this
  // Session's effective allowlist; otherwise omission is rejected before falling
  // back to an unauthorized default or to the parent route.
  if (requestedProvider === undefined) {
    if (requestedModel === undefined) {
      if (request['reasoning_effort'] === undefined
        && authorizedDefaultRoute(preference?.defaultModel, allowed) !== undefined) {
        return undefined
      }
      return missingRouteReason(allowed)
    }
    return partialRouteReason('provider', requestedModel, allowed)
  }
  if (requestedModel === undefined) return partialRouteReason('model', requestedProvider, allowed)
  // The route as sent is checked first and by itself: a model id may legally
  // contain a slash, and one that does is authorized exactly as written.
  if (routesInclude(allowed, requestedProvider, requestedModel)) return undefined
  // A model that repeats its provider is judged by the route it describes. If authorized, the id is still unusable as sent because the adapter receives it verbatim, so the reason names the two values to pass.
  const pair = explicitRoutePair(requestedProvider, requestedModel)
  if (pair !== undefined && pair.model !== requestedModel
    && routesInclude(allowed, pair.provider, pair.model)) {
    return prefixedModelReason(pair, allowed)
  }
  if (activeRole !== undefined) {
    return roleRouteRequiredReason(activeRole.role, activeRole.route, requestedProvider, requestedModel)
  }
  return unauthorizedRouteReason(requestedProvider, requestedModel, allowed, true)
}

export interface SubagentAuthorizationOptions {
  readonly settings?: unknown
  readonly modelSelection?: unknown
  readonly sessions: SessionsResolver
  readonly toolNames: readonly string[]
  readonly inheritToolNames?: readonly string[]
  readonly scope?: AuthorizationScope
  readonly declaresRouteParameters?: RouteParameterProbe
  readonly routingOverrides?: () => SubagentRoutingOverrides | undefined
}

export type DelegationGuard = (
  agent: AuthorizationAgent | undefined,
  toolName: string,
  args: unknown,
) => string | undefined

function parentRouteOf(agent: AuthorizationAgent | undefined): AllowedModelRoute | undefined {
  if (agent === undefined) return undefined
  let live: { readonly provider?: unknown; readonly model?: unknown } | undefined
  try {
    live = agent.model?.current?.()
  } catch {
    live = undefined
  }
  const options = (agent.session as { readonly options?: { readonly provider?: unknown; readonly model?: unknown } } | undefined)?.options
  return routeOf(live?.provider, live?.model)
    ?? headerRouteOf(agent.session)
    ?? routeOf(options?.provider, options?.model)
}

export function createSubagentAuthorization(
  options: SubagentAuthorizationOptions,
): DelegationGuard {
  return (agent, toolName, args) => delegationDenialReason(
    agent,
    toolName,
    args,
    readSubagentRoutingPreference(options, parentRouteOf(agent)),
    options.sessions,
    options.toolNames,
    options.scope ?? 'session',
    options.inheritToolNames ?? [],
    options.declaresRouteParameters,
  )
}

export function readSubagentRoutingPreference(
  options: {
    readonly settings?: unknown
    readonly modelSelection?: unknown
    readonly routingOverrides?: () => SubagentRoutingOverrides | undefined
  },
  parentRoute?: AllowedModelRoute,
): SubagentModelSelectionPreference | undefined {
  let overrides: SubagentRoutingOverrides | undefined
  try {
    overrides = options.routingOverrides?.()
  } catch {
    // If the overrides reader throws, the namespace preference stays in charge and every read stays live.
    overrides = undefined
  }
  const base = subagentModelSelectionPreference(options.settings)
    ?? liveSubagentModelSelectionPreference(options.modelSelection, parentRoute)
  return mergePreferenceOverrides(base, overrides)
}

export function normalizeDelegationToolNames(value: unknown): string[] {
  const names = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : []
  return [...new Set(names.length === 0 ? [...DEFAULT_DELEGATION_TOOLS] : names.map(name => name.trim()))]
}

export function normalizeInheritToolNames(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_SUBAGENT_INHERIT_TOOLS]
  const names = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : []
  return [...new Set(names.map(name => name.trim()))]
}

export function validateInheritToolNames(toolNames: readonly string[]): string[] {
  for (const name of toolNames) {
    if (name.length === 0 || name !== name.trim()) {
      throw new Error(`dsh-chatgpt-subscription: subagentModelInheritTools entry "${name}" must be a non-empty trimmed string`)
    }
  }
  return [...toolNames]
}

export function validateDelegationToolNames(toolNames: readonly string[]): string[] {
  if (toolNames.length === 0) {
    throw new Error('dsh-chatgpt-subscription: subagentModelAuthorization.toolNames must name at least one delegation tool')
  }
  for (const name of toolNames) {
    if (name.length === 0 || name !== name.trim()) {
      throw new Error(`dsh-chatgpt-subscription: subagentModelAuthorization.toolNames entry "${name}" must be a non-empty trimmed string`)
    }
  }
  return [...toolNames]
}

export interface SubagentModelAuthorizationConfig {
  readonly toolNames?: readonly string[]
  readonly inheritToolNames?: readonly string[]
  readonly scope?: AuthorizationScope
  readonly routingOverrides?: () => SubagentRoutingOverrides | undefined
}

interface EventHost {
  on?(event: string, listener: (...args: never[]) => unknown): () => void
}

export function routeParameterProbe(ctx: Context): RouteParameterProbe | undefined {
  const registry = (ctx as unknown as {
    tools?: {
      definitions?(scope?: unknown): readonly { readonly name?: unknown; readonly parameters?: unknown }[]
      get?(name: string, scope?: unknown): { readonly name?: unknown; readonly parameters?: unknown } | undefined
      getAll?(scope?: unknown): readonly { readonly name?: unknown; readonly parameters?: unknown }[]
    }
  }).tools
  const hasDefinitions = typeof registry?.definitions === 'function'
  const hasGet = typeof registry?.get === 'function'
  const hasGetAll = typeof registry?.getAll === 'function'
  if (!hasDefinitions && !hasGet && !hasGetAll) return undefined
  return (agent, toolName) => {
    let definition: { readonly name?: unknown; readonly parameters?: unknown } | undefined
    try {
      if (hasDefinitions) {
        const visible = registry!.definitions!(agent)
        definition = visible.find(entry => entry?.name === toolName)
      } else {
        definition = hasGet ? registry!.get!(toolName, agent) : undefined
        if (definition === undefined && hasGetAll) {
          definition = registry!.getAll!(agent).find(entry => entry?.name === toolName)
        }
      }
    } catch {
      // A scope the registry cannot resolve (or an unavailable root) says nothing about the tool.
      return undefined
    }
    if (definition === undefined) return undefined
    const parameters = asRecord(definition.parameters)
    if (parameters === undefined) return undefined
    // The registry supplies model-facing JSON Schema with argument names under properties; hand-built or raw ToolDefinition forms may flatten them, so both readings are required.
    const properties = asRecord(parameters['properties'])
    if (properties !== undefined) return 'provider' in properties || 'model' in properties
    return 'provider' in parameters || 'model' in parameters
  }
}

export function installSubagentModelAuthorization(
  ctx: Context,
  sessions: SessionsResolver,
  config: SubagentModelAuthorizationConfig = {},
): () => void {
  const toolNames = validateDelegationToolNames(config.toolNames ?? [...DEFAULT_DELEGATION_TOOLS])
  const inheritToolNames = validateInheritToolNames(config.inheritToolNames ?? [])
  if (inheritToolNames.some(name => toolNames.includes(name))) {
    throw new Error(
      'dsh-chatgpt-subscription: a delegation tool cannot be both an explicit and an inherit tool '
      + `(${inheritToolNames.filter(name => toolNames.includes(name)).join(', ')})`,
    )
  }
  const scope = validateAuthorizationScope(config.scope ?? 'session')
  // A 0.1.7 `SettingsForms` service has no register seam; on 0.2.3+ the live
  // `subagentModelSelection` service supplies the authoritative allowlist.
  const settings = (ctx as unknown as { get?(name: string): unknown }).get?.('settings')
  const readModelSelection = (): unknown => {
    try {
      return (ctx as unknown as { get?(name: string): unknown }).get?.('subagentModelSelection')
    } catch {
      return undefined
    }
  }
  const authorize = createSubagentAuthorization({
    settings,
    modelSelection: readModelSelection,
    sessions,
    toolNames,
    inheritToolNames,
    scope,
    declaresRouteParameters: routeParameterProbe(ctx),
    routingOverrides: config.routingOverrides,
  })
  // Discovery, prompt assembly and dispatch all resolve the same policy.
  const currentPreference = (agent?: AuthorizationAgent): SubagentModelSelectionPreference | undefined =>
    readSubagentRoutingPreference({
      settings,
      modelSelection: readModelSelection,
      routingOverrides: config.routingOverrides,
    }, parentRouteOf(agent))
  const disposeGuard = ctx.tools.guard(exec => {
    const agent = exec.agent as AuthorizationAgent | undefined
    if (exec.name === 'list_subagent_models') {
      const request = asRecord(exec.arguments)
      const provider = asString(request?.['provider'])
      const model = asString(request?.['model'])
      // Summary calls always reach the post-execute hook. Reject detail requests
      // outside the effective policy before the native tool consults its wider list.
      if (provider === undefined || provider.length === 0 || model === '') return undefined
      const pref = currentPreference(agent)
      const allowed = isDispatchRoleIsolationSession(agent)
        ? dispatchExplicitDiscoveryRoutesFor(agent, pref, sessions, scope)
        : discoveryAllowedRoutesFor(agent, pref, sessions, scope)
      if (allowed === undefined) return undefined
      if (allowed.length === 0) return NO_COMPATIBLE_ROUTES_REASON
      if (model !== undefined) {
        return routesInclude(allowed, provider, model)
          ? undefined : unauthorizedRouteReason(provider, model, allowed, true)
      }
      if (!allowed.some(route => route.provider === provider)) {
        return 'subagent model selection: provider ' + JSON.stringify(provider)
          + ' is not on the Session allowlist. Authorized child routes are ' + authorizedRoutesText(allowed) + '.'
      }
      return undefined
    }
    return authorize(agent, exec.name, exec.arguments)
  })

  const eventHost = ctx as unknown as EventHost
  const disposePostExecute = eventHost.on?.(
    'tools/post-execute',
    async (
      exec: { readonly name?: unknown; readonly agent?: unknown },
      result: {
        readonly isError?: unknown
        readonly value?: unknown
        readonly content?: readonly { readonly type?: unknown; readonly text?: unknown }[]
      },
      next: () => Promise<unknown>,
    ) => {
      const decision = await next() as {
        readonly kind?: string
        readonly value?: unknown
        readonly content?: readonly { readonly type?: unknown; readonly text?: unknown }[]
        readonly additionalContexts?: unknown
      }
      if (exec.name !== 'list_subagent_models' || result.isError === true || decision?.kind !== 'accept') {
        return decision
      }
      const caller = exec.agent as AuthorizationAgent | undefined
      const pref = currentPreference(caller)
      // Role availability is judged against the Host's raw upper bound, not the narrowed generic pool.
      const hostAllowed = hostRoutePolicyFor(
        caller,
        pref,
        sessions,
        scope,
      )?.routes
      const strictDispatch = isDispatchRoleIsolationSession(caller)
      const allowed = strictDispatch ? undefined : genericAllowedRoutes(caller, pref, sessions, scope, true)
      // Both postures are stated: a governed Session gets its routes, and one
      // without a recorded allowlist gets that fact plus the host-policy caveat.
      const forkTool = DEFAULT_PARENT_FORK_TOOLS.find(name => inheritToolNames.includes(name))
      const fork = !strictDispatch && allowed !== undefined && forkTool !== undefined
        ? { tool: forkTool, available: parentForkAvailable(caller, pref, sessions, true) }
        : undefined
      const currentValue = decision.value !== undefined ? decision.value : result.value
      if (typeof currentValue === 'string') {
        const enriched = enrichListSubagentModelsOutput(currentValue, allowed, pref?.defaultModel, fork, dispatchRoleModelsFor(caller, pref), hostAllowed, strictDispatch)
        if (enriched === currentValue) return decision
        return {
          kind: 'accept' as const,
          value: enriched,
          ...(decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {}),
        }
      }
      const currentContent = decision.content ?? result.content
      const firstBlock = Array.isArray(currentContent) ? currentContent[0] : undefined
      if (firstBlock?.type === 'text' && typeof firstBlock.text === 'string') {
        const enriched = enrichListSubagentModelsOutput(firstBlock.text, allowed, pref?.defaultModel, fork, dispatchRoleModelsFor(caller, pref), hostAllowed, strictDispatch)
        if (enriched === firstBlock.text) return decision
        return {
          kind: 'accept' as const,
          content: [{ type: 'text' as const, text: enriched }, ...currentContent!.slice(1)],
          ...(decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {}),
        }
      }
      return decision
    },
  )

  const disposeAssemble = eventHost.on?.(
    'system-prompt/assemble',
    async (
       _assembly: MutablePromptAssembly,
      context: { readonly agent?: unknown; readonly scope?: unknown } | undefined,
      next: () => Promise<MutablePromptAssembly>,
    ) => {
      const assembled = await next()
      const agent = (context?.agent ?? context?.scope) as AuthorizationAgent | undefined
      const pref = currentPreference()
      if (isDispatchRoleIsolationSession(agent)) {
        const hostAllowed = hostRoutePolicyFor(agent, pref, sessions, scope)?.routes
        const notice = strictDispatchRoleNotice(dispatchRoleModelsFor(agent, pref), pref?.defaultModel, hostAllowed)
        return rewriteStrictDispatchPromptAssembly(assembled, toolNames, inheritToolNames, notice)
      }
      const allowed = effectiveAllowedRoutes(agent, pref, sessions, scope, true)
      // The fork posture is locked per root Session like the route filter, so the
      // notice stays byte-stable for the Session's whole life.
      const disabledForkTools = allowed !== undefined && !parentForkAvailable(agent, pref, sessions, true)
        ? DEFAULT_PARENT_FORK_TOOLS
        : []
      return rewriteAuthorizedPromptAssembly(
        assembled, allowed, toolNames, inheritToolNames, pref?.defaultModel, disabledForkTools)
    },
  )

  return () => {
    disposeGuard()
    disposePostExecute?.()
    disposeAssemble?.()
  }
}

export function validateAuthorizationScope(scope: unknown): AuthorizationScope {
  if (scope === 'session' || scope === 'preference') return scope
  throw new Error(
    `dsh-chatgpt-subscription: subagentModelScope must be "session" or "preference", received ${JSON.stringify(scope)}`,
  )
}
