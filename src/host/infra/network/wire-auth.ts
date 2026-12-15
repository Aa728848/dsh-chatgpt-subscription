import { createHash, randomUUID } from 'node:crypto'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { CODEX_OPENAI_BETA, CODEX_ORIGINATOR, CODEX_UPSTREAM_VERSION, PLUGIN_VERSION } from '../../../compat.ts'
import type { StoredOAuthCredentials } from '../storage/token-store.ts'

/**
 * Turn state echoed on the next request within the SAME human turn. Reuse across
 * turns violates the client/server contract; the token is account-scoped and
 * discarded when auth ownership changes.
 */
export const CODEX_TURN_STATE_HEADER = 'x-codex-turn-state'
/**
 * Responses-only routing hint: tells the backend the model and optional service
 * tier instead of making it infer either from the body.
 */
export const CODEX_ROUTING_HINT_HEADER = 'x-codex-routing-hint'
/**
 * Marks the Responses Lite shape (tools inside `input`). Header and Lite body
 * must travel together, or the backend reads the request as the other shape.
 */
export const CODEX_RESPONSES_LITE_HEADER = 'x-openai-internal-codex-responses-lite'

export function codexRoutingHint(model: string, serviceTier?: string): string {
  return serviceTier === undefined || serviceTier === ''
    ? `model=${model}`
    : `model=${model};tier=${serviceTier}`
}

export interface CodexHeaderOptions {
  turnState?: string
  /** Codex CLI release reported in the user-agent; defaults to the shipped version. */
  clientVersion?: string
}

export function codexHeaders(
  credentials: StoredOAuthCredentials,
  sessionId?: string,
  options: CodexHeaderOptions = {},
): Record<string, string> {
  const dshAgent = attributionHeaders()['user-agent'] ?? 'dsh/unknown'
  return {
    authorization: `Bearer ${credentials.accessToken}`,
    ...(credentials.accountId ? { 'chatgpt-account-id': credentials.accountId } : {}),
    // Beta-gated surface: without this header the backend answers differently.
    'openai-beta': CODEX_OPENAI_BETA,
    originator: CODEX_ORIGINATOR,
    // Match the official client identity/version first; keep the plugin version as
    // a suffix so this build stays identifiable.
    'user-agent': `codex_cli_rs/${options.clientVersion ?? CODEX_UPSTREAM_VERSION} (${dshAgent}) dsh-chatgpt-subscription/${PLUGIN_VERSION}`,
    ...(sessionId ? { 'session-id': sessionId } : {}),
    ...(options.turnState ? { [CODEX_TURN_STATE_HEADER]: options.turnState } : {}),
  }
}

/**
 * Local digest of the signer, compared locally and never sent or logged: turn
 * state is account-scoped, so the client must notice a signer change.
 */
export function authOwnerKey(credentials: StoredOAuthCredentials): string {
  return createHash('sha256')
    .update(credentials.accountId ?? '')
    .update('\0')
    .update(credentials.accessToken)
    .digest('hex')
    .slice(0, 32)
}

export function stableSessionId(value: string | undefined): string {
  const source = value === undefined || value === '' ? randomUUID() : value
  return `dsh-${createHash('sha256').update(source).digest('hex').slice(0, 32)}`
}

export function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')
  if (raw === null) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10 * 60_000)
  const timestamp = Date.parse(raw)
  if (!Number.isFinite(timestamp)) return undefined
  return Math.min(Math.max(0, timestamp - Date.now()), 10 * 60_000)
}
