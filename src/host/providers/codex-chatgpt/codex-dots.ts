import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { OAuthService } from './oauth-service.ts'
import type { SubscriptionPreferenceStore } from './preferences.ts'

type FetchLike = typeof fetch

const DOTS_ORIGIN = 'https://chatgpt.com'
const DOTS_BASE = DOTS_ORIGIN + '/backend-api'
const DOTS_DEVICE_ID = randomUUID()
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36'
const MAX_LIST_LIMIT = 32
const DEFAULT_WAIT_MS = 120_000
const MAX_WAIT_MS = 600_000

export const CODEX_DOTS_TOOL_NAMES = {
  list: 'chatgpt_dots_list',
  messages: 'chatgpt_dots_messages',
  send: 'chatgpt_dots_send',
  wait: 'chatgpt_dots_wait',
} as const

export interface CodexDotsToolOptions {
  fetchFn?: FetchLike
}

export interface CodexDotsProfile {
  [key: string]: JsonValue
  id: string
  displayName: string
  roomId: string
  isPrimary: boolean
  status: string
}

export interface CodexDotsMessage {
  [key: string]: JsonValue
  id: string
  role: 'user' | 'dot'
  text: string
  createdAt: number
}

class DotsApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function detailOf(value: unknown): string {
  const body = record(value)
  const detail = body?.detail
  if (typeof detail === 'string') return detail
  if (detail !== undefined) {
    try { return JSON.stringify(detail) } catch { return '' }
  }
  return ''
}

function dotsHeaders(credentials: { accessToken?: string; accountId?: string }): Record<string, string> {
  return {
    authorization: 'Bearer ' + (credentials.accessToken ?? ''),
    ...(credentials.accountId ? { 'chatgpt-account-id': credentials.accountId } : {}),
    'oai-device-id': DOTS_DEVICE_ID,
    'oai-language': 'en-US',
    'oai-client-version': 'prod-a8f4c92d1e4b8c3a9f0e2d1b',
    'accept-language': 'en-US,en;q=0.9',
    origin: DOTS_ORIGIN,
    referer: DOTS_ORIGIN + '/dots',
    'user-agent': CHROME_UA,
    accept: 'application/json',
  }
}

async function requestDots(
  oauth: OAuthService,
  fetchFn: FetchLike,
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<unknown> {
  let credentials = await oauth.credentials(false, { purpose: 'tool' })
  const send = async (): Promise<Response> => fetchFn(DOTS_BASE + path, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      ...dotsHeaders(credentials),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: init.signal,
  })
  let response = await send()
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined)
    credentials = await oauth.credentials(true, { purpose: 'tool' })
    response = await send()
  }
  const raw = await response.text().catch(() => '')
  let parsed: unknown
  try { parsed = raw === '' ? undefined : JSON.parse(raw) } catch { parsed = raw }
  if (!response.ok) {
    const detail = detailOf(parsed).replaceAll(credentials.accessToken, '[REDACTED]')
    const suffix = detail === '' ? '' : ' ' + detail
    if ((response.status === 403 || response.status === 404) && path.startsWith('/tbo')) {
      throw new DotsApiError(
        response.status,
        'This ChatGPT account does not expose Dots. The host must have an account with Dots entitlement (Plus/Pro/Team or an enabled workspace).' + suffix,
      )
    }
    throw new DotsApiError(response.status, 'ChatGPT Dots returned HTTP ' + response.status + '.' + suffix)
  }
  if (parsed === undefined) return {}
  return parsed
}

function parseProfile(raw: unknown): CodexDotsProfile | undefined {
  const value = record(raw)
  if (value === undefined) return undefined
  const id = textOf(value.id).trim()
  const roomId = textOf(value.messaging_room_id ?? value.messagingRoomId).trim()
  if (id === '' || roomId === '') return undefined
  return {
    id,
    displayName: textOf(value.display_name ?? value.displayName).trim() || 'Dot',
    roomId,
    isPrimary: value.is_primary === true,
    status: textOf(value.status) || 'active',
  }
}

function parseProfiles(value: unknown): CodexDotsProfile[] {
  const body = record(value)
  const items = Array.isArray(body?.items) ? body.items : []
  return items.map(parseProfile).filter((dot): dot is CodexDotsProfile => dot !== undefined && dot.status !== 'deleting')
}

function parseMessage(raw: unknown): CodexDotsMessage | undefined {
  const value = record(raw)
  if (value === undefined) return undefined
  const id = textOf(value.id ?? value.message_id).trim()
  if (id === '') return undefined
  const content = record(value.content)
  const text = textOf(content?.text ?? value.text).trim()
  const accountUserId = textOf(value.account_user_id)
  const role = accountUserId.startsWith('calpico-member-') || textOf(value.role).toLowerCase() === 'assistant'
    ? 'dot'
    : 'user'
  const createdAtRaw = textOf(value.created_at ?? value.createdAt)
  const createdAt = createdAtRaw === '' ? 0 : Date.parse(createdAtRaw) || 0
  return { id, role, text, createdAt }
}

