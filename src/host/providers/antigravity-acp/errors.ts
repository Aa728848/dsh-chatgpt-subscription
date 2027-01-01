/**
 * Stable ACP failure codes. Each code names one actionable condition so users, logs,
 * and cards can distinguish them; every entry carries its user-facing recovery sentence.
 */

import { LlmError } from '../../common/llm-compat.ts'

/** Every failure code this line raises. */
export const ACP_ERROR_CODES = {
  ACP_PERMISSION_DENIED: 'The current Antigravity tool policy denied the operation.',
  ACP_PROFILE_INVALID: 'Antigravity could not construct the requested tool executor for this session.',
  ACP_UNCONFIRMED_TOOL_RESULT: 'Tool delivery was not confirmed. Check the original result before taking further action.',
  ACP_MODEL_CATALOG_UNAVAILABLE: 'The current model catalogue could not be verified. Check connectivity and refresh the catalogue.',
  /** No cached credentials; the official process asked for a sign-in. */
  ACP_AUTH_REQUIRED: 'The Antigravity CLI is not signed in. Run `agy acp --login` or use the sign-in button in this card.',
  /** The executable is missing or cannot be started. */
  ACP_BINARY_UNAVAILABLE: 'No usable Antigravity CLI (agy) was found. Install it, or let this line download the official ACP server.',
  /** The agent process exited before a prompt was sent. */
  ACP_DISCONNECTED: 'The Antigravity agent process ended before the prompt was sent. Retry to reconnect.',
  /** A dispatched prompt may already have run tools; never replay it automatically. */
  ACP_PROMPT_INTERRUPTED: 'The Antigravity connection ended after the prompt was sent. The turn was not retried automatically because that could repeat completed actions. Review the workspace and retry manually.',
  /** A JSON-RPC failure from the ACP server. */
  ACP_RPC_ERROR: 'The Antigravity ACP server returned a JSON-RPC error.',
  /**
   * The service declined the account or the request itself - a quota wall, a policy block, a
   * verification challenge, a rate limit. Kept apart from {@link ACP_RPC_ERROR} because the two want
   * opposite treatment: a transport fault is worth another attempt, while putting the same account in
   * front of the same wall two more times is how a strict policy turns one failure into a pattern.
   */
  ACP_UPSTREAM_BLOCKED: 'The Antigravity service declined this account or request (quota, policy or verification). Retrying here will not change the answer - resolve it in the official client first.',
  ACP_SESSION_EXPIRED: 'Antigravity no longer has this session. Continue from the saved conversation.',
  ACP_DISABLED: 'The Antigravity (ACP) line is switched off.',
  ACP_PROTOCOL_UNSUPPORTED: 'The Antigravity server does not advertise a required capability.',
  /** The server rejected the request parameters or the model id. */
  ACP_INVALID_PARAMS: 'The Antigravity ACP server rejected the request parameters or the model id.',
  /** The server does not implement the method this client called. */
  ACP_METHOD_UNSUPPORTED: 'The installed Antigravity version does not support a method this line needs. Update the Antigravity CLI.',
  /** The agent ran one of its own tools instead of the DSH bridge. */
  ACP_NATIVE_TOOLS_UNSUPPORTED: 'Antigravity ran its own tool outside this harness. The turn was cancelled because that action did not pass through DSH permissions.',
  /** The agent refused the prompt. */
  ACP_REFUSAL: 'The Antigravity agent refused this prompt.',
  /** The server exited for a reason this line does not recognise. */
  ACP_UNKNOWN_STOP: 'The Antigravity agent stopped for an unrecognised reason.',
  /** A tool result the harness produced could not be matched to its call. */
  ACP_TOOL_RESULTS_MISSING: 'A tool result was missing or duplicated when resuming this turn. Retry from the saved history.',
  /** Too many turns in flight at once. */
  ACP_SESSION_LIMIT: 'Too many Antigravity turns are running at once. Finish or cancel one and retry.',
  /** The caller asked for a sampling control ACP cannot express. */
  ACP_UNSUPPORTED_OPTION: 'ACP cannot express this sampling control. This line rejects it rather than silently ignoring it.',
  /** Cleanup could not be verified. */
  ACP_TEARDOWN_FAILED: 'The Antigravity process could not be cleaned up. Restart the profile.',
} as const

/** One code from {@link ACP_ERROR_CODES}. */
export type AcpErrorCode = keyof typeof ACP_ERROR_CODES

/**
 * Build one line-specific failure.
 */
export function acpError(code: AcpErrorCode, detail?: string): LlmError {
  const base = ACP_ERROR_CODES[code]
  // LlmError's constructor is typed against the harness's built-in vocabulary.
  // this line's codes are deliberately outside it (they are more specific, and
  // the retry policy above opts into them by name). The cast is the one place
  // that boundary is crossed.
  return new LlmError(detail === undefined ? base : `${base} ${detail}`, code)
}

/** Whether a string is one of this line's codes. */
export function isAcpErrorCode(value: string): value is AcpErrorCode {
  return Object.prototype.hasOwnProperty.call(ACP_ERROR_CODES, value)
}
