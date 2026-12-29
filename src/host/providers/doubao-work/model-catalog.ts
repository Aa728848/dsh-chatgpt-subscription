/**
 * Frozen model catalog for the Doubao Work Cookie line.
 *
 * Authority order is applied per exact wire id: live observation > persisted
 * snapshot > bundled row. The bundled/known rows below are offline evidence,
 * not an online probe. Unknown ids never inherit a tier, window, modality or
 * reasoning ladder from a similar name.
 */

import {
  DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
  DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
  DOUBAO_WORK_REASONING_EFFORT_LEVELS,
  isDoubaoWorkReasoningEffort,
  type DoubaoWorkCatalogSource,
  type DoubaoWorkContextEvidence,
  type DoubaoWorkContextWindowSource,
  type DoubaoWorkModelAvailability,
  type DoubaoWorkModelFactsDto,
  type DoubaoWorkModelIdentity,
  type DoubaoWorkModelOptionDto,
  type DoubaoWorkReasoningEffort,
  type DoubaoWorkReasoningEvidence,
} from '../../../shared/doubao-work-contracts.ts'
import { isRecord } from '../../common/json-utils.ts'
import { DoubaoWorkClient, type DoubaoWorkFetch } from './client.ts'
import type { DoubaoWorkCredentials } from './token-store.ts'
import { BOT_ID } from './types.ts'
import { doubaoWorkText, type DoubaoWorkMessageKey } from './messages.ts'

export type DoubaoWorkModelEntry = DoubaoWorkModelFactsDto

/** Context sizes evidenced by the public Work menu, kept apart from model names. */
export const DOUBAO_WORK_CONTEXT_256K_TOKENS = 256_000
export const DOUBAO_WORK_CONTEXT_300K_TOKENS = 300_000
export const DOUBAO_WORK_CONTEXT_1M_TOKENS = 1_000_000

const MODEL_MENU_SOURCE = 'https://github.com/miaocell/magpie-doubao-work-auth/blob/c48678acb256d1e6f7db332eb5d713a15a0bed87/lib/models.mjs'
const MODEL_MENU_1M_SOURCE = MODEL_MENU_SOURCE + ' (PR #35 context_length_config)'
const OFFICIAL_HELP_SOURCE = 'https://www.doubao.com/work/docs/zh-cn/articles/047323472965-work-task-mode (page updated 2026-12-11)'
const MODEL_ISSUE_SOURCE = 'https://github.com/miaocell/magpie-doubao-work-auth/issues/38'
const WIRE_ID = /^[A-Za-z0-9._:-]{1,256}$/u

type ContextSpec = 'local' | '256k' | '256k-300k' | '256k-1m'
type ReasoningSpec = 'unknown' | 'lite' | 'standard' | 'glm'

interface DoubaoWorkModelSeed {
  id: string
  wireId: string
  name: string
  context: ContextSpec
  reasoning: ReasoningSpec
  availability: DoubaoWorkModelAvailability
  source?: string
  sourceDate?: string | null
  identity?: DoubaoWorkModelIdentity
  reasoningEvidence?: DoubaoWorkReasoningEvidence
  automaticRouting?: boolean
  modelExtraParams?: Readonly<Record<string, unknown>>
}

function contextFacts(spec: ContextSpec): Pick<
  DoubaoWorkModelFactsDto,
  'defaultContextWindow' | 'maxContextWindow' | 'contextWindowOptionKeys' | 'contextWindowDefaultKey' |
  'contextMemoryProfileKey' | 'contextWindowEvidence' | 'contextWindowSource'
> {
  switch (spec) {
    case 'local':
      return {
        defaultContextWindow: DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
        maxContextWindow: DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
        contextWindowOptionKeys: [],
        contextWindowDefaultKey: null,
        contextMemoryProfileKey: null,
        contextWindowEvidence: 'local-budget',
        contextWindowSource: 'local-budget',
      }
    case '256k':
      return {
        defaultContextWindow: DOUBAO_WORK_CONTEXT_256K_TOKENS,
        maxContextWindow: DOUBAO_WORK_CONTEXT_256K_TOKENS,
        contextWindowOptionKeys: ['256k'],
        contextWindowDefaultKey: '256k',
        contextMemoryProfileKey: null,
        contextWindowEvidence: 'menu-snapshot',
        contextWindowSource: 'third-party-menu-snapshot',
      }
    case '256k-300k':
      return {
        defaultContextWindow: DOUBAO_WORK_CONTEXT_256K_TOKENS,
        maxContextWindow: DOUBAO_WORK_CONTEXT_300K_TOKENS,
        contextWindowOptionKeys: ['256k', '300k'],
        contextWindowDefaultKey: '256k',
        contextMemoryProfileKey: null,
        contextWindowEvidence: 'menu-snapshot',
        contextWindowSource: 'third-party-menu-snapshot',
      }
    case '256k-1m':
      return {
        defaultContextWindow: DOUBAO_WORK_CONTEXT_256K_TOKENS,
        maxContextWindow: DOUBAO_WORK_CONTEXT_1M_TOKENS,
        contextWindowOptionKeys: ['256k', '300k', '1m'],
        contextWindowDefaultKey: '256k',
        contextMemoryProfileKey: '1m',
        contextWindowEvidence: 'menu-snapshot',
        contextWindowSource: 'third-party-menu-snapshot',
      }
  }
}

function reasoningFacts(spec: ReasoningSpec): Pick<
  DoubaoWorkModelFactsDto,
  'reasoningEfforts' | 'defaultReasoningEffort' | 'reasoningEvidence'
