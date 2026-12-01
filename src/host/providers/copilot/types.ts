import {
  COPILOT_PROVIDER_ID,
  COPILOT_PROVIDER_NAME,
  COPILOT_ROUTE_PREFIX,
} from '../../../shared/copilot-contracts.ts'

/** Everything the Copilot line says about itself, in one place. */
export const PROVIDER_ID = COPILOT_PROVIDER_ID
export const PROVIDER_NAME = COPILOT_PROVIDER_NAME
export const ROUTE_PREFIX = COPILOT_ROUTE_PREFIX

/**
 * OAuth app Copilot's editors sign in with.
 *
 * Source: yetone/magpie `internal/provider/copilot_signin.go:40`
 * (`const copilotClientID = "Iv1.b507a08c87ecfe98"`).
 */
export const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98'

/** GitHub device-flow endpoints (magpie copilot_signin.go:44-47). */
export const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code'
export const GITHUB_DEVICE_TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const GITHUB_USER_URL = 'https://api.github.com/user'

/**
 * Copilot account endpoints (magpie account.go:1388, copilot_cli.go:41).
 *
 * `copilot_internal/user` states who the account is, its plan, SKU and — when
 * the plan bills in amounts — its `quota_snapshots`.
 * `copilot_internal/v2/token` trades the GitHub token for the session token the
 * inference endpoint wants; the trade answers 403 for a Copilot-CLI token, which
 * is why that token is sent as-is instead (see `session-token.ts`).
 */
export const COPILOT_INTERNAL_USER_URL = 'https://api.github.com/copilot_internal/user'
export const COPILOT_SESSION_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token'

/** Inference endpoints: OpenAI Chat Completions and the Responses flavour beside it. */
export const COPILOT_CHAT_COMPLETIONS_URL = 'https://api.githubcopilot.com/chat/completions'
export const COPILOT_MODELS_URL = 'https://api.githubcopilot.com/models'

/**
 * Headers Copilot's CLI sends (magpie `internal/provider/copilot_cli.go:30-35`).
 *
 * Presenting them is what makes the subscription answer a third-party client, and
 * it is the reason this line carries a terms-of-service risk (see the line plan):
 * the requests are indistinguishable from the official CLI's.
 */
export const COPILOT_CLIENT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Editor-Version': 'copilot/1.0.88',
  'Copilot-Integration-Id': 'copilot-developer-cli',
  'X-GitHub-Api-Version': '2026-07-01',
  'User-Agent': 'copilot/1.0.88',
})

/** Marks the human turn as the initiator, as Copilot's client does. */
export const COPILOT_INITIATOR_HEADER = 'X-Initiator'

export function copilotHeaders(token: string, initiator: 'user' | 'agent' = 'user'): Record<string, string> {
  return {
    ...COPILOT_CLIENT_HEADERS,
    Authorization: 'Bearer ' + token,
    [COPILOT_INITIATOR_HEADER]: initiator,
  }
}

/**
 * GitHub API headers for the account endpoints.
 *
 * GitHub's own API wants `token <value>` in `Authorization`; the Copilot
 * inference endpoint wants `Bearer`. Keeping them apart is why one helper does
 * not cover both (magpie copilot_accounts.go:360 sends `token `).
 */
export function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: 'token ' + token,
    Accept: 'application/json',
    ...COPILOT_CLIENT_HEADERS,
  }
}

/** A pooled Copilot credential: the long-lived GitHub token and who it belongs to. */
export interface CopilotCredentials {
  githubToken: string
  login: string
  /** `copilot_plan` as GitHub reported it, e.g. `individual`. */
  plan: string
  /** `access_type_sku`, e.g. `free_limited_copilot`. */
  accessTypeSku: string
  /** Display label already derived from the two fields above. */
  planLabel: string
  /** GitHub host: `github.com`, or `<name>.ghe.com` (magpie copilot_ghe.go). */
  host: string
  authenticatedAt: number
}

/** One `quota_snapshots` entry, as VS Code's IQuotaSnapshotData has it. */
export interface CopilotQuotaSnapshotWire {
  unlimited?: boolean
  has_quota?: boolean
  entitlement?: number | string
  quota_remaining?: number | string
  percent_remaining?: number
  overage_permitted?: boolean
  quota_reset_at?: number | string
}

export interface CopilotQuotaSnapshotDto {
  /** The snapshot's own key, e.g. `premium_interactions` / `chat`. */
  key: string
  unlimited: boolean
  hasQuota: boolean
  remaining: number | null
  entitlement: number | null
  percentRemaining: number | null
  resetsAt: number | null
}

/** Account facts read from `copilot_internal/user`. */
export interface CopilotAccountFacts {
  login: string
  plan: string
  accessTypeSku: string
  planLabel: string
  quota: CopilotQuotaSnapshotDto[]
}
