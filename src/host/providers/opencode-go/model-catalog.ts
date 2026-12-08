import { catalogSnapshotPath } from '../../common/catalog-snapshot.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  OpenCodeScopedCatalogStore,
  buildOpenCodeModelOptionBase,
  clonePersistedOpenCodeEntries,
  findOpenCodeModel,
  mapOpenCodeArray,
  parseOpenCodeChatBase,
  type OpenCodeBaseModelEntry,
} from '../_shared/opencode-catalog.ts'
import {
  OPENCODE_GO_REASONING_EFFORTS,
  type OpenCodeGoModelOption,
  type OpenCodeGoMonthlyUsage,
  type OpenCodeGoProtocol,
  type OpenCodeGoReasoningEffort,
} from '../../../shared/opencode-go-contracts.ts'
import {
  OPENCODE_GO_GEMINI_BASE_URL,
  OPENCODE_GO_MESSAGES_BASE_URL,
  OPENCODE_GO_OPENAI_BASE_URL,
  type OpenCodeGoCredentials,
} from './types.ts'
import type { OpenCodeGoSettings } from './token-store.ts'
import { fetchOpenCodeGoModels } from './client.ts'

export interface OpenCodeGoModelEntry extends OpenCodeBaseModelEntry<OpenCodeGoReasoningEffort, OpenCodeGoProtocol> {
  training: boolean | null
  zdr: boolean | null
  limitedRegions: boolean | null
  monthlyUsage: OpenCodeGoMonthlyUsage
  apiBaseUrl: string
}

const OFFICIAL_ENDPOINTS: Record<OpenCodeGoProtocol, string> = {
  'chat-completions': OPENCODE_GO_OPENAI_BASE_URL,
  responses: OPENCODE_GO_OPENAI_BASE_URL,
  messages: OPENCODE_GO_MESSAGES_BASE_URL,
  'generate-content': OPENCODE_GO_GEMINI_BASE_URL,
}

const PROTOCOL_ORDER: readonly OpenCodeGoProtocol[] = ['chat-completions', 'responses', 'messages', 'generate-content']

function optionalBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function protocol(value: unknown): { protocol: OpenCodeGoProtocol; apiBaseUrl: string } {
  if (isRecord(value)) {
    for (const key of PROTOCOL_ORDER) {
      const config = value[key]
      if (!isRecord(config) || typeof config.base_url !== 'string') continue
      // Never send the API key to a catalog-supplied origin; only documented Go endpoints qualify.
      if (config.base_url.replace(/\/$/, '') === OFFICIAL_ENDPOINTS[key]) {
        return { protocol: key, apiBaseUrl: OFFICIAL_ENDPOINTS[key] }
      }
    }
  }
  return { protocol: 'chat-completions', apiBaseUrl: OPENCODE_GO_OPENAI_BASE_URL }
}

function monthlyUsage(value: unknown): OpenCodeGoMonthlyUsage {
  if (!isRecord(value)) return {}
  const out: OpenCodeGoMonthlyUsage = {}
  for (const plan of ['go', 'go-plus', 'go-teams'] as const) {
    const limit = value[plan]
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) out[plan] = limit
  }
  return out
}

export function parseOpenCodeGoModelEntries(value: unknown): OpenCodeGoModelEntry[] | undefined {
  return mapOpenCodeArray(value, (raw, id) => {
    const go = isRecord(raw.go) ? raw.go : {}
    return {
      ...parseOpenCodeChatBase(raw, id, OPENCODE_GO_REASONING_EFFORTS, 'live'),
      training: optionalBool(go.training),
      zdr: optionalBool(go.zdr),
      limitedRegions: optionalBool(go.limited_regions),
      monthlyUsage: monthlyUsage(go.monthly_usage),
      ...protocol(raw.api),
    }
  }, true)
}

export function persistedOpenCodeGoModelEntries(entries: readonly OpenCodeGoModelEntry[]): OpenCodeGoModelEntry[] {
  return clonePersistedOpenCodeEntries(entries)
}

export function parsePersistedOpenCodeGoModelEntries(value: unknown): OpenCodeGoModelEntry[] | undefined {
  return mapOpenCodeArray(value, (raw, id) => ({
    ...parseOpenCodeChatBase(raw, id, OPENCODE_GO_REASONING_EFFORTS, 'persisted', false),
    training: optionalBool(raw.training),
    zdr: optionalBool(raw.zdr),
    limitedRegions: optionalBool(raw.limitedRegions),
    monthlyUsage: monthlyUsage(raw.monthlyUsage),
    ...protocol(raw.protocol === undefined && raw.apiBaseUrl === undefined
      ? undefined
      : { [String(raw.protocol ?? 'chat-completions')]: { base_url: raw.apiBaseUrl } }),
  }))
}

export function resolveOpenCodeGoModel(entries: readonly OpenCodeGoModelEntry[], id: string): OpenCodeGoModelEntry {
  return findOpenCodeModel(
    id,
    entries,
    'OpenCode Go model "' + id + '" is not in the current key catalog. Refresh the line settings.',
  )
}

export function openCodeGoModelOptions(
  entries: readonly OpenCodeGoModelEntry[],
  settings: OpenCodeGoSettings,
): OpenCodeGoModelOption[] {
  return entries.map((entry) => {
    const afterTools: string[] = []
    if (entry.training === true) afterTools.push('training enabled')
    if (entry.limitedRegions === true) afterTools.push('region limited')
    return {
      ...buildOpenCodeModelOptionBase(entry, settings, { afterTools }),
      training: entry.training,
      zdr: entry.zdr,
      limitedRegions: entry.limitedRegions,
    }
  })
}

export class OpenCodeGoCatalogManager extends OpenCodeScopedCatalogStore<
  OpenCodeGoModelEntry,
  { account: { id: string }; credentials: OpenCodeGoCredentials }
> {
  constructor(ttlMs = 60_000) {
    super({
      providerId: 'opencode-go',
      ttlMs,
      initialEntries: () => [],
      scopeOf: (target) => target.account.id,
      isCacheFresh: (entries, fetchedAt, now, ttl) => entries.length > 0 && now - fetchedAt < ttl,
      parsePersisted: parsePersistedOpenCodeGoModelEntries,
      serializeEntries: persistedOpenCodeGoModelEntries,
      fetchRaw: (target, fetchFn) => fetchOpenCodeGoModels(target.credentials, fetchFn),
      parseLive: parseOpenCodeGoModelEntries,
      emptyErrorMessage: 'OpenCode Go returned no usable chat models for this key',
    })
  }
}

export { catalogSnapshotPath }
