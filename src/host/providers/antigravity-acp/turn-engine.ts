import { LlmError } from '../../common/llm-compat.ts'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { asRecord } from '../../common/json-utils.ts'
import { AcpClient, AcpError } from './acp-client.ts'
import { acpError } from './errors.ts'
import { ACP_AUTH_REQUIRED_CODE } from './types.ts'

export type Completion = 'end_turn' | 'max_tokens' | 'cancelled'
export type TurnOutcome =
  | { status: 'completed' | 'cancelled'; stopReason: Completion; usage?: TokenUsage; error?: never }
  | { status: 'rejected' | 'interrupted'; error: LlmError; stopReason?: never; usage?: never }

export function checkActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new LlmError('The Antigravity ACP turn was cancelled.', 'ABORTED')
}

/** Setup RPCs follow the consumer deadline. A dispatched prompt is cancelled only by session/cancel. */
export async function configureModel(
  client: AcpClient, sessionId: string, model: string | undefined, effort: string | undefined, signal?: AbortSignal,
): Promise<void> {
  const configure = async (configId: string, value: string, required: boolean) => {
    checkActive(signal)
    try {
      const result = await client.request('session/set_config_option', { sessionId, configId, value }, signal)
      checkActive(signal)
      return asRecord(result)
    } catch (error) {
      checkActive(signal)
      if (error instanceof AcpError && error.code === undefined) throw asLlmError(error)
      if (required) throw new LlmError(`Antigravity ACP rejected ${configId} "${value}".`, 'UNSUPPORTED_OPTION')
      return undefined
    }
  }
  const afterModel = model === undefined ? undefined : await configure('model', model, true)
  if (effort === undefined) return
  const levels = configOptionValues(afterModel, 'thought_level')
  if (levels === undefined || levels.includes(effort)) await configure('thought_level', effort, false)
  else if (model !== undefined) {
    const variants = configOptionValues(afterModel, 'model')
    const variant = `${model}-${effort}`
    if (variants?.includes(variant)) await configure('model', variant, false)
  }
}

/** No implicit success: a terminal ACP result must contain a known stop reason. */
export function terminalReason(result: unknown): Completion {
  const reason = asRecord(result)?.stopReason
  switch (reason) {
    case 'end_turn':
    case 'max_tokens':
    case 'cancelled': return reason
    case 'refusal': throw acpError('ACP_REFUSAL')
    case 'max_turn_requests': throw acpError('ACP_SESSION_LIMIT')
    default: throw acpError('ACP_UNKNOWN_STOP')
  }
}

export function promptFailure(cause: unknown): Extract<TurnOutcome, { error: LlmError }> {
  const error = asLlmError(cause)
  if (error.code === 'ACP_DISCONNECTED') return { status: 'interrupted', error: acpError('ACP_PROMPT_INTERRUPTED') }
  if (error.code === 'ACP_RPC_ERROR' || error.code === 'ABORTED') return { status: 'interrupted', error }
  return { status: 'rejected', error }
}

/**
 * Text that means the *service* declined the account rather than the agent failing.
 *
 * ACP carries upstream failures inside a JSON-RPC error message, so the sentence
 * is the only place that distinction survives. The list is deliberately about
 * what a user can act on - a quota, a policy or verification block, a rate limit -
 * and a match is reported as {@link ACP_UPSTREAM_BLOCKED}, which is not retried.
 */
const UPSTREAM_DECLINED = /\b(?:429|403)\b|rate.?limit|too many requests|quota|resource[_ ]exhausted|terms of service|\btos\b|violat|valid(?:ation)?[_ ]required|permission[_ ]denied|account[_ ](?:disabled|suspended)|policy[_ ]violation|verification|verify your|unusual activity|risk|suspended|forbidden/i

export function asLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  if (error instanceof Error && error.name === 'AbortError') {
    return new LlmError('The Antigravity ACP turn was cancelled.', 'ABORTED')
  }
  if (error instanceof AcpError) {
    // `needsAuth` already treats the sentence as proof, so the classification
    // does too instead of reporting a retryable transport fault.
    if (error.code === ACP_AUTH_REQUIRED_CODE || /authentication required/i.test(error.message)) {
      return acpError('ACP_AUTH_REQUIRED')
    }
    // Local transport failures have no JSON-RPC code. A server refusal does.
    if (error.code === undefined) return acpError('ACP_DISCONNECTED', error.message)
    // JSON-RPC's own reserved codes: the server understood the shape and said no.
    if (error.code === -32602) return acpError('ACP_INVALID_PARAMS')
    if (error.code === -32601) return acpError('ACP_METHOD_UNSUPPORTED')
    if (error.code === -32002) return acpError('ACP_SESSION_EXPIRED')
    if (UPSTREAM_DECLINED.test(error.message.slice(0, 2_048))) return acpError('ACP_UPSTREAM_BLOCKED')
    return acpError('ACP_RPC_ERROR')
  }
  const message = error instanceof Error ? error.message : String(error)
  // A dead pipe, a killed child, or an unreachable executable all land here; the
  // code names the one thing the user can act on (retry vs install).
  if (/ENOENT|not found|cannot find/i.test(message)) return acpError('ACP_BINARY_UNAVAILABLE', message)
  return acpError('ACP_DISCONNECTED', message)
}

function configOptionValues(result: Record<string, unknown> | undefined, configId: string): string[] | undefined {
  const options = result?.configOptions
  if (!Array.isArray(options)) return undefined
  for (const entry of options) {
    const record = asRecord(entry)
    if (record?.id !== configId) continue
    const values = record.options
    if (!Array.isArray(values)) return undefined
    return values.flatMap((option) => {
      const value = asRecord(option)?.value
      return typeof value === 'string' ? [value] : []
    })
  }
  return undefined
}
