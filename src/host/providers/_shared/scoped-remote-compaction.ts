/** Shared scoped Responses remote-compaction tracker built on Codex checkpoint helpers. */
import type { Message, StreamChunk } from '../../common/llm-compat.ts'
import { asRecord } from '../../common/json-utils.ts'
import {
  checkpointFromMetadata,
  checkpointFromOutputItems,
  codexCompactionPressure,
  codexRemoteCompactionThreshold,
  estimateCodexPayloadTokens,
  projectFreshCodexCompaction,
  withCodexCompactionTrigger,
  type CodexContextAnchor,
  type CodexRemoteCompactionCheckpoint,
} from '../codex-chatgpt/codex-remote-compaction.ts'

export interface ScopedRemoteCompactionCheckpoint extends CodexRemoteCompactionCheckpoint {
  readonly scope: string
}

const GPT_COMPACTION_MODEL_RE = /^(?:gpt-|o[134](?:-|$)|codex)/i
const DISABLED_ENV_VALUES = new Set(['0', 'false', 'no', 'off', 'none'])
const DEFINITE_FAILURE_STATUSES = new Set([400, 404, 405, 422])

function sessionKey(sessionId: string, model: string): string {
  return sessionId.trim() + '\0' + model
}

function sameMetadata(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  if (left.model !== right.model || left.compHash !== right.compHash) return false
  const leftItem = asRecord(left.item)
  const rightItem = asRecord(right.item)
  if (!leftItem || !rightItem) return false
  if (typeof leftItem.id === 'string' && typeof rightItem.id === 'string') return leftItem.id === rightItem.id
  return JSON.stringify(leftItem) === JSON.stringify(rightItem)
}

