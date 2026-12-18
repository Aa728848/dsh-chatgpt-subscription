import {
  LlmAdapter,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { localizedProviderName } from '../../common/i18n/index.ts'
import { gateVideoReadTool } from '../../common/video-read-tool.ts'
import { listCodexModels, PROVIDER_ID, PROVIDER_NAME, resolveCodexModel, resolveCodexWireCapabilities } from './model-catalog.ts'
import { getCachedCatalog, type CodexCatalogEntry, type CodexCatalogLoadOptions } from './codex-catalog.ts'
import { ResponsesClient } from './responses-client.ts'
import type { SubscriptionPreferenceStore } from './preferences.ts'
import { SessionEffortMemory } from '../../common/session-effort-memory.ts'

const RETRY_POLICY = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['RATE_LIMIT', 'SERVER_ERROR', 'SERVER', 'NETWORK', 'TIMEOUT', 'TRANSPORT', 'INVALID_TOOL_ARGUMENTS'],
  backoff: { initialDelayMs: 1_500, maxDelayMs: 15_000, jitterRatio: 0.2 },
}, 'dsh-chatgpt-subscription.retry')

export class CodexChatGptAdapter extends LlmAdapter {
  /**
   * Remembers the last main turn's effort so an unnamed auxiliary request
   * (compaction, Timeline report, auto-review) repeats it instead of sending no
   * effort and diverging from the cached main-turn body.
   */
  private readonly effortMemory = new SessionEffortMemory()

  constructor(
    private readonly client: ResponsesClient,
    private readonly preferences?: SubscriptionPreferenceStore,
    /**
     * Live listing loader, when the host can sign in. Absent in tests and in a
     * host with no credential, and then the shipped table is the catalog.
     */
    private readonly loadCatalog?: (options?: CodexCatalogLoadOptions) => Promise<readonly CodexCatalogEntry[]>,
  ) {
    super()
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }

  providerRetryPolicy(): ResolvedRetryPolicy {
    return RETRY_POLICY
  }

  imageRequestPricing(_provider?: string, _model?: string): undefined {
    return undefined
  }

  async listModels(): Promise<readonly LlmModelInfo[]> {
    return listCodexModels(this.preferences, await this.catalog())
  }

  async resolveModel(_provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return resolveCodexModel(model, this.preferences, await this.catalog(signal))
  }

  /** The live listing, or undefined when this line has no way to fetch one. Never throws: a
   * listing failure must not become a failed picker or a rejected model resolution.
   * `loadCodexCatalog` already answers with the shipped table on failure, so the catch here only
   * covers a throwing loader. */
  private async catalog(signal?: AbortSignal): Promise<readonly CodexCatalogEntry[] | undefined> {
    if (this.loadCatalog === undefined) return undefined
    return this.loadCatalog({ signal }).catch(() => undefined)
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    // ONE listing for this call, bound to it.
    const catalog = await this.catalog(signal)
    // The window overrides read with that listing, so native compaction schedules against the
    // same window this call reports to DSH.
    const overrides = { ...this.contextWindowOverrides() }
    return {
      model: resolveCodexModel(model, this.preferences, catalog),
      // The resolver takes the model, because a 404 fallback moves the request
      // to another one that may speak another protocol.
      // Follow the session's effort here, before the mapper builds the body.
      stream: (options) => this.client.stream(
        gateVideoReadTool(this.effortMemory.follow(options), this.preferences?.status().videoRead !== false),
        (id) => resolveCodexWireCapabilities(id, catalog, overrides),
      ),
    }
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // The direct path cannot bind a listing to the call, so it uses the one
    // already held: no network call on the hot path, and the live listing
    // still outranks the shipped table.
    return this.client.stream(
      gateVideoReadTool(this.effortMemory.follow(options), this.preferences?.status().videoRead !== false),
      (id) => resolveCodexWireCapabilities(id, getCachedCatalog(), this.contextWindowOverrides()),
    )
  }

  private contextWindowOverrides(): Readonly<Record<string, number>> | undefined {
    return this.preferences?.status().contextWindowOverrides
  }
}

export { PROVIDER_ID }
