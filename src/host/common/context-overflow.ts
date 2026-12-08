/** Stable recovery code understood by Harness, including older hosts. */
export const CONTEXT_OVERFLOW_CODE = 'CONTEXT_WINDOW_EXCEEDED'

// Necessary ASCII substring condition shared by every overflow pattern below.
const QUICK_HINT_RE = /context|prompt|input|token/i
const RE_CTX_EXCEEDED = /\bcontext[_ -](?:length|window)[_ -](?:exceeded|overflow|limit[_ -]exceeded)\b/i
const RE_CTX_WINDOW_LIMIT = /\bcontext window exceeds limit\b/i
const RE_MAX_CTX = /\b(?:maximum|max)(?: allowed| supported)? context (?:length|window)\b/i
const RE_MAX_CTX_ACTION = /\b(?:exceed(?:s|ed)?|requested|resulted in|reduce|too (?:long|large))\b/i
const RE_TOO_LONG_FOR_CTX = /\b(?:prompt|input|request) (?:is )?too (?:long|large) for (?:the |this )?(?:model(?:'s)? )?context\b/i
const RE_TOO_LONG_TOKENS = /\b(?:prompt|input) (?:is )?too long:\s*[\d,]+ tokens?\s*>\s*[\d,]+\s*(?:tokens?\s*)?maximum\b/i
// "prompt is too long in BYTES" is a byte ceiling, not an over-window refusal compaction can answer.
const RE_PROMPT_TOO_LONG = /\bprompt is too long\b(?!\s+in\s+bytes)/i
const RE_INPUT_TOO_LONG = /\binput is too long\b(?!\s+in\s+bytes)/i
const RE_REQ_TOKEN_LIMIT = /\brequest exceeded model token limit\b/i
const RE_EXCEEDS_MODEL_CTX = /\b(?:input|prompt|request|messages?)\b.{0,40}\bexceed(?:s|ed)?\b.{0,40}\b(?:model(?:'s)? )?context (?:length|window)\b/i

function maybeJsonContainer(text: string): boolean {
  let start = 0
  const len = text.length
  while (start < len && text.charCodeAt(start) <= 32) start++
  if (start === len) return false
  const first = text.charCodeAt(start)
  if (first !== 0x7b && first !== 0x5b) return false
  let end = len - 1
  while (end > start && text.charCodeAt(end) <= 32) end--
  const last = text.charCodeAt(end)
  return (first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d)
}

function checkString(error: string, seen?: Set<object>): boolean {
  if (!QUICK_HINT_RE.test(error)) return false
  if (maybeJsonContainer(error)) {
    try {
      const parsed: unknown = JSON.parse(error)
      if (typeof parsed === 'object' && parsed !== null) return checkOverflow(parsed, seen)
    } catch { /* fall through to plain-text patterns */ }
  }
  // MiniMax reports `invalid params, context window exceeds limit (2013)`,
  // but 2013 is reused by non-overflow routes, so the wording decides.
  return RE_CTX_EXCEEDED.test(error)
    || RE_CTX_WINDOW_LIMIT.test(error)
    || (RE_MAX_CTX.test(error) && RE_MAX_CTX_ACTION.test(error))
    || RE_TOO_LONG_FOR_CTX.test(error)
    || RE_TOO_LONG_TOKENS.test(error)
    || RE_PROMPT_TOO_LONG.test(error)
    || RE_INPUT_TOO_LONG.test(error)
    || RE_REQ_TOKEN_LIMIT.test(error)
    || RE_EXCEEDS_MODEL_CTX.test(error)
}

function checkField(value: unknown, parent: object, seen?: Set<object>): boolean {
  if (typeof value === 'string') return checkString(value, seen)
  if (typeof value !== 'object' || value === null || value === parent || Array.isArray(value)) return false
  const nextSeen = seen ?? new Set<object>([parent])
  if (nextSeen.has(value)) return false
  nextSeen.add(value)
  return checkObject(value as Record<string, unknown>, nextSeen)
}

function checkObject(fields: Record<string, unknown>, seen?: Set<object>): boolean {
  // MiniMax puts the verdict in `errorReason` or `base_resp.status_msg`.
  return checkField(fields.code, fields, seen)
    || checkField(fields.type, fields, seen)
    || checkField(fields.message, fields, seen)
    || checkField(fields.error, fields, seen)
    || checkField(fields.errorReason, fields, seen)
    || checkField(fields.status_msg, fields, seen)
    || checkField(fields.base_resp, fields, seen)
}

function checkOverflow(error: unknown, seen?: Set<object>): boolean {
  if (typeof error === 'string') return checkString(error, seen)
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return false
  return checkObject(error as Record<string, unknown>, seen)
}

/** Inspect provider error fields only; never classify request bodies or successful output. */
export function isContextOverflow(error: unknown): boolean {
  return checkOverflow(error)
}

/** Reclassify only request rejections; HTTP 413 is overflow directly. */
export function isHttpContextOverflow(status: number, error: unknown): boolean {
  if (status === 413) return true
  return (status === 400 || status === 422) && checkOverflow(error)
}
