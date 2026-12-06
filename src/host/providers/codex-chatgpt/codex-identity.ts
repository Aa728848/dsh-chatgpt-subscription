import { createHash } from 'node:crypto'
import type { StoredOAuthCredentials } from '../../infra/storage/token-store.ts'

/** A ChatGPT credential has two identities. The workspace id (`chatgpt_account_id`) decides
 * billing and listing scope and is shared by every member. The local login is (workspace,
 * user): separate members are separate accounts, while re-authorizing the same person updates
 * their row. Keying the pool by workspace alone would merge members. */

/** Namespace of the ChatGPT auth claims inside an id or access token. */
export const CODEX_AUTH_CLAIMS_KEY = 'https://api.openai.com/auth'

/** The claims this line reads, and no others. Every field is non-secret: an id, an address and
 * a plan name. The token's signature is never touched and never verified here — the signing
 * key is the issuer's, and what this module needs is who the token says it is, not whether
 * someone could forge that claim. Forging it is the issuer's problem; a token this plugin
 * accepted from the issuer is the input either way. */
export interface OAuthClaims {
  exp?: unknown
  email?: unknown
  sub?: unknown
  chatgpt_account_id?: unknown
  chatgpt_user_id?: unknown
  chatgpt_plan_type?: unknown
  organizations?: Array<{ id?: unknown }>
  'https://api.openai.com/auth'?: {
    chatgpt_account_id?: unknown
    chatgpt_user_id?: unknown
    chatgpt_plan_type?: unknown
    organizations?: Array<{ id?: unknown }>
  }
}

/** The non-secret facts a credential states about its owner. */
export interface CodexIdentity {
  /** Upstream workspace id (`chatgpt-account-id`), shared by its whole membership. */
  accountId?: string
  /** Stable id of the human who signed in; see {@link codexUserId}. */
  userId?: string
  email?: string
  planType?: string
}

export type CodexIdentityInput = Pick<
  StoredOAuthCredentials,
  'accessToken' | 'idToken' | 'accountId' | 'email' | 'userId'
>

/** The claims of a JWT, decoded in process, or nothing. The payload is the second base64url
 * segment; the signature is never touched and the result is used only for the non-secret facts
 * above. Never sent anywhere: a token handed to a decoder service is a token handed away. No
 * verification is claimed and none is possible here. */
export function parseJwtClaims(token: string | undefined): OAuthClaims | undefined {
  if (token === undefined) return undefined
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const value = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as unknown
    return typeof value === 'object' && value !== null ? value as OAuthClaims : undefined
  } catch {
    return undefined
  }
}

/** What the tokens state about their owner. The id token is read before the access token,
 * because it is the document that describes the sign-in; the access token is the fallback for
 * credentials stored without one. First statement wins, so a value the id token states is
 * never overwritten by the access token's copy of it. */
export function extractIdentity(
  credentials: Pick<StoredOAuthCredentials, 'accessToken' | 'idToken'>,
): CodexIdentity {
  const result: CodexIdentity = {}
  // Held aside rather than assigned on the spot: `sub` is the weakest user claim
  // an OpenID token carries, so it must not win over a `chatgpt_user_id` that only
  // the other token states.
  let subject: string | undefined
  for (const token of [credentials.idToken, credentials.accessToken]) {
    const claims = parseJwtClaims(token)
    if (claims === undefined) continue
    const nested = claims[CODEX_AUTH_CLAIMS_KEY]
    result.email ??= stringClaim(claims.email)
    result.planType ??= stringClaim(claims.chatgpt_plan_type) ?? stringClaim(nested?.chatgpt_plan_type)
    result.userId ??= stringClaim(claims.chatgpt_user_id) ?? stringClaim(nested?.chatgpt_user_id)
    result.accountId ??= stringClaim(claims.chatgpt_account_id)
      ?? stringClaim(nested?.chatgpt_account_id)
      ?? stringClaim(claims.organizations?.[0]?.id)
      ?? stringClaim(nested?.organizations?.[0]?.id)
    subject ??= stringClaim(claims.sub)
  }
  result.userId ??= subject
  return result
}

/** The stable id of the human behind a credential, or nothing. Explicit claim first, then
 * `sub`, and deliberately NOT the email: an address is the caller's fallback (see {@link
 * codexAccountIdentity}), while this function answers the narrower question "does this
 * credential name its user outright?". */
export function codexUserId(credentials: CodexIdentityInput): string | undefined {
  const stored = nonEmpty(credentials.userId)
  if (stored !== undefined) return stored
  return extractIdentity(credentials).userId
}

/** One opaque key per local login: the pool's dedupe key, and the scope of every per-account
 * cache this line keeps. A digest of an EXPLICIT serialization rather than a readable join,
 * for three reasons that are really one: the string is a label, not data. - A separator can be
 * forged. `workspace:user` joins two values that may themselves contain the separator, so `a`
 * + `b:c` and `a:b` + `c` would have to be the same key. */
export function codexAccountIdentity(credentials: CodexIdentityInput): string | undefined {
  const workspace = nonEmpty(credentials.accountId)
  // The address is the last resort, and only the last: it identifies a person well
  // enough to update their row, and it is never preferred over a stated user id.
  const user = codexUserId(credentials) ?? nonEmpty(credentials.email)
  if (workspace === undefined && user === undefined) return undefined
  const serialized = JSON.stringify(['v1', workspace ?? '', user ?? ''])
  return 'v1-' + createHash('sha256').update(serialized).digest('hex').slice(0, 32)
}

function stringClaim(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === '' ? undefined : trimmed
}
