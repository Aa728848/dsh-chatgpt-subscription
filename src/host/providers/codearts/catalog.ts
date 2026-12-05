/** CodeArts model catalog: live discovery, conservative fallback and snapshot codec. */
import type { CodeartsModelOption, CodeartsReasoningEffort } from '../../../shared/codearts-contracts.ts'
import { isCodeartsReasoningEffort } from '../../../shared/codearts-contracts.ts'
import { readCatalogSnapshot, writeCatalogSnapshot } from '../../common/catalog-snapshot.ts'
import type { CodeartsCredentials } from './token-store.ts'
import { fetchSignedCodeartsJson } from './http.ts'
import {
  CODEARTS_AGENT_DETAIL_PATH, CODEARTS_AGENT_LIST_PATH, CODEARTS_BENEFIT_CONFIG_PATH,
  CODEARTS_BENEFIT_HOST, CODEARTS_MODEL_BUILTIN_PATH, CODEARTS_SNAP_HOST,
  CODEARTS_THINKING_VARIANTS_PATH,
} from './types.ts'

export interface CodeartsCatalogEntry {
  id: string
  name: string
  contextWindow: number
  maxOutputTokens: number
  supportsImages: boolean
  reasoningEfforts: CodeartsReasoningEffort[]
  ratio: string | null
  benefit: boolean
  /** False when the number is a local conservative budget rather than an upstream fact. */
  contextKnown: boolean
  maxOutputKnown: boolean
}

/**
 * Names and conservative parameter budgets only. This table never creates a live catalog;
 * it keeps the picker non-empty before the first successful discovery. Values are deliberately
 * lower than measured upstream ceilings so a cold start cannot emit an invalid max_tokens.
 */
export const CODEARTS_FALLBACK_MODELS: readonly CodeartsCatalogEntry[] = [
  entry('GLM-5.2', 'GLM-5.2', 128_000, 8_000, true),
  entry('GLM-5.1', 'GLM-5.1', 128_000, 8_000, false),
  entry('glm-5.3-flash', 'GLM-5.3 Flash', 128_000, 8_000, true),
  entry('OpenPangu-2.0-Pro', 'OpenPangu 2.0 Pro', 32_000, 4_000, true),
  entry('OpenPangu-2.0-Flash', 'OpenPangu 2.0 Flash', 32_000, 4_000, true),
  entry('deepseek-v4-flash', 'DeepSeek V4 Flash', 131_072, 65_536, false),
  entry('deepseek-v4-pro', 'DeepSeek V4 Pro', 131_072, 65_536, false),
  // The bare alias is the 131K text model; only the dated -1017 alias is the
  // 1M multimodal variant. Upstream also rejects images on the bare alias.
  entry('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 131_072, 65_536, false),
  entry('Qwen3-VL-235B', 'Qwen3 VL 235B', 128_000, 8_000, true),
]

function entry(id: string, name: string, contextWindow: number, maxOutputTokens: number, supportsImages: boolean): CodeartsCatalogEntry {
  return { id, name, contextWindow, maxOutputTokens, supportsImages, reasoningEfforts: [], ratio: null, benefit: false, contextKnown: false, maxOutputKnown: false }
}

const FALLBACK_BY_ID = new Map(CODEARTS_FALLBACK_MODELS.map(model => [model.id.toLowerCase(), model]))
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function asArray(value: unknown): unknown[] { return Array.isArray(value) ? value : [] }
function asRecord(value: unknown): Record<string, unknown> { return isRecord(value) ? value : {} }
function firstString(...values: unknown[]): string {
  for (const value of values) if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return ''
}
function positive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}
function ratioOf(raw: Record<string, unknown>): string | null {
  const credits = asArray(raw.credit).map(asRecord)
  if (credits.length === 0) return null
  const chosen = credits.find(item => item.time_slot_id === 'default') ?? credits[0]!
  const value = firstString(chosen.ratio_display)
  if (value === '') return null
  return value.startsWith('x') ? value : 'x' + value
}
function normaliseStrengths(values: unknown): CodeartsReasoningEffort[] {
  return [...new Set(asArray(values).map(value => firstString(value)).filter(isCodeartsReasoningEffort))]
}

