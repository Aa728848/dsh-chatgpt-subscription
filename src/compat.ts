/** Compatibility constants for the Codex flow. Host-version differences stay isolated here. */
export const CHATGPT_OAUTH_ISSUER = 'https://auth.openai.com' as const
export const CHATGPT_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann' as const
export const OAUTH_CALLBACK_HOST = 'localhost' as const
export const OAUTH_CALLBACK_PORT = 1455 as const
export const OAUTH_CALLBACK_PATH = '/auth/callback' as const
export const OAUTH_REDIRECT_URI = `http://${OAUTH_CALLBACK_HOST}:${OAUTH_CALLBACK_PORT}${OAUTH_CALLBACK_PATH}` as const
export const OAUTH_SCOPE = 'openid profile email offline_access' as const
/**
 * Request originator. The backend routes and gates on this single client
 * identity, so every request path presents `codex_cli_rs`.
 */
export const CODEX_ORIGINATOR = 'codex_cli_rs' as const
/**
 * Sign-in originator, deliberately different from the request identity:
 * OAuth is a separate surface with its own registration and risk.
 */
export const OAUTH_ORIGINATOR = 'opencode' as const
export const OAUTH_LOGIN_TIMEOUT_MS = 5 * 60_000
/**
 * Device grant is the only sign-in path a headless host can finish: the browser
 * flow redirects to a fixed localhost callback that a server cannot serve.
 */
export const OAUTH_DEVICE_USERCODE_URL = `${CHATGPT_OAUTH_ISSUER}/api/accounts/deviceauth/usercode` as const
export const OAUTH_DEVICE_TOKEN_URL = `${CHATGPT_OAUTH_ISSUER}/api/accounts/deviceauth/token` as const
export const OAUTH_DEVICE_VERIFY_URL = `${CHATGPT_OAUTH_ISSUER}/codex/device` as const
/** Nothing listens on this redirect; the device token endpoint only checks it. */
export const OAUTH_DEVICE_REDIRECT_URI = `${CHATGPT_OAUTH_ISSUER}/deviceauth/callback` as const
/** Fallback deadline when the grant gives no usable `expires_at` (~15 min live). */
export const OAUTH_DEVICE_GRANT_LIFETIME_MS = 15 * 60_000
/** Fallback poll interval when the grant gives none (live value: 5 s). */
export const OAUTH_DEVICE_POLL_INTERVAL_SECONDS = 5
/**
 * Fractional intervals are floored so a grant answering `"0.2"` cannot spin;
 * invalid or non-positive values already became the 5 s default.
 */
export const OAUTH_DEVICE_MIN_POLL_INTERVAL_MS = 1_000
export const TOKEN_REFRESH_MARGIN_MS = 60_000
export const ROUTE_PREFIX = '/api/dsh-chatgpt-subscription' as const
/**
 * Must equal `package.json`'s version: a stale value reports a release that
 * never shipped, and nothing else in the build notices.
 */
export const PLUGIN_VERSION = '1.56.0' as const
export const CODEX_CHATGPT_PROVIDER_ID = 'codex-chatgpt' as const

// Provider id and route prefix come from the shared contract. This line's
// settings routes use `/minimax-code/api`, not the Codex
// `/api/dsh-chatgpt-subscription` prefix.
export { MINIMAX_CODE_PROVIDER_ID, MINIMAX_CODE_ROUTE_PREFIX } from './shared/minimax-code-contracts.ts'

export const CODEX_API_BASE = 'https://chatgpt.com/backend-api/codex' as const
export const CODEX_RESPONSES_URL = `${CODEX_API_BASE}/responses` as const
export const CODEX_IMAGE_GENERATION_URL = `${CODEX_API_BASE}/images/generations` as const
/**
 * Generation goes to `/images/generations`; reference images make it an edit
 * to this separate route, carried inline in a JSON `images` array.
 */
export const CODEX_IMAGE_EDIT_URL = `${CODEX_API_BASE}/images/edits` as const
export const CODEX_SEARCH_URL = `${CODEX_API_BASE}/alpha/search` as const
export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage' as const
/**
 * Upstream Codex CLI release mirrored by this line; stamped in the user-agent
 * and model listing so the backend knows which client surface is speaking.
 * Independent of the plugin version.
 */
export const CODEX_UPSTREAM_VERSION = '0.177.4' as const
export const CODEX_CLIENT_VERSION = CODEX_UPSTREAM_VERSION
/** Model listing URL for one reported Codex CLI version. */
export function codexModelsUrl(version: string = CODEX_CLIENT_VERSION): string {
  return `${CODEX_API_BASE}/models?client_version=${encodeURIComponent(version)}`
}
export const CODEX_MODELS_URL = codexModelsUrl()
/**
 * Beta gate for every responses request; without it the endpoint is a different
 * surface (and rejected by older builds).
 */
export const CODEX_OPENAI_BETA = 'responses=experimental' as const
export const CODEX_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits' as const
export const CODEX_RESET_CREDITS_CONSUME_URL = `${CODEX_RESET_CREDITS_URL}/consume` as const
export const CODEX_IMAGE_TOOL_NAME = 'codex_image_generate' as const
export const CODEX_IMAGE_MODEL = 'gpt-image-2' as const
export const CODEX_SEARCH_PROVIDER_ID = 'codex-subscription' as const
export const CODEX_FETCH_PROVIDER_ID = 'codex-subscription' as const
export const QUOTA_CACHE_MS = 60_000
export const QUOTA_MIN_UPSTREAM_INTERVAL_MS = 15_000

export const OAUTH_AUTHORIZE_URL = `${CHATGPT_OAUTH_ISSUER}/oauth/authorize` as const
export const OAUTH_TOKEN_URL = `${CHATGPT_OAUTH_ISSUER}/oauth/token` as const