> {
  switch (spec) {
    case 'unknown':
      return { reasoningEfforts: [], defaultReasoningEffort: null, reasoningEvidence: 'not-disclosed' }
    case 'lite':
      return {
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'high',
        reasoningEvidence: 'menu-snapshot',
      }
    case 'glm':
      return {
        reasoningEfforts: ['low', 'high', 'max'],
        defaultReasoningEffort: 'high',
        reasoningEvidence: 'menu-snapshot',
      }
    case 'standard':
      return {
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultReasoningEffort: 'high',
        reasoningEvidence: 'menu-snapshot',
      }
  }
}

const INVALID_EXTRA = Symbol('invalid-doubao-work-model-extra')

function freezeExtraValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : INVALID_EXTRA
  if (typeof value === 'string') return value.length <= 4096 ? value : INVALID_EXTRA
  if (depth >= 4) return INVALID_EXTRA
  if (Array.isArray(value)) {
    if (value.length > 64) return INVALID_EXTRA
    const out: unknown[] = []
    for (const item of value) {
      const cleaned = freezeExtraValue(item, depth + 1)
      if (cleaned === INVALID_EXTRA) return INVALID_EXTRA
      out.push(cleaned)
    }
    return Object.freeze(out)
  }
  if (!isRecord(value)) return INVALID_EXTRA
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return INVALID_EXTRA
  const entries = Object.entries(value)
  if (entries.length > 64) return INVALID_EXTRA
  const out: Record<string, unknown> = {}
  for (const [key, item] of entries) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key.length > 128) return INVALID_EXTRA
    const cleaned = freezeExtraValue(item, depth + 1)
    if (cleaned === INVALID_EXTRA) return INVALID_EXTRA
    Object.defineProperty(out, key, { value: cleaned, enumerable: true, configurable: true, writable: true })
  }
  return Object.freeze(out)
}

/**
 * Preserve only JSON-shaped, bounded upstream extra parameters. The result is
 * deep-frozen and never mutates the observation supplied by a menu parser.
 */
export function cleanDoubaoWorkModelExtra(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined
  const cleaned = freezeExtraValue(value, 0)
  if (cleaned === INVALID_EXTRA || !isRecord(cleaned)) return undefined
  let serialized: string
  try { serialized = JSON.stringify(cleaned) } catch { return undefined }
  if (serialized === undefined || serialized.length > 16_384) return undefined
  return cleaned as Readonly<Record<string, unknown>>
}

const MODEL_DESCRIPTION_BY_ID: Readonly<Record<string, DoubaoWorkMessageKey>> = {
  auto: 'model.auto.description',
  'seed-lite-7b': 'model.seedLite.description',
  'deepseek-v4-1-flash': 'model.flash.description',
  'kimi-k3-1-pro': 'model.kimiPro.description',
  'kimi-k3-1-pro-highspeed': 'model.kimiProHighspeed.description',
  'kimi-k3': 'model.kimi.description',
  'glm-5-3': 'model.glm53.description',
  'glm-5-3-flash': 'model.glm53Flash.description',
  'deepseek-v4-pro-ga': 'model.deepseekPro.description',
  'doubao-2-1-pro': 'model.doubaoPro.description',
  'glm-5-4': 'model.glm54.description',
  'qwen4-max': 'model.qwen4Max.description',
  'qwen3-8-max': 'model.qwen38Max.description',
  'mimo-v2-6-flash': 'model.mimoFlash.description',
  'mimo-v2-6-pro': 'model.mimoPro.description',
  'minimax-m4': 'model.minimax.description',
}

function descriptionKeyForId(id: string | undefined): DoubaoWorkMessageKey {
  return id === undefined ? 'model.liveDiscovered.description' : MODEL_DESCRIPTION_BY_ID[id] ?? 'model.liveDiscovered.description'
}

function freezeEntry(
  entry: Omit<DoubaoWorkModelFactsDto, 'description'>,
  descriptionKey: DoubaoWorkMessageKey,
): DoubaoWorkModelEntry {
  const frozen = {
    ...entry,
    reasoningEfforts: Object.freeze([...entry.reasoningEfforts]),
    contextWindowOptionKeys: Object.freeze([...entry.contextWindowOptionKeys]),
    modelExtraParams: entry.modelExtraParams,
  } as Omit<DoubaoWorkModelFactsDto, 'description'> & { description?: string }
  Object.defineProperty(frozen, 'description', {
    enumerable: true,
    get: () => doubaoWorkText(descriptionKey),
  })
  return Object.freeze(frozen) as DoubaoWorkModelEntry
}

function buildEntry(seed: DoubaoWorkModelSeed): DoubaoWorkModelEntry {
  const context = contextFacts(seed.context)
  const reasoning = reasoningFacts(seed.reasoning)
  const identity = seed.identity ?? 'exact'
  const source = seed.source ?? (seed.context === '256k-1m' ? MODEL_MENU_1M_SOURCE : MODEL_MENU_SOURCE)
  return freezeEntry({
    id: seed.id,
    wireId: seed.wireId,
    name: seed.name,
    identity,
    availability: seed.availability,
    automaticRouting: seed.automaticRouting ?? identity === 'dynamic-route',
    ...context,
    defaultMaxTokens: DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
    maxOutputTokens: DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
    upstreamMaxOutputTokens: null,
    maxOutputEvidence: 'local-budget',
    ...reasoning,
    reasoningEvidence: seed.reasoningEvidence ?? reasoning.reasoningEvidence,
    modelExtraParams: cleanDoubaoWorkModelExtra(seed.modelExtraParams ?? {}) ?? {},
    thinkingDisableable: false,
    supportsImages: false,
    nativeInputModalities: 'not-disclosed',
    supportsTools: false,
    toolCalling: 'prompt-simulated',
    supportsReasoningStream: true,
    historicalReasoningReplay: 'disabled-unverified',
    promptCache: 'unverified',
    structuredOutput: 'not-disclosed',
    source,
    sourceDate: seed.sourceDate ?? null,
  }, descriptionKeyForId(seed.id))
}