interface DiscoveredModel { id: string; name: string; contextWindow: number; maxOutputTokens: number; supportsImages: boolean; ratio: string | null; benefit: boolean }
function mergeDiscovered(models: readonly DiscoveredModel[]): CodeartsCatalogEntry[] {
  const merged = new Map<string, CodeartsCatalogEntry>()
  for (const model of models) {
    const id = model.id.trim()
    if (id === '') continue
    const prior = merged.get(id)
    const fallback = FALLBACK_BY_ID.get(id.toLowerCase())
    const contextWindow = model.contextWindow || fallback?.contextWindow || 131_072
    const maxOutputTokens = model.maxOutputTokens || fallback?.maxOutputTokens || 8_000
    merged.set(id, {
      id,
      name: prior?.name || model.name || id,
      contextWindow,
      maxOutputTokens,
      supportsImages: prior?.supportsImages === true || model.supportsImages,
      reasoningEfforts: prior?.reasoningEfforts ?? [],
      ratio: prior?.ratio ?? model.ratio,
      benefit: prior?.benefit === true || model.benefit,
      contextKnown: model.contextWindow > 0,
      maxOutputKnown: model.maxOutputTokens > 0,
    })
  }
  return [...merged.values()]
}

async function fetchBuiltin(credentials: CodeartsCredentials, options: { fetchFn?: typeof fetch; signal?: AbortSignal }): Promise<DiscoveredModel[]> {
  const payload = await fetchSignedCodeartsJson(credentials, CODEARTS_SNAP_HOST + CODEARTS_MODEL_BUILTIN_PATH, {
    fetchFn: options.fetchFn, signal: options.signal, headers: { 'Agent-Type': 'PromptCenter' },
  })
  const body = asRecord(payload)
  const models: DiscoveredModel[] = []
  for (const raw of asArray(body.builtinModels)) {
    const model = asRecord(raw)
    if (model.enable === false) continue
    const id = firstString(model.model_id, model.model_name)
    if (id === '') continue
    models.push({
      id, name: firstString(model.model_name, id), contextWindow: positive(model.context_window),
      maxOutputTokens: positive(model.max_tokens), supportsImages: model.supports_images === true,
      ratio: ratioOf(model), benefit: false,
    })
  }
  return models
}

async function fetchAgentModels(credentials: CodeartsCredentials, options: { fetchFn?: typeof fetch; signal?: AbortSignal }): Promise<DiscoveredModel[]> {
  const listUrl = CODEARTS_SNAP_HOST + CODEARTS_AGENT_LIST_PATH + '?offset=0&limit=100&is_primary_agent=true'
  const list = asRecord(await fetchSignedCodeartsJson(credentials, listUrl, {
    fetchFn: options.fetchFn, signal: options.signal, headers: { 'Agent-Type': 'AgentCenter' },
  }))
  const agents = asArray(list.agents).map(asRecord)
  const agent = agents.find(item => firstString(item.agent_name) === 'CodeAgent' && item.show_in_ide === true)
    ?? agents.find(item => item.is_primary_agent === true) ?? agents[0]
  const agentId = firstString(agent?.agent_id)
  if (agentId === '') return []
  const detailUrl = CODEARTS_SNAP_HOST + CODEARTS_AGENT_DETAIL_PATH + '?agent_id=' + encodeURIComponent(agentId)
  const detail = asRecord(await fetchSignedCodeartsJson(credentials, detailUrl, {
    fetchFn: options.fetchFn, signal: options.signal, headers: { 'Agent-Type': 'AgentCenter' },
  }))
  const models: DiscoveredModel[] = []
  for (const raw of asArray(asRecord(detail.gpts).models)) {
    const model = asRecord(raw)
    const params = asRecord(model.model_parameters)
    const id = firstString(params.model_id, model.model_id, model.model_alias, model.model_name)
    if (id === '') continue
    models.push({
      id, name: firstString(model.model_name, model.model_alias, id),
      contextWindow: positive(params.context_window),
      maxOutputTokens: positive(params.max_tokens) || positive(params.output_context_window),
      supportsImages: model.supports_images === true,
      ratio: ratioOf(model) ?? ratioOf(params), benefit: false,
    })
  }
  return models
}

