import type { Message, StreamChunk } from '../../common/llm-compat.ts'
import {
  checkpointFromMetadata,
  checkpointFromOutputItems,
  codexRemoteCompactionThreshold,
  estimateCodexPayloadTokens,
  projectFreshCodexCompaction,
  withCodexCompactionTrigger,
  type CodexRemoteCompactionCheckpoint,
} from '../codex-chatgpt/codex-remote-compaction.ts'

/** An encrypted checkpoint is valid only for the key that minted it. */
export interface Sub2ApiRemoteCompactionCheckpoint extends CodexRemoteCompactionCheckpoint {
  readonly scope: string
}

/** Sessions whose current upstream cannot take remote compaction fall back to DSH. */
const disabledSessions = new Set<string>()
/** Models known to be served through the Responses entry. */
const responsesModels = new Set<string>()
/** The protocol actually selected for a live session/model request. */
const sessionProtocols = new Map<string, string>()

export function sub2ApiRemoteCompactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.DSH_SUB2API_REMOTE_COMPACTION ?? '').trim().toLowerCase()
  return !['0', 'false', 'no', 'off', 'none'].includes(raw)
}

/** Compaction is a GPT/Codex feature; other Responses models keep the full transcript. */
export function sub2ApiRemoteCompactionModel(model: string): boolean {
  return /^(?:gpt-|o[134](?:-|$)|codex)/i.test(model)
}

export function noteSub2ApiModelProtocol(model: string, protocol: string): void {
  if (protocol === 'responses') responsesModels.add(model)
}

export function noteSub2ApiModelProtocols(models: readonly string[], protocol: string): void {
  for (const model of models) noteSub2ApiModelProtocol(model, protocol)
}

function sessionKey(sessionId: string, model: string): string {
  return sessionId.trim() + '\0' + model
}

function sameSub2ApiCompactionMetadata(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  if (left.model !== right.model || left.compHash !== right.compHash) return false
  const leftItem = record(left.item)
  const rightItem = record(right.item)
  if (!leftItem || !rightItem) return false
  if (typeof leftItem.id === 'string' && typeof rightItem.id === 'string') return leftItem.id === rightItem.id
  return JSON.stringify(leftItem) === JSON.stringify(rightItem)
}

export function noteSub2ApiSessionProtocol(sessionId: string | undefined, model: string, protocol: string): void {
  if (sessionId === undefined || sessionId.trim() === '') return
  sessionProtocols.set(sessionKey(sessionId, model), protocol)
  if (sessionProtocols.size > 2048) {
    const oldest = sessionProtocols.keys().next().value
    if (oldest !== undefined) sessionProtocols.delete(oldest)
  }
}

/** Whether ordinary pressure compaction should be left to the native Responses path. */
export function sub2ApiRemoteCompactionOwns(
  sessionId: string | undefined,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (sessionId === undefined || sessionId.trim() === '') return false
  const key = sessionKey(sessionId, model)
  const selected = sessionProtocols.get(key)
  return (selected === undefined ? responsesModels.has(model) : selected === 'responses')
    && sub2ApiRemoteCompactionEnabled(env) && sub2ApiRemoteCompactionModel(model)
    && !disabledSessions.has(key)
}

export function noteSub2ApiRemoteCompactionResult(sessionId: string | undefined, model: string, supported: boolean): void {
  if (sessionId === undefined || sessionId.trim() === '') return
  const key = sessionKey(sessionId, model)
  if (supported) disabledSessions.delete(key)
  else disabledSessions.add(key)
}

/** Test seam; production state changes only through request outcomes. */
export function resetSub2ApiRemoteCompaction(): void {
  disabledSessions.clear()
  responsesModels.clear()
  sessionProtocols.clear()
}

export function shouldCompactSub2ApiPayload(
  payload: Record<string, unknown>,
  contextWindow: number,
  sessionId: string | undefined,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!sub2ApiRemoteCompactionOwns(sessionId, model, env)) return false
  const threshold = codexRemoteCompactionThreshold({ contextWindow })
  return threshold !== null && estimateCodexPayloadTokens(payload) >= threshold
}

export function withSub2ApiCompactionTrigger(payload: Record<string, unknown>): Record<string, unknown> {
  return withCodexCompactionTrigger(payload)
}

export function projectFreshSub2ApiCompaction<T extends Record<string, unknown>>(
  payload: T,
  checkpoint: Sub2ApiRemoteCompactionCheckpoint,
): T {
  return projectFreshCodexCompaction(payload, checkpoint)
}

export function sub2ApiCheckpointFromOutputItems(
  items: readonly unknown[],
  model: string,
  scope: string,
): Sub2ApiRemoteCompactionCheckpoint | null {
  const checkpoint = checkpointFromOutputItems(items, model, null)
  return checkpoint === null ? null : { ...checkpoint, scope }
}

/** Latest compatible checkpoint in the durable DSH transcript. */
export function latestSub2ApiCompaction(
  messages: readonly Message[],
  model: string,
  scope: string,
): { index: number; checkpoint: Sub2ApiRemoteCompactionCheckpoint } | null {
  if (!sub2ApiRemoteCompactionEnabled()) return null
  let latest: { index: number; checkpoint: Sub2ApiRemoteCompactionCheckpoint; metadata: Record<string, unknown> } | null = null
  let origin: { index: number; checkpoint: Sub2ApiRemoteCompactionCheckpoint } | null = null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'assistant' || message.source?.kind !== 'model') continue
    const replay = record(message.source.replayState)
    const response = record(replay?.response)
    const metadata = record(response?.nativeCompaction)
    if (metadata?.scope !== scope) continue
    if (latest === null) {
      const parsed = checkpointFromMetadata(metadata, model, null)
      if (parsed === null) continue
      latest = { index, checkpoint: { ...parsed, scope }, metadata }
      origin = { index, checkpoint: latest.checkpoint }
    } else if (sameSub2ApiCompactionMetadata(latest.metadata, metadata)) {
      origin = { index, checkpoint: latest.checkpoint }
    }
  }
  return origin
}

export function sub2ApiCompactionReplayMetadata(checkpoint: Sub2ApiRemoteCompactionCheckpoint): Record<string, unknown> {
  return { model: checkpoint.model, scope: checkpoint.scope, item: structuredClone(checkpoint.item) }
}

/** Preserve the key scope that the Codex parser's own metadata does not know about. */
export function withSub2ApiCompactionMetadata(
  chunk: StreamChunk,
  checkpoint: Sub2ApiRemoteCompactionCheckpoint,
): StreamChunk {
  if (chunk.type !== 'finish') return chunk
  const replay = record(chunk.replayState)
  const response = record(replay?.response)
  return {
    ...chunk,
    replayState: {
      ...replay,
      response: { ...response, provider: 'sub2api', nativeCompaction: sub2ApiCompactionReplayMetadata(checkpoint) },
    },
  }
}

/** Only a definite protocol refusal disables remote attempts; transport failures stay retryable. */
export function isDefiniteSub2ApiCompactionFailure(error: unknown): boolean {
  const value = record(error)
  const status = typeof value?.status === 'number' ? value.status
    : typeof value?.sub2ApiStatus === 'number' ? value.sub2ApiStatus : undefined
  return value?.code === 'PROTOCOL_ERROR' || (status !== undefined && [400, 404, 405, 422].includes(status))
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}