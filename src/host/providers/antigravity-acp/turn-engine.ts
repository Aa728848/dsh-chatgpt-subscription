import { LlmError } from '../../common/llm-compat.ts'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { asRecord } from '../../common/json-utils.ts'
import { AcpClient, AcpError } from './acp-client.ts'
import { acpError } from './errors.ts'
import { ACP_AUTH_REQUIRED_CODE } from './types.ts'
import type { AntigravityAcpToolActivityDto } from '../../../shared/antigravity-acp-contracts.ts'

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
  session?: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  let latest: Record<string, unknown> | undefined
  const configure = async (configId: string, value: string, required: boolean) => {
    checkActive(signal)
    try {
      const result = await client.request('session/set_config_option', { sessionId, configId, value }, signal)
      checkActive(signal)
      const reply = asRecord(result)
      if (Array.isArray(reply?.configOptions)) latest = reply
      return reply
    } catch (error) {
      checkActive(signal)
      const failure = asLlmError(error)
      if (required) {
        // Keep explicit account/session/method refusals: misreporting them as catalogue errors hides the fix.
        if (failure.code === 'ACP_AUTH_REQUIRED' || failure.code === 'ACP_SESSION_EXPIRED'
          || failure.code === 'ACP_METHOD_UNSUPPORTED' || failure.code === 'ACP_UPSTREAM_BLOCKED') {
          throw failure
        }
        const message = (error instanceof Error ? error.message : '').slice(0, 2_048)
        if (UPSTREAM_DECLINED.test(message)) {
          throw acpError('ACP_UPSTREAM_BLOCKED')
        }
        if ((error instanceof AcpError && error.code === undefined)
          || /\b(?:EOF|EPIPE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|timeout|timed out|deadline exceeded|connection (?:reset|closed|refused)|network is unreachable|no such host|bad gateway|service unavailable|502|503|504)\b|failed to (?:get|load) (?:model config|load code assist)/i.test(message)) {
          throw acpError('ACP_MODEL_CATALOG_UNAVAILABLE')
        }
        const lower = message.slice(0, 512).toLowerCase()
        if (lower.includes('unknown model') || lower.includes('unsupported model') || lower.includes('invalid model')
          || (lower.includes('model') && (lower.includes('not found') || lower.includes('not supported') || lower.includes('does not exist')))) {
          throw new LlmError('Antigravity rejected the selected model.', 'UNSUPPORTED_OPTION')
        }
        if (!hasCompleteModelCatalog(session)) throw acpError('ACP_MODEL_CATALOG_UNAVAILABLE')
        throw new LlmError(`Antigravity ACP rejected model "${value}".`, 'UNSUPPORTED_OPTION')
      }
      if (error instanceof AcpError && error.code === undefined) throw failure
      return undefined
    }
  }
  const afterModel = model === undefined ? undefined : await configure('model', model, true)
  if (effort === undefined) return latest
  const levels = configOptionValues(afterModel, 'thought_level')
  if (levels === undefined || levels.includes(effort)) await configure('thought_level', effort, false)
  else if (model !== undefined) {
    const variants = configOptionValues(afterModel, 'model')
    const variant = `${model}-${effort}`
    if (variants?.includes(variant)) await configure('model', variant, false)
  }
  return latest
}

/** Prefer the current config list; older ACP servers advertise a separate modes selector. */
function modeOption(source: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const options = source?.configOptions
  return Array.isArray(options) ? asRecord(options.find(item => asRecord(item)?.id === 'mode')) : undefined
}

function offersAuto(option: Record<string, unknown>): boolean {
  if (option.type !== undefined && option.type !== 'select') return false
  return Array.isArray(option.options) && option.options.some(item => {
    const row = asRecord(item)
    return row?.value === 'auto' || (typeof row?.group === 'string' && Array.isArray(row.options)
      && row.options.some((child: unknown) => asRecord(child)?.value === 'auto'))
  })
}

export interface AutoModeSelection {
  status: NonNullable<AntigravityAcpToolActivityDto['autoMode']>
  /** A legacy standalone selector is independent of model and effort config lists. */
  standalone?: boolean
}

// https://antigravity.google/docs/ide/extensions/acp.md — Auto depends on the account and terminal sandbox.
export async function configureAutoMode(
  client: AcpClient, sessionId: string, session: Record<string, unknown> | undefined,
  configured: Record<string, unknown> | undefined, signal: AbortSignal, previous?: AutoModeSelection,
): Promise<AutoModeSelection> {
  checkActive(signal)
  const mode = modeOption(configured ?? session)
  if (mode) {
    if (mode.currentValue === 'auto') return { status: 'active' }
    if (!offersAuto(mode)) return { status: 'unavailable' }
  } else {
    if (previous?.standalone) return previous
    // A later complete config response can withdraw an earlier mode selector.
    if (configured && modeOption(session)) return { status: 'unavailable' }
    const modes = asRecord(session?.modes)
    if (modes?.currentModeId === 'auto') return { status: 'active', standalone: true }
    if (!Array.isArray(modes?.availableModes) || !modes.availableModes.some(item => asRecord(item)?.id === 'auto')) {
      return { status: 'unavailable' }
    }
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)])
  try {
    if (mode) {
      const reply = asRecord(await client.request('session/set_config_option', { sessionId, configId: 'mode', value: 'auto' }, deadline))
      return { status: modeOption(reply)?.currentValue === 'auto' ? 'active' : 'rejected' }
    }
    await client.request('session/set_mode', { sessionId, modeId: 'auto' }, deadline)
    return { status: 'active', standalone: true }
  } catch (error) {
    checkActive(signal)
    // A mode refusal should not discard a healthy session or start a second prompt.
    const { code } = asLlmError(error)
    if (deadline.aborted || code === 'ACP_METHOD_UNSUPPORTED' || code === 'ACP_INVALID_PARAMS' || code === 'ACP_RPC_ERROR') {
      return { status: 'rejected', standalone: !mode }
    }
    throw error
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

function hasCompleteModelCatalog(session: Record<string, unknown> | undefined): boolean {
  const rawOptions = session?.configOptions
  if (Array.isArray(rawOptions)) {
    const catalogs = rawOptions.filter((entry) => asRecord(entry)?.id === 'model')
    if (catalogs.length === 1) {
      const options = asRecord(catalogs[0])?.options
      return Array.isArray(options)
        && options.length > 0
        && options.every((option) => {
          const record = asRecord(option)
          return typeof record?.value === 'string'
            && record.value.trim().length > 0
            && record.group === undefined
            && record.options === undefined
        })
    }
    if (catalogs.length > 1) return false
  }
  return modelIdsOf(session).length > 0
}

function modelIdsOf(session: Record<string, unknown> | undefined): string[] {
  const ids = configOptionValues(session, 'model') ?? []
  const out = [...ids]
  const rawModels = asRecord(session?.models)?.availableModels ?? session?.availableModels
  if (Array.isArray(rawModels)) {
    for (const entry of rawModels) {
      const id = typeof entry === 'string' ? entry : asRecord(entry)?.modelId
      if (typeof id === 'string' && id.length > 0 && !out.includes(id)) out.push(id)
    }
  }
  const current = asRecord(session?.models)?.currentModelId ?? session?.currentModelId
  if (typeof current === 'string' && current.length > 0 && !out.includes(current)) out.push(current)
  return out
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