async function fetchBenefitModels(credentials: CodeartsCredentials, options: { fetchFn?: typeof fetch; signal?: AbortSignal }): Promise<DiscoveredModel[]> {
  const payload = asRecord(await fetchSignedCodeartsJson(credentials, CODEARTS_BENEFIT_HOST + CODEARTS_BENEFIT_CONFIG_PATH, {
    fetchFn: options.fetchFn, signal: options.signal,
  }))
  if (firstString(payload.error_code) !== '' && firstString(payload.error_code) !== '0000') return []
  const models: DiscoveredModel[] = []
  for (const raw of asArray(asRecord(payload.result).models)) {
    const model = asRecord(raw)
    const id = firstString(model.model_id, model.model_name)
    if (id === '') continue
    models.push({
      id, name: firstString(model.model_name, id), contextWindow: positive(model.context_window),
      maxOutputTokens: positive(model.max_tokens), supportsImages: model.supports_images === true,
      ratio: ratioOf(model), benefit: true,
    })
  }
  return models
}

async function fetchThinking(credentials: CodeartsCredentials, models: CodeartsCatalogEntry[], options: { fetchFn?: typeof fetch; signal?: AbortSignal }): Promise<void> {
  if (models.length === 0) return
  const payload = asRecord(await fetchSignedCodeartsJson(credentials, CODEARTS_SNAP_HOST + CODEARTS_THINKING_VARIANTS_PATH, {
    method: 'POST', headers: { 'Agent-Type': 'PromptCenter' },
    body: JSON.stringify({ model_names: models.slice(0, 50).map(model => model.id) }),
    fetchFn: options.fetchFn, signal: options.signal,
  }))
  const variants = asRecord(payload.variants)
  for (const [name, raw] of Object.entries(variants)) {
    const strengths = normaliseStrengths(asRecord(raw).strengths)
    if (strengths.length === 0) continue
    const model = models.find(item => item.id.toLowerCase() === name.trim().toLowerCase())
    if (model !== undefined) model.reasoningEfforts = strengths
  }
}

export interface CodeartsDiscoveryOptions { fetchFn?: typeof fetch; signal?: AbortSignal }

export async function discoverCodeartsModels(credentials: CodeartsCredentials, options: CodeartsDiscoveryOptions = {}): Promise<CodeartsCatalogEntry[]> {
  const results = await Promise.allSettled([
    fetchBuiltin(credentials, options),
    fetchAgentModels(credentials, options),
    fetchBenefitModels(credentials, options),
  ])
  const discovered = results.filter((result): result is PromiseFulfilledResult<DiscoveredModel[]> => result.status === 'fulfilled').flatMap(result => result.value)
  if (!results.some(result => result.status === 'fulfilled') || discovered.length === 0) {
    const reasons = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason instanceof Error ? result.reason.message : String(result.reason))
    throw new Error('CodeArts model discovery failed: ' + (reasons.join('; ') || 'empty catalog'))
  }
  const models = mergeDiscovered(discovered)
  await fetchThinking(credentials, models, options).catch(() => undefined)
  return models
}

export const CODEARTS_CATALOG_SNAPSHOT = 'codearts'
export function parseCodeartsCatalogSnapshot(value: unknown): CodeartsCatalogEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const models: CodeartsCatalogEntry[] = []
  for (const raw of value) {
    if (!isRecord(raw)) continue
    const id = firstString(raw.id)
    if (id === '') continue
    models.push({
      id, name: firstString(raw.name, id),
      contextWindow: positive(raw.contextWindow) || 131_072,
      maxOutputTokens: positive(raw.maxOutputTokens) || 8_000,
      supportsImages: raw.supportsImages === true,
      reasoningEfforts: normaliseStrengths(raw.reasoningEfforts),
      ratio: typeof raw.ratio === 'string' && raw.ratio !== '' ? raw.ratio : null,
      benefit: raw.benefit === true,
      contextKnown: raw.contextKnown === true,
      maxOutputKnown: raw.maxOutputKnown === true,
    })
  }
  return models.length === 0 ? undefined : models
}

