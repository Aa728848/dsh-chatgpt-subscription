/**
 * Frozen host-side protocol facts for Doubao Work (`doubao-work`).
 *
 * This line uses the public web HTTP + raw Cookie protocol. Desktop CDP is
 * evidence for the Cookie/session shape only; no CDP dependency belongs in the
 * transport. Sources (read 2026-12; offline evidence, no live probe in this repo):
 *   D https://github.com/yyydsz/doubao2api @2c2890a371b400f8a50e8198ab11403cf8606aa5
 *   A https://github.com/aimod-cc/agent2api @ea45a84f8f46a11a1811a8cfd66745136d0041ec
 *   M https://github.com/miaocell/magpie-doubao-work-auth @c48678acb256d1e6f7db332eb5d713a15a0bed87
 * Volatile client build values below are fallbacks, not protocol guarantees: copy
 * the page's recent query/client hints when available.
 */

import {
  DOUBAO_WORK_ORIGIN,
  DOUBAO_WORK_PROVIDER_ID,
  DOUBAO_WORK_PROVIDER_NAME,
  DOUBAO_WORK_ROUTE_PREFIX,
} from '../../../shared/doubao-work-contracts.ts'

export const PROVIDER_ID = DOUBAO_WORK_PROVIDER_ID
export const PROVIDER_NAME = DOUBAO_WORK_PROVIDER_NAME
export const ROUTE_PREFIX = DOUBAO_WORK_ROUTE_PREFIX
export const ORIGIN = DOUBAO_WORK_ORIGIN

/** Primary chat surface. A successful HTTP status can still be a JSON refusal. */
export const CHAT_PATH = '/chat/completion'
/** Continuation stream opened only after FETCH_STREAM fetch_type=2. */
export const ASYNC_CHUNK_STREAM_PATH = '/chat/async/chunk_stream'
/** `/alice/*` control-plane surfaces: Cookie-authenticated JSON, not chat SSE. */
export const QUOTA_PATH = '/alice/commerce/sale/subscription/quota/summary/'
export const MODEL_MENU_PATH = '/alice/slot/action_bar_v3/brief_list'
export const CHECKIN_DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
export const CHECKIN_LANDING_PATH = '/alice/ug/campaign/landing/get'
export const CHECKIN_PRESS_PATH = '/alice/ug/campaign/landing/checkin'
export const CHECKIN_REPORT_PATH = '/alice/ug/campaign/landing/report'

/** Required by brief_list; omitting it yields code 710010202. */
export const BOT_ID = '7338286299411103781'
export const CHECKIN_GROUP = 'pc_incentive_task_mvp_v3'
export const CHECKIN_SIGNIN_TASK = 'daily_signin'
/** reward_status=4 means the day was checked in but the reward was refused. */
export const CHECKIN_REWARD_FAILED_STATUS = 4

/** Cookie authentication failures, including the vendor's 200-with-code refusal. */
export const AUTH_FAILURE_HTTP_STATUSES: readonly number[] = [401, 403]
export const LOGIN_EXPIRED_CODE = 710012001
/**
 * The vendor uses 710010702 for a server-side system error as well as an
 * incomplete page query. Keep it distinct from login expiry and read the
 * account-scoped capability data before blaming the Cookie.
 */
export const CONTROL_SYSTEM_ERROR_CODE = 710010702

/** Cookie names whose presence is required for the raw Cookie session. */
export const SESSION_COOKIE_NAMES: readonly string[] = ['sessionid', 'sessionid_ss']
export const CSRF_COOKIE_NAME = 'passport_csrf_token'
export const CSRF_HEADER_NAME = 'X-Tt-Passport-Csrf-Token'
export const FINGERPRINT_COOKIE_NAME = 's_v_web_id'

/**
 * Fallback desktop query from D. M's stronger rule is to reuse the latest full
 * query the page itself sent; version values rotate and must not be frozen as
 * permanent facts. `device_id`, `fp`, `tea_uuid`, `web_id`, and per-request
 * `web_tab_id` are added per account/request, not stored here.
 */
export const DEFAULT_CLIENT_VERSION = '2.30.1'
export const DEFAULT_CLIENT_QUERY: Readonly<Record<string, string>> = Object.freeze({
  aid: '582478',
  real_aid: '582478',
  channel: 'win',
  client_platform: 'pc_client',
  device_platform: 'desktop',
  doubao_device_platform: 'desktop',
  doubao_pc_version: DEFAULT_CLIENT_VERSION,
  pc_version: DEFAULT_CLIENT_VERSION,
  pkg_type: 'release_version',
  language: 'zh',
  region: 'CN',
  sys_region: 'CN',
  runtime: 'web',
  runtime_version: '3.37.4',
  samantha_web: '1',
  'use-olympus-account': '1',
  version_code: '20800',
  web_platform: 'desktop',
  chromium_version: '147.0.7727.149',
})

/** D's default chat User-Agent. A captured page UA may be sent instead. */
export const DEFAULT_CHAT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.30.1'
export const CHAT_REFERER = 'https://www.doubao.com/'
export const CONTROL_REFERER = 'https://www.doubao.com/chat/'
export const CHAT_AGW_JS_CONV = 'str, str'
export const CONTROL_AGW_JS_CONV = 'str'

/** Request option values common to the captured Work chat body. */
export const DEFAULT_AGENT_MODE = 1
export const DEFAULT_CONVERSATION_MODE = 2
export const DEFAULT_MODE_ID = '3'
export const DEEP_THINK_MODE = 10001

/** Published menu blocks can be text (10000) or thinking (10040). */
export const TEXT_BLOCK_TYPE = 10000
export const REASONING_BLOCK_TYPE = 10040
/** Upstream patch opcodes: append, replace, delete. */
export const PATCH_APPEND = 1
export const PATCH_REPLACE = 2
export const PATCH_DELETE = 3
/** A complete streaming answer ends with SSE_REPLY_END.end_type=3. */
export const SSE_REPLY_END_SUCCESS = 3
/** A continuation task is opened only for this fetch_type, with fetch_key.task_id. */
export const FETCH_STREAM_CONTINUATION_TYPE = 2
export const STREAM_EVENT_NAMES = [
  'FULL_MSG_NOTIFY', 'STREAM_MSG_NOTIFY', 'STREAM_CHUNK', 'CHUNK_DELTA',
] as const

/** Local transport timeouts; they are safety budgets, not upstream limits. */
export const CHAT_TIMEOUT_MS = 300_000
export const STREAM_IDLE_TIMEOUT_MS = 120_000
export const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'
export const CONTROL_TIMEOUT_MS = 20_000
export const CHECKIN_CALL_TIMEOUT_MS = 15_000
export const CHECKIN_REPORT_GRACE_MS = 2_000
export const QUOTA_CACHE_TTL_MS = 2 * 60 * 1000

export type DoubaoWorkControlEndpoint =
  | 'quota'
  | 'modelMenu'
  | 'checkinDetail'
  | 'checkinLanding'
  | 'checkinPress'
  | 'checkinReport'

/** Resolve a control-plane endpoint against the fixed origin. */
export function doubaoWorkUrl(pathname: string): string {
  return ORIGIN + pathname
}
