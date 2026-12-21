import {
  LlmAdapter, ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { COMPOSIO_MODEL_ID, type ComposioReasoningEffort } from '../../../shared/composio-contracts.ts'
import { runComposioArena } from './arena-client.ts'
import { assertComposioInputBudget, buildComposioPrompt, parseComposioLocalToolCalls, resolveOutputReservation } from './mapper.ts'
import { catalogModelOptions, effectiveContextWindow, resolveComposioModel, resolvedDefaultMaxTokens } from './model-catalog.ts'
import { ComposioCredentialStore, ComposioSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface ComposioAdapterOptions {
  fetchFn?: typeof fetch
}

export class ComposioAdapter extends LlmAdapter {
  private readonly store: ComposioCredentialStore
  private readonly settingsStore: ComposioSettingsStore
  private readonly options: ComposioAdapterOptions

  constructor(
    store: ComposioCredentialStore = new ComposioCredentialStore(),
    settingsStore: ComposioSettingsStore = new ComposioSettingsStore(),
    options: ComposioAdapterOptions = {},
  ) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.options = options
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const [settings, credentials] = await Promise.all([this.settingsStore.read(), this.store.read().catch(() => null)])
    if (!settings.enabled || credentials === null || credentials.apiKey.trim() === '') return []
    const options = catalogModelOptions(settings)
    const visible = settings.enabledModelIds === null ? options : options.filter(model => model.enabled)
    return visible.map(model => ({
      provider: provider || PROVIDER_ID,
      id: model.id,
      name: model.name,
      inputModalities: ['text'] as const,
    }))
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal?.aborted) throw new LlmError(t('sc.modelResolveAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const settings = await this.settingsStore.read()
    const entry = resolveComposioModel(model)
    const contextWindow = effectiveContextWindow(entry, settings.contextWindowOverrides)
    const defaultMaxTokens = resolvedDefaultMaxTokens(entry, contextWindow)
    const defaultEffort = settings.defaultReasoningEffort !== null && entry.reasoningEfforts.includes(settings.defaultReasoningEffort) ? settings.defaultReasoningEffort : undefined
    return {
      provider,
      id: model,
      name: entry.name,
      description: entry.description ?? undefined,
      inputModalities: ['text'],
      context: { contextWindow },
      ...(defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
      ...(entry.reasoningEfforts.length === 0 ? {} : { reasoning: {
        efforts: entry.reasoningEfforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
        ...(defaultEffort === undefined ? {} : { defaultEffort: ReasoningEffortId(defaultEffort) }),
      } }),
    }
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const settings = await this.settingsStore.read()
    if (!settings.enabled) throw new LlmError(PROVIDER_NAME + ' is disabled in settings.', 'PROVIDER_ERROR')
    const credentials = await this.store.read().catch(() => null)
    if (credentials === null || credentials.apiKey.trim() === '') {
      throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
    }
    if (options.signal?.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    const normalized = normalizeGenerateOptions(options)
    const entry = resolveComposioModel(normalized.model || COMPOSIO_MODEL_ID)
    const outputReservation = resolveOutputReservation(normalized)
    const prompt = buildComposioPrompt(normalized)
    assertComposioInputBudget(prompt, effectiveContextWindow(entry, settings.contextWindowOverrides), outputReservation)
    const requested = typeof normalized.reasoningEffort === 'string' && normalized.reasoningEffort !== '' ? normalized.reasoningEffort as ComposioReasoningEffort : undefined
    if (requested !== undefined && !entry.reasoningEfforts.includes(requested)) {
      throw new LlmError(PROVIDER_NAME + ' model ' + entry.fixedWireModel + ' does not support reasoning effort "' + requested + '".', 'INVALID_REQUEST')
    }
    if (normalized.maxTokens !== undefined && normalized.maxTokens > entry.maxOutputTokens) {
      throw new LlmError(PROVIDER_NAME + ' model ' + entry.fixedWireModel + ' max output is ' + entry.maxOutputTokens + ' tokens.', 'INVALID_REQUEST')
    }
    const configured = settings.defaultReasoningEffort !== null && entry.reasoningEfforts.includes(settings.defaultReasoningEffort) ? settings.defaultReasoningEffort : undefined
    const result = await runComposioArena(this.options.fetchFn ?? fetch, credentials.apiKey, entry.fixedWireModel, prompt, requested ?? configured, normalized.signal)
    const allowed = new Set((normalized.tools ?? []).map(tool => tool.name))
    const parsed = parseComposioLocalToolCalls(result.text, allowed)
    let index = 0
    if (parsed.text !== '' || parsed.calls.length === 0) {
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: parsed.text }
      yield { type: 'block-end', index, block: { type: 'text', text: parsed.text } }
      index += 1
    }
    for (const call of parsed.calls) {
      const id = toToolCallId('call_' + crypto.randomUUID().replace(/-/g, ''))
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.arguments }
      yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.arguments } }
      index += 1
    }
    if (result.usage !== undefined) yield { type: 'usage', usage: result.usage }
    yield { type: 'finish', reason: { kind: parsed.calls.length > 0 ? 'tool-calls' : result.finishReason } }
  }
}

export { PROVIDER_ID, PROVIDER_NAME }