/** The nine entries of the observed fallback menu, in display order. */
const BUNDLED_SEEDS: readonly DoubaoWorkModelSeed[] = [
  {
    id: 'auto', wireId: '9', name: '自动', context: 'local', reasoning: 'unknown',
    identity: 'dynamic-route', availability: 'bundled',
  },
  {
    id: 'seed-lite-7b', wireId: 'seed-lite-7b', name: '豆包 2.1 Lite', context: '256k', reasoning: 'lite',
    availability: 'bundled',
  },
  {
    id: 'deepseek-v4-1-flash', wireId: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash',
    context: '256k-1m', reasoning: 'standard', availability: 'bundled',
  },
  {
    id: 'kimi-k3-1-pro', wireId: 'person-kimi-k3-1-pro-261111', name: 'Kimi K3.1 Pro',
    context: '256k-1m', reasoning: 'standard', availability: 'bundled',
  },
  {
    id: 'kimi-k3-1-pro-highspeed', wireId: 'person-kimi-k3-1-pro-highspeed-261111', name: 'Kimi K3.1 Pro 高速',
    context: '256k-1m', reasoning: 'standard', availability: 'bundled',
  },
  {
    id: 'kimi-k3', wireId: 'person-kimi-k3-261111', name: 'Kimi K3',
    context: '256k-1m', reasoning: 'standard', availability: 'bundled',
  },
  {
    id: 'glm-5-3', wireId: 'person-glm-5-3-261111', name: 'GLM 5.3',
    context: '256k-1m', reasoning: 'glm', availability: 'bundled',
  },
  {
    id: 'glm-5-3-flash', wireId: 'person-glm-5-3-flash-261111', name: 'GLM 5.3 Flash',
    context: '256k-1m', reasoning: 'glm', availability: 'bundled',
  },
  {
    id: 'deepseek-v4-pro-ga', wireId: 'person-deepseek-v4-pro-ga-260813', name: 'DeepSeek V4 Pro',
    context: '256k-1m', reasoning: 'standard', availability: 'bundled',
  },
]

/**
 * Known exact rows that are account-dependent or were observed in other menus.
 * They are not offered by the bundled fallback until a live menu or snapshot
 * names them, but they still receive their exact facts when they appear.
 */
const OPTIONAL_SEEDS: readonly DoubaoWorkModelSeed[] = [
  {
    id: 'doubao-2-1-pro', wireId: '5', name: '豆包 2.1 Pro', context: '256k', reasoning: 'lite',
    availability: 'upgrade-required', reasoningEvidence: 'official-help',
    source: OFFICIAL_HELP_SOURCE + ' + ' + MODEL_MENU_SOURCE, sourceDate: '2026-12-11',
  },
  {
    id: 'glm-5-4', wireId: 'person-glm-5-4', name: 'GLM 5.4', context: '256k-1m', reasoning: 'unknown',
    availability: 'live-discovered',
  },
  {
    id: 'qwen4-max', wireId: 'person-qwen4-max', name: 'Qwen 4 Max', context: '256k-1m', reasoning: 'unknown',
    availability: 'live-discovered',
  },
  {
    id: 'qwen3-8-max', wireId: 'person-qwen3-8-max', name: 'Qwen 3.8 Max', context: '256k-300k', reasoning: 'unknown',
    availability: 'live-discovered',
  },
  {
    id: 'mimo-v2-6-flash', wireId: 'person-mimo-v2-6-flash', name: 'MiMo V2.6 Flash', context: '256k-1m', reasoning: 'unknown',
    availability: 'live-discovered',
  },
  {
    id: 'mimo-v2-6-pro', wireId: 'person-mimo-v2-6-pro', name: 'MiMo V2.6 Pro', context: '256k-300k', reasoning: 'unknown',
    availability: 'live-discovered',
  },
  {
    id: 'minimax-m4', wireId: 'person-minimax-m4', name: 'MiniMax M4', context: 'local', reasoning: 'unknown',
    availability: 'live-discovered', source: MODEL_ISSUE_SOURCE,
  },
]

export const DOUBAO_WORK_FALLBACK_MODELS: readonly DoubaoWorkModelEntry[] = Object.freeze(BUNDLED_SEEDS.map(buildEntry))
export const DOUBAO_WORK_KNOWN_OPTIONAL_MODELS: readonly DoubaoWorkModelEntry[] = Object.freeze(OPTIONAL_SEEDS.map(buildEntry))
export const DOUBAO_WORK_KNOWN_MODELS: readonly DoubaoWorkModelEntry[] = Object.freeze([
  ...DOUBAO_WORK_FALLBACK_MODELS,
  ...DOUBAO_WORK_KNOWN_OPTIONAL_MODELS,
])
export const DOUBAO_WORK_FALLBACK_MODEL_IDS: readonly string[] = Object.freeze(DOUBAO_WORK_FALLBACK_MODELS.map((model) => model.id))
export const DOUBAO_WORK_DEFAULT_VISIBLE_MODEL_IDS: readonly string[] = Object.freeze([...DOUBAO_WORK_FALLBACK_MODEL_IDS])
export const DOUBAO_WORK_KNOWN_MODEL_IDS: readonly string[] = Object.freeze(DOUBAO_WORK_KNOWN_MODELS.map((model) => model.id))

function cleanText(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function cleanOptionKeys(value: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const raw of value) {
    const key = raw.trim()
    if (!/^[a-z0-9][a-z0-9._-]{0,15}$/i.test(key) || seen.has(key)) continue
    seen.add(key)
  }
  return [...seen].slice(0, 16)
}

function cleanEfforts(value: readonly string[]): DoubaoWorkReasoningEffort[] {
  const seen = new Set<DoubaoWorkReasoningEffort>()
  for (const raw of value) {
    if (isDoubaoWorkReasoningEffort(raw)) seen.add(raw)
  }
  return [...seen]
}

