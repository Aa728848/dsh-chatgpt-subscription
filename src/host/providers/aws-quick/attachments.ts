import { createHash, randomUUID } from 'node:crypto'
import { isRecord } from '../../common/json-utils.ts'
import { isQuickChatHost } from './protocol.ts'
import type { QuickSession } from './outpost.ts'
import type { QuickImageAttachment } from './images.ts'

/** A text file uploaded through Quick's own attachment flow instead of the WebSocket frame. */
export type QuickAttachment = QuickImageAttachment | QuickFileAttachment

export const QUICK_ATTACHMENT_MAX_FILE_BYTES = 3 * 1024 * 1024
export const QUICK_ATTACHMENT_MAX_REQUEST_BYTES = 5 * 1024 * 1024
export const QUICK_INLINE_IMAGE_BUDGET_BYTES = 24 * 1024

export interface QuickFileAttachment {
  type: 'file' | 'image'
  name: string
  size: number
  mimeType: string
  path: string
  attachmentId: string
  contentSha256: string
}

export interface QuickAttachmentUploadInput {
  threadId: string
  text?: string
  bytes?: Uint8Array
  name?: string
  mimeType?: string
  attachmentType?: 'file' | 'image'
  workingSessionId?: string
  outpostId?: string
}

export interface QuickAttachmentUploadOptions {
  fetchFn?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
  pollIntervalMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

const TRACE_HEADER = 'x-amzn-qs-internal-trace-id'
const DLP_DONE = new Set(['COMPLETED', 'SKIPPED', 'NOT_APPLICABLE'])
const DLP_FAILED = new Set(['FAILED', 'ERROR'])

function asJson(value: string): unknown {
  try { return JSON.parse(value) as unknown } catch { return undefined }
}

function deepJson(value: unknown, depth = 0): unknown {
  if (depth > 8) return value
  if (typeof value === 'string') {
    const parsed = asJson(value.trim())
    return parsed === undefined ? value : deepJson(parsed, depth + 1)
  }
  if (Array.isArray(value)) return value.map((item) => deepJson(item, depth + 1))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) out[key] = deepJson(item, depth + 1)
  return out
}

function stringValue(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function uploadId(value: unknown): string | undefined {
  const parsed = deepJson(value)
  if (!isRecord(parsed)) return undefined
  return stringValue(parsed, 'attachmentId', 'attachment_id', 'id')
}

/** Extract the workspace path returned by Quick's files/upload invokeAgent call. */
export function readQuickUploadPath(value: unknown): string | undefined {
  const root = deepJson(value)
  if (!isRecord(root)) return undefined
  const envelope = isRecord(root.eventResponse) ? root.eventResponse : root
  const invoke = isRecord(envelope.invokeAgentResponse) ? envelope.invokeAgentResponse : envelope
  const candidates = [invoke, isRecord(invoke.api_response) ? invoke.api_response : undefined]
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue
    const body = isRecord(candidate.body) ? candidate.body : candidate
    const path = stringValue(body, 'path', 'filePath', 'file_path')
    if (path) return path
  }
  // Some gateways wrap the api response one level deeper. Only non-URL strings count as a path.
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
  const seen = new Set<unknown>()
  while (stack.length > 0) {
    const next = stack.pop()!
    if (next.depth > 10 || !isRecord(next.value) || seen.has(next.value)) continue
    seen.add(next.value)
    for (const [key, item] of Object.entries(next.value)) {
      if ((key === 'path' || key === 'filePath' || key === 'file_path') && typeof item === 'string' && item && !/^https?:\/\//i.test(item)) return item
      if (isRecord(item)) stack.push({ value: item, depth: next.depth + 1 })
    }
  }
  return undefined
}

function dlpOutcome(value: unknown): 'allow' | 'deny' | 'pending' {
  const parsed = deepJson(value)
  if (!isRecord(parsed)) return 'pending'
  const record = isRecord(parsed.data) ? parsed.data : parsed
  const action = stringValue(record, 'policyAction', 'policy_action')?.toUpperCase()
  const status = stringValue(record, 'dlpJobStatus', 'dlp_job_status', 'status')?.toUpperCase()
  if (status && DLP_FAILED.has(status)) return 'deny'
  if (status && DLP_DONE.has(status)) return action === 'ALLOW' ? 'allow' : 'deny'
  return 'pending'
}

async function responseBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '')
  return asJson(text) ?? text
}