export function resolveCodeartsModelFrom(models: readonly CodeartsCatalogEntry[], id: string): CodeartsCatalogEntry {
  const wanted = id.trim()
  return models.find(model => model.id === wanted) ?? {
    ...entry(wanted === '' ? 'unknown' : wanted, wanted === '' ? '未声明模型' : wanted, 131_072, 8_000, false),
    contextKnown: false, maxOutputKnown: false,
  }
}

function describe(entry: CodeartsCatalogEntry): string {
  const capacity = entry.contextWindow >= 1_000_000 ? (entry.contextWindow / 1_000_000) + 'M' : Math.round(entry.contextWindow / 1000) + 'K'
  const parts = [entry.supportsImages ? '图像' : '文本', capacity + ' 上下文', entry.reasoningEfforts.length > 0 ? '思考档位 ' + entry.reasoningEfforts.join('/') : '上游默认思考']
  if (entry.ratio !== null) parts.push(entry.ratio)
  if (entry.benefit) parts.push('限时福利')
  if (!entry.contextKnown) parts.push('窗口为保守预算')
  return parts.join('｜')
}

export function catalogModelOptions(
  models: readonly CodeartsCatalogEntry[],
  settings: { enabledModelIds?: readonly string[] | null; contextWindowOverrides?: Readonly<Record<string, number>> } = {},
  live = true,
): CodeartsModelOption[] {
  const requested = settings.enabledModelIds ?? null
  // A selection captured against a previous live vocabulary must never make the
  // line disappear from the picker. If none of its ids exist here, treat it as
  // unset (show the catalog) until the card saves a fresh selection. An explicit
  // empty array still means all-off.
  const selected = requested !== null && requested.length > 0 && !models.some(model => requested.includes(model.id))
    ? null : requested
  return models.map(model => ({
    id: model.id, name: model.name, hint: describe(model),
    enabled: selected === null ? true : selected.length === 0 ? false : !live || selected.includes(model.id),
    defaultContextWindow: model.contextWindow,
    contextWindow: settings.contextWindowOverrides?.[model.id] ?? model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    supportsImages: model.supportsImages,
    reasoningEfforts: model.reasoningEfforts,
    ratio: model.ratio, benefit: model.benefit,
  }))
}

export class CodeartsCatalogManager {
  private models: readonly CodeartsCatalogEntry[] = CODEARTS_FALLBACK_MODELS
  private live = false
  private fetchedAt = 0
  private warming: Promise<void> | undefined
  private refreshing: Promise<CodeartsCatalogEntry[]> | undefined
  private readonly fetchFn?: typeof fetch
  constructor(fetchFn?: typeof fetch) { this.fetchFn = fetchFn }
  current(): readonly CodeartsCatalogEntry[] { return this.models }
  isLive(): boolean { return this.live }
  isRefreshing(): boolean { return this.refreshing !== undefined }
  fingerprint(): string { return this.models.map(model => model.id).join('\u0000') }
  warm(): Promise<void> {
    this.warming ??= readCatalogSnapshot(CODEARTS_CATALOG_SNAPSHOT, parseCodeartsCatalogSnapshot).then(snapshot => {
      if (snapshot === undefined || snapshot.fetchedAt < this.fetchedAt) return
      this.models = snapshot.models
      this.fetchedAt = snapshot.fetchedAt
      this.live = true
    }).catch(() => undefined)
    return this.warming
  }
  async refresh(credentials: CodeartsCredentials, options: { signal?: AbortSignal; force?: boolean } = {}): Promise<CodeartsCatalogEntry[]> {
    await this.warm()
    const alreadyFresh = this.live && Date.now() - this.fetchedAt < 5 * 60_000
    if (options.force !== true && alreadyFresh) return [...this.models]
    if (this.refreshing !== undefined) return this.refreshing
    this.refreshing = discoverCodeartsModels(credentials, { fetchFn: this.fetchFn, signal: options.signal })
      .then(models => {
        this.models = models
        this.live = true
        this.fetchedAt = Date.now()
        void writeCatalogSnapshot(CODEARTS_CATALOG_SNAPSHOT, models, this.fetchedAt)
        return models
      })
      .finally(() => { this.refreshing = undefined })
    return this.refreshing
  }
}