/**
 * A menu observation. Omitted fields mean 'not captured', not 'false' or zero.
 * Exact known rows keep their bundled facts for omitted fields; unknown rows use
 * the conservative local budget and inherit no image/tool/replay capability.
 */
export interface DoubaoWorkModelObservation {
  wireId: string
  name?: string
  defaultContextWindow?: number
  maxContextWindow?: number
  contextWindowOptionKeys?: readonly string[]
  contextWindowDefaultKey?: string | null
  contextMemoryProfileKey?: string | null
  modelExtraParams?: Readonly<Record<string, unknown>>
  /** Raw menu-item extra alias; persisted and sent unchanged as model_extra_params. */
  extra?: Readonly<Record<string, unknown>>
  contextWindowEvidence?: DoubaoWorkContextEvidence
  /** Persisted rows carry their own provenance; live observations omit it. */
  contextWindowSource?: DoubaoWorkContextWindowSource
  reasoningEfforts?: readonly string[]
  defaultReasoningEffort?: string | null
  reasoningEvidence?: DoubaoWorkReasoningEvidence
}

export function doubaoWorkModelFromLive(observation: DoubaoWorkModelObservation): DoubaoWorkModelEntry {
  const wireId = observation.wireId.trim()
  if (!WIRE_ID.test(wireId)) throw new Error(doubaoWorkText('model.wireIdInvalid'))
  const known = DOUBAO_WORK_KNOWN_MODELS.find((model) => model.wireId === wireId)
  const seenDefault = positiveInteger(observation.defaultContextWindow)
  const seenMax = positiveInteger(observation.maxContextWindow)
  const effectiveMax = Math.max(seenMax ?? known?.maxContextWindow ?? known?.defaultContextWindow ?? DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW,
    seenDefault ?? known?.defaultContextWindow ?? DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW)
  const defaultContextWindow = Math.min(seenDefault ?? known?.defaultContextWindow ?? effectiveMax, effectiveMax)
  const contextWindowOptionKeys = observation.contextWindowOptionKeys === undefined
    ? known?.contextWindowOptionKeys ?? []
    : cleanOptionKeys(observation.contextWindowOptionKeys)
  const requestedDefaultKey = observation.contextWindowDefaultKey === undefined
    ? known?.contextWindowDefaultKey ?? null
    : observation.contextWindowDefaultKey
  const contextWindowDefaultKey = requestedDefaultKey !== null && contextWindowOptionKeys.includes(requestedDefaultKey)
    ? requestedDefaultKey
    : null
  const contextMemoryProfileKey = observation.contextMemoryProfileKey === undefined
    ? known?.contextMemoryProfileKey ?? null
    : observation.contextMemoryProfileKey === null ? null : cleanText(observation.contextMemoryProfileKey, 32) || null
  const reasoningEfforts = observation.reasoningEfforts === undefined
    ? known?.reasoningEfforts ?? []
    : cleanEfforts(observation.reasoningEfforts)
  const proposedDefaultEffort = observation.defaultReasoningEffort === undefined
    ? known?.defaultReasoningEffort ?? null
    : observation.defaultReasoningEffort
  const defaultReasoningEffort = proposedDefaultEffort !== null
    && isDoubaoWorkReasoningEffort(proposedDefaultEffort)
    && reasoningEfforts.includes(proposedDefaultEffort)
    ? proposedDefaultEffort
    : null
  const seenContext = seenDefault !== undefined || seenMax !== undefined
  const seenReasoning = observation.reasoningEfforts !== undefined || observation.defaultReasoningEffort !== undefined
  const identity = known?.identity ?? 'unknown'
  const rawExtra = observation.modelExtraParams ?? observation.extra
    ?? known?.modelExtraParams ?? {}
  const modelExtraParams = cleanDoubaoWorkModelExtra(rawExtra)
  if (modelExtraParams === undefined) throw new Error(doubaoWorkText('model.extraInvalid'))
  const contextWindowEvidence = observation.contextWindowEvidence
    ?? (seenContext ? 'menu-snapshot' : known?.contextWindowEvidence ?? 'local-budget')
  const contextWindowSource = observation.contextWindowSource
    ?? (seenContext ? 'official-live-menu' : known?.contextWindowSource ?? 'local-budget')
  const reasoningEvidence = observation.reasoningEvidence
    ?? (seenReasoning ? 'menu-snapshot' : known?.reasoningEvidence ?? 'not-disclosed')
  return freezeEntry({
    id: known?.id ?? wireId,
    wireId,
    name: cleanText(observation.name ?? '', 200) || known?.name || wireId,
    identity,
    availability: known?.availability ?? 'live-discovered',
    automaticRouting: known?.automaticRouting ?? false,
    defaultContextWindow,
    maxContextWindow: effectiveMax,
    contextWindowOptionKeys,
    contextWindowDefaultKey,
    contextMemoryProfileKey,
    modelExtraParams,
    contextWindowEvidence,
    contextWindowSource,
    defaultMaxTokens: DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
    maxOutputTokens: DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
    upstreamMaxOutputTokens: null,
    maxOutputEvidence: 'local-budget',
    reasoningEfforts,
    defaultReasoningEffort,
    reasoningEvidence,
    thinkingDisableable: false,
    supportsImages: false,
    nativeInputModalities: 'not-disclosed',
    supportsTools: false,
    toolCalling: 'prompt-simulated',
    supportsReasoningStream: true,
    historicalReasoningReplay: 'disabled-unverified',
    promptCache: 'unverified',
    structuredOutput: 'not-disclosed',
    source: known?.source ?? 'live menu observation',
    sourceDate: known?.sourceDate ?? null,
  }, descriptionKeyForId(known?.id))
}

/** The verified brief_list entry that carries the Work model menu. */
const MODEL_MENU_DEEP_THINKING_ENTRY = 'deep-thinking'