export function createScopedRemoteCompaction(config: {
  readonly envVar: string
  readonly statusField: string
  readonly providerTag?: string
  readonly requireResponsesProtocol?: boolean
}) {
  const disabledSessions = new Set<string>()
  const responsesModels = new Set<string>()
  const sessionProtocols = new Map<string, string>()

  const isEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
    !DISABLED_ENV_VALUES.has((env[config.envVar] ?? '').trim().toLowerCase())

  const isCompactionModel = (model: string): boolean => GPT_COMPACTION_MODEL_RE.test(model)

  const noteModelProtocol = (model: string, protocol: string): void => {
    if (protocol === 'responses') responsesModels.add(model)
  }

  const noteModelProtocols = (models: readonly string[], protocol: string): void => {
    for (const model of models) noteModelProtocol(model, protocol)
  }

  const noteSessionProtocol = (sessionId: string | undefined, model: string, protocol: string): void => {
    if (sessionId === undefined || sessionId.trim() === '') return
    sessionProtocols.set(sessionKey(sessionId, model), protocol)
    if (sessionProtocols.size > 2048) {
      const oldest = sessionProtocols.keys().next().value
      if (oldest !== undefined) sessionProtocols.delete(oldest)
    }
  }

  const owns = (sessionId: string | undefined, model: string, env: NodeJS.ProcessEnv = process.env): boolean => {
    if (sessionId === undefined || sessionId.trim() === '') return false
    const key = sessionKey(sessionId, model)
    if (config.requireResponsesProtocol) {
      const selected = sessionProtocols.get(key)
      if (!(selected === undefined ? responsesModels.has(model) : selected === 'responses')) return false
    }
    return isEnabled(env) && isCompactionModel(model) && !disabledSessions.has(key)
  }

  const noteResult = (sessionId: string | undefined, model: string, supported: boolean): void => {
    if (sessionId === undefined || sessionId.trim() === '') return
    const key = sessionKey(sessionId, model)
    if (supported) disabledSessions.delete(key)
    else disabledSessions.add(key)
  }

  const reset = (): void => {
    disabledSessions.clear()
    responsesModels.clear()
    sessionProtocols.clear()
  }

  const shouldCompactPayload = (
    payload: Record<string, unknown>,
    contextWindow: number,
    sessionId: string | undefined,
    model: string,
    env: NodeJS.ProcessEnv = process.env,
    anchor: CodexContextAnchor | null = null,
  ): boolean => {
    return shouldCompactTokens(estimateCodexPayloadTokens(payload), contextWindow, sessionId, model, anchor, env)
  }

  /** Token form lets the caller persist the exact body estimate beside the server's count.
   * A freshly compacted answer must omit it because its projected request has a different tail. */
  const shouldCompactTokens = (
    payloadTokens: number,
    contextWindow: number,
    sessionId: string | undefined,
    model: string,
    anchor: CodexContextAnchor | null = null,
    env: NodeJS.ProcessEnv = process.env,
  ): boolean => {
    if (!owns(sessionId, model, env)) return false
    const threshold = codexRemoteCompactionThreshold({ contextWindow })
    return threshold !== null && codexCompactionPressure(payloadTokens, anchor) >= threshold
  }

  const checkpointFromItems = (
    items: readonly unknown[],
    model: string,
    scope: string,
  ): ScopedRemoteCompactionCheckpoint | null => {
    const checkpoint = checkpointFromOutputItems(items, model, null)
    return checkpoint === null ? null : { ...checkpoint, scope }
  }

  const latestCompaction = (
    messages: readonly Message[],
    model: string,
    scope: string,
  ): { index: number; checkpoint: ScopedRemoteCompactionCheckpoint } | null => {
    if (!isEnabled()) return null
    let latest: { index: number; checkpoint: ScopedRemoteCompactionCheckpoint; metadata: Record<string, unknown> } | null = null
    let origin: { index: number; checkpoint: ScopedRemoteCompactionCheckpoint } | null = null
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]!
      if (message.role !== 'assistant' || message.source?.kind !== 'model') continue
      const metadata = asRecord(asRecord(asRecord(message.source.replayState)?.response)?.nativeCompaction)
      if (metadata?.scope !== scope) continue
      if (latest === null) {
        const parsed = checkpointFromMetadata(metadata, model, null)
        if (parsed === null) continue
        latest = { index: i, checkpoint: { ...parsed, scope }, metadata }
        origin = { index: i, checkpoint: latest.checkpoint }
      } else if (sameMetadata(latest.metadata, metadata)) {
        // Older adapters repeated origin metadata on every reply; earliest copy is the true boundary.
        origin = { index: i, checkpoint: latest.checkpoint }
      }
    }
    return origin
  }

  const replayMetadata = (checkpoint: ScopedRemoteCompactionCheckpoint): Record<string, unknown> => ({
    model: checkpoint.model,
    scope: checkpoint.scope,
    item: structuredClone(checkpoint.item),
  })

  const withMetadata = (chunk: StreamChunk, checkpoint: ScopedRemoteCompactionCheckpoint): StreamChunk => {
    if (chunk.type !== 'finish') return chunk
    const replay = asRecord(chunk.replayState)
    const response = asRecord(replay?.response)
    return {
      ...chunk,
      replayState: {
        ...replay,
        response: {
          ...response,
          ...(config.providerTag === undefined ? {} : { provider: config.providerTag }),
          nativeCompaction: replayMetadata(checkpoint),
        },
      },
    }
  }

  const isDefiniteFailure = (error: unknown): boolean => {
    const value = asRecord(error)
    const customStatus = value?.[config.statusField]
    const status = typeof value?.status === 'number' ? value.status
      : typeof customStatus === 'number' ? customStatus : undefined
    return value?.code === 'PROTOCOL_ERROR' || (status !== undefined && DEFINITE_FAILURE_STATUSES.has(status))
  }

  return {
    isEnabled,
    isCompactionModel,
    noteModelProtocol,
    noteModelProtocols,
    noteSessionProtocol,
    owns,
    noteResult,
    reset,
    estimatePayloadTokens: estimateCodexPayloadTokens,
    shouldCompactPayload,
    shouldCompactTokens,
    withTrigger: withCodexCompactionTrigger,
    projectFresh: <T extends Record<string, unknown>>(payload: T, checkpoint: ScopedRemoteCompactionCheckpoint): T =>
      projectFreshCodexCompaction(payload, checkpoint),
    checkpointFromItems,
    latestCompaction,
    replayMetadata,
    withMetadata,
    isDefiniteFailure,
  }
}
