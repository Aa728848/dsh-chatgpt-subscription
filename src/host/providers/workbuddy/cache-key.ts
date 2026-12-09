import { createHash } from 'node:crypto'

/**
 * The `prompt_cache_key` one chat request carries. The gateway routes requests that share a key to
 * the same prefix cache; without one, consecutive turns of a conversation are spread across cache
 * nodes and the long prefix is billed uncached each time (reported as a large credit difference on an
 * 8k prefix; not yet measured on this line).
 *
 * Scoped per account on purpose: the gateway's cache belongs to an account, and one key shared across
 * accounts would only make them contend. The uid is hashed so the key never carries it in clear, and the
 * result is shaped like a UUID because that is the form the official client sends.
 */
export function workBuddyPromptCacheKey(accountKey: string, sessionId: string | undefined): string {
  const digest = createHash('sha256')
    .update('workbuddy-prompt-cache\u0000')
    .update(accountKey)
    .update('\u0000')
    .update(sessionId ?? '')
    .digest('hex')
  const variant = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

/**
 * Insert the key as the first field of an already-serialized chat body. The body is JSON of an object,
 * so a splice is exact and avoids re-serializing the whole history once per account.
 */
export function withPromptCacheKey(body: string, key: string): string {
  if (!body.startsWith('{') || body.includes('"prompt_cache_key"')) return body
  const rest = body.slice(1)
  return `{"prompt_cache_key":${JSON.stringify(key)}${rest.startsWith('}') ? '' : ','}${rest}`
}

/**
 * Whether a 400/422 refusal is ABOUT the cache-key field. The field name alone is not enough: a
 * gateway that echoes the request body in an unrelated refusal would otherwise disable the key for
 * the whole backend. Require a rejection word next to the field as well.
 */
export function refusesPromptCacheKey(status: number, detail: string): boolean {
  if (status !== 400 && status !== 422) return false
  if (!/prompt_cache_key/i.test(detail)) return false
  return /(?:unrecognized|unknown|unsupported|unexpected|not\s+support|not\s+allowed|invalid|extra|illegal)/i.test(detail)
}
