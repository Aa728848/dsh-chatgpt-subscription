/**
 * Static identity and catalog-shaping rules for Antigravity (ACP). ACP publishes model ids,
 * thinking levels, and capacities per signed-in account at runtime; this file never claims a
 * model exists and only collapses tier-suffixed ids into selectable models.
 */

import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { AntigravityAcpModelDto } from '../../../shared/antigravity-acp-contracts.ts'

/** Provider route this line registers. */
export const PROVIDER_ID = 'antigravity-acp'

/** Neutral English display name; the localized name comes from the host i18n table. */
export const PROVIDER_NAME = 'Antigravity (ACP)'

/** File name of the persisted catalog snapshot, under `<DSH_HOME>/storages/`. */
export const CATALOG_SNAPSHOT_NAME = 'antigravity-acp'

/** Directory the automatic download lands in, under `<DSH_HOME>/cache/`. */
export const BINARY_CACHE_DIR = 'antigravity-acp'

/** Environment override for the executable, checked before automatic download. */
export const BINARY_ENV_VAR = 'DSH_ANTIGRAVITY_ACP_BIN'

/**
 * Thinking-level vocabulary, least to greatest. ACP does not name a level set in the protocol: the
 * server publishes one in the `thought_level` config option and encodes a model's own ladder in its
 * `availableModels` suffixes. This order only decides presentation order and the "is this level string
 * one we understand" test; it never invents a level a model does not publish.
 */
export const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** One thinking level this line understands. */
export type AntigravityAcpEffort = (typeof EFFORT_ORDER)[number]

/** Whether one string is a thinking level this line understands. */
export function isEffort(value: string): value is AntigravityAcpEffort {
  return (EFFORT_ORDER as readonly string[]).includes(value)
}

/**
 * Preferred sign-in method order. Model sessions and catalogue reads share it so both offer
 * the server's methods in the same order; the server's first method remains the fallback.
 */
export function preferAuthMethod(authMethods: readonly string[]): string {
  for (const candidate of ['oauth-personal', 'terminal-login', 'oauth-business', 'gemini-api-key', 'agent-platform']) {
    if (authMethods.includes(candidate)) return candidate
  }
  return authMethods[0] ?? 'oauth-personal'
}

/** One model as the ACP server announced it, before collapsing. */
export interface AcpAvailableModel {
  modelId: string
  name?: string
  /** Context window the server published for this model, when it published one. */
  contextWindow?: number
}

/** The `model` config option as the ACP server announced it. */
export interface AcpModelOption {
  value: string
  name?: string
}

/**
 * Collapse tier-suffixed ids into one selectable model. Config options provide the base ids;
 * available-model suffixes provide each base model's published thinking levels.
 */
export function collapseModels(
  options: readonly AcpModelOption[],
  availableModels: readonly AcpAvailableModel[],
): AntigravityAcpModelDto[] {
  const byBase = new Map<string, Set<string>>()
  for (const option of options) {
    for (const candidate of availableModels) {
      const id = candidate.modelId
      if (!id.startsWith(option.value + '-')) continue
      const suffix = id.slice(option.value.length + 1)
      if (!isEffort(suffix)) continue
      const levels = byBase.get(option.value) ?? new Set<string>()
      levels.add(suffix)
      byBase.set(option.value, levels)
    }
  }
  return options.map((option) => {
    const levels = byBase.get(option.value)
    const efforts = levels === undefined
      ? []
      : EFFORT_ORDER.filter((level) => levels.has(level))
    // A window the server attached to any tier id of this model describes the
    // model itself, so it is carried up to the collapsed entry.
    const contextWindow = availableModels.find(
      (candidate) => candidate.contextWindow !== undefined
        && (candidate.modelId === option.value || candidate.modelId.startsWith(option.value + '-')),
    )?.contextWindow
    return {
      id: option.value,
      name: option.name ?? option.value,
      efforts,
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }
  })
}

/**
 * Fallback context windows for catalogue entries without a server-published capacity. These
 * values describe expected capacity only; they never decide which models exist, and a live
 * server value always wins.
 */