/**
 * Mirror Quick Desktop's out-of-band upload for oversized prompt/context text. This is an
 * internal desktop flow, not a public API: callers must fall back to their normal request
 * budgeting if upload or delivery fails. Long-lived credentials stay in Quick's component.
 */
export async function uploadQuickTextAttachment(
  session: QuickSession, input: QuickAttachmentUploadInput, options: QuickAttachmentUploadOptions = {},
): Promise<QuickFileAttachment> {
  const base = new URL(session.tenantUrl)
  if (base.protocol !== 'https:' || !isQuickChatHost(base.hostname)) throw new Error('Refusing untrusted AWS Quick tenant host for attachment upload.')
  const fetchFn = options.fetchFn ?? fetch
  const traceId = () => randomUUID()
  const name = input.name?.trim() || 'dsh-context-' + traceId() + '.txt'
  const mimeType = input.mimeType ?? 'text/plain'
  const bytes = input.bytes ? Buffer.from(input.bytes) : Buffer.from(input.text ?? '', 'utf8')
  if (bytes.length === 0) throw new Error('AWS Quick attachment is empty.')
  if (bytes.length > QUICK_ATTACHMENT_MAX_FILE_BYTES) throw new Error('AWS Quick attachment exceeds the 3 MiB single-file budget.')
  const signal = options.signal
  const uploadUrl = new URL('/integration/quick-work/upload-attachment', base)
  uploadUrl.searchParams.set('name', name)
  uploadUrl.searchParams.set('contentType', mimeType)
  uploadUrl.searchParams.set('contentLength', String(bytes.length))
  const headers = { Authorization: 'Bearer ' + session.jwt, [TRACE_HEADER]: traceId() }
  const uploaded = await fetchFn(uploadUrl, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: bytes, ...(signal ? { signal } : {}) })
  if (!uploaded.ok) throw new Error('AWS Quick attachment upload failed (HTTP ' + uploaded.status + ').')
  const attachmentId = uploadId(await responseBody(uploaded))
  if (!attachmentId) throw new Error('AWS Quick attachment upload returned no attachment id.')

  const statusUrl = new URL('/integration/quick-work/attachment-dlp-status', base)
  statusUrl.searchParams.set('attachmentId', attachmentId)
  const deadline = (options.now ?? Date.now)() + (options.timeoutMs ?? 30_000)
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  let firstCheck = true
  while (true) {
    if (signal?.aborted) throw new Error('AWS Quick attachment upload was cancelled.')
    if (!firstCheck && (options.now ?? Date.now)() >= deadline) throw new Error('AWS Quick attachment check did not finish in time.')
    firstCheck = false
    const checked = await fetchFn(statusUrl, { method: 'GET', headers: { ...headers, [TRACE_HEADER]: traceId() }, ...(signal ? { signal } : {}) })
    if (!checked.ok) throw new Error('AWS Quick attachment check failed (HTTP ' + checked.status + ').')
    const outcome = dlpOutcome(await responseBody(checked))
    if (outcome === 'allow') break
    if (outcome === 'deny') throw new Error('AWS Quick rejected the attachment during its content check.')
    if ((options.now ?? Date.now)() >= deadline) throw new Error('AWS Quick attachment check did not finish in time.')
    await sleep(options.pollIntervalMs ?? 250)
  }

  const deliverUrl = new URL('/integration/quick-work/qbs-event', base)
  const delivered = await fetchFn(deliverUrl, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', [TRACE_HEADER]: traceId() },
    body: JSON.stringify({ eventType: 'invokeAgent', eventBody: { invokeAgent: { path: 'files/upload/' + encodeURIComponent(input.threadId), queryParams: { _method: 'POST' }, body: { attachmentId }, workingSessionId: input.workingSessionId ?? randomUUID(), outpostId: input.outpostId ?? randomUUID() } } }),
    ...(signal ? { signal } : {}),
  })
  if (!delivered.ok) throw new Error('AWS Quick attachment delivery failed (HTTP ' + delivered.status + ').')
  const path = readQuickUploadPath(await responseBody(delivered))
  if (!path) throw new Error('AWS Quick attachment delivery returned no workspace path.')
  return { type: input.attachmentType ?? 'file', name, size: bytes.length, mimeType, path, attachmentId, contentSha256: createHash('sha256').update(bytes).digest('hex') }
}

/** Short user-visible instruction that points Quick at the uploaded conversation file. */
export function quickOutOfBandPrompt(name: string): string {
  return 'The full DeepSeek Harness conversation is attached as ' + name + '. Read that attached file and continue from its latest user request. Do not repeat earlier tasks or claim the file is unavailable before checking it.'
}