const MODEL_MENU_EFFORT_BY_LEVEL = new Map<number, DoubaoWorkReasoningEffort>(
  Object.entries(DOUBAO_WORK_REASONING_EFFORT_LEVELS).map(([effort, level]) =>
    [level, effort as DoubaoWorkReasoningEffort]),
)
const MODEL_MENU_CONTEXT_TOKENS_BY_KEY = new Map<string, number>([
  ['256k', DOUBAO_WORK_CONTEXT_256K_TOKENS],
  ['300k', DOUBAO_WORK_CONTEXT_300K_TOKENS],
  ['1m', DOUBAO_WORK_CONTEXT_1M_TOKENS],
])

function normalizedMenuIdentifier(value: string): string {
  return value.trim().toLowerCase().replaceAll('_', '-')
}

function namesDeepThinkingEntry(entry: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(entry)) {
    if (normalizedMenuIdentifier(key) === MODEL_MENU_DEEP_THINKING_ENTRY) return true
    if (typeof value === 'string' && normalizedMenuIdentifier(value) === MODEL_MENU_DEEP_THINKING_ENTRY) return true
  }
  return false
}

function entryMenuConf(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!isRecord(entry.active_switch_conf)) return undefined
  const menu = entry.active_switch_conf.menu_conf_v2
  return isRecord(menu) ? menu : undefined
}