const SHIPPED_CONTEXT_WINDOWS: ReadonlyArray<readonly [string, number]> = [
  ['gemini-3.1-flash-image', 65_536],
  ['gemini-4-', 1_048_576],
  ['gemini-3', 1_048_576],
  ['gpt-oss-', 131_072],
  ['claude-', 250_000],
]

/**
 * Window declared for an id the shipped table does not know.
 *
 * Deliberately the small end: a window that is too small compacts earlier than
 * the model needed, while one that is too large lets the harness send a request
 * past the real limit. 131,072 still leaves the default 65,536-token compaction
 * headroom a usable budget.
 */
export const FALLBACK_CONTEXT_WINDOW = 131_072

/** Exact ids without a numeric generation prefix, matched without inheriting into suffixes. */
const EXACT_CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map([
  ['gemini-helium', 1_048_576],
])

/**
 * Context window this line declares for one model id.
 */
export function defaultContextWindow(modelId: string): number {
  const exact = EXACT_CONTEXT_WINDOWS.get(modelId)
  if (exact !== undefined) return exact
  for (const [prefix, contextWindow] of SHIPPED_CONTEXT_WINDOWS) {
    if (modelId.startsWith(prefix)) return contextWindow
  }
  return FALLBACK_CONTEXT_WINDOW
}

/**
 * Project one collapsed model into harness model metadata.
 */
export function toModelInfo(provider: string, model: AntigravityAcpModelDto, _imageSupported = false): LlmModelInfo {
  // Capability is negotiated per connection and checked before sending, never used to hide image
  // input on every model before upstream has had a chance to accept or refuse it.
  return { provider, id: model.id, name: model.name, inputModalities: ['text', 'image'] }
}

/** Local pressure ceiling only. Neither model capacity nor an official checkpoint threshold. */
const ACP_DSH_CONTEXT_LIMIT = 512 * 1024

function validWindow(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * Resolve live → catalogue → fallback, then cap only the DSH route. A missing window
 * would prevent DSH from computing pressure on a model switch.
 */
export function toResolvedModelInfo(
  provider: string,
  model: AntigravityAcpModelDto,
  observedContextWindow?: number,
  _imageSupported = false,
): LlmResolvedModelInfo {
  const base = toModelInfo(provider, model, true)
  const capacity = validWindow(observedContextWindow) ?? validWindow(model.contextWindow) ?? defaultContextWindow(model.id)
  const contextWindow = Math.min(capacity, ACP_DSH_CONTEXT_LIMIT)
  // Google defaults Helium to HIGH; older rows had no lower-than-low tier and kept their first level.
  const defaultEffort = model.id === 'gemini-helium' && model.efforts.includes('high')
    ? 'high'
    : model.efforts[0]
  return {
    ...base,
    context: { contextWindow },
    ...(model.efforts.length === 0
      ? {}
      : {
          reasoning: {
            efforts: model.efforts.map((id) => ({ id: id as never, name: id })),
            defaultEffort: defaultEffort as never,
          },
        }),
  }
}

/**
 * Pick the model entry a caller's model id names. An id the catalog does not list is still resolvable
 * - the harness accepts unlisted ids on purpose - so this returns a minimal entry for it instead of
 * failing the call. What it does NOT do is guess a ladder for that id.
 */
export function findModel(models: readonly AntigravityAcpModelDto[], modelId: string): AntigravityAcpModelDto {
  return models.find((model) => model.id === modelId) ?? { id: modelId, name: modelId, efforts: [] }
}

/** JSON-RPC error code the official server answers with when no credentials are cached. */
export const ACP_AUTH_REQUIRED_CODE = -32000

/** Sentence shown when the official server has no cached credentials. */
export const AUTH_REQUIRED_MESSAGE =
  'Antigravity is not signed in. Run `agy acp --login` in a terminal, or start the sign-in from this card.'

/** Sentence shown when no usable `agy` executable could be found or downloaded. */
export function missingBinaryMessage(detail: string): string {
  return `No usable Antigravity CLI (agy) was found and the official ACP server could not be downloaded: ${detail}`
}
