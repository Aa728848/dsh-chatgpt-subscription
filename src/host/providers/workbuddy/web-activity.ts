/**
 * International web-channel daily activity.
 *
 * The international reward counts a finished web agent conversation, not a
 * desktop chat or a bare report. This module runs the same console/as session
 * the web client uses: create, attach to the sandbox over ACP/SSE, send one
 * short prompt, wait for `completed`, then stop (and delete a failed session).
 *
 * The sandbox token is used only for ACP; console calls keep the account token.
 * Cleanup always runs so a timed-out turn cannot consume one of the account's
 * ten active-session slots.
 */

import { randomBytes } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import { readStreamLines } from '../../common/sse-reader.ts'
import { workBuddyGrowthBase } from './growth.ts'
import { desktopUserAgent } from './outbound-identity.ts'
import { isIntlDomain } from './types.ts'
import type { WorkBuddyCredentials } from './token-store.ts'

export const WEB_ACTIVITY_PATH = '/console/as/conversations/'
export const WEB_ACTIVITY_MODEL = 'deepseek-v4.1-flash'
export const WEB_ACTIVITY_PROMPT = 'Hi'
const WEB_ACTIVITY_ORIGIN = 'workbuddy-app'
const SESSION_WAIT_MS = 15_000
const TURN_TIMEOUT_MS = 120_000
const BUDGET_MS = 180_000
const CLEANUP_MS = 30_000
const POLL_MS = 3_000
const PRUNE_KEEP = 8
const ACTIVE_STATUSES = new Set(['working', 'creating', 'pending'])

export interface WebActivityResult {
  conversationId: string
  status: string
  events: number
  chunks: number
  setModelFailed: boolean
}

export interface WebActivityOptions {
  fetchFn: typeof fetch
  signal?: AbortSignal
  now?: () => number
}

interface WebSession {
  link: string
  token: string
  sessionId: string
  cwd: string
}

/** A console refusal that carries the upstream business code, including 10105. */
export class WebActivityError extends Error {
  readonly code: number | null

  constructor(message: string, code: number | null = null) {
    super(message)
    this.name = 'WebActivityError'
    this.code = code
  }
}

export function isWebConversationLimit(error: unknown): boolean {
  return error instanceof WebActivityError && error.code === 10105
}

function hex32(): string {
  return randomBytes(16).toString('hex')
}