function parseMessages(value: unknown): CodexDotsMessage[] {
  const body = record(value)
  const items = Array.isArray(body?.items) ? body.items : Array.isArray(body?.data) ? body.data : []
  return items.map(parseMessage).filter((message): message is CodexDotsMessage => message !== undefined)
}

async function listDots(oauth: OAuthService, fetchFn: FetchLike, signal?: AbortSignal): Promise<CodexDotsProfile[]> {
  return parseProfiles(await requestDots(oauth, fetchFn, '/tbo?limit=25', { signal }))
}

async function resolveDot(oauth: OAuthService, fetchFn: FetchLike, ref: string | undefined, signal?: AbortSignal): Promise<CodexDotsProfile> {
  const dots = await listDots(oauth, fetchFn, signal)
  if (dots.length === 0) throw new HarnessError('No Dot is available on this ChatGPT account.', 'CODEX_DOTS_NOT_FOUND')
  const wanted = (ref ?? '').trim().toLowerCase()
  if (wanted === '') return dots.find(dot => dot.isPrimary) ?? dots[0]!
  const found = dots.find(dot => dot.id.toLowerCase() === wanted || dot.displayName.toLowerCase() === wanted)
  if (found === undefined) throw new HarnessError('No Dot matches "' + ref + '". Use chatgpt_dots_list first.', 'CODEX_DOTS_NOT_FOUND')
  return found
}

async function listMessages(oauth: OAuthService, fetchFn: FetchLike, roomId: string, limit: number, signal?: AbortSignal): Promise<CodexDotsMessage[]> {
  const safeLimit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(limit)))
  const data = await requestDots(oauth, fetchFn, '/messaging/rooms/' + encodeURIComponent(roomId) + '/messages?limit=' + safeLimit, { signal })
  return parseMessages(data).sort((left, right) => left.createdAt - right.createdAt)
}

function ensureEnabled(preferences: SubscriptionPreferenceStore): void {
  if (!preferences.status().dotsEnabled) {
    throw new HarnessError('Dots tools are disabled. Enable "Dots tools" in the ChatGPT line settings first.', 'CODEX_DOTS_DISABLED')
  }
}

function dotSummary(dot: CodexDotsProfile): string {
  return dot.displayName + ' (' + dot.id + ') room=' + dot.roomId
}

function messageSummary(message: CodexDotsMessage): string {
  return '[' + message.role + '] ' + message.text
}

