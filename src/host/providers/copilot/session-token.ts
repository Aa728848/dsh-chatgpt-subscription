import type { CopilotAccountFacts, CopilotCredentials, CopilotQuotaSnapshotDto, CopilotQuotaSnapshotWire } from './types.ts'
import {
  COPILOT_INTERNAL_USER_URL,
  COPILOT_SESSION_TOKEN_URL,
  GITHUB_USER_URL,
  githubHeaders,
} from './types.ts'
import { CopilotOAuthError } from './oauth.ts'

/**
 * How long before expiry a session token is traded again.
 *
 * magpie renews at two minutes left (`account.go:1768`, `time.Until(...) > 2*time.Minute`);
 * an inference request takes long enough that "still valid now" is not enough.
 */
export const COPILOT_SESSION_MARGIN_MS = 2 * 60_000

/** `copilot_plan` → display label (magpie `copilot_accounts.go:346-350`). */
const PLAN_LABELS: Readonly<Record<string, string>> = Object.freeze({
  free: 'Free',
  individual: 'Pro',
  individual_pro: 'Pro+',
  individual_max: 'Max',
  individual_edu: 'Education',
  business: 'Business',
  enterprise: 'Enterprise',
})

/** A number, a string holding one, or unknown — never a fabricated zero. */
function wireNumber(value: number | string | undefined | null): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Derive the display label from the plan and the SKU.
 *
 * Education and Free are decided by the SKU first: those two plans report a
 * generic `copilot_plan` and only the SKU distinguishes them
 * (magpie copilot_entitlement.go:12-26).
 */
export function copilotPlanLabel(plan: string, accessTypeSku: string): string {
  if (accessTypeSku === 'free_educational_quota') return 'Education'
  if (accessTypeSku === 'free_limited_copilot') return 'Free'
  const known = PLAN_LABELS[plan.trim().toLowerCase()]
  if (known !== undefined) return known
  const trimmed = plan.trim()
  if (trimmed === '') return ''
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function getJson(url: string, token: string, fetchFn: typeof fetch, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
  const response = await fetchFn(url, { method: 'GET', headers: githubHeaders(token), ...(signal === undefined ? {} : { signal }) })
  const body: unknown = await response.json().catch((): unknown => null)
  return { status: response.status, body }
}

function snapshotOf(key: string, raw: unknown): CopilotQuotaSnapshotDto | null {
  if (!isRecord(raw)) return null
  const wire = raw as CopilotQuotaSnapshotWire
  const entitlement = wireNumber(wire.entitlement)
  const remaining = wireNumber(wire.quota_remaining)
  const resetsAtSeconds = wireNumber(wire.quota_reset_at)
  const percent = typeof wire.percent_remaining === 'number' && Number.isFinite(wire.percent_remaining)
    ? wire.percent_remaining
    : null
  // has_quota absent is not false: a plan that never states one is unknown, not exhausted.
  const hasQuota = typeof wire.has_quota === 'boolean' ? wire.has_quota : entitlement !== null
  return {
    key,
    unlimited: wire.unlimited === true,
    hasQuota,
    remaining,
    entitlement,
    percentRemaining: percent,
    resetsAt: resetsAtSeconds === null ? null : resetsAtSeconds * 1000,
  }
}

/**
 * The quota snapshots `copilot_internal/user` carries, in wire order.
 *
 * The key is the window's own name (`premium_interactions`, `chat`): the line
 * never invents one, so a plan that publishes nothing produces an empty list and
 * the card shows no meter at all.
 */
export function parseCopilotQuotaSnapshots(value: unknown): CopilotQuotaSnapshotDto[] {
  if (!isRecord(value)) return []
  const snapshots: CopilotQuotaSnapshotDto[] = []
  for (const [key, raw] of Object.entries(value)) {
    const snapshot = snapshotOf(key, raw)
    if (snapshot !== null) snapshots.push(snapshot)
  }
  return snapshots
}

/** One quota snapshot as the shared account card's window shape. */
export function copilotQuotaUsedPercent(snapshot: CopilotQuotaSnapshotDto): number | null {
  if (snapshot.unlimited) return 0
  if (snapshot.percentRemaining !== null) return Math.min(100, Math.max(0, 100 - snapshot.percentRemaining))
  if (snapshot.entitlement !== null && snapshot.remaining !== null && snapshot.entitlement > 0) {
    const used = 1 - snapshot.remaining / snapshot.entitlement
    return Math.min(100, Math.max(0, used * 100))
  }
  return null
}

/**
 * Who a GitHub token belongs to, and which Copilot plan it carries.
 *
 * Two reads, in the order magpie does them (copilot_accounts.go:354-393): the
 * login first, then the entitlement. A 401/403/404 on the entitlement means the
 * account simply has no Copilot subscription, which is a sign-in answer rather
 * than a transport failure.
 */
export async function readCopilotAccountFacts(
  token: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<CopilotAccountFacts> {
  const user = await getJson(GITHUB_USER_URL, token, fetchFn, signal)
  const login = isRecord(user.body) && typeof user.body.login === 'string' ? user.body.login : ''
  if (user.status !== 200) throw new CopilotOAuthError('GitHub answered HTTP ' + user.status + ' for the account lookup.')
  if (login === '') throw new CopilotOAuthError("GitHub didn't say whose account this is.")
  const entitlement = await getJson(COPILOT_INTERNAL_USER_URL, token, fetchFn, signal)
  if (entitlement.status === 401 || entitlement.status === 403 || entitlement.status === 404) {
    throw new CopilotOAuthError(login + ' has no Copilot subscription.')
  }
  if (entitlement.status !== 200) {
    throw new CopilotOAuthError('Copilot answered HTTP ' + entitlement.status + ' for the entitlement lookup.')
  }
  const record = isRecord(entitlement.body) ? entitlement.body : {}
  const plan = typeof record.copilot_plan === 'string' ? record.copilot_plan : ''
  const accessTypeSku = typeof record.access_type_sku === 'string' ? record.access_type_sku : ''
  return {
    login,
    plan,
    accessTypeSku,
    planLabel: copilotPlanLabel(plan, accessTypeSku),
    quota: parseCopilotQuotaSnapshots(record.quota_snapshots),
  }
}

/** The session token the inference endpoint wants, with its expiry. */
export interface CopilotSessionToken {
  token: string
  /** Unix milliseconds. */
  expiresAt: number
}

/** Why a session token could not be traded, when the trade itself refused. */
export class CopilotSessionTokenError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'CopilotSessionTokenError' }
}

