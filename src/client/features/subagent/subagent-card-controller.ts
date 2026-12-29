/** State for the subagent settings card. The form Save writes host limits, model selection and plugin model preferences together; the two swarm limits validate and autosave independently so a tab switch never drops them. */

import { ROUTE_PREFIX } from '../../../compat.ts'
import {
  SUBAGENT_ROLE_IDS,
  type SubagentRole,
  type SubagentRoleModelsDto,
  type SubagentRoleModelsUpdateDto,
} from '../../../shared/contracts.ts'
import type { SnapshotStore } from '../../providers/codex-chatgpt/store.ts'
import {
  DEFAULT_SWARM_LIMITS, isValidSwarmMaxActiveMembers, isValidSwarmMaxDepth,
  type SwarmLimits,
} from '../../../shared/swarm-config.ts'

export const SUBAGENT_LIMITS_NS = 'subagent'

export const SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings'

export const GLOBAL_TARGET = 'default'

/** Browser-side backup key for when the host process has not restarted onto the new preferences route. */
const LOCAL_STORAGE_KEY = 'dsh-chatgpt-subscription:subagent-model-preferences'

export interface SubagentModelRoute {
  provider: string
  model: string
}

export interface SubagentModelCandidate extends SubagentModelRoute {
  /** Opaque id: callers only look it up, never parse it. */
  key: string
  providerName: string
  modelName: string
  available: boolean
  selected: boolean
}

export interface SubagentRoleModelCandidate extends SubagentModelRoute {
  key: string
  providerName: string
  modelName: string
  available: boolean
}

export interface SubagentMainModelGroup {
  provider: string
  providerName: string
  models: Array<{ key: string; model: string; modelName: string; overridden: boolean }>
}

export interface SubagentLimitField {
  value: string
  base: string
  overridden: boolean
  invalid: boolean
}

export interface SubagentSettingsState {
  available: boolean
  writable: boolean
  dirty: boolean
  invalid: boolean
  saving: boolean
  failed: boolean

  maxDepth: SubagentLimitField
  maxActiveSubagents: SubagentLimitField
  swarmMaxActiveMembers: SubagentLimitField
  swarmMaxDepth: SubagentLimitField

  enabled: boolean
  allowParentModel: boolean
  hasHostAllowParentModel: boolean
  defaultModelKey: string | undefined
  defaultModelLocked: boolean
  defaultModelCandidates: readonly SubagentModelCandidate[]
  roleModels: Readonly<Partial<Record<SubagentRole, SubagentModelRoute>>>
  roleModelCandidates: readonly SubagentRoleModelCandidate[]
  activeTarget: string
  defaultCount: number
  overridesByMainModel: Readonly<Record<string, readonly SubagentModelRoute[]>>
  mainModelGroups: readonly SubagentMainModelGroup[]
  orphanMainModels: readonly string[]
  catalogStatus: 'idle' | 'loading' | 'ready' | 'error'
  catalogPartial: boolean
  candidates: readonly SubagentModelCandidate[]
  activeTargetOverridden: boolean
  activeTargetCount: number
  defaultAllowParentFork: boolean
  forkOverridesByMainModel: Readonly<Record<string, boolean>>
  activeTargetAllowParentFork: boolean
  activeTargetForkOverridden: boolean
  /** Targets with no default model in their allowed list are rejected by the dispatch guard when they omit a model, so the UI warns. */
  defaultModelUncovered: readonly string[]
  preferencesStatus: 'idle' | 'loading' | 'ready' | 'error'
}

export type SwarmLimitFieldName = 'maxActiveMembers' | 'maxDepth'

export interface SubagentSettingsActions {
  editLimit: (field: 'maxDepth' | 'maxActiveSubagents', text: string) => void
  resetLimit: (field: 'maxDepth' | 'maxActiveSubagents') => void
  editSwarmLimit: (field: SwarmLimitFieldName, text: string) => void
  resetSwarmLimit: (field: SwarmLimitFieldName) => void
  selectDefaultModel: (key: string | undefined) => void
  selectRoleModel: (role: SubagentRole, key: string | undefined) => void
  toggleEnabled: () => void
  toggleAllowParentModel: () => void
  toggleModel: (key: string) => void
  setProviderModelsSelected: (provider: string, selected: boolean) => void
  toggleAllowParentFork: () => void
  setActiveTarget: (target: string) => void
  resetActiveTarget: () => void
  resetActiveTargetFork: () => void
  retryCatalog: () => void
  save: () => void
  discard: () => void
}

export interface SubagentSettingsInjected extends SubagentSettingsActions {
  store: SnapshotStore<SubagentSettingsState>
}

export interface SubagentCatalogGroup {
  provider: string
  providerName: string
  models: Array<{ id: string; name: string }>
}

export interface SubagentModelPreferences {
  subagentDefaultModels?: SubagentModelRoute[]
  subagentModelsByMainModel?: Record<string, SubagentModelRoute[] | null>
  subagentRoleModels?: SubagentRoleModelsDto
  subagentDefaultAllowParentFork?: boolean
  subagentAllowParentForkByMainModel?: Record<string, boolean | null>
  swarmMaxActiveMembers?: number
  swarmMaxDepth?: number
}

export type SubagentModelPreferencesPatch = Omit<SubagentModelPreferences, 'subagentRoleModels'> & {
  subagentRoleModels?: SubagentRoleModelsUpdateDto
}

export type SubagentFormOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

export interface SubagentFormScope<T> {
  getSnapshot(): {
    status: 'loading' | 'ready' | 'unavailable'
    value: T | undefined
    base: unknown
    user: unknown
    revision: number | undefined
    writable: boolean
  }
  subscribe(listener: () => void): () => void
  mutate?(ops: ReadonlyArray<SubagentFormOp>, expectedRevision?: number): Promise<boolean>
  set?(field: string, value: unknown): Promise<boolean>
}

export interface SubagentConfigForms {
  get<T>(entryId: string): SubagentFormScope<T>
  whileServed?(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void): () => void
}

export interface SubagentLimitsSettings {
  maxDepth?: number
  maxActiveSubagents?: number
}

export interface SubagentModelSelectionSettings {
  enabled?: boolean
  allowedModels?: SubagentModelRoute[]
  allowParentModel?: boolean
  defaultModel?: SubagentModelRoute
}

export interface SubagentSettingsControllerOptions {
  limits?: SubagentFormScope<SubagentLimitsSettings>
  modelSelection?: SubagentFormScope<SubagentModelSelectionSettings>
  loadCatalog?: () => Promise<{ ok: boolean; groups: readonly SubagentCatalogGroup[]; partial?: boolean }>
  loadPreferences?: () => Promise<SubagentModelPreferences | undefined>
  savePreferences?: (patch: SubagentModelPreferencesPatch) => Promise<void>
}

export function routeKey(route: SubagentModelRoute): string {
  return `${route.provider}/${route.model}`
}

/** Split on the FIRST slash: provider and model ids may both contain `/`, matching `list_subagent_models`. */
export function parseRouteKey(key: string): SubagentModelRoute | undefined {
  const cut = key.indexOf('/')
  if (cut <= 0 || cut === key.length - 1) return undefined
  return { provider: key.slice(0, cut), model: key.slice(cut + 1) }
}

function cloneRoute(raw: unknown): SubagentModelRoute | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const route = raw as Record<string, unknown>
  if (typeof route.provider !== 'string' || typeof route.model !== 'string') return undefined
  const provider = route.provider.trim()
  const model = route.model.trim()
  if (provider.length === 0 || model.length === 0) return undefined
  if (provider === 'undefined' || model === 'undefined') return undefined
  return { provider, model }
}

function cloneRoutes(routes: readonly SubagentModelRoute[]): SubagentModelRoute[] {
  const out: SubagentModelRoute[] = []
  const seen = new Set<string>()
  for (const route of routes) {
    const cloned = cloneRoute(route)
    if (cloned === undefined) continue
    const key = routeKey(cloned)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cloned)
  }
  return out
}