function hostOf(base: string): string {
  try {
    return new URL(base).hostname
  } catch {
    return base.replace(/^https?:\/\//, '').replace(/\/$/, '')
  }
}

function requestHeaders(credentials: WorkBuddyCredentials, base: string, body: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json, text/plain, */*',
    'x-product': 'SaaS',
    'x-request-id': hex32(),
    'x-domain': hostOf(base),
    authorization: `Bearer ${credentials.accessToken}`,
    'user-agent': desktopUserAgent(isIntlDomain(credentials.domain) ? 'intl' : 'cn'),
  }
  const uid = credentials.uid?.trim() ?? ''
  if (uid !== '') headers['x-user-id'] = uid
  if (body) headers['content-type'] = 'application/json'
  return headers
}

function stringField(value: unknown, key: string): string {
  return isRecord(value) && typeof value[key] === 'string' ? value[key] : ''
}

/** Wait without swallowing an abort: a cancelled pass must not sit out the poll interval. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('web activity aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('web activity aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function webJson<T>(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  method: 'GET' | 'POST',
  url: string,
  body: unknown,
  signal: AbortSignal,
): Promise<T | undefined> {
  const hasBody = body !== undefined
  const response = await fetchFn(url, {
    method,
    headers: requestHeaders(credentials, workBuddyGrowthBase(credentials), hasBody),
    ...(hasBody ? { body: JSON.stringify(body) } : {}),
    signal,
  })
  const text = (await response.text().catch(() => '')).slice(0, 1_048_576)
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const code = isRecord(parsed) && typeof parsed.code === 'number' ? parsed.code : null
  if (response.status < 200 || response.status >= 300 || (code !== null && code !== 0)) {
    const detail = text.slice(0, 200).split(credentials.accessToken).join('[redacted]')
    throw new WebActivityError(`web ${method} ${url}: HTTP ${response.status}${code === null ? '' : ` code ${code}`}: ${detail}`, code)
  }
  if (isRecord(parsed) && 'data' in parsed) return parsed.data as T
  return parsed as T | undefined
}

async function createConversation(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  signal: AbortSignal,
): Promise<string> {
  const base = workBuddyGrowthBase(credentials)
  const data = await webJson<{ id?: unknown }>(fetchFn, credentials, 'POST', `${base}${WEB_ACTIVITY_PATH}`, {
    prompt: WEB_ACTIVITY_PROMPT,
    model: WEB_ACTIVITY_MODEL,
    conversationOrigin: WEB_ACTIVITY_ORIGIN,
    plugins: [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }],
  }, signal)
  const id = stringField(data, 'id')
  if (id === '') throw new Error('web activity: create returned no conversation id')
  return id
}

async function waitForSession(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  conversationId: string,
  signal: AbortSignal,
  now: () => number,
): Promise<WebSession> {
  const url = `${workBuddyGrowthBase(credentials)}${WEB_ACTIVITY_PATH}${conversationId}/session`
  const deadline = now() + SESSION_WAIT_MS
  let lastError: unknown = new Error('web activity: sandbox session did not become ready')
  for (;;) {
    try {
      const data = await webJson<unknown>(fetchFn, credentials, 'GET', url, undefined, signal)
      const link = stringField(data, 'link')
      const token = stringField(data, 'token')
      if (link !== '' && token !== '') {
        return {
          link,
          token,
          sessionId: stringField(data, 'sessionId') || conversationId,
          cwd: stringField(data, 'cwd') || '/workspace',
        }
      }
      lastError = new Error('web activity: sandbox session has no link or token yet')
    } catch (error) {
      lastError = error
    }
    if (now() >= deadline) throw lastError
    await sleep(1_000, signal)
  }
}

async function conversationStatus(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  conversationId: string,
  signal: AbortSignal,
): Promise<string> {
  const url = `${workBuddyGrowthBase(credentials)}${WEB_ACTIVITY_PATH}${conversationId}`
  const data = await webJson<unknown>(fetchFn, credentials, 'GET', url, undefined, signal)
  return stringField(data, 'status')
}

async function acpPost(
  fetchFn: typeof fetch,
  session: WebSession,
  connectionId: string,
  id: number,
  method: string,
  params: unknown,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetchFn(session.link, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'acp-connection-id': connectionId,
      authorization: `Bearer ${session.token}`,
      'user-agent': desktopUserAgent('intl'),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal,
  })
  const text = (await response.text().catch(() => '')).slice(0, 512)
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`acp ${method}: HTTP ${response.status}: ${text}`)
  }
}

async function runTurn(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  conversationId: string,
  session: WebSession,
  signal: AbortSignal,
  now: () => number,
): Promise<WebActivityResult> {
  const result: WebActivityResult = {
    conversationId,
    status: '',
    events: 0,
    chunks: 0,
    setModelFailed: false,
  }
  const streamAbort = new AbortController()
  const onAbort = (): void => streamAbort.abort()
  signal.addEventListener('abort', onAbort, { once: true })
  let readerDone: Promise<void> | null = null
  try {
    // The SSE handshake allocates the `acp-connection-id` that every ACP POST below must
    // carry, including `initialize`. The GET therefore precedes the first POST by design;
    // the order comes from the reference capture and still needs a live-account check.
    const response = await fetchFn(session.link, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        authorization: `Bearer ${session.token}`,
        'user-agent': desktopUserAgent('intl'),
      },
      signal: streamAbort.signal,
    })
    if (!response.ok) throw new Error(`acp sse: HTTP ${response.status}`)
    if (response.body === null) throw new Error('acp sse: response has no body')
    const connectionId = response.headers.get('acp-connection-id')
    if (connectionId === null || connectionId === '') throw new Error('acp sse: response has no Acp-Connection-Id')
    const body = response.body
    readerDone = (async () => {
      try {
        for await (const line of readStreamLines(body, { cancelOnEarlyReturn: true })) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (payload === '' || payload === '[DONE]') continue
          let message: unknown
          try {
            message = JSON.parse(payload)
          } catch {
            continue
          }
          if (!isRecord(message)) continue
          const method = typeof message.method === 'string' ? message.method : ''
          if (method === 'session/update') {
            result.events += 1
            const params = isRecord(message.params) ? message.params : {}
            const update = isRecord(params.update) ? params.update : {}
            if (update.sessionUpdate === 'agent_message_chunk') result.chunks += 1
          } else if (method === 'session/endTurn') {
            result.events += 1
          }
        }
      } catch {
        // The stream closes when the turn ends or the budget aborts; the
        // console status is the authority on whether the turn completed.
      }
    })()
    await acpPost(fetchFn, session, connectionId, 1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, signal)
    await acpPost(fetchFn, session, connectionId, 2, 'session/load', {
      sessionId: session.sessionId,
      cwd: session.cwd,
      mcpServers: [],
    }, signal)
    try {
      await acpPost(fetchFn, session, connectionId, 3, 'session/set_model', {
        sessionId: session.sessionId,
        modelId: WEB_ACTIVITY_MODEL,
      }, signal)
    } catch {
      // The turn still runs on the account default; record the billing risk but
      // do not turn a completed activity into a failure.
      result.setModelFailed = true
    }
    await acpPost(fetchFn, session, connectionId, 4, 'session/prompt', {
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: WEB_ACTIVITY_PROMPT }],
    }, signal)

    const deadline = now() + TURN_TIMEOUT_MS
    for (;;) {
      const status = await conversationStatus(fetchFn, credentials, conversationId, signal)
      result.status = status
      const normalized = status.toLowerCase()
      if (normalized === 'completed') return result
      if (normalized === 'failed' || normalized === 'error' || normalized === 'deleted') {
        throw new Error(`web activity: conversation status=${status}`)
      }
      if (now() >= deadline) throw new Error(`web activity: conversation did not complete (status=${status})`)
      await sleep(POLL_MS, signal)
    }
  } finally {
    streamAbort.abort()
    if (readerDone !== null) await readerDone
    signal.removeEventListener('abort', onAbort)
  }
}

async function stopAndDelete(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  conversationId: string,
  keep: boolean,
): Promise<void> {
  const signal = AbortSignal.timeout(CLEANUP_MS)
  const base = `${workBuddyGrowthBase(credentials)}${WEB_ACTIVITY_PATH}${conversationId}`
  try {
    await webJson(fetchFn, credentials, 'POST', `${base}/stop`, {}, signal)
  } catch {
    // A failed stop is already logged by the caller's outcome; cleanup must not
    // replace the turn's own error.
  }
  if (keep) return
  try {
    await webJson(fetchFn, credentials, 'POST', `${base}/delete`, {}, signal)
  } catch {
    // Same as stop: a failed delete leaves a session but does not change the turn result.
  }
}

async function pruneConversations(
  fetchFn: typeof fetch,
  credentials: WorkBuddyCredentials,
  signal: AbortSignal,
): Promise<number> {
  const base = `${workBuddyGrowthBase(credentials)}${WEB_ACTIVITY_PATH}`
  const data = await webJson<unknown>(fetchFn, credentials, 'GET', `${base}?page=1&pageSize=50`, undefined, signal)
  const rows = isRecord(data) && Array.isArray(data.conversations) ? data.conversations : []
  const active = rows
    .filter((row): row is Record<string, unknown> => isRecord(row) && typeof row.id === 'string' && ACTIVE_STATUSES.has(String(row.status ?? '').toLowerCase()))
    .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')))
  let stopped = 0
  for (const row of active) {
    if (active.length - stopped <= PRUNE_KEEP) break
    try {
      await webJson(fetchFn, credentials, 'POST', `${base}${String(row.id)}/stop`, {}, signal)
      stopped += 1
    } catch {
      // Continue with the next oldest row; one failed stop must not strand the rest.
    }
  }
  return stopped
}

/**
 * Run one daily web conversation for an international account. The caller is
 * responsible for the daily deduplication and for only invoking this on intl
 * credentials; this function enforces the region anyway so a wrong call cannot
 * spend a domestic account's quota.
 */
export async function runWebActivity(
  credentials: WorkBuddyCredentials,
  options: WebActivityOptions,
): Promise<WebActivityResult> {
  if (!isIntlDomain(credentials.domain)) throw new Error('web activity is international only')
  if ((credentials.uid?.trim() ?? '') === '' || credentials.accessToken.trim() === '') {
    throw new Error('web activity needs a signed-in account')
  }
  const now = options.now ?? (() => Date.now())
  const budget = AbortSignal.timeout(BUDGET_MS)
  const signal = options.signal === undefined ? budget : AbortSignal.any([options.signal, budget])
  let conversationId: string | null = null
  let keep = false
  try {
    try {
      conversationId = await createConversation(options.fetchFn, credentials, signal)
    } catch (error) {
      if (!isWebConversationLimit(error)) throw error
      // The account has hit its active-session ceiling. Stop the oldest sessions
      // and retry once; the ceiling is account-wide, so a prefix cannot be used.
      await pruneConversations(options.fetchFn, credentials, signal)
      conversationId = await createConversation(options.fetchFn, credentials, signal)
    }
    const session = await waitForSession(options.fetchFn, credentials, conversationId, signal, now)
    const result = await runTurn(options.fetchFn, credentials, conversationId, session, signal, now)
    keep = true
    return result
  } finally {
    if (conversationId !== null) await stopAndDelete(options.fetchFn, credentials, conversationId, keep)
  }
}
