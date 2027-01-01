/**
 * One daily chat activity event for the subscription's growth centre.
 *
 * The event shape and desktop fingerprint follow the reference panel's captured
 * `chat_request_send` payload. A report only counts when it carries the account
 * uid, so a credential without one is skipped instead of sending a silent no-op.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import { workBuddyGrowthBase } from './growth.ts'
import { DESKTOP_VERSION_CN, DESKTOP_VERSION_INTL, desktopUserAgent } from './outbound-identity.ts'
import { isIntlDomain } from './types.ts'
import type { WorkBuddyCredentials } from './token-store.ts'

export const ACTIVITY_REPORT_PATH = '/v2/report'

/** Timeout for the one small JSON request; it is not a streaming call. */
const REPORT_TIMEOUT_MS = 20_000

// (version, commit, releaseDate) is one build tuple: each version must describe the same desktop build.
const DESKTOP_COMMIT_CN = '396a5079cb16c7d9d49ab5d5883f41eebff8c92c'
const DESKTOP_RELEASE_CN = 1797426483995
const DESKTOP_COMMIT_INTL = '82cc282b2b5e822760b39059de5cc49f834915c5'
const DESKTOP_RELEASE_INTL = 1798102203497

export interface ChatActivityOptions {
  /** Clock injection for tests; the event's timestamp is the only use. */
  now?: number
  conversationId?: string
  requestId?: string
}

function hex32(): string {
  return randomBytes(16).toString('hex')
}

/** Stable 36-hex device/session id for one account, matching the desktop client's derivation. */
function deriveId(uid: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${uid}`).digest('hex').slice(0, 36)
}

function hostOf(base: string): string {
  try {
    return new URL(base).hostname
  } catch {
    return base.replace(/^https?:\/\//, '').replace(/\/$/, '')
  }
}

/**
 * Build one `chat_request_send` event. The business fields and the fingerprint
 * are kept together because the upstream validates the whole shape, not a
 * three-field minimum.
 */
export function buildChatActivityEvent(
  credentials: WorkBuddyCredentials,
  options: ChatActivityOptions = {},
): Record<string, unknown> {
  const uid = credentials.uid?.trim() ?? ''
  const intl = isIntlDomain(credentials.domain)
  const now = options.now ?? Date.now()
  const conversationId = options.conversationId ?? randomUUID()
  const requestId = options.requestId ?? conversationId
  const version = intl ? DESKTOP_VERSION_INTL : DESKTOP_VERSION_CN
  const event: Record<string, unknown> = {
    timezone: 'Asia/Shanghai',
    reportDelay: 2000,
    userId: uid,
    username: credentials.nickname ?? '',
    userNickname: credentials.nickname ?? '',
    product: 'SaaS',
    releaseDate: intl ? DESKTOP_RELEASE_INTL : DESKTOP_RELEASE_CN,
    commit: intl ? DESKTOP_COMMIT_INTL : DESKTOP_COMMIT_CN,
    ideName: 'WorkBuddy',
    ideType: 'WorkBuddy',
    ideVersion: version,
    machineId: deriveId(uid, 'machine'),
    sessionId: deriveId(uid, 'session'),
    extName: 'workbuddy-desktop',
    extVersion: version,
    os: 'win32',
    arch: 'x64',
    osVersion: '10.0.28000',
    cpuModel: '11th Gen Intel(R) Core(TM) i5-11320H @ 3.20GHz',
    cpuCores: 8,
    memorySize: 16,
    timestamp: now,
    presentAt: now,
    eventCode: 'chat_request_send',
    mode: 'craft',
    conversationId,
    requestId,
    inputLength: 12,
    requestModelId: 'deepseek-v4.1-flash',
    requestModelName: 'DeepSeek-V4.1-Flash',
    isPlan: false,
    isAutoExecuteTerminal: false,
    isAutoModify: false,
    codebaseEnable: false,
    isMaxMode: true,
    source: 'work',
    mentionContexts: [],
    knowledgeId: [],
    knowledgeName: [],
    codebaseId: '',
    mentionContextCount: 0,
    command: '',
    inputAttemptId: randomUUID(),
    recommendId: '',
    skillId: '',
    traceId: hex32(),
    rootRequestId: requestId,
    parentConversationId: conversationId,
    agentName: 'cli',
    agentType: 'main',
    vcsType: 'unknown',
    vcsRepo: '',
    vcsBranchName: '',
    vcsRevId: '',
    buddyId: '',
    buddyName: '',
    'codebuddy.session_id': conversationId,
    'codebuddy.conversation_request_id': requestId,
  }
  // qimei36 is a CN-only fingerprint; adding it on the international deployment
  // would claim a device signal that client does not send.
  if (!intl) event.qimei36 = deriveId(uid, 'qimei')
  return event
}

function reportHeaders(credentials: WorkBuddyCredentials, base: string, requestId: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json;charset=UTF-8',
    'x-request-id': requestId,
    'x-product': 'SaaS',
    'user-agent': desktopUserAgent(isIntlDomain(credentials.domain) ? 'intl' : 'cn'),
    authorization: `Bearer ${credentials.accessToken}`,
    'x-domain': hostOf(base),
  }
  const uid = credentials.uid?.trim() ?? ''
  if (uid !== '') headers['x-user-id'] = uid
  return headers
}

/**
 * Send one activity event. HTTP or business refusals throw so the automation
 * pass can record the account's failure; a credential without a uid or token is
 * skipped because the upstream would accept the request and score nothing.
 */
export async function reportChatActivity(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  options: ChatActivityOptions & { signal?: AbortSignal } = {},
): Promise<void> {
  const uid = credentials.uid?.trim() ?? ''
  if (uid === '' || credentials.accessToken.trim() === '') return
  const base = workBuddyGrowthBase(credentials)
  const requestId = hex32()
  const response = await fetchFn(`${base}${ACTIVITY_REPORT_PATH}`, {
    method: 'POST',
    headers: reportHeaders(credentials, base, requestId),
    body: JSON.stringify([buildChatActivityEvent(credentials, { ...options, requestId })]),
    signal: options.signal ?? AbortSignal.timeout(REPORT_TIMEOUT_MS),
  })
  const text = (await response.text().catch(() => '')).slice(0, 4096)
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const code = isRecord(parsed) && typeof parsed.code === 'number' ? parsed.code : null
  if (response.status >= 200 && response.status < 300 && (code === null || code === 0)) return
  const detail = text.slice(0, 200).split(credentials.accessToken).join('[redacted]')
  throw new Error(`activity report HTTP ${response.status}${code === null ? '' : ` code ${code}`}: ${detail}`)
}
