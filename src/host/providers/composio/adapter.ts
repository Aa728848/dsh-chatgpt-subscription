import { createHash } from 'node:crypto'
import {
  LlmAdapter, ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type PreparedAdapterCall,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { localizedProviderName, t } from '../../common/i18n/index.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { LlmError, normalizeGenerateOptions } from '../../common/llm-compat.ts'
import { resolveRequestImages, type AttachmentImageReader } from '../../common/request-images.ts'
import { COMPOSIO_MODEL_ID, type ComposioReasoningEffort } from '../../../shared/composio-contracts.ts'
import { runComposioArena, type ComposioRunResult } from './arena-client.ts'
import type { ComposioAccountPool } from './account-pool.ts'
import { ComposioConversationStore, type ComposioConversationState } from './conversation-store.ts'
import { assertComposioInputBudget, buildComposioLocalToolCorrection, buildComposioPromptPayload, canonicalComposioTools, inspectComposioLocalToolCalls, resolveOutputReservation } from './mapper.ts'
import { catalogModelOptions, effectiveContextWindow, resolveComposioModel, resolvedDefaultMaxTokens } from './model-catalog.ts'
import { ComposioCredentialStore, ComposioSettingsStore, type ComposioCredentials } from './token-store.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

const REMOTE_CONVERSATION_ID = /^[A-Za-z0-9_-]{1,200}$/
const MAX_LOCAL_TOOL_CORRECTIONS = 2

export interface ComposioAdapterOptions {
  fetchFn?: typeof fetch
  attachments?: AttachmentImageReader
  conversationStore?: ComposioConversationStore
  accountPool?: ComposioAccountPool
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex')
}

function isMissingConversation(error: unknown): boolean {
  return error instanceof LlmError && error.code === 'NOT_FOUND'
}

function sumOptional(left: number | undefined, right: number | undefined): number | undefined {
  return left === undefined && right === undefined ? undefined : (left ?? 0) + (right ?? 0)
}

/** Include discarded invalid replies in usage because upstream billed every turn in the same conversation. */
function addTokenUsage(total: TokenUsage | undefined, next: TokenUsage | undefined): TokenUsage | undefined {
  if (next === undefined) return total
  if (total === undefined) return { ...next }
  const totalTokens = total.totalTokens !== undefined && next.totalTokens !== undefined ? total.totalTokens + next.totalTokens : undefined
  const cacheReadTokens = sumOptional(total.cacheReadTokens, next.cacheReadTokens)
  const cacheWriteTokens = sumOptional(total.cacheWriteTokens, next.cacheWriteTokens)
  const reasoningTokens = sumOptional(total.reasoningTokens, next.reasoningTokens)
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

export class ComposioAdapter extends LlmAdapter {
  private readonly store: ComposioCredentialStore
  private readonly settingsStore: ComposioSettingsStore
  private readonly options: ComposioAdapterOptions
  private readonly conversations: ComposioConversationStore
  private readonly accountPool: ComposioAccountPool | undefined

  constructor(
    store: ComposioCredentialStore = new ComposioCredentialStore(),
    settingsStore: ComposioSettingsStore = new ComposioSettingsStore(),
    options: ComposioAdapterOptions = {},
  ) {
    super()
    this.store = store
    this.settingsStore = settingsStore
    this.options = options
    this.accountPool = options.accountPool
    this.conversations = options.conversationStore ?? new ComposioConversationStore()
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: localizedProviderName(provider, PROVIDER_NAME) }
  }

  async listModels(provider?: string): Promise<readonly LlmModelInfo[]> {
    const [settings, credentials, pool] = await Promise.all([
      this.settingsStore.read(), this.store.read().catch(() => null),
      this.accountPool === undefined ? Promise.resolve(null) : this.accountPool.read().catch(() => null),
    ])
    const hasCredential = pool === null ? credentials !== null && credentials.apiKey.trim() !== '' : pool.accounts.length > 0
    if (!settings.enabled || !hasCredential) return []
    const options = catalogModelOptions(settings)
    const visible = settings.enabledModelIds === null ? options : options.filter(model => model.enabled)
    return visible.map(model => ({
      provider: provider || PROVIDER_ID,
      id: model.id,
      name: model.name,
      inputModalities: model.supportsImages ? ['text', 'image'] as const : ['text'] as const,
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
      inputModalities: entry.supportsImages ? ['text', 'image'] : ['text'],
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

  private async markAccountFailure(pool: ComposioAccountPool, accountId: string, error: unknown): Promise<boolean> {
    if (!(error instanceof LlmError)) return false
    if (error.code === 'INVALID_CREDENTIAL') {
      const status = error.message.includes('refused') ? 'invalid' : 'expired'
      await pool.markAuthFailed(accountId, error.message, status).catch(() => undefined)
      return true
    }
    if (error.code === 'RATE_LIMIT') {
      await pool.markCooldown(accountId, 60_000, 'Dashboard rate limit').catch(() => undefined)
      return true
    }
    return false
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const settings = await this.settingsStore.read()
    if (!settings.enabled) throw new LlmError(PROVIDER_NAME + ' is disabled in settings.', 'PROVIDER_ERROR')
    if (options.signal?.aborted) throw new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED')
    if (this.accountPool === undefined) {
      const stored = await this.store.read().catch(() => null)
      if (stored === null || stored.apiKey.trim() === '') {
        throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
      }
    } else {
      const pool = await this.accountPool.read().catch(() => null)
      if (pool !== null && pool.accounts.length === 0) {
        throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
      }
    }
    const normalized = normalizeGenerateOptions(options)
    const entry = resolveComposioModel(normalized.model || COMPOSIO_MODEL_ID)
    const outputReservation = resolveOutputReservation(normalized)
    const contextWindow = effectiveContextWindow(entry, settings.contextWindowOverrides)
    const resolvedImages = await resolveRequestImages(normalized, this.options.attachments, normalized.signal)
    const fullPrompt = buildComposioPromptPayload(normalized, { images: resolvedImages, acceptsImages: entry.supportsImages })
    assertComposioInputBudget(fullPrompt.text, contextWindow, outputReservation, undefined, fullPrompt.images.length)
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
    const hasTools = Array.isArray(normalized.tools) && normalized.tools.length > 0
    const toolsFingerprint = digest(canonicalComposioTools(normalized.tools))
    const emptyToolsFingerprint = digest([])
    const fetchFn = this.options.fetchFn ?? fetch
    const runAttempt = async (credentials: ComposioCredentials) => {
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
      let protocolSent = hasTools
      let protocolInLastPrompt = hasTools
      if (continuation !== undefined) {
        const from = continuation.knownInputCount + 1
        const toolsChanged = continuation.toolsFingerprint !== toolsFingerprint
        const protocolAlreadySent = continuation.protocolSent ?? (continuation.toolsFingerprint !== emptyToolsFingerprint)
        const includeProtocol = hasTools && !protocolAlreadySent
        prompt = buildComposioPromptPayload(normalized, {
          from,
          images: resolvedImages,
          acceptsImages: entry.supportsImages,
          includeProtocol,
          includeReminder: includeProtocol,
          toolsUpdated: toolsChanged && hasTools && protocolAlreadySent,
          toolsDisabled: toolsChanged && !hasTools,
        })
        assertComposioInputBudget(prompt.text, contextWindow, outputReservation, undefined, prompt.images.length)
        protocolInLastPrompt = includeProtocol
        protocolSent = protocolAlreadySent || includeProtocol
      }
      let result: ComposioRunResult
      if (continuation !== undefined) {
        try {
          result = await runComposioArena(fetchFn, credentials.apiKey, entry.fixedWireModel, prompt.text, effort, normalized.signal, continuation.conversationId, prompt.images)
        } catch (error) {
          if (!isMissingConversation(error)) throw error
          if (sessionKey !== undefined) await this.conversations.delete(sessionKey).catch(() => undefined)
          result = await runComposioArena(fetchFn, credentials.apiKey, entry.fixedWireModel, fullPrompt.text, effort, normalized.signal, undefined, fullPrompt.images)
          protocolSent = hasTools
          protocolInLastPrompt = hasTools
        }
      } else {
        result = await runComposioArena(fetchFn, credentials.apiKey, entry.fixedWireModel, fullPrompt.text, effort, normalized.signal, undefined, fullPrompt.images)
      }
      const saveConversation = async (snapshot: ComposioRunResult): Promise<void> => {
        if (sessionKey === undefined) return
        if (snapshot.conversationId !== undefined && REMOTE_CONVERSATION_ID.test(snapshot.conversationId)) {
          if (continuation !== undefined && snapshot.conversationId !== continuation.conversationId) protocolSent = protocolInLastPrompt
          await this.conversations.set(sessionKey, {
            conversationId: snapshot.conversationId, model: entry.fixedWireModel, reasoningEffort: effort ?? null, scope,
            knownInputCount: normalized.messages.length, knownInputHash: digest(normalized.messages), toolsFingerprint, protocolSent,
          }).catch(() => undefined)
        } else {
          await this.conversations.delete(sessionKey).catch(() => undefined)
        }
      }
      await saveConversation(result)
      const allowed = new Set((normalized.tools ?? []).map(tool => tool.name))
      let parsed = inspectComposioLocalToolCalls(result.text, allowed)
      let totalUsage = result.usage
      for (let attempt = 0; !parsed.ok && attempt < MAX_LOCAL_TOOL_CORRECTIONS; attempt += 1) {
        const activeConversationId: string | undefined = result.conversationId ?? continuation?.conversationId
        if (activeConversationId === undefined || !REMOTE_CONVERSATION_ID.test(activeConversationId)) break
        const correction = buildComposioLocalToolCorrection(parsed.error, allowed)
        const corrected = await runComposioArena(fetchFn, credentials.apiKey, entry.fixedWireModel, correction, effort, normalized.signal, activeConversationId)
        totalUsage = addTokenUsage(totalUsage, corrected.usage)
        const conversationId: string = corrected.conversationId !== undefined && REMOTE_CONVERSATION_ID.test(corrected.conversationId) ? corrected.conversationId : activeConversationId
        result = { ...corrected, conversationId, ...(totalUsage === undefined ? {} : { usage: totalUsage }) }
        parsed = inspectComposioLocalToolCalls(result.text, allowed)
        if (corrected.conversationId !== undefined) await saveConversation(result)
      }
      if (!parsed.ok) throw new LlmError(PROVIDER_NAME + ' ' + parsed.error, 'PROVIDER_ERROR')
      if (totalUsage !== undefined) result = { ...result, usage: totalUsage }
      return { result, parsed }
    }
    let outcome: Awaited<ReturnType<typeof runAttempt>> | undefined
    const excluded = new Set<string>()
    while (outcome === undefined) {
      let credentials: ComposioCredentials
      let accountId: string | undefined
      if (this.accountPool === undefined) {
        const stored = await this.store.read().catch(() => null)
        if (stored === null || stored.apiKey.trim() === '') {
          throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
        }
        credentials = stored
      } else {
        const picked = await this.accountPool.getEffectiveCredential(excluded, fetchFn)
        credentials = picked.credentials
        accountId = picked.account.id
        excluded.add(accountId)
      }
      try {
        outcome = await runAttempt(credentials)
      } catch (error) {
        if (this.accountPool === undefined || accountId === undefined
          || !(await this.markAccountFailure(this.accountPool, accountId, error))) {
          throw error
        }
        if (!(await this.accountPool.hasAnotherAvailableAccount(excluded).catch(() => false))) throw error
      }
    }
    const { result, parsed } = outcome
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
