import { createHash } from 'node:crypto'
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
import { ComposioConversationStore, type ComposioConversationState } from './conversation-store.ts'
import { assertComposioInputBudget, buildComposioPrompt, parseComposioLocalToolCalls, resolveOutputReservation } from './mapper.ts'
import { catalogModelOptions, effectiveContextWindow, resolveComposioModel, resolvedDefaultMaxTokens } from './model-catalog.ts'
import { ComposioCredentialStore, ComposioSettingsStore } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

const REMOTE_CONVERSATION_ID = /^[A-Za-z0-9_-]{1,200}$/

export interface ComposioAdapterOptions {
  fetchFn?: typeof fetch
  conversationStore?: ComposioConversationStore
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex')
}

function isMissingConversation(error: unknown): boolean {
  return error instanceof LlmError && error.code === 'NOT_FOUND'
}

export class ComposioAdapter extends LlmAdapter {
  private readonly store: ComposioCredentialStore
  private readonly settingsStore: ComposioSettingsStore
  private readonly options: ComposioAdapterOptions
  private readonly conversations: ComposioConversationStore

  constructor(
    store: ComposioCredentialStore = new ComposioCredentialStore(),
    settingsStore: ComposioSettingsStore = new ComposioSettingsStore(),
    options: ComposioAdapterOptions = {},
  ) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.options = options
    this.conversations = options.conversationStore ?? new ComposioConversationStore()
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
    const contextWindow = effectiveContextWindow(entry, settings.contextWindowOverrides)
    const fullPrompt = buildComposioPrompt(normalized)
    assertComposioInputBudget(fullPrompt, contextWindow, outputReservation)
    const requested = typeof normalized.reasoningEffort === 'string' && normalized.reasoningEffort !== '' ? normalized.reasoningEffort as ComposioReasoningEffort : undefined
    if (requested !== undefined && !entry.reasoningEfforts.includes(requested)) {
      throw new LlmError(PROVIDER_NAME + ' model ' + entry.fixedWireModel + ' does not support reasoning effort "' + requested + '".', 'INVALID_REQUEST')
    }
    if (normalized.maxTokens !== undefined && normalized.maxTokens > entry.maxOutputTokens) {
      throw new LlmError(PROVIDER_NAME + ' model ' + entry.fixedWireModel + ' max output is ' + entry.maxOutputTokens + ' tokens.', 'INVALID_REQUEST')
    }
    const configured = settings.defaultReasoningEffort !== null && entry.reasoningEfforts.includes(settings.defaultReasoningEffort) ? settings.defaultReasoningEffort : undefined
    const effort = requested ?? configured
    const rawSessionId = normalized.purpose === undefined && normalized.sessionId !== undefined ? String(normalized.sessionId) : ''
    const sessionKey = rawSessionId.trim() === '' ? undefined : rawSessionId
    const toolsFingerprint = digest(normalized.tools ?? [])
    const scope = digest(credentials.apiKey)
    let continuation: ComposioConversationState | undefined
    if (sessionKey !== undefined) {
      const saved = await this.conversations.get(sessionKey).catch(() => undefined)
      if (saved !== undefined) {
        const sameRoute = saved.scope === scope && saved.model === entry.fixedWireModel && saved.reasoningEffort === (effort ?? null)
        const hasRemoteReply = normalized.messages.length > saved.knownInputCount + 1
        const stablePrefix = hasRemoteReply && digest(normalized.messages.slice(0, saved.knownInputCount)) === saved.knownInputHash
        if (sameRoute && stablePrefix) continuation = saved
        else await this.conversations.delete(sessionKey).catch(() => undefined)
      }
    }
    let prompt = fullPrompt
    if (continuation !== undefined) {
      const from = continuation.knownInputCount + 1
      const toolsChanged = continuation.toolsFingerprint !== toolsFingerprint
      const hasTools = Array.isArray(normalized.tools) && normalized.tools.length > 0
      prompt = buildComposioPrompt(normalized, { from, includeProtocol: toolsChanged && hasTools, includeReminder: toolsChanged && hasTools, toolsDisabled: toolsChanged && !hasTools })
      assertComposioInputBudget(prompt, contextWindow, outputReservation)
    }
    const fetchFn = this.options.fetchFn ?? fetch
    let result
    if (continuation !== undefined) {
      try {
        result = await runComposioArena(fetchFn, credentials.apiKey, entry.fixedWireModel, prompt, effort, normalized.signal, continuation.conversationId)
      } catch (error) {
        if (sessionKey !== undefined) await this.conversations.delete(sessionKey).catch(() => undefined)
        if (!isMissingConversation(error)) throw error
        result = await runComposioArena(fetchFn, credentials.apiKey, entry.fixedWireModel, fullPrompt, effort, normalized.signal)
      }
    } else {
      result = await runComposioArena(fetchFn, credentials.apiKey, entry.fixedWireModel, fullPrompt, effort, normalized.signal)
    }
    if (sessionKey !== undefined) {
      if (result.conversationId !== undefined && REMOTE_CONVERSATION_ID.test(result.conversationId)) {
        await this.conversations.set(sessionKey, {
          conversationId: result.conversationId, model: entry.fixedWireModel, reasoningEffort: effort ?? null, scope,
          knownInputCount: normalized.messages.length, knownInputHash: digest(normalized.messages), toolsFingerprint,
        }).catch(() => undefined)
      } else {
        await this.conversations.delete(sessionKey).catch(() => undefined)
      }
    }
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