function normalizeRoleModels(raw: unknown): Partial<Record<SubagentRole, SubagentModelRoute>> {
  const out: Partial<Record<SubagentRole, SubagentModelRoute>> = {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out
  const record = raw as Record<string, unknown>
  for (const role of SUBAGENT_ROLE_IDS) {
    const route = cloneRoute(record[role])
    if (route !== undefined) out[role] = route
  }
  return out
}

function cloneRoleModels(
  source: Readonly<Partial<Record<SubagentRole, SubagentModelRoute>>>,
): Partial<Record<SubagentRole, SubagentModelRoute>> {
  const out: Partial<Record<SubagentRole, SubagentModelRoute>> = {}
  for (const role of SUBAGENT_ROLE_IDS) {
    const route = source[role]
    if (route !== undefined) out[role] = { provider: route.provider, model: route.model }
  }
  return out
}

function sameRoleModels(
  left: Readonly<Partial<Record<SubagentRole, SubagentModelRoute>>>,
  right: Readonly<Partial<Record<SubagentRole, SubagentModelRoute>>>,
): boolean {
  return SUBAGENT_ROLE_IDS.every(role => sameDefaultModel(left[role], right[role]))
}

/** Host upper bound: generic routes plus Dispatch-only role preferences. */
function nativeAllowedRoutes(
  defaults: readonly SubagentModelRoute[],
  overrides: Readonly<Record<string, readonly SubagentModelRoute[]>>,
  roleModels: Readonly<Partial<Record<SubagentRole, SubagentModelRoute>>> = {},
): SubagentModelRoute[] {
  const roleRoutes = Object.values(roleModels).filter((route): route is SubagentModelRoute => route !== undefined)
  return cloneRoutes([...defaults, ...Object.values(overrides).flat(), ...roleRoutes])
}

function sameDefaultModel(
  left: SubagentModelRoute | undefined,
  right: SubagentModelRoute | undefined,
): boolean {
  return left === undefined || right === undefined
    ? left === right
    : routeKey(left) === routeKey(right)
}

function sameRouteSet(left: readonly SubagentModelRoute[], right: readonly SubagentModelRoute[]): boolean {
  if (left.length !== right.length) return false
  const keys = new Set(right.map(routeKey))
  return left.every(route => keys.has(routeKey(route)))
}

function sameOverrides(
  left: Readonly<Record<string, readonly SubagentModelRoute[]>>,
  right: Readonly<Record<string, readonly SubagentModelRoute[]>>,
): boolean {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key, index) => key === rightKeys[index] && sameRouteSet(left[key] ?? [], right[key] ?? []))
}

function normalizeForkOverrides(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out
  for (const [rawKey, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim()
    if (parseRouteKey(key) === undefined || typeof value !== 'boolean') continue
    out[key] = value
  }
  return out
}

function sameForkOverrides(
  left: Readonly<Record<string, boolean>>,
  right: Readonly<Record<string, boolean>>,
): boolean {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
}

/** Minimal store: `useSyncExternalStore` needs stable references between changes. */
function createStore<T>(initial: T): SnapshotStore<T> & { setState(next: T): void } {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setState: (next: T) => {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

const EMPTY_SNAPSHOT = Object.freeze({
  status: 'unavailable' as const,
  value: undefined,
  base: undefined,
  user: undefined,
  revision: undefined,
  writable: false,
})

const NO_SCOPE: SubagentFormScope<never> = {
  getSnapshot: () => EMPTY_SNAPSHOT,
  subscribe: () => () => {},
}

/** Accepts the host's `{ id, name, models }` and test doubles' `{ provider, providerName, models }`. */
export function normalizeCatalogGroups(rawGroups: readonly unknown[]): SubagentCatalogGroup[] {
  const groups: SubagentCatalogGroup[] = []
  for (const entry of rawGroups) {
    if (typeof entry !== 'object' || entry === null) continue
    const rec = entry as Record<string, unknown>
    const provider = typeof rec['provider'] === 'string' && rec['provider'].trim().length > 0
      ? rec['provider'].trim()
      : (typeof rec['id'] === 'string' && rec['id'].trim().length > 0 ? rec['id'].trim() : '')
    if (provider.length === 0) continue
    const providerName = typeof rec['providerName'] === 'string' && rec['providerName'].trim().length > 0
      ? rec['providerName'].trim()
      : (typeof rec['name'] === 'string' && rec['name'].trim().length > 0 ? rec['name'].trim() : provider)
    const rawModels = Array.isArray(rec['models']) ? rec['models'] : []
    const models: Array<{ id: string; name: string }> = []
    for (const rawModel of rawModels) {
      if (typeof rawModel !== 'object' || rawModel === null) continue
      const mRec = rawModel as Record<string, unknown>
      const id = typeof mRec['id'] === 'string' && mRec['id'].trim().length > 0
        ? mRec['id'].trim()
        : (typeof mRec['model'] === 'string' && mRec['model'].trim().length > 0 ? mRec['model'].trim() : '')
      if (id.length === 0) continue
      const name = typeof mRec['name'] === 'string' && mRec['name'].trim().length > 0
        ? mRec['name'].trim()
        : (typeof mRec['modelName'] === 'string' && mRec['modelName'].trim().length > 0 ? mRec['modelName'].trim() : id)
      models.push({ id, name })
    }
    groups.push({ provider, providerName, models })
  }
  return groups
}

function readLocalBackup(): SubagentModelPreferences | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as SubagentModelPreferences
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return {
      subagentDefaultModels: Array.isArray(parsed.subagentDefaultModels) ? cloneRoutes(parsed.subagentDefaultModels) : [],
      subagentModelsByMainModel: parsed.subagentModelsByMainModel ?? {},
      subagentRoleModels: normalizeRoleModels(parsed.subagentRoleModels),
      subagentDefaultAllowParentFork: parsed.subagentDefaultAllowParentFork === true,
      subagentAllowParentForkByMainModel: normalizeForkOverrides(parsed.subagentAllowParentForkByMainModel),
      ...(isValidSwarmMaxActiveMembers(parsed.swarmMaxActiveMembers) ? { swarmMaxActiveMembers: parsed.swarmMaxActiveMembers } : {}),
      ...(isValidSwarmMaxDepth(parsed.swarmMaxDepth) ? { swarmMaxDepth: parsed.swarmMaxDepth } : {}),
    }
  } catch {
    return undefined
  }
}

function writeLocalBackup(patch: SubagentModelPreferencesPatch): void {
  try {
    if (typeof localStorage === 'undefined') return
    const prev = readLocalBackup()
    const mergedOverrides: Record<string, SubagentModelRoute[] | null> = { ...(prev?.subagentModelsByMainModel ?? {}) }
    for (const [k, v] of Object.entries(patch.subagentModelsByMainModel ?? {})) {
      if (v === null || !Array.isArray(v) || v.length === 0) delete mergedOverrides[k]
      else mergedOverrides[k] = cloneRoutes(v)
    }
    const mergedForkOverrides: Record<string, boolean> = normalizeForkOverrides(prev?.subagentAllowParentForkByMainModel)
    for (const [k, v] of Object.entries(patch.subagentAllowParentForkByMainModel ?? {})) {
      const trimmed = k.trim()
      if (v === null) delete mergedForkOverrides[trimmed]
      else if (typeof v === 'boolean' && parseRouteKey(trimmed) !== undefined) mergedForkOverrides[trimmed] = v
    }
    const mergedRoleModels = normalizeRoleModels(prev?.subagentRoleModels)
    for (const [role, value] of Object.entries(patch.subagentRoleModels ?? {})) {
      if (!SUBAGENT_ROLE_IDS.includes(role as SubagentRole)) continue
      const id = role as SubagentRole
      if (value === null) {
        delete mergedRoleModels[id]
        continue
      }
      const route = cloneRoute(value)
      if (route !== undefined) mergedRoleModels[id] = route
    }
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({
      subagentDefaultModels: Array.isArray(patch.subagentDefaultModels) ? cloneRoutes(patch.subagentDefaultModels) : (prev?.subagentDefaultModels ?? []),
      subagentModelsByMainModel: mergedOverrides,
      subagentRoleModels: mergedRoleModels,
      subagentDefaultAllowParentFork: typeof patch.subagentDefaultAllowParentFork === 'boolean'
        ? patch.subagentDefaultAllowParentFork
        : (prev?.subagentDefaultAllowParentFork === true),
      subagentAllowParentForkByMainModel: mergedForkOverrides,
      ...(isValidSwarmMaxActiveMembers(patch.swarmMaxActiveMembers) ? { swarmMaxActiveMembers: patch.swarmMaxActiveMembers }
        : (prev?.swarmMaxActiveMembers !== undefined ? { swarmMaxActiveMembers: prev.swarmMaxActiveMembers } : {})),
      ...(isValidSwarmMaxDepth(patch.swarmMaxDepth) ? { swarmMaxDepth: patch.swarmMaxDepth }
        : (prev?.swarmMaxDepth !== undefined ? { swarmMaxDepth: prev.swarmMaxDepth } : {})),
    }))
  } catch {
    // ignore storage errors
  }
}

/** Keep the browser fallback in step with loaded preferences so later sparse patches retain every role. */
function rememberLocalPreferences(preferences: SubagentModelPreferences | undefined): SubagentModelPreferences | undefined {
  if (preferences === undefined || typeof localStorage === 'undefined') return preferences
  try {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify({
      subagentDefaultModels: cloneRoutes(preferences.subagentDefaultModels ?? []),
      subagentModelsByMainModel: preferences.subagentModelsByMainModel ?? {},
      subagentRoleModels: normalizeRoleModels(preferences.subagentRoleModels),
      subagentDefaultAllowParentFork: preferences.subagentDefaultAllowParentFork === true,
      subagentAllowParentForkByMainModel: normalizeForkOverrides(preferences.subagentAllowParentForkByMainModel),
      ...(isValidSwarmMaxActiveMembers(preferences.swarmMaxActiveMembers) ? { swarmMaxActiveMembers: preferences.swarmMaxActiveMembers } : {}),
      ...(isValidSwarmMaxDepth(preferences.swarmMaxDepth) ? { swarmMaxDepth: preferences.swarmMaxDepth } : {}),
    }))
  } catch {
    // ignore storage errors
  }
  return preferences
}