export function createCodexDotsTools(
  oauth: OAuthService,
  preferences: SubscriptionPreferenceStore,
  options: CodexDotsToolOptions = {},
) {
  const fetchFn = options.fetchFn ?? fetch
  const listTool = defineTool({
    name: CODEX_DOTS_TOOL_NAMES.list,
    description: 'List the Dots available on the signed-in ChatGPT account. Read-only. Requires the Dots tools switch in the ChatGPT subscription settings. Returns each Dot id, name and messaging room id.',
    parameters: {},
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { dots: { type: 'array', required: true, items: { type: 'object', additionalProperties: true, properties: {} } } } },
      render: (_args, value) => [{ type: 'text', text: (value.dots as unknown as CodexDotsProfile[]).map(dotSummary).join('\n') || 'No Dots are available on this account.' }],
    },
    async execute(_args, exec) {
      ensureEnabled(preferences)
      const dots = await listDots(oauth, fetchFn, exec.signal)
      return { dots }
    },
  })

  const messagesTool = defineTool({
    name: CODEX_DOTS_TOOL_NAMES.messages,
    description: 'Read recent messages from one Dot messaging room. Read-only. Requires the Dots tools switch and an account with Dots entitlement.',
    parameters: {
      dot: { type: 'string', description: 'Dot id or display name. Omit to use the primary Dot.' },
      limit: { type: 'integer', description: 'Number of messages, 1 to 32. Default 20.' },
    },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { dot: { type: 'object', required: true, additionalProperties: true, properties: {} }, messages: { type: 'array', required: true, items: { type: 'object', additionalProperties: true, properties: {} } } } },
      render: (_args, value) => [{ type: 'text', text: messageLine(value.dot as unknown as CodexDotsProfile) + '\n' + ((value.messages as unknown as CodexDotsMessage[]).length === 0 ? '(no messages)' : (value.messages as unknown as CodexDotsMessage[]).map(messageSummary).join('\n')) }],
    },
    async execute(args, exec) {
      ensureEnabled(preferences)
      const dot = await resolveDot(oauth, fetchFn, args.dot, exec.signal)
      const messages = await listMessages(oauth, fetchFn, dot.roomId, args.limit ?? 20, exec.signal)
      return { dot, messages }
    },
  })

  const sendTool = defineTool({
    name: CODEX_DOTS_TOOL_NAMES.send,
    description: 'Send a text task to one Dot messaging room and return the accepted user message. Use chatgpt_dots_wait with the returned messageId to wait for the Dot reply. This starts real work in the user ChatGPT account; only call it when the user asked to use Dots.',
    parameters: {
      dot: { type: 'string', description: 'Dot id or display name. Omit to use the primary Dot.' },
      message: { type: 'string', required: true, description: 'The task or question to send to the Dot.' },
    },
    timeoutMs: 30_000,
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { dot: { type: 'object', required: true, additionalProperties: true, properties: {} }, message: { type: 'object', required: true, additionalProperties: true, properties: {} } } },
      render: (_args, value) => [{ type: 'text', text: 'Sent to ' + value.dot.displayName + ' (' + value.dot.id + ').\nMessage id: ' + value.message.id }],
    },
    async execute(args, exec) {
      ensureEnabled(preferences)
      const text = args.message.trim()
      if (text === '') throw new HarnessError('Message cannot be empty.', 'CODEX_DOTS_INVALID_MESSAGE')
      const dot = await resolveDot(oauth, fetchFn, args.dot, exec.signal)
      const requestId = randomUUID()
      const raw = await requestDots(oauth, fetchFn, '/messaging/rooms/' + encodeURIComponent(dot.roomId) + '/messages', {
        method: 'POST',
        body: { content: { text, attachments: [] }, request_id: requestId, idempotency_token: requestId },
        signal: exec.signal,
      })
      const body = record(raw)
      const message = parseMessage(body?.message ?? raw)
      if (message === undefined) throw new HarnessError('ChatGPT Dots accepted the send but returned no message id.', 'CODEX_DOTS_INVALID_RESPONSE')
      return { dot, message }
    },
  })

  const waitTool = defineTool({
    name: CODEX_DOTS_TOOL_NAMES.wait,
    description: 'Wait for the next Dot reply after a sent message. Polls the room with a bounded timeout; use afterMessageId from chatgpt_dots_send. Returns the newest Dot message after that cursor.',
    parameters: {
      dot: { type: 'string', description: 'Dot id or display name. Omit to use the primary Dot.' },
      afterMessageId: { type: 'string', description: 'The message id returned by chatgpt_dots_send. Omit to wait for a Dot message created after this call starts.' },
      timeoutMs: { type: 'integer', description: 'Maximum wait in milliseconds, 5000 to 600000. Default 120000.' },
    },
    timeoutMs: 600_000,
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { dot: { type: 'object', required: true, additionalProperties: true, properties: {} }, message: { type: 'object', required: true, additionalProperties: true, properties: {} } } },
      render: (_args, value) => [{ type: 'text', text: 'Reply from ' + value.dot.displayName + ':\n' + value.message.text }],
    },
    async execute(args, exec) {
      ensureEnabled(preferences)
      const timeoutMs = Math.max(5_000, Math.min(MAX_WAIT_MS, Math.trunc(args.timeoutMs ?? DEFAULT_WAIT_MS)))
      const dot = await resolveDot(oauth, fetchFn, args.dot, exec.signal)
      const startedAt = Date.now()
      const deadline = startedAt + timeoutMs
      let cursor = args.afterMessageId
      while (Date.now() < deadline) {
        const messages = await listMessages(oauth, fetchFn, dot.roomId, MAX_LIST_LIMIT, exec.signal)
        const botMessages = messages.filter(message => message.role === 'dot')
        const afterIndex = cursor === undefined ? -1 : messages.findIndex(message => message.id === cursor)
        const candidate = afterIndex >= 0
          ? botMessages.find(message => messages.indexOf(message) > afterIndex)
          : cursor === undefined
            ? botMessages.filter(message => message.createdAt >= startedAt - 2_000).at(-1)
            : botMessages.filter(message => message.createdAt >= startedAt - 2_000).at(-1)
        if (candidate !== undefined) return { dot, message: candidate }
        await delay(2_000, undefined, { signal: exec.signal })
      }
      throw new HarnessError('Timed out waiting for the Dot reply after ' + Math.round(timeoutMs / 1000) + 's.', 'CODEX_DOTS_TIMEOUT')
    },
  })

  return [listTool, messagesTool, sendTool, waitTool]
}

function messageLine(dot: CodexDotsProfile): string {
  return 'Dot: ' + dotSummary(dot)
}