/** Find only the active-switch menu attached to the verified deep-thinking entry. */
function findMenuConf(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): Record<string, unknown> | undefined {
  if (depth > 8 || typeof value !== 'object' || value === null || seen.has(value)) return undefined
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findMenuConf(item, seen, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (!isRecord(value)) return undefined
  if (namesDeepThinkingEntry(value)) {
    const observed = entryMenuConf(value)
    if (observed !== undefined) return observed
  }
  for (const [key, child] of Object.entries(value)) {
    if (normalizedMenuIdentifier(key) !== MODEL_MENU_DEEP_THINKING_ENTRY || !isRecord(child)) continue
    const observed = entryMenuConf(child)
    if (observed !== undefined) return observed
  }
  for (const child of Object.values(value)) {
    if (typeof child !== 'object' || child === null) continue
    const found = findMenuConf(child, seen, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function workModeMenuItems(menu: Record<string, unknown>): readonly unknown[] | undefined {
  const modes = isRecord(menu.mode_list) && Array.isArray(menu.mode_list.item_list)
    ? menu.mode_list.item_list : undefined
  if (modes === undefined) return undefined
  for (const mode of modes) {
    if (!isRecord(mode) || mode.default_conversation_mode !== 'office') continue
    if (!isRecord(mode.model_list) || !Array.isArray(mode.model_list.item_list)) continue
    if (mode.model_list.item_list.length > 0) return mode.model_list.item_list
  }
  return undefined
}

function menuLevel(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function menuEffort(level: unknown): DoubaoWorkReasoningEffort | undefined {
  const numeric = menuLevel(level)
  return numeric === undefined ? undefined : MODEL_MENU_EFFORT_BY_LEVEL.get(numeric)
}

function menuObservationFromItem(
  item: Record<string, unknown>,
  knownWireIds: ReadonlySet<string>,
): DoubaoWorkModelObservation | undefined {
  if (isRecord(item.subscribe_config) && item.subscribe_config.need_upgrade === true) return undefined
  if (typeof item.model_item_key !== 'string' || item.model_item_key.trim() === '') return undefined
  if (Array.isArray(item.conversation_mode_list) && item.conversation_mode_list.length > 0
    && !item.conversation_mode_list.includes('office')) return undefined
  const wireId = item.model_item_key.trim()
  const known = knownWireIds.has(wireId)
  const extra = isRecord(item.model_extra_params) ? item.model_extra_params
    : isRecord(item.extra) ? item.extra : undefined
  const contextConfig = isRecord(item.context_length_config) ? item.context_length_config : undefined
  const contextOptions = contextConfig !== undefined && Array.isArray(contextConfig.option_list)
    ? contextConfig.option_list : []
  const contextWindowOptionKeys: string[] = []
  for (const option of contextOptions) {
    if (!isRecord(option) || typeof option.key !== 'string' || option.key.trim() === '') continue
    const key = option.key.trim()
    if (!contextWindowOptionKeys.includes(key)) contextWindowOptionKeys.push(key)
  }
  const contextSizes = contextWindowOptionKeys
    .map(key => MODEL_MENU_CONTEXT_TOKENS_BY_KEY.get(key.toLowerCase()))
    .filter((size): size is number => size !== undefined)
  const explicitDefaultOption = contextOptions.find(option => isRecord(option)
    && (option.is_default === true || option.default === true)
    && typeof option.key === 'string')
  const requestedDefaultKey = typeof contextConfig?.default_key === 'string'
    ? contextConfig.default_key.trim()
    : isRecord(explicitDefaultOption) && typeof explicitDefaultOption.key === 'string'
      ? explicitDefaultOption.key.trim() : ''
  const contextWindowDefaultKey = contextWindowOptionKeys.includes(requestedDefaultKey) ? requestedDefaultKey : null
  const defaultContextWindow = contextWindowDefaultKey === null ? undefined
    : MODEL_MENU_CONTEXT_TOKENS_BY_KEY.get(contextWindowDefaultKey.toLowerCase())
  const reasoningConfig = isRecord(item.reasoning_effort_config) ? item.reasoning_effort_config : undefined
  const reasoningOptions = reasoningConfig !== undefined && Array.isArray(reasoningConfig.option_list)
    ? reasoningConfig.option_list : undefined
  const reasoningEfforts: DoubaoWorkReasoningEffort[] = []
  if (reasoningOptions !== undefined) {
    for (const option of reasoningOptions) {
      if (!isRecord(option)) continue
      const effort = menuEffort(option.level)
      if (effort !== undefined && !reasoningEfforts.includes(effort)) reasoningEfforts.push(effort)
    }
  }
  const defaultReasoningEffort = menuEffort(reasoningConfig?.default_level)
  return {
    wireId,
    ...(typeof item.name === 'string' && item.name.trim() !== '' ? { name: item.name.trim() } : {}),
    ...(contextWindowOptionKeys.length > 0 ? {
      contextWindowOptionKeys,
      ...(contextSizes.length > 0 ? { maxContextWindow: Math.max(...contextSizes) } : {}),
      ...(defaultContextWindow !== undefined
        ? { defaultContextWindow }
        : !known && contextSizes.length > 0 ? { defaultContextWindow: DOUBAO_WORK_CONSERVATIVE_CONTEXT_WINDOW } : {}),
      contextWindowDefaultKey,
      contextMemoryProfileKey: contextWindowOptionKeys.some(key => key.toLowerCase() === '1m') ? '1m' : null,
    } : {}),
    ...(extra === undefined ? {} : { modelExtraParams: extra }),
    ...(reasoningOptions === undefined ? {} : { reasoningEfforts }),
    ...(defaultReasoningEffort !== undefined && reasoningEfforts.includes(defaultReasoningEffort)
      ? { defaultReasoningEffort } : {}),
  }
}

/**
 * Parse the verified POST /alice/slot/action_bar_v3/brief_list response:
 * data.entry_list → deep-thinking → active_switch_conf.menu_conf_v2 → office mode.
 * Only explicitly captured option lists, extras and reasoning levels enter facts;
 * an unknown model never receives 1M context from its name or total_window_size.
 */
export function parseDoubaoWorkModelMenu(payload: unknown): readonly DoubaoWorkModelEntry[] | undefined {
  const menu = findMenuConf(payload)
  const items = menu === undefined ? undefined : workModeMenuItems(menu)
  if (items === undefined) return undefined
  const knownWireIds = new Set(DOUBAO_WORK_KNOWN_MODELS.map(model => model.wireId))
  const entries: DoubaoWorkModelEntry[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!isRecord(item)) continue
    const observation = menuObservationFromItem(item, knownWireIds)
    if (observation === undefined || seen.has(observation.wireId)) continue
    try {
      entries.push(doubaoWorkModelFromLive(observation))
      seen.add(observation.wireId)
    } catch { /* Skip one malformed menu row and keep the rest. */ }
  }
  return entries.length === 0 ? undefined : Object.freeze(entries)
}

export interface DoubaoWorkModelMenuReadOptions {
  readonly client?: DoubaoWorkClient
  readonly fetchFn?: DoubaoWorkFetch
  readonly signal?: AbortSignal
}

/** Read the production Work model menu through the verified Cookie control protocol. */
export async function readDoubaoWorkModelMenu(
  credentials: DoubaoWorkCredentials,
  options: DoubaoWorkModelMenuReadOptions = {},
): Promise<readonly DoubaoWorkModelEntry[]> {
  const client = options.client ?? new DoubaoWorkClient({
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
  const payload = await client.postControl(credentials, 'modelMenu', {
    bot_id: BOT_ID,
    language_code: 'zh',
  }, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const entries = parseDoubaoWorkModelMenu(payload)
  if (entries === undefined || entries.length === 0) {
    throw new Error(doubaoWorkText('routes.catalogUnavailable'))
  }
  return entries
}
/** Conservative synthetic entry for an id with no exact catalog evidence. */
function unknownModel(id: string): DoubaoWorkModelEntry {
  return freezeEntry({
    id: id || 'unknown',
    wireId: id || 'unknown',
    name: id || 'Unknown model',
    identity: 'unknown',
    availability: 'unknown',
    automaticRouting: false,
    ...contextFacts('local'),
    defaultMaxTokens: DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
    maxOutputTokens: DOUBAO_WORK_CONSERVATIVE_OUTPUT_TOKENS,
    upstreamMaxOutputTokens: null,
    maxOutputEvidence: 'local-budget',
    ...reasoningFacts('unknown'),
    modelExtraParams: {},
    thinkingDisableable: false,
    supportsImages: false,
    nativeInputModalities: 'not-disclosed',
    supportsTools: false,
    toolCalling: 'prompt-simulated',
    supportsReasoningStream: true,
    historicalReasoningReplay: 'disabled-unverified',
    promptCache: 'unverified',
    structuredOutput: 'not-disclosed',
    source: 'conservative fallback',
    sourceDate: null,
  }, 'model.unknown.description')
}

/** Exact id lookup, then exact wire-id lookup. Never strips suffixes or dates. */
export function resolveDoubaoWorkModel(
  id: string,
  catalog: readonly DoubaoWorkModelEntry[] = DOUBAO_WORK_KNOWN_MODELS,
): DoubaoWorkModelEntry {
  const wanted = id.trim()
  const found = catalog.find((model) => model.id === wanted) ?? catalog.find((model) => model.wireId === wanted)
  return found ?? unknownModel(wanted)
}

export function isDoubaoWorkModelId(
  id: unknown,
  catalog: readonly DoubaoWorkModelEntry[] = DOUBAO_WORK_KNOWN_MODELS,
): id is string {
  return typeof id === 'string' && catalog.some((model) => model.id === id)
}

export function doubaoWorkModelByWireId(
  wireId: string,
  catalog: readonly DoubaoWorkModelEntry[] = DOUBAO_WORK_KNOWN_MODELS,
): DoubaoWorkModelEntry | undefined {
  return catalog.find((model) => model.wireId === wireId)
}

function formatCapacity(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000) + 'M'
  if (value >= 1_000) return Math.round(value / 1_000) + 'K'
  return String(value)
}

function effortLabel(effort: DoubaoWorkReasoningEffort): string {
  return doubaoWorkText(('effort.' + effort) as DoubaoWorkMessageKey)
}

/** One quiet capability hint owned by the host; clients do not infer from names. */
export function describeDoubaoWorkModel(entry: DoubaoWorkModelEntry): string {
  let context: string
  if (entry.identity === 'exact') {
    const defaultLabel = formatCapacity(entry.defaultContextWindow)
    context = entry.maxContextWindow > entry.defaultContextWindow
      ? doubaoWorkText('hint.contextProfile', {
        range: doubaoWorkText('hint.contextRange', {
          default: defaultLabel, max: formatCapacity(entry.maxContextWindow),
        }),
        profile: entry.contextMemoryProfileKey ?? '',
      })
      : doubaoWorkText('hint.contextDefault', { default: defaultLabel })
    if (entry.contextMemoryProfileKey === null && entry.maxContextWindow > entry.defaultContextWindow) {
      context = doubaoWorkText('hint.contextRange', {
        default: defaultLabel, max: formatCapacity(entry.maxContextWindow),
      })
    }
  } else {
    context = doubaoWorkText('hint.localContext', { max: formatCapacity(entry.defaultContextWindow) })
  }
  const reasoning = entry.automaticRouting
    ? doubaoWorkText('hint.dynamic')
    : entry.reasoningEfforts.length > 0
      ? doubaoWorkText('hint.reasoning', { efforts: entry.reasoningEfforts.map(effortLabel).join('/') })
      : doubaoWorkText('hint.reasoningUndisclosed')
  return [
    context,
    reasoning,
    doubaoWorkText('hint.textOnly'),
    doubaoWorkText('hint.outputLocal', { tokens: entry.maxOutputTokens.toLocaleString('en-US') }),
  ].join('｜')
}

export interface DoubaoWorkCatalogOptionSettings {
  readonly enabledModelIds?: readonly string[] | null
  readonly contextWindowOverrides?: Readonly<Record<string, number>>
}

export function effectiveDoubaoWorkContextWindow(
  entry: DoubaoWorkModelEntry,
  overrides: Readonly<Record<string, number>> = {},
): number {
  const requested = positiveInteger(overrides[entry.id])
  if (requested === undefined) return entry.defaultContextWindow
  return Math.min(requested, entry.maxContextWindow)
}

export function doubaoWorkModelOptions(
  settings: DoubaoWorkCatalogOptionSettings = {},
  catalog: readonly DoubaoWorkModelEntry[] = DOUBAO_WORK_FALLBACK_MODELS,
): DoubaoWorkModelOptionDto[] {
  const selected = settings.enabledModelIds === undefined || settings.enabledModelIds === null
    ? catalog.map((model) => model.id)
    : settings.enabledModelIds
  return catalog.map((entry) => ({
    ...entry,
    hint: describeDoubaoWorkModel(entry),
    enabled: selected.includes(entry.id),
    contextWindow: effectiveDoubaoWorkContextWindow(entry, settings.contextWindowOverrides),
  }))
}

export const DOUBAO_WORK_SNAPSHOT_VERSION = 3

/** Compact persisted observation: source facts are re-applied from this module. */
export interface DoubaoWorkPersistedModelRecord {
  version: typeof DOUBAO_WORK_SNAPSHOT_VERSION
  wireId: string
  name: string
  defaultContextWindow: number
  maxContextWindow: number
  contextWindowOptionKeys: readonly string[]
  contextWindowDefaultKey: string | null
  contextMemoryProfileKey: string | null
  /** Captured request extras; none are synthesized from local context budgets. */
  modelExtraParams: Readonly<Record<string, unknown>>
  contextWindowEvidence: DoubaoWorkContextEvidence
  contextWindowSource: DoubaoWorkContextWindowSource
  reasoningEfforts: readonly DoubaoWorkReasoningEffort[]
  defaultReasoningEffort: DoubaoWorkReasoningEffort | null
  reasoningEvidence: DoubaoWorkReasoningEvidence
}

/** Production writer for the snapshot array consumed by parsePersistedDoubaoWorkModelEntries. */
export function persistedDoubaoWorkModelRecord(entry: DoubaoWorkModelEntry): DoubaoWorkPersistedModelRecord {
  return {
    version: DOUBAO_WORK_SNAPSHOT_VERSION,
    wireId: entry.wireId,
    name: entry.name,
    defaultContextWindow: entry.defaultContextWindow,
    maxContextWindow: entry.maxContextWindow,
    contextWindowOptionKeys: [...entry.contextWindowOptionKeys],
    contextWindowDefaultKey: entry.contextWindowDefaultKey,
    contextMemoryProfileKey: entry.contextMemoryProfileKey,
    modelExtraParams: cleanDoubaoWorkModelExtra(entry.modelExtraParams) ?? {},
    contextWindowEvidence: entry.contextWindowEvidence,
    // A successful account menu becomes saved evidence once it leaves memory.
    contextWindowSource: entry.contextWindowSource === 'official-live-menu'
      ? 'saved-account-menu'
      : entry.contextWindowSource,
    reasoningEfforts: [...entry.reasoningEfforts],
    defaultReasoningEffort: entry.defaultReasoningEffort,
    reasoningEvidence: entry.reasoningEvidence,
  }
}

function nullableString(value: unknown, max: number): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const cleaned = cleanText(value, max)
  return cleaned === '' ? null : cleaned
}

/**
 * Exact inverse validator for persistedDoubaoWorkModelRecord. Any shape drift or
 * duplicate wire id invalidates the whole snapshot, so callers fall back and fetch.
 */
export function parsePersistedDoubaoWorkModelEntries(value: unknown): DoubaoWorkModelEntry[] | undefined {
  let input = value
  if (typeof input === 'string') {
    try { input = JSON.parse(input) as unknown } catch { return undefined }
  }
  if (!Array.isArray(input) || input.length === 0) return undefined
  const seen = new Set<string>()
  const models: DoubaoWorkModelEntry[] = []
  for (const raw of input) {
    if (!isRecord(raw) || raw.version !== DOUBAO_WORK_SNAPSHOT_VERSION) return undefined
    if (typeof raw.wireId !== 'string') return undefined
    const wireId = cleanText(raw.wireId, 256)
    if (!WIRE_ID.test(wireId) || wireId !== raw.wireId || seen.has(wireId)) return undefined
    if (typeof raw.name !== 'string') return undefined
    const name = cleanText(raw.name, 200)
    if (name === '') return undefined
    const defaultContextWindow = positiveInteger(raw.defaultContextWindow)
    const maxContextWindow = positiveInteger(raw.maxContextWindow)
    if (defaultContextWindow === undefined || maxContextWindow === undefined || maxContextWindow < defaultContextWindow) return undefined
    if (!Array.isArray(raw.contextWindowOptionKeys) || raw.contextWindowOptionKeys.some((key) => typeof key !== 'string')) return undefined
    const contextWindowOptionKeys = cleanOptionKeys(raw.contextWindowOptionKeys as string[])
    const contextWindowDefaultKey = nullableString(raw.contextWindowDefaultKey, 16)
    const contextMemoryProfileKey = nullableString(raw.contextMemoryProfileKey, 32)
    if (contextWindowDefaultKey === undefined || contextMemoryProfileKey === undefined) return undefined
    if (contextWindowDefaultKey !== null && !contextWindowOptionKeys.includes(contextWindowDefaultKey)) return undefined
    if (!Array.isArray(raw.reasoningEfforts) || raw.reasoningEfforts.some((effort) => typeof effort !== 'string')) return undefined
    const reasoningEfforts = cleanEfforts(raw.reasoningEfforts as string[])
    if (reasoningEfforts.length !== raw.reasoningEfforts.length) return undefined
    const defaultReasoningEffort = raw.defaultReasoningEffort
    if (defaultReasoningEffort !== null && !isDoubaoWorkReasoningEffort(defaultReasoningEffort)) return undefined
    if (defaultReasoningEffort !== null && !reasoningEfforts.includes(defaultReasoningEffort)) return undefined
    if (raw.contextWindowEvidence !== 'menu-snapshot' && raw.contextWindowEvidence !== 'local-budget') return undefined
    if (raw.contextWindowSource !== 'saved-account-menu'
      && raw.contextWindowSource !== 'third-party-menu-snapshot' && raw.contextWindowSource !== 'local-budget') return undefined
    if (raw.reasoningEvidence !== 'menu-snapshot' && raw.reasoningEvidence !== 'official-help'
      && raw.reasoningEvidence !== 'not-disclosed') return undefined
    if (!isRecord(raw.modelExtraParams)) return undefined
    const modelExtraParams = cleanDoubaoWorkModelExtra(raw.modelExtraParams)
    if (modelExtraParams === undefined) return undefined
    seen.add(wireId)
    models.push(doubaoWorkModelFromLive({
      wireId, name, defaultContextWindow, maxContextWindow, contextWindowOptionKeys,
      contextWindowDefaultKey, contextMemoryProfileKey, modelExtraParams,
      contextWindowEvidence: raw.contextWindowEvidence,
      contextWindowSource: raw.contextWindowSource,
      reasoningEfforts, defaultReasoningEffort,
      reasoningEvidence: raw.reasoningEvidence,
    }))
  }
  return models
}

/** Union by upstream wire id; later catalogs win for the same exact model. */
export function mergeDoubaoWorkCatalogs(
  ...catalogs: readonly (readonly DoubaoWorkModelEntry[] | null | undefined)[]
): readonly DoubaoWorkModelEntry[] {
  const byWire = new Map<string, DoubaoWorkModelEntry>()
  for (const catalog of catalogs) {
    for (const entry of catalog ?? []) byWire.set(entry.wireId, entry)
  }
  return Object.freeze([...byWire.values()])
}

export interface DoubaoWorkCatalogInputs {
  readonly live?: readonly DoubaoWorkModelEntry[] | null
  readonly snapshot?: readonly DoubaoWorkModelEntry[] | null
  readonly bundled?: readonly DoubaoWorkModelEntry[]
}

export interface DoubaoWorkCatalogSelection {
  readonly models: readonly DoubaoWorkModelEntry[]
  readonly source: DoubaoWorkCatalogSource
}

/**
 * Apply live > snapshot > bundled per wire id while retaining the bundled menu as
 * the union floor (an account's temporarily short menu must not hide baseline
 * rows). An empty live/snapshot does not count as a successful listing.
 */
export function selectDoubaoWorkCatalog(input: DoubaoWorkCatalogInputs): DoubaoWorkCatalogSelection {
  const bundled = input.bundled ?? DOUBAO_WORK_FALLBACK_MODELS
  const live = input.live ?? []
  const snapshot = input.snapshot ?? []
  if (live.length > 0) {
    return { models: Object.freeze(mergeDoubaoWorkCatalogs(bundled, snapshot, live)), source: 'live' }
  }
  if (snapshot.length > 0) {
    return { models: Object.freeze(mergeDoubaoWorkCatalogs(bundled, snapshot)), source: 'snapshot' }
  }
  return { models: bundled, source: 'bundled' }
}

/** Whether a context above the safe default needs the explicit memory profile. */
export function doubaoWorkRequiresContextProfile(entry: DoubaoWorkModelEntry, contextWindow: number): boolean {
  if (entry.contextMemoryProfileKey === null) return false
  // The observed 1m key applies to the 1m option, not to the 300k option that
  // sits between it and the 256k default. Other future profile keys stay
  // conservative and apply above the default.
  if (entry.contextMemoryProfileKey === '1m') return contextWindow > DOUBAO_WORK_CONTEXT_300K_TOKENS
  return contextWindow > entry.defaultContextWindow
}
