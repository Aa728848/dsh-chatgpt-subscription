/** Stable recovery code understood by Harness, including older hosts. */
export const CONTEXT_OVERFLOW_CODE = 'CONTEXT_WINDOW_EXCEEDED'

/** Inspect provider error fields only; never classify request bodies or successful output. */
export function isContextOverflow(error: unknown): boolean {
  if (typeof error === 'string') {
    try {
      const parsed: unknown = JSON.parse(error)
      if (typeof parsed === 'object' && parsed !== null) return isContextOverflow(parsed)
    } catch {  }
    // MiniMax reports an over-window prompt as `invalid params, context window
    // exceeds limit (2013)`, but 2013 is also used for the reset-card route and
    // Files API upload, so the words, not the code, decide.
    return /\bcontext[_ -](?:length|window)[_ -](?:exceeded|overflow|limit[_ -]exceeded)\b/i.test(error)
      || /\bcontext window exceeds limit\b/i.test(error)
      || (/\b(?:maximum|max)(?: allowed| supported)? context (?:length|window)\b/i.test(error)
        && /\b(?:exceed(?:s|ed)?|requested|resulted in|reduce|too (?:long|large))\b/i.test(error))
      || /\b(?:prompt|input|request) (?:is )?too (?:long|large) for (?:the |this )?(?:model(?:'s)? )?context\b/i.test(error)
      || /\b(?:prompt|input) (?:is )?too long:\s*[\d,]+ tokens?\s*>\s*[\d,]+\s*(?:tokens?\s*)?maximum\b/i.test(error)
      // "prompt is too long in BYTES" is a byte ceiling, not an over-window refusal
      // compaction can answer; the lookahead keeps the two apart.
      || /\bprompt is too long\b(?!\s+in\s+bytes)/i.test(error)
      || /\binput is too long\b(?!\s+in\s+bytes)/i.test(error)
      || /\brequest exceeded model token limit\b/i.test(error)
      || /\b(?:input|prompt|request|messages?)\b.{0,40}\bexceed(?:s|ed)?\b.{0,40}\b(?:model(?:'s)? )?context (?:length|window)\b/i.test(error)
  }
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return false
  const fields = error as Record<string, unknown>
  // MiniMax puts the same verdict in `errorReason` or `base_resp.status_msg`;
  // reading only `code`/`message` would miss it. The values still must match
  // the words above.
  return [fields.code, fields.type, fields.message, fields.error, fields.errorReason, fields.status_msg, fields.base_resp]
    .some(value =>
      typeof value === 'string' ? isContextOverflow(value)
        : value !== error && value !== undefined && isContextOverflow(value))
}

/** Reclassify only request rejections; HTTP 413 is overflow directly. */
export function isHttpContextOverflow(status: number, error: unknown): boolean {
  if (status === 413) return true
  return (status === 400 || status === 422) && isContextOverflow(error)
}