export async function readSubagentPreferences(): Promise<SubagentModelPreferences | undefined> {
  const local = readLocalBackup()
  try {
    const response = await fetch(`${ROUTE_PREFIX}/status`, { credentials: 'same-origin' })
    if (!response.ok) return rememberLocalPreferences(local)
    const envelope = await response.json() as { ok?: boolean; value?: { preferences?: SubagentModelPreferences } }
    const preferences = envelope?.value?.preferences
    if (preferences === undefined || preferences === null) return rememberLocalPreferences(local)
    const serverDefaults = Array.isArray(preferences.subagentDefaultModels)
      ? cloneRoutes(preferences.subagentDefaultModels)
      : []
    const serverByMain = preferences.subagentModelsByMainModel ?? {}
    const serverRoleModels = normalizeRoleModels(preferences.subagentRoleModels)
    const serverDefaultFork = preferences.subagentDefaultAllowParentFork === true
    const serverForkByMain = normalizeForkOverrides(preferences.subagentAllowParentForkByMainModel)
    const localSwarmActive = isValidSwarmMaxActiveMembers(local?.swarmMaxActiveMembers) ? local.swarmMaxActiveMembers : undefined
    const localSwarmDepth = isValidSwarmMaxDepth(local?.swarmMaxDepth) ? local.swarmMaxDepth : undefined
    const serverSwarmActive = isValidSwarmMaxActiveMembers(preferences.swarmMaxActiveMembers) ? preferences.swarmMaxActiveMembers : localSwarmActive
    const serverSwarmDepth = isValidSwarmMaxDepth(preferences.swarmMaxDepth) ? preferences.swarmMaxDepth : localSwarmDepth
    if (
      serverDefaults.length === 0
      && Object.keys(serverByMain).length === 0
      && Object.keys(serverRoleModels).length === 0
      && !serverDefaultFork
      && Object.keys(serverForkByMain).length === 0
      && serverSwarmActive === undefined && serverSwarmDepth === undefined
      && local !== undefined
    ) {
      return rememberLocalPreferences(local)
    }
    return rememberLocalPreferences({
      subagentDefaultModels: serverDefaults,
      subagentModelsByMainModel: serverByMain,
      subagentRoleModels: serverRoleModels,
      subagentDefaultAllowParentFork: serverDefaultFork,
      subagentAllowParentForkByMainModel: serverForkByMain,
      ...(serverSwarmActive !== undefined ? { swarmMaxActiveMembers: serverSwarmActive } : {}),
      ...(serverSwarmDepth !== undefined ? { swarmMaxDepth: serverSwarmDepth } : {}),
    })
  } catch {
    return rememberLocalPreferences(local)
  }
}