/**
 * Trade the GitHub token for a Copilot session token.
 *
 * The reply is `{ token, expires_at }` with the expiry in SECONDS
 * (magpie `account.go:1424-1425`). A 403 means this token belongs to the
 * Copilot CLI, which is not allowed to make the trade; callers fall back to
 * presenting the GitHub token itself (see {@link CopilotSessionTokenCache}).
 */
export async function exchangeCopilotSessionToken(
  credentials: CopilotCredentials,
  fetchFn: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<CopilotSessionToken> {
  const response = await fetchFn(COPILOT_SESSION_TOKEN_URL, {
    method: 'GET',
    headers: githubHeaders(credentials.githubToken),
  })
  const body: unknown = await response.json().catch((): unknown => null)
  if (response.status === 403) {
    throw new CopilotSessionTokenError('Copilot refused to trade this token for a session token.', 403)
  }
  if (!response.ok) throw new CopilotSessionTokenError('Copilot answered HTTP ' + response.status + ' for the session token.', response.status)
  const record = isRecord(body) ? body : {}
  const token = typeof record.token === 'string' ? record.token : ''
  const expiresAtSeconds = typeof record.expires_at === 'number' && Number.isFinite(record.expires_at) ? record.expires_at : null
  if (token === '') throw new CopilotSessionTokenError('Copilot answered with an unreadable session token.', 200)
  return {
    token,
    // An absent expiry is not "never expires": treat it as needing a re-trade on
    // the next request rather than caching it forever.
    expiresAt: expiresAtSeconds === null ? now : expiresAtSeconds * 1000,
  }
}

/** Whether a cached session token must be traded again before the next request. */
export function copilotSessionNeedsRenewal(session: CopilotSessionToken | null, now: number): boolean {
  if (session === null) return true
  return now >= session.expiresAt - COPILOT_SESSION_MARGIN_MS
}

/**
 * Per-account session-token cache.
 *
 * The GitHub token is long-lived and the session token is short-lived, so the
 * exchange is cached per account and re-run on expiry — not on every request,
 * and not via a refresh token (the exchange issues no refresh grant at all).
 * A 403 trades are remembered per account: repeating a refused trade on every
 * request would cost one round trip per request for nothing.
 */
export class CopilotSessionTokenCache {
  private readonly sessions = new Map<string, CopilotSessionToken>()
  private readonly refused = new Set<string>()

  peek(accountId: string): CopilotSessionToken | null { return this.sessions.get(accountId) ?? null }
  isRefused(accountId: string): boolean { return this.refused.has(accountId) }
  forget(accountId: string): void { this.sessions.delete(accountId); this.refused.delete(accountId) }

  /** The bearer the inference endpoint should see for this account. */
  async bearerFor(
    accountId: string,
    credentials: CopilotCredentials,
    fetchFn: typeof fetch = fetch,
    now: number = Date.now(),
  ): Promise<{ token: string; traded: boolean }> {
    if (this.refused.has(accountId)) return { token: credentials.githubToken, traded: false }
    const cached = this.sessions.get(accountId) ?? null
    if (!copilotSessionNeedsRenewal(cached, now) && cached !== null) return { token: cached.token, traded: true }
    try {
      const session = await exchangeCopilotSessionToken(credentials, fetchFn, now)
      this.sessions.set(accountId, session)
      return { token: session.token, traded: true }
    } catch (error) {
      if (error instanceof CopilotSessionTokenError && error.status === 403) {
        // The CLI's token is refused by the trade; presenting it directly is what
        // the official CLI does (magpie copilot_cli.go:3-6).
        this.refused.add(accountId)
        return { token: credentials.githubToken, traded: false }
      }
      throw error
    }
  }
}