export async function writeSubagentPreferences(patch: SubagentModelPreferencesPatch): Promise<void> {
  writeLocalBackup(patch)
  const response = await fetch(`${ROUTE_PREFIX}/preferences/update`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const envelope = await response.json().catch(() => undefined) as {
    ok?: boolean
    value?: { subagentRoleModels?: SubagentRoleModelsDto; swarmMaxActiveMembers?: number; swarmMaxDepth?: number }
    error?: { message?: string }
  } | undefined
  if (!response.ok || envelope?.ok === false) {
    throw new Error(envelope?.error?.message ?? 'The deployment rejected the subagent model preferences.')
  }
  const rolePatch = patch.subagentRoleModels
  if (rolePatch !== undefined && Object.keys(rolePatch).length > 0) {
    // A legacy Host can answer ok while silently dropping an unknown field. Require
    // the returned preferences to prove every role set/clear before reporting success.
    if (typeof envelope?.value !== 'object' || envelope.value === null) {
      throw new Error('The deployment did not confirm the subagent role model preferences.')
    }
    const accepted = normalizeRoleModels(envelope.value.subagentRoleModels)
    for (const [role, expected] of Object.entries(rolePatch)) {
      const id = role as SubagentRole
      const expectedRoute = expected === null ? undefined : cloneRoute(expected)
      if (!sameDefaultModel(accepted[id], expectedRoute)) {
        throw new Error('The deployment did not confirm the subagent role model preferences.')
      }
    }
  }
  const expectsSwarm = patch.swarmMaxActiveMembers !== undefined || patch.swarmMaxDepth !== undefined
  if (expectsSwarm) {
    if (typeof envelope?.value !== 'object' || envelope.value === null) {
      throw new Error('The deployment did not confirm the swarm limit preferences.')
    }
    if (patch.swarmMaxActiveMembers !== undefined && envelope.value.swarmMaxActiveMembers !== patch.swarmMaxActiveMembers) {
      throw new Error('The deployment did not confirm the swarm limit preferences.')
    }
    if (patch.swarmMaxDepth !== undefined && envelope.value.swarmMaxDepth !== patch.swarmMaxDepth) {
      throw new Error('The deployment did not confirm the swarm limit preferences.')
    }
  }
}

/** Prefer `remote.models.catalog()` on newer hosts, falling back to `remote.session.modelCatalog()`; both answer the same groups/failures envelope. `remote.models` is read through `ctx.get` because it is not in the static inject list. */
export async function readSubagentCatalog(ctx?: { get?(name: string): unknown }): Promise<{ ok: boolean; groups: SubagentCatalogGroup[]; partial?: boolean }> {
  const unwrap = (answer: unknown): { ok: boolean; groups: SubagentCatalogGroup[]; partial?: boolean } => {
    const envelope = answer as { ok?: boolean; value?: { groups?: unknown[]; failures?: unknown[] } } | undefined
    if (envelope?.ok === true && Array.isArray(envelope.value?.groups)) {
      return {
        ok: true,
        groups: normalizeCatalogGroups(envelope.value.groups),
        partial: (envelope.value.failures?.length ?? 0) > 0,
      }
    }
    return { ok: false, groups: [] }
  }
  const safeGet = (name: string): unknown => {
    try {
      return ctx?.get?.(name)
    } catch {
      return undefined
    }
  }
  try {
    const directModels = safeGet('remote.models') as { catalog?: () => Promise<unknown> } | undefined
    if (typeof directModels?.catalog === 'function') {
      return unwrap(await directModels.catalog())
    }
    const remote = safeGet('remote') as {
      models?: { catalog?: () => Promise<unknown> }
      session?: { modelCatalog?: () => Promise<unknown> }
    } | undefined
    let nestedModels: { catalog?: () => Promise<unknown> } | undefined
    try {
      nestedModels = remote?.models
    } catch {
      nestedModels = undefined
    }
    if (typeof nestedModels?.catalog === 'function') {
      return unwrap(await nestedModels.catalog())
    }
    const directSession = safeGet('remote.session') as { modelCatalog?: () => Promise<unknown> } | undefined
    if (typeof directSession?.modelCatalog === 'function') {
      return unwrap(await directSession.modelCatalog())
    }
    const session = remote?.session
    const call = session?.modelCatalog
    if (typeof call === 'function' && session !== undefined) {
      return unwrap(await call.call(session))
    }
  } catch {
    return { ok: false, groups: [] }
  }
  return { ok: false, groups: [] }
}

function parseLimit(text: string, minimum: number): number | undefined {
  const trimmed = text.trim()
  if (!/^[0-9]+$/.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= minimum && !Object.is(value, -0) ? value : undefined
}

function readNumber(value: unknown, field: string, fallback: number): number {
  if (typeof value !== 'object' || value === null) return fallback
  const raw = (value as Record<string, unknown>)[field]
  return typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : fallback
}

/** Presence alone means the user layer overrides the field. */
function userHas(user: unknown, field: string): boolean {
  return typeof user === 'object' && user !== null && field in (user as Record<string, unknown>)
}

export class SubagentSettingsController {
  private readonly limits: SubagentFormScope<SubagentLimitsSettings>
  private readonly modelSelection: SubagentFormScope<SubagentModelSelectionSettings>
  private readonly loadCatalog: () => Promise<{ ok: boolean; groups: readonly SubagentCatalogGroup[]; partial?: boolean }>
  private readonly loadPreferences: () => Promise<SubagentModelPreferences | undefined>
  private readonly savePreferences: (patch: SubagentModelPreferencesPatch) => Promise<void>
  private readonly store = createStore<SubagentSettingsState>(undefined as unknown as SubagentSettingsState)
  private readonly unsubscribes: Array<() => void> = []

  private preferences: SubagentModelPreferences | undefined
  private preferencesStatus: SubagentSettingsState['preferencesStatus'] = 'idle'
  private catalogGroups: readonly SubagentCatalogGroup[] = []
  private catalogPartial = false
  private catalogStatus: SubagentSettingsState['catalogStatus'] = 'idle'

  private draftDepth: string | undefined
  private draftDepthCleared = false
  private draftActive: string | undefined
  private draftActiveCleared = false
  private draftSwarmActive: string | undefined
  private draftSwarmDepth: string | undefined
  private draftEnabled: boolean | undefined
  private draftAllowParentModel: boolean | undefined
  private draftDefaultModel: SubagentModelRoute | undefined
  private draftDefault: SubagentModelRoute[] | undefined
  private draftOverrides: Record<string, SubagentModelRoute[]> | undefined
  private draftRoleModels: Partial<Record<SubagentRole, SubagentModelRoute>> | undefined
  private draftDefaultFork: boolean | undefined
  private draftForkOverrides: Record<string, boolean> | undefined
  private draftRevision: number | undefined

  private activeTarget: string = GLOBAL_TARGET
  private saving = false
  private failed = false
  private disposed = false
  private catalogGeneration = 0
  private saveGeneration = 0
  private swarmAutoSave: Promise<void> = Promise.resolve()
  private swarmSaveScheduled = false
  private pendingSwarmSave: SwarmLimits | undefined

  /** All dependencies are optional; without them the card is read-only. */
  constructor(options: SubagentSettingsControllerOptions = {}) {
    this.limits = options.limits ?? NO_SCOPE
    this.modelSelection = options.modelSelection ?? NO_SCOPE
    this.loadCatalog = options.loadCatalog ?? (() => Promise.resolve({ ok: false, groups: [] }))
    this.loadPreferences = options.loadPreferences ?? (() => Promise.resolve(undefined))
    this.savePreferences = options.savePreferences ?? (() => Promise.resolve())
    this.unsubscribes.push(this.limits.subscribe(() => { this.publish() }))
    this.unsubscribes.push(this.modelSelection.subscribe(() => { this.publish() }))
    this.publish()
    void this.hydrate()
  }

  /** Stop subscriptions and late save/catalog answers. */
  dispose(): void {
    this.disposed = true
    this.saveGeneration += 1
    this.catalogGeneration += 1
    for (const off of this.unsubscribes.splice(0)) {
      try {
        off()
      } catch {
        // The form is already unloaded: nothing to withdraw.
      }
    }
  }

  refreshCatalog(): void {
    if (this.disposed) return
    void this.loadCatalogOnce()
  }

  resetConnection(): void {
    if (this.disposed) return
    this.saveGeneration += 1
    this.saving = false
    this.clearDraft()
    this.catalogGroups = []
    void this.hydrate()
  }

  inject(): SubagentSettingsInjected {
    return {
      store: this.store,
      editLimit: (field, text) => { this.editLimit(field, text) },
      resetLimit: (field) => { this.resetLimit(field) },
      editSwarmLimit: (field, text) => { this.editSwarmLimit(field, text) },
      resetSwarmLimit: (field) => { this.resetSwarmLimit(field) },
      selectDefaultModel: (key) => { this.selectDefaultModel(key) },
      selectRoleModel: (role, key) => { this.selectRoleModel(role, key) },
      toggleEnabled: () => { this.toggleEnabled() },
      toggleAllowParentModel: () => { this.toggleAllowParentModel() },
      toggleModel: (key) => { this.toggleModel(key) },
      setProviderModelsSelected: (provider, selected) => { this.setProviderModelsSelected(provider, selected) },
      toggleAllowParentFork: () => { this.toggleAllowParentFork() },
      setActiveTarget: (target) => { this.setActiveTarget(target) },
      resetActiveTarget: () => { this.resetActiveTarget() },
      resetActiveTargetFork: () => { this.resetActiveTargetFork() },
      retryCatalog: () => { void this.loadCatalogOnce() },
      save: () => { void this.save() },
      discard: () => { this.discard() },
    }
  }

  /** First paint: read preferences and the catalog in parallel. */
  private async hydrate(): Promise<void> {
    this.preferencesStatus = 'loading'
    this.publish()
    const [preferences] = await Promise.all([this.loadPreferences(), this.loadCatalogOnce()])
    if (this.disposed) return
    if (preferences === undefined) {
      this.preferencesStatus = 'error'
    } else {
      this.preferences = preferences
      this.preferencesStatus = 'ready'
    }
    this.publish()
  }

  private async loadCatalogOnce(): Promise<void> {
    if (this.disposed) return
    this.catalogGeneration += 1
    const generation = this.catalogGeneration
    this.catalogStatus = 'loading'
    this.catalogPartial = false
    this.publish()
    const answer = await this.loadCatalog()
    if (this.disposed || generation !== this.catalogGeneration) return
    if (answer.ok) {
      this.catalogGroups = normalizeCatalogGroups(answer.groups as readonly unknown[])
      this.catalogPartial = answer.partial === true
      this.catalogStatus = 'ready'
    } else {
      this.catalogGroups = []
      this.catalogStatus = 'error'
    }
    this.publish()
  }

private currentEnabled(): boolean {
    return this.modelSelection.getSnapshot().value?.enabled === true
  }

  private hasHostAllowParentModel(): boolean {
    const snapshot = this.modelSelection.getSnapshot()
    return typeof snapshot.value?.allowParentModel === 'boolean' || userHas(snapshot.user, 'allowParentModel')
  }

  private currentAllowParentModel(): boolean {
    return this.modelSelection.getSnapshot().value?.allowParentModel === true
  }

  private currentDefaultModel(): SubagentModelRoute | undefined {
    const raw = this.modelSelection.getSnapshot().value?.defaultModel
    if (typeof raw?.provider !== 'string' || typeof raw?.model !== 'string') return undefined
    const provider = raw.provider.trim()
    const model = raw.model.trim()
    if (provider.length === 0 || model.length === 0 || provider === 'undefined' || model === 'undefined') return undefined
    return { provider, model }
  }

  /** Backward-compatible seed: when preferences have no global list yet, the host's `allowedModels` is the initial default. On DSH >=0.4.1-alpha.1, merge a decoupled `defaultModel` when `allowParentModel` is active. */
  private currentDefault(): SubagentModelRoute[] {
    const stored = this.preferences?.subagentDefaultModels
    // New stores distinguish an explicit empty pool from legacy data with no role field.
    if (Array.isArray(stored) && (stored.length > 0 || this.preferences?.subagentRoleModels !== undefined)) {
      return cloneRoutes(stored)
    }
    const value = this.modelSelection.getSnapshot().value
    const allowed = Array.isArray(value?.allowedModels) ? cloneRoutes(value.allowedModels) : []
    const hostDefault = this.currentDefaultModel()
    if (typeof value?.allowParentModel === 'boolean' && hostDefault !== undefined) {
      return cloneRoutes([...allowed, hostDefault])
    }
    return allowed
  }

  private currentOverrides(): Record<string, SubagentModelRoute[]> {
    const raw = this.preferences?.subagentModelsByMainModel
    const out: Record<string, SubagentModelRoute[]> = {}
    if (raw === undefined || raw === null) return out
    for (const [key, value] of Object.entries(raw)) {
      if (!Array.isArray(value)) continue
      const cloned = cloneRoutes(value)
      if (cloned.length === 0) continue
      out[key] = cloned
    }
    return out
  }

  private currentRoleModels(): Partial<Record<SubagentRole, SubagentModelRoute>> {
    return normalizeRoleModels(this.preferences?.subagentRoleModels)
  }

  private currentDefaultFork(): boolean {
    return this.preferences?.subagentDefaultAllowParentFork === true
  }

  private currentForkOverrides(): Record<string, boolean> {
    return normalizeForkOverrides(this.preferences?.subagentAllowParentForkByMainModel)
  }

private enabled(): boolean {
    return this.draftEnabled ?? this.currentEnabled()
  }

  private allowParentModel(): boolean {
    return this.draftAllowParentModel ?? this.currentAllowParentModel()
  }

  private desiredDefaultModel(): SubagentModelRoute | undefined {
    return this.draftDefault !== undefined ? this.draftDefaultModel : this.currentDefaultModel()
  }

  private defaultRoutes(): SubagentModelRoute[] {
    return cloneRoutes(this.draftDefault ?? this.currentDefault())
  }

  private overrides(): Record<string, SubagentModelRoute[]> {
    const source = this.draftOverrides ?? this.currentOverrides()
    const out: Record<string, SubagentModelRoute[]> = {}
    for (const [key, value] of Object.entries(source)) out[key] = cloneRoutes(value)
    return out
  }

  private roleModels(): Partial<Record<SubagentRole, SubagentModelRoute>> {
    return cloneRoleModels(this.draftRoleModels ?? this.currentRoleModels())
  }

  private hostRoleModels(
    desired: Readonly<Partial<Record<SubagentRole, SubagentModelRoute>>>,
  ): Partial<Record<SubagentRole, SubagentModelRoute>> {
    // Unknown catalogs must not tighten existing access. Once ready, an unavailable
    // role preference stays editable but falls back to the default subagent model
    // instead of re-entering the Host upper bound.
    if (this.catalogStatus !== 'ready') return cloneRoleModels(desired)
    const available = new Set(this.roleModelCandidates().filter(candidate => candidate.available).map(candidate => candidate.key))
    const out: Partial<Record<SubagentRole, SubagentModelRoute>> = {}
    for (const role of SUBAGENT_ROLE_IDS) {
      const route = desired[role]
      if (route !== undefined && available.has(routeKey(route))) out[role] = { provider: route.provider, model: route.model }
    }
    return out
  }

  private defaultAllowParentFork(): boolean {
    return this.draftDefaultFork ?? this.currentDefaultFork()
  }

  private forkOverrides(): Record<string, boolean> {
    return { ...(this.draftForkOverrides ?? this.currentForkOverrides()) }
  }

  private activeAllowParentFork(): boolean {
    if (this.activeTarget === GLOBAL_TARGET) return this.defaultAllowParentFork()
    const own = this.forkOverrides()[this.activeTarget]
    return typeof own === 'boolean' ? own : this.defaultAllowParentFork()
  }

  private activeRoutes(): SubagentModelRoute[] {
    if (this.activeTarget === GLOBAL_TARGET) return this.defaultRoutes()
    const own = this.overrides()[this.activeTarget]
    return own === undefined ? this.defaultRoutes() : cloneRoutes(own)
  }

  private ensureDraft(): void {
    if (this.draftDefault !== undefined) return
    this.draftEnabled = this.currentEnabled()
    this.draftAllowParentModel = this.currentAllowParentModel()
    this.draftDefaultModel = this.currentDefaultModel()
    this.draftDefault = this.currentDefault()
    this.draftOverrides = this.currentOverrides()
    this.draftRoleModels = this.currentRoleModels()
    this.draftDefaultFork = this.currentDefaultFork()
    this.draftForkOverrides = this.currentForkOverrides()
    this.draftRevision = this.modelSelection.getSnapshot().revision
  }

  private clearDraft(): void {
    this.draftDepth = undefined
    this.draftDepthCleared = false
    this.draftActive = undefined
    this.draftActiveCleared = false
    this.draftSwarmActive = undefined
    this.draftSwarmDepth = undefined
    this.draftEnabled = undefined
    this.draftAllowParentModel = undefined
    this.draftDefaultModel = undefined
    this.draftDefault = undefined
    this.draftOverrides = undefined
    this.draftRoleModels = undefined
    this.draftDefaultFork = undefined
    this.draftForkOverrides = undefined
    this.draftRevision = undefined
    this.failed = false
  }

private editLimit(field: 'maxDepth' | 'maxActiveSubagents', text: string): void {
    if (this.saving) return
    if (field === 'maxDepth') {
      this.draftDepth = text
      this.draftDepthCleared = text.trim() === ''
    } else {
      this.draftActive = text
      this.draftActiveCleared = text.trim() === ''
    }
    this.failed = false
    this.publish()
  }

  private resetLimit(field: 'maxDepth' | 'maxActiveSubagents'): void {
    if (this.saving) return
    const snapshot = this.limits.getSnapshot()
    const base = snapshot.base
    const fallback = field === 'maxDepth'
      ? readNumber(base, 'maxDepth', 1)
      : readNumber(base, 'maxActiveSubagents', 8)
    if (field === 'maxDepth') {
      this.draftDepth = String(fallback)
      this.draftDepthCleared = true
    } else {
      this.draftActive = String(fallback)
      this.draftActiveCleared = true
    }
    this.failed = false
    this.publish()
  }

  /** Honeycomb limits live only in this plugin's preferences and never touch the host `subagent` form. */
  private currentSwarmLimits(): SwarmLimits {
    const source = this.preferences
    return {
      maxActiveMembers: isValidSwarmMaxActiveMembers(source?.swarmMaxActiveMembers) ? source!.swarmMaxActiveMembers! : DEFAULT_SWARM_LIMITS.maxActiveMembers,
      maxDepth: isValidSwarmMaxDepth(source?.swarmMaxDepth) ? source!.swarmMaxDepth! : DEFAULT_SWARM_LIMITS.maxDepth,
    }
  }

  private desiredSwarmLimit(field: SwarmLimitFieldName): number {
    const draft = field === 'maxActiveMembers' ? this.draftSwarmActive : this.draftSwarmDepth
    const current = this.currentSwarmLimits()[field]
    if (draft === undefined) return current
    const parsed = parseLimit(draft, 1)
    const valid = parsed !== undefined && (field === 'maxActiveMembers' ? isValidSwarmMaxActiveMembers(parsed) : isValidSwarmMaxDepth(parsed))
    return valid ? parsed : current
  }

  private editSwarmLimit(field: SwarmLimitFieldName, value: string): void {
    if (this.saving) return
    if (field === 'maxActiveMembers') this.draftSwarmActive = value
    else this.draftSwarmDepth = value
    this.failed = false
    this.publish()
    if (!this.swarmLimitField(field).invalid) this.scheduleSwarmAutoSave()
  }

  private resetSwarmLimit(field: SwarmLimitFieldName): void {
    if (this.saving) return
    const fallback = String(DEFAULT_SWARM_LIMITS[field])
    if (field === 'maxActiveMembers') this.draftSwarmActive = fallback
    else this.draftSwarmDepth = fallback
    this.failed = false
    this.publish()
    this.scheduleSwarmAutoSave()
  }

  /** Autosave only the two swarm limits. They sit far above the form's Save button and must survive tab switches and reloads on their own. */
  private scheduleSwarmAutoSave(): void {
    if (this.disposed) return
    const desired: SwarmLimits = {
      maxActiveMembers: this.desiredSwarmLimit('maxActiveMembers'),
      maxDepth: this.desiredSwarmLimit('maxDepth'),
    }
    const current = this.currentSwarmLimits()
    if (desired.maxActiveMembers === current.maxActiveMembers && desired.maxDepth === current.maxDepth) return
    this.pendingSwarmSave = desired
    if (this.swarmSaveScheduled) return
    this.swarmSaveScheduled = true
    this.swarmAutoSave = this.swarmAutoSave
      .then(async () => {
        this.swarmSaveScheduled = false
        await this.commitSwarmLimits()
      })
      .catch(() => {
        this.swarmSaveScheduled = false
        if (!this.disposed) { this.failed = true; this.publish() }
      })
  }

  private async commitSwarmLimits(): Promise<void> {
    if (this.disposed) return
    const target = this.pendingSwarmSave
    if (target === undefined) return
    this.pendingSwarmSave = undefined
    const current = this.currentSwarmLimits()
    const patch: SubagentModelPreferencesPatch = {}
    if (target.maxActiveMembers !== current.maxActiveMembers) patch.swarmMaxActiveMembers = target.maxActiveMembers
    if (target.maxDepth !== current.maxDepth) patch.swarmMaxDepth = target.maxDepth
    if (patch.swarmMaxActiveMembers === undefined && patch.swarmMaxDepth === undefined) return
    try {
      await this.savePreferences(patch)
    } catch {
      if (this.disposed) return
      if (this.pendingSwarmSave === undefined) this.pendingSwarmSave = target
      this.failed = true
      this.publish()
      return
    }
    if (this.disposed) return
    this.preferences = { ...(this.preferences ?? {}), swarmMaxActiveMembers: target.maxActiveMembers, swarmMaxDepth: target.maxDepth }
    if (this.draftSwarmActive?.trim() === String(target.maxActiveMembers)) this.draftSwarmActive = undefined
    if (this.draftSwarmDepth?.trim() === String(target.maxDepth)) this.draftSwarmDepth = undefined
    this.failed = false
    this.publish()
  }

  private swarmLimitField(field: SwarmLimitFieldName): SubagentLimitField {
    const current = this.currentSwarmLimits()[field]
    const fallback = DEFAULT_SWARM_LIMITS[field]
    const draft = field === 'maxActiveMembers' ? this.draftSwarmActive : this.draftSwarmDepth
    const value = draft ?? String(current)
    const parsed = parseLimit(value, 1)
    const invalid = parsed === undefined || !(field === 'maxActiveMembers' ? isValidSwarmMaxActiveMembers(parsed) : isValidSwarmMaxDepth(parsed))
    return { value, base: String(fallback), overridden: draft !== undefined ? value.trim() !== String(fallback) : current !== fallback, invalid }
  }

  private selectDefaultModel(key: string | undefined): void {
    const snapshot = this.modelSelection.getSnapshot()
    if (this.saving || snapshot.status !== 'ready' || !snapshot.writable) return
    if (key === undefined || key === '') {
      this.ensureDraft()
      this.draftDefaultModel = undefined
      this.failed = false
      this.publish()
      return
    }
    const candidate = this.defaultModelCandidates().find(item => item.key === key)
    const route = candidate !== undefined
      ? { provider: candidate.provider, model: candidate.model }
      : parseRouteKey(key)
    if (route === undefined) return
    this.ensureDraft()
    this.draftDefaultModel = route
    this.failed = false
    this.publish()
  }

  private selectRoleModel(role: SubagentRole, key: string | undefined): void {
    const snapshot = this.modelSelection.getSnapshot()
    if (this.saving || snapshot.status !== 'ready' || !snapshot.writable) return
    if (!SUBAGENT_ROLE_IDS.includes(role)) return
    if (key !== undefined && key !== '') {
      const candidate = this.roleModelCandidates().find(item => item.key === key)
      const route = candidate !== undefined
        ? { provider: candidate.provider, model: candidate.model }
        : parseRouteKey(key)
      if (route === undefined) return
      this.ensureDraft()
      const next = cloneRoleModels(this.roleModels())
      next[role] = route
      this.draftRoleModels = next
    } else {
      this.ensureDraft()
      const next = cloneRoleModels(this.roleModels())
      delete next[role]
      this.draftRoleModels = next
    }
    this.failed = false
    this.publish()
  }

  private toggleEnabled(): void {
    const snapshot = this.modelSelection.getSnapshot()
    if (this.saving || snapshot.status !== 'ready' || !snapshot.writable) return
    this.ensureDraft()
    this.draftEnabled = !this.enabled()
    this.failed = false
    if (this.draftEnabled && this.catalogStatus === 'idle') void this.loadCatalogOnce()
    this.publish()
  }

  private toggleAllowParentModel(): void {
    const snapshot = this.modelSelection.getSnapshot()
    if (this.saving || !this.enabled() || snapshot.status !== 'ready' || !snapshot.writable) return
    this.ensureDraft()
    this.draftAllowParentModel = !this.allowParentModel()
    this.failed = false
    this.publish()
  }

  private toggleModel(key: string): void {
    if (this.saving || !this.enabled()) return
    if (this.modelSelection.getSnapshot().status !== 'ready') return
    const lockedDefault = this.desiredDefaultModel()
    if (lockedDefault !== undefined && routeKey(lockedDefault) === key) return
    const route = this.candidates().find(candidate => candidate.key === key)
    if (route === undefined) return
    if (!route.provider || !route.model || route.provider === 'undefined' || route.model === 'undefined') return
    this.ensureDraft()
    const overrides = this.draftOverrides ?? this.currentOverrides()
    if (this.activeTarget === GLOBAL_TARGET) {
      const next = new Map((this.draftDefault ?? this.currentDefault()).map(item => [routeKey(item), item]))
      if (next.has(key)) next.delete(key)
      else next.set(key, { provider: route.provider, model: route.model })
      this.draftDefault = [...next.values()]
    } else {
      const base = overrides[this.activeTarget] ?? this.defaultRoutes()
      const next = new Map(base.map(item => [routeKey(item), item]))
      if (next.has(key)) next.delete(key)
      else next.set(key, { provider: route.provider, model: route.model })
      overrides[this.activeTarget] = [...next.values()]
      this.draftOverrides = overrides
    }
    this.failed = false
    this.publish()
  }

  private setProviderModelsSelected(provider: string, selected: boolean): void {
    if (this.saving || !this.enabled()) return
    if (this.modelSelection.getSnapshot().status !== 'ready') return
    const providerCandidates = this.candidates().filter(candidate => candidate.available && candidate.provider === provider)
    if (providerCandidates.length === 0) return
    const lockedKey = this.desiredDefaultModel() === undefined ? undefined : routeKey(this.desiredDefaultModel()!)
    this.ensureDraft()
    const current = this.activeTarget === GLOBAL_TARGET
      ? (this.draftDefault ?? this.currentDefault())
      : ((this.draftOverrides ?? this.currentOverrides())[this.activeTarget] ?? this.defaultRoutes())
    const next = new Map(current.map(item => [routeKey(item), item]))
    for (const candidate of providerCandidates) {
      if (selected) {
        next.set(candidate.key, { provider: candidate.provider, model: candidate.model })
      } else if (candidate.key !== lockedKey) {
        next.delete(candidate.key)
      }
    }
    if (this.activeTarget === GLOBAL_TARGET) {
      this.draftDefault = [...next.values()]
    } else {
      const overrides = this.draftOverrides ?? this.currentOverrides()
      overrides[this.activeTarget] = [...next.values()]
      this.draftOverrides = overrides
    }
    this.failed = false
    this.publish()
  }

  private setActiveTarget(target: string): void {
    if (this.saving) return
    this.activeTarget = target === '' ? GLOBAL_TARGET : target
    this.publish()
  }

  private toggleAllowParentFork(): void {
    if (this.saving || !this.enabled()) return
    if (this.modelSelection.getSnapshot().status !== 'ready') return
    this.ensureDraft()
    if (this.activeTarget === GLOBAL_TARGET) {
      this.draftDefaultFork = !this.defaultAllowParentFork()
    } else {
      const forkOverrides = this.draftForkOverrides ?? this.currentForkOverrides()
      const current = forkOverrides[this.activeTarget] ?? this.defaultAllowParentFork()
      forkOverrides[this.activeTarget] = !current
      this.draftForkOverrides = forkOverrides
    }
    this.failed = false
    this.publish()
  }

  private resetActiveTargetFork(): void {
    if (this.saving || this.activeTarget === GLOBAL_TARGET) return
    this.ensureDraft()
    const forkOverrides = this.draftForkOverrides ?? this.currentForkOverrides()
    delete forkOverrides[this.activeTarget]
    this.draftForkOverrides = forkOverrides
    this.failed = false
    this.publish()
  }

  private resetActiveTarget(): void {
    if (this.saving || this.activeTarget === GLOBAL_TARGET) return
    this.ensureDraft()
    const overrides = this.draftOverrides ?? this.currentOverrides()
    delete overrides[this.activeTarget]
    this.draftOverrides = overrides
    const forkOverrides = this.draftForkOverrides ?? this.currentForkOverrides()
    delete forkOverrides[this.activeTarget]
    this.draftForkOverrides = forkOverrides
    this.failed = false
    this.publish()
  }

  private discard(): void {
    if (this.saving) return
    this.clearDraft()
    this.publish()
  }

/** Default-model candidates: every catalog model plus saved or drafted routes missing from the catalog. */
  private defaultModelCandidates(): SubagentModelCandidate[] {
    const desired = this.desiredDefaultModel()
    const desiredKey = desired === undefined ? undefined : routeKey(desired)
    const retained = new Map<string, SubagentModelRoute>()
    for (const route of [this.currentDefaultModel(), desired]) {
      if (route !== undefined) retained.set(routeKey(route), route)
    }
    const rows: SubagentModelCandidate[] = []
    for (const group of this.catalogGroups) {
      if (!group.provider || group.provider === 'undefined') continue
      for (const model of group.models) {
        if (!model.id || model.id === 'undefined') continue
        const key = `${group.provider}/${model.id}`
        retained.delete(key)
        rows.push({
          provider: group.provider,
          model: model.id,
          key,
          providerName: group.providerName,
          modelName: model.name,
          available: true,
          selected: desiredKey === key,
        })
      }
    }
    for (const [key, route] of retained) {
      rows.push({
        provider: route.provider,
        model: route.model,
        key,
        providerName: route.provider,
        modelName: route.model,
        available: false,
        selected: desiredKey === key,
      })
    }
    return rows
  }

  /** Catalog models plus saved or drafted role routes that are no longer advertised. */
  private roleModelCandidates(): SubagentRoleModelCandidate[] {
    const retained = new Map<string, SubagentModelRoute>()
    for (const source of [this.currentRoleModels(), this.roleModels()]) {
      for (const role of SUBAGENT_ROLE_IDS) {
        const route = source[role]
        if (route !== undefined) retained.set(routeKey(route), route)
      }
    }
    const rows: SubagentRoleModelCandidate[] = []
    for (const group of this.catalogGroups) {
      if (!group.provider || group.provider === 'undefined') continue
      for (const model of group.models) {
        if (!model.id || model.id === 'undefined') continue
        const key = `${group.provider}/${model.id}`
        retained.delete(key)
        rows.push({
          provider: group.provider,
          model: model.id,
          key,
          providerName: group.providerName,
          modelName: model.name,
          available: true,
        })
      }
    }
    for (const [key, route] of retained) {
      rows.push({
        provider: route.provider,
        model: route.model,
        key,
        providerName: route.provider,
        modelName: route.model,
        available: false,
      })
    }
    return rows
  }

  /** Candidate rows for the current target: catalog, saved and drafted routes. */
  private candidates(): SubagentModelCandidate[] {
    const selected = new Set(this.activeRoutes().map(routeKey))
    const retained = new Map<string, SubagentModelRoute>()
    for (const route of this.activeRoutes()) retained.set(routeKey(route), route)
    for (const route of this.currentDefault()) retained.set(routeKey(route), route)
    for (const list of Object.values(this.overrides())) {
      for (const route of list) retained.set(routeKey(route), route)
    }
    const rows: SubagentModelCandidate[] = []
    for (const group of this.catalogGroups) {
      if (!group.provider || group.provider === 'undefined') continue
      for (const model of group.models) {
        if (!model.id || model.id === 'undefined') continue
        const key = `${group.provider}/${model.id}`
        retained.delete(key)
        rows.push({
          provider: group.provider,
          model: model.id,
          key,
          providerName: group.providerName,
          modelName: model.name,
          available: true,
          selected: selected.has(key),
        })
      }
    }
    for (const [key, route] of retained) {
      if (!route.provider || !route.model || route.provider === 'undefined' || route.model === 'undefined') continue
      rows.push({
        provider: route.provider,
        model: route.model,
        key,
        providerName: route.provider,
        modelName: route.model,
        available: false,
        selected: selected.has(key),
      })
    }
    return rows
  }

  private mainModelGroups(): SubagentMainModelGroup[] {
    const overrides = this.overrides()
    const forkOverrides = this.forkOverrides()
    const groups: SubagentMainModelGroup[] = []
    for (const group of this.catalogGroups) {
      if (!group.provider || group.provider === 'undefined') continue
      const models = group.models
        .filter(model => Boolean(model.id) && model.id !== 'undefined')
        .map(model => {
          const key = `${group.provider}/${model.id}`
          const overridden = overrides[key] !== undefined || forkOverrides[key] !== undefined
          return { key, model: model.id, modelName: model.name, overridden }
        })
      if (models.length > 0) groups.push({ provider: group.provider, providerName: group.providerName, models })
    }
    return groups
  }

  /** Saved primary-model keys the catalog no longer publishes; shown in their own group. */
  private orphanMainModels(): string[] {
    const known = new Set<string>()
    for (const group of this.catalogGroups) {
      for (const model of group.models) known.add(`${group.provider}/${model.id}`)
    }
    const keys = new Set([...Object.keys(this.overrides()), ...Object.keys(this.forkOverrides())])
    return [...keys].filter(key => !known.has(key))
  }

/** One save writes all three stores. */
  private async save(): Promise<void> {
    if (this.disposed || this.saving) return
    await this.swarmAutoSave
    if (this.disposed || this.saving) return
    const state = this.store.getSnapshot()
    if (this.disposed || this.saving || !state.available || !state.writable || !state.dirty || state.invalid) return
    const desiredEnabled = this.enabled()
    const desiredAllowParentModel = this.allowParentModel()
    const desiredDefaultModel = this.desiredDefaultModel()
    const desiredDefault = this.defaultRoutes()
    const desiredOverrides = this.overrides()
    const desiredRoleModels = this.roleModels()
    const desiredSwarmActive = this.desiredSwarmLimit('maxActiveMembers')
    const desiredSwarmDepth = this.desiredSwarmLimit('maxDepth')
    const desiredDefaultFork = this.defaultAllowParentFork()
    const desiredForkOverrides = this.forkOverrides()
    const generation = this.saveGeneration
    this.saving = true
    this.failed = false
    this.publish()
    try {
      // Plugin preferences: default list, per-primary patches (`null` deletes a key), role routes, and fork policy.
      const initial = this.currentOverrides()
      const patch: Record<string, SubagentModelRoute[] | null> = {}
      for (const key of new Set([...Object.keys(initial), ...Object.keys(desiredOverrides)])) {
        const list = desiredOverrides[key]
        patch[key] = list !== undefined && list.length > 0 ? cloneRoutes(list) : null
      }
      const initialFork = this.currentForkOverrides()
      const forkPatch: Record<string, boolean | null> = {}
      for (const key of new Set([...Object.keys(initialFork), ...Object.keys(desiredForkOverrides)])) {
        const flag = desiredForkOverrides[key]
        forkPatch[key] = typeof flag === 'boolean' ? flag : null
      }
      const initialRoleModels = this.currentRoleModels()
      const rolePatch: SubagentRoleModelsUpdateDto = {}
      for (const role of SUBAGENT_ROLE_IDS) {
        const route = desiredRoleModels[role]
        if (sameDefaultModel(initialRoleModels[role], route)) continue
        rolePatch[role] = route === undefined ? null : { provider: route.provider, model: route.model }
      }
      const preferencePatch: SubagentModelPreferencesPatch = {
        subagentDefaultModels: cloneRoutes(desiredDefault),
        subagentModelsByMainModel: patch,
        subagentDefaultAllowParentFork: desiredDefaultFork,
        subagentAllowParentForkByMainModel: forkPatch,
      }
      if (Object.keys(rolePatch).length > 0) preferencePatch.subagentRoleModels = rolePatch
      const initialSwarm = this.currentSwarmLimits()
      if (desiredSwarmActive !== initialSwarm.maxActiveMembers) preferencePatch.swarmMaxActiveMembers = desiredSwarmActive
      if (desiredSwarmDepth !== initialSwarm.maxDepth) preferencePatch.swarmMaxDepth = desiredSwarmDepth
      await this.savePreferences(preferencePatch)
      if (this.disposed || generation !== this.saveGeneration) return
      const nextOverrides: Record<string, SubagentModelRoute[] | null> = {}
      for (const [k, v] of Object.entries(desiredOverrides)) {
        if (v.length > 0) nextOverrides[k] = cloneRoutes(v)
      }
      const nextForkOverrides: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(desiredForkOverrides)) {
        if (typeof v === 'boolean') nextForkOverrides[k] = v
      }
      this.preferences = {
        subagentDefaultModels: cloneRoutes(desiredDefault),
        subagentModelsByMainModel: nextOverrides,
        subagentRoleModels: cloneRoleModels(desiredRoleModels),
        subagentDefaultAllowParentFork: desiredDefaultFork,
        subagentAllowParentForkByMainModel: nextForkOverrides,
        swarmMaxActiveMembers: desiredSwarmActive,
        swarmMaxDepth: desiredSwarmDepth,
      }
      this.preferencesStatus = 'ready'

      // Host allowlist, default model, and optional allowParentModel (DSH >=0.4.1-alpha.1).
      const unionRoutes = nativeAllowedRoutes(desiredDefault, desiredOverrides, this.hostRoleModels(desiredRoleModels))
      const scope = this.modelSelection
      const modelSnapshot = scope.getSnapshot()
      const defaultModelDirty = !sameDefaultModel(this.currentDefaultModel(), desiredDefaultModel)
      const hasAllowParentField = this.hasHostAllowParentModel()
      const allowParentModelDirty = (hasAllowParentField && this.currentAllowParentModel() !== desiredAllowParentModel)
        || (this.draftAllowParentModel !== undefined && desiredAllowParentModel !== this.currentAllowParentModel())
      const modelDirty = this.currentEnabled() !== desiredEnabled
        || !sameRouteSet(modelSnapshot.value?.allowedModels ?? [], unionRoutes)
        || defaultModelDirty
        || allowParentModelDirty
      if (modelDirty && modelSnapshot.status === 'ready') {
        const ops: SubagentFormOp[] = [
          { op: 'set', path: ['enabled'], value: desiredEnabled },
          { op: 'set', path: ['allowedModels'], value: unionRoutes },
          ...(allowParentModelDirty
            ? [{ op: 'set' as const, path: ['allowParentModel'], value: desiredAllowParentModel }]
            : []),
          ...(defaultModelDirty
            ? [desiredDefaultModel === undefined
                ? { op: 'unset' as const, path: ['defaultModel'] }
                : { op: 'set' as const, path: ['defaultModel'], value: { ...desiredDefaultModel } }]
            : []),
        ]
        if (typeof scope.mutate === 'function') {
          const accepted = await scope.mutate(ops, modelSnapshot.revision ?? this.draftRevision)
          if (accepted === false) throw new Error('The deployment rejected the subagent model selection settings.')
        } else if (typeof scope.set === 'function') {
          const ok1 = await scope.set('enabled', desiredEnabled)
          const ok2 = await scope.set('allowedModels', unionRoutes)
          const ok3 = defaultModelDirty
            ? await scope.set('defaultModel', desiredDefaultModel)
            : true
          const ok4 = allowParentModelDirty
            ? await scope.set('allowParentModel', desiredAllowParentModel)
            : true
          if (ok1 === false || ok2 === false || ok3 === false || ok4 === false) {
            throw new Error('The deployment rejected the subagent model selection settings.')
          }
        }
      }

      if (state.maxDepth.invalid || state.maxActiveSubagents.invalid) throw new Error('invalid limits')
      const limitsSnapshot = this.limits.getSnapshot()
      const limitsOps: SubagentFormOp[] = []
      if (this.draftDepthCleared) {
        if (userHas(limitsSnapshot.user, 'maxDepth')) {
          limitsOps.push({ op: 'unset', path: ['maxDepth'] })
        }
      } else if (this.draftDepth !== undefined) {
        const nextDepth = parseLimit(this.draftDepth, 0)
        if (nextDepth !== undefined && nextDepth !== readNumber(limitsSnapshot.value, 'maxDepth', nextDepth)) {
          limitsOps.push({ op: 'set', path: ['maxDepth'], value: nextDepth })
        }
      }
      if (this.draftActiveCleared) {
        if (userHas(limitsSnapshot.user, 'maxActiveSubagents')) {
          limitsOps.push({ op: 'unset', path: ['maxActiveSubagents'] })
        }
      } else if (this.draftActive !== undefined) {
        const nextActive = parseLimit(this.draftActive, 1)
        if (nextActive !== undefined && nextActive !== readNumber(limitsSnapshot.value, 'maxActiveSubagents', nextActive)) {
          limitsOps.push({ op: 'set', path: ['maxActiveSubagents'], value: nextActive })
        }
      }
      if (limitsOps.length > 0 && limitsSnapshot.status === 'ready') {
        if (typeof this.limits.mutate === 'function') {
          const accepted = await this.limits.mutate(limitsOps, limitsSnapshot.revision)
          if (accepted === false) throw new Error('The deployment rejected the subagent limits.')
        } else if (typeof this.limits.set === 'function') {
          for (const op of limitsOps) {
            if (op.op === 'set') await this.limits.set(op.path[0]!, op.value)
          }
        }
      }

      if (this.disposed || generation !== this.saveGeneration) return
      this.saving = false
      this.clearDraft()
      this.publish()
    } catch {
      if (this.disposed || generation !== this.saveGeneration) return
      this.saving = false
      this.failed = true
      this.publish()
    }
  }

private limitField(
    field: 'maxDepth' | 'maxActiveSubagents',
    minimum: number,
    fallback: number,
  ): SubagentLimitField {
    const snapshot = this.limits.getSnapshot()
    const base = readNumber(snapshot.base, field, readNumber(snapshot.value, field, fallback))
    const current = readNumber(snapshot.value, field, fallback)
    const draft = field === 'maxDepth' ? this.draftDepth : this.draftActive
    const cleared = field === 'maxDepth' ? this.draftDepthCleared : this.draftActiveCleared
    const text = cleared ? String(base) : (draft ?? String(current))
    const persistedOverridden = userHas(snapshot.user, field) || base !== current
    const overridden = cleared
      ? false
      : (draft !== undefined ? text.trim() !== '' && text.trim() !== String(base) : persistedOverridden)
    const invalid = cleared ? false : parseLimit(text, minimum) === undefined
    return {
      value: text,
      base: String(base),
      overridden,
      invalid,
    }
  }

  private projection(): SubagentSettingsState {
    const limitsSnapshot = this.limits.getSnapshot()
    const modelSnapshot = this.modelSelection.getSnapshot()
    const limitsAvailable = limitsSnapshot.status === 'ready'
    const modelsAvailable = modelSnapshot.status === 'ready'
    const maxDepth = this.limitField('maxDepth', 0, 1)
    const maxActive = this.limitField('maxActiveSubagents', 1, 8)
    const swarmMaxActiveMembers = this.swarmLimitField('maxActiveMembers')
    const swarmMaxDepth = this.swarmLimitField('maxDepth')
    const desiredSwarmActive = this.desiredSwarmLimit('maxActiveMembers')
    const desiredSwarmDepth = this.desiredSwarmLimit('maxDepth')
    const enabled = this.enabled()
    const allowParentModel = this.allowParentModel()
    const hasHostAllowParentModel = this.hasHostAllowParentModel()
    const desiredDefaultModel = this.desiredDefaultModel()
    const currentDefaultModel = this.currentDefaultModel()
    const desiredDefault = this.defaultRoutes()
    const desiredOverrides = this.overrides()
    const desiredRoleModels = this.roleModels()
    const desiredDefaultFork = this.defaultAllowParentFork()
    const desiredForkOverrides = this.forkOverrides()
    const currentOverrides = this.currentOverrides()
    const currentRoleModels = this.currentRoleModels()
    const currentDefault = this.currentDefault()
    const currentDefaultFork = this.currentDefaultFork()
    const currentForkOverrides = this.currentForkOverrides()

    const hostAllowed = cloneRoutes(modelSnapshot.value?.allowedModels ?? [])
    // The two settings write independently; reopening the card still allows retrying a list the host did not accept.
    const pendingRouteSync = modelsAvailable
      && (this.draftDefault !== undefined || (enabled && this.preferencesStatus === 'ready'))
      && !sameRouteSet(hostAllowed, nativeAllowedRoutes(desiredDefault, desiredOverrides, this.hostRoleModels(desiredRoleModels)))
    const allowParentModelDirty = this.draftAllowParentModel !== undefined
      && this.draftAllowParentModel !== this.currentAllowParentModel()
    const modelsDirty = this.currentEnabled() !== enabled
      || allowParentModelDirty
      || !sameDefaultModel(currentDefaultModel, desiredDefaultModel)
      || !sameRouteSet(currentDefault, desiredDefault)
      || !sameOverrides(currentOverrides, desiredOverrides)
      || currentDefaultFork !== desiredDefaultFork
      || !sameForkOverrides(currentForkOverrides, desiredForkOverrides)
      || pendingRouteSync
    const roleModelsDirty = !sameRoleModels(currentRoleModels, desiredRoleModels)

    const depthPersistedOverridden = userHas(limitsSnapshot.user, 'maxDepth')
    const activePersistedOverridden = userHas(limitsSnapshot.user, 'maxActiveSubagents')
    const depthDirty = this.draftDepthCleared
      ? depthPersistedOverridden
      : (this.draftDepth !== undefined && maxDepth.value !== String(readNumber(limitsSnapshot.value, 'maxDepth', 1)))
    const activeDirty = this.draftActiveCleared
      ? activePersistedOverridden
      : (this.draftActive !== undefined && maxActive.value !== String(readNumber(limitsSnapshot.value, 'maxActiveSubagents', 8)))
    const limitsDirty = depthDirty || activeDirty
    const currentSwarm = this.currentSwarmLimits()
    const swarmDirty = (this.draftSwarmActive !== undefined && this.draftSwarmActive.trim() !== String(currentSwarm.maxActiveMembers))
      || (this.draftSwarmDepth !== undefined && this.draftSwarmDepth.trim() !== String(currentSwarm.maxDepth))

    // Dispatch role models only serve Dispatch role subagents; other presets still need pool routes, parent model, or fork.
    const emptyDefault = desiredDefault.length === 0 && !desiredDefaultFork && !(hasHostAllowParentModel && allowParentModel)
    const emptyOverride = Object.entries(desiredOverrides).some(([target, list]) =>
      list.length === 0 && !(desiredForkOverrides[target] ?? desiredDefaultFork) && !(hasHostAllowParentModel && allowParentModel))
    const invalid = maxDepth.invalid || maxActive.invalid || swarmMaxActiveMembers.invalid || swarmMaxDepth.invalid
      || (enabled && (emptyDefault || emptyOverride))

    const defaultModelUncovered: string[] = []
    if (enabled && desiredDefaultModel !== undefined) {
      const defaultKey = routeKey(desiredDefaultModel)
      const covers = (list: readonly SubagentModelRoute[]): boolean => list.some(route => routeKey(route) === defaultKey)
      if (!covers(desiredDefault)) defaultModelUncovered.push(GLOBAL_TARGET)
      for (const [target, list] of Object.entries(desiredOverrides)) {
        if (!covers(list)) defaultModelUncovered.push(target)
      }
    }

    const activeOverridden = this.activeTarget !== GLOBAL_TARGET && desiredOverrides[this.activeTarget] !== undefined
    const activeForkOverridden = this.activeTarget !== GLOBAL_TARGET && desiredForkOverrides[this.activeTarget] !== undefined
    return {
      available: limitsAvailable || modelsAvailable,
      writable: (limitsAvailable ? limitsSnapshot.writable : true) && (modelsAvailable ? modelSnapshot.writable : true),
      dirty: limitsDirty || swarmDirty || modelsDirty || roleModelsDirty,
      invalid,
      saving: this.saving,
      failed: this.failed,
      maxDepth,
      maxActiveSubagents: maxActive,
      swarmMaxActiveMembers,
      swarmMaxDepth,
      enabled,
      allowParentModel,
      hasHostAllowParentModel,
      defaultModelKey: desiredDefaultModel === undefined ? undefined : routeKey(desiredDefaultModel),
      defaultModelLocked: desiredDefaultModel !== undefined,
      defaultModelCandidates: this.defaultModelCandidates(),
      roleModels: cloneRoleModels(desiredRoleModels),
      roleModelCandidates: this.roleModelCandidates(),
      activeTarget: this.activeTarget,
      defaultCount: desiredDefault.length,
      overridesByMainModel: desiredOverrides,
      mainModelGroups: this.mainModelGroups(),
      orphanMainModels: this.orphanMainModels(),
      catalogStatus: this.catalogStatus,
      catalogPartial: this.catalogPartial,
      candidates: this.candidates(),
      activeTargetOverridden: activeOverridden,
      activeTargetCount: this.activeRoutes().length,
      defaultAllowParentFork: desiredDefaultFork,
      forkOverridesByMainModel: desiredForkOverrides,
      activeTargetAllowParentFork: this.activeAllowParentFork(),
      activeTargetForkOverridden: activeForkOverridden,
      defaultModelUncovered,
      preferencesStatus: this.preferencesStatus,
    }
  }

  private publish(): void {
    if (this.disposed) return
    this.store.setState(this.projection())
  }
}
