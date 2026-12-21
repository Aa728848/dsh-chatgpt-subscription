import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { t } from '../../common/i18n/index.ts'
import { SUPPORTED_IMAGE_MEDIA_TYPES } from '../../common/request-images.ts'
import { COMPOSIO_ARENA_DEFAULT_MODEL, type ComposioReasoningEffort } from '../../../shared/composio-contracts.ts'
import { PROVIDER_NAME } from './types.ts'

export const COMPOSIO_ARENA_ORIGIN = 'https://dashboard.composio.dev'
export interface ComposioArenaCredentials { orgSlug: string; cookie: string }
export interface ComposioArenaImage { readonly mediaType: string; readonly data: string; readonly filename?: string }
export type ComposioFinish = 'stop' | 'max-tokens'
export interface ComposioRunResult { readonly text: string; readonly usage?: TokenUsage; readonly finishReason: ComposioFinish; readonly conversationId?: string }

/** Credential format stored in the existing encrypted single-key slot. Never log the raw value. */
export function parseComposioArenaCredentials(raw: string): ComposioArenaCredentials {
  let value: unknown
  try { value = JSON.parse(raw) } catch { value = undefined }
  if (!isRecord(value) || typeof value.orgSlug !== 'string' || typeof value.cookie !== 'string') {
    throw new LlmError('Composio Arena credentials are missing. Save the Dashboard session and organization slug.', 'INVALID_CREDENTIAL')
  }
  const orgSlug = value.orgSlug.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(orgSlug)) throw new LlmError('Composio Arena organization slug is invalid.', 'INVALID_CREDENTIAL')
  let cookie = value.cookie.trim()
  if (!cookie.startsWith('wos-session=')) cookie = 'wos-session=' + cookie
  if (cookie.length <= 'wos-session='.length || /[\r\n]/.test(cookie)) throw new LlmError('Composio Arena session cookie is invalid.', 'INVALID_CREDENTIAL')
  return { orgSlug, cookie }
}

function redact(text: string, raw: string, credentials: ComposioArenaCredentials): string {
  const secret = credentials.cookie.slice('wos-session='.length)
  return text.split(raw).join('[REDACTED]').split(credentials.cookie).join('[REDACTED]').split(secret).join('[REDACTED]')
}

function detailFrom(text: string, raw: string, credentials: ComposioArenaCredentials): string {
  return redact(text.trim(), raw, credentials).slice(0, 500)
}

function failureForStatus(status: number, detail: string, raw: string, credentials: ComposioArenaCredentials): LlmError {
  const suffix = detail === '' ? '' : ': ' + detail
  if (status === 401) return new LlmError(PROVIDER_NAME + ' Dashboard session expired or is invalid' + suffix, 'INVALID_CREDENTIAL', { cause: { status } })
  if (status === 403) return new LlmError(PROVIDER_NAME + ' Dashboard refused the request (check Bench terms)' + suffix, 'INVALID_CREDENTIAL', { cause: { status } })
  if (status === 404) return new LlmError(PROVIDER_NAME + ' conversation was not found' + suffix, 'NOT_FOUND', { cause: { status } })
  if (status === 429) return new LlmError(PROVIDER_NAME + ' rate limited the request' + suffix, 'RATE_LIMIT', { cause: { status } })
  if (status >= 500) return new LlmError(PROVIDER_NAME + ' upstream server error' + suffix, 'SERVER', { cause: { status } })
  if (status === 400) return new LlmError(PROVIDER_NAME + ' rejected the request' + suffix, 'INVALID_REQUEST', { cause: { status } })
  return new LlmError(PROVIDER_NAME + ' request failed with HTTP ' + status + suffix, 'PROVIDER_ERROR', { cause: { status } })
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function parseComposioArenaUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) return undefined
  const prompt = integer(value.input_tokens)
  const output = integer(value.output_tokens)
  if (prompt === undefined || output === undefined) return undefined
  const cached = value.cached_input_tokens === undefined ? 0 : integer(value.cached_input_tokens)
  if (cached === undefined || cached > prompt) return undefined
  const reasoning = integer(value.reasoning_tokens)
  const total = prompt + output
  if (!Number.isSafeInteger(total)) return undefined
  return {
    inputTokens: prompt - cached,
    outputTokens: output,
    totalTokens: total,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoning === undefined ? {} : { reasoningTokens: Math.min(reasoning, output) }),
  }
}

function parseArenaError(value: unknown): string {
  if (typeof value === 'string') return value
  if (!isRecord(value)) return ''
  return typeof value.errorText === 'string' ? value.errorText : typeof value.message === 'string' ? value.message : ''
}

const IMAGE_FILENAMES: Readonly<Record<string, string>> = { 'image/png': 'image.png', 'image/jpeg': 'image.jpg', 'image/gif': 'image.gif', 'image/webp': 'image.webp' }

function arenaImagePart(image: ComposioArenaImage): Record<string, unknown> {
  const mediaType = image.mediaType.toLowerCase()
  if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
    throw new LlmError(PROVIDER_NAME + ' image attachment must contain valid PNG, JPEG, GIF, or WebP data.', 'INVALID_REQUEST')
  }
  return { type: 'file', mediaType, filename: image.filename ?? IMAGE_FILENAMES[mediaType], url: 'data:' + mediaType + ';base64,' + image.data }
}

/** Run one Arena turn, optionally continuing an existing Dashboard conversation; inputs may include validated image files, while only assistant text and final usage are exposed. */
export async function runComposioArena(
  fetchFn: typeof fetch,
  rawCredential: string,
  model: string,
  prompt: string,
  reasoningEffort?: ComposioReasoningEffort,
  signal?: AbortSignal,
  existingConversationId?: string,
  images: readonly ComposioArenaImage[] = [],
): Promise<ComposioRunResult> {
  if (rawCredential.trim() === '') throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
  const credentials = parseComposioArenaCredentials(rawCredential)
  const aborted = (): boolean => signal?.aborted === true
  if (aborted()) throw new LlmError(PROVIDER_NAME + ' request aborted.', 'ABORTED')
  const payload: Record<string, unknown> = {
    orgSlug: credentials.orgSlug,
    conversationId: existingConversationId ?? null,
    model,
    toolChoice: 'none',
    message: { id: 'dsh-' + crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text: prompt }, ...images.map(arenaImagePart)] },
  }
  if (reasoningEffort !== undefined) payload.reasoningEffort = reasoningEffort
  let response: Response
  try {
    response = await fetchFn(COMPOSIO_ARENA_ORIGIN + '/api/arena', {
      method: 'POST',
      headers: {
        cookie: credentials.cookie,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'x-trpc-source': 'nextjs-react',
        'x-org-slug': credentials.orgSlug,
        origin: COMPOSIO_ARENA_ORIGIN,
        referer: COMPOSIO_ARENA_ORIGIN + '/' + credentials.orgSlug + '/~/chat',
        'user-agent': 'Mozilla/5.0',
      },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    if (aborted() || (error instanceof Error && error.name === 'AbortError')) throw new LlmError(PROVIDER_NAME + ' request aborted.', 'ABORTED', { cause: error })
    throw new LlmError(PROVIDER_NAME + ' transport failed: ' + detailFrom(error instanceof Error ? error.message : String(error), rawCredential, credentials), 'TRANSPORT', { cause: error })
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw failureForStatus(response.status, detailFrom(text, rawCredential, credentials), rawCredential, credentials)
  }
  if (response.body === null) throw new LlmError(PROVIDER_NAME + ' returned no response body.', 'PROVIDER_ERROR')
  let streamText: string
  try { streamText = await response.text() } catch (error) {
    if (aborted() || (error instanceof Error && error.name === 'AbortError')) throw new LlmError(PROVIDER_NAME + ' request aborted.', 'ABORTED', { cause: error })
    throw new LlmError(PROVIDER_NAME + ' response stream failed: ' + detailFrom(error instanceof Error ? error.message : String(error), rawCredential, credentials), 'TRANSPORT', { cause: error })
  }
  let text = ''
  let finishReason: string | undefined
  let usageValue: unknown
  let sawDone = false
  let nativeTool: string | undefined
  for (const line of streamText.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '[DONE]') { sawDone = true; continue }
    if (data === '') continue
    let event: unknown
    try { event = JSON.parse(data) } catch { throw new LlmError(PROVIDER_NAME + ' returned a malformed Arena stream event.', 'PROVIDER_ERROR') }
    if (!isRecord(event)) continue
    if (typeof event.type === 'string' && event.type.startsWith('tool-')) nativeTool = typeof event.toolName === 'string' ? event.toolName : event.type
    if (event.type === 'error') throw new LlmError(PROVIDER_NAME + ' stream error: ' + detailFrom(parseArenaError(event) || 'unknown upstream error', rawCredential, credentials), 'PROVIDER_ERROR')
    if (event.type === 'text-delta' && typeof event.delta === 'string') text += event.delta
    if (event.type === 'message-metadata' && isRecord(event.messageMetadata)) usageValue = event.messageMetadata.usage
    if (event.type === 'finish') {
      if (typeof event.finishReason === 'string') finishReason = event.finishReason
      if (isRecord(event.messageMetadata) && event.messageMetadata.usage !== undefined) usageValue = event.messageMetadata.usage
    }
  }
  if (nativeTool !== undefined) throw new LlmError(PROVIDER_NAME + ' Dashboard attempted server-side tool "' + detailFrom(nativeTool, rawCredential, credentials) + '"; this bridge permits only local DSH tools through its text protocol.', 'PROVIDER_ERROR')
  if (!sawDone || finishReason === undefined) throw new LlmError(PROVIDER_NAME + ' Arena stream ended before a terminal finish event.', 'PROVIDER_ERROR')
  if (finishReason === 'length') { /* mapped below */ } else if (finishReason !== 'stop') {
    throw new LlmError(PROVIDER_NAME + ' ended with unsupported finish reason "' + detailFrom(finishReason, rawCredential, credentials) + '".', finishReason === 'tool-calls' ? 'PROVIDER_ERROR' : 'PROVIDER_ERROR')
  }
  if (text.trim() === '') throw new LlmError(PROVIDER_NAME + ' returned no textual answer.', 'PROVIDER_ERROR')
  const usage = parseComposioArenaUsage(usageValue)
  const conversationId = response.headers.get('x-conversation-id') ?? undefined
  return { text, finishReason: finishReason === 'length' ? 'max-tokens' : 'stop', ...(usage === undefined ? {} : { usage }), ...(conversationId === undefined ? {} : { conversationId }) }
}

/** Explicit user-triggered probe; performs one tiny real Arena request. */
export async function testComposioArenaConnection(store: { read(): Promise<{ apiKey: string } | null> }, fetchFn: typeof fetch = fetch): Promise<{ connected: boolean; latencyMs: number; model: string | null; checkedAt: number; error?: string }> {
  const startedAt = Date.now()
  const credentials = await store.read()
  const checkedAt = Date.now()
  if (credentials === null || credentials.apiKey.trim() === '') {
    return { connected: false, latencyMs: 0, model: null, checkedAt, error: t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }) }
  }
  try {
    await runComposioArena(fetchFn, credentials.apiKey, COMPOSIO_ARENA_DEFAULT_MODEL, 'Reply with exactly: OK', 'low')
    return { connected: true, latencyMs: Math.max(0, Date.now() - startedAt), model: COMPOSIO_ARENA_DEFAULT_MODEL, checkedAt }
  } catch (error) {
    return { connected: false, latencyMs: Math.max(0, Date.now() - startedAt), model: COMPOSIO_ARENA_DEFAULT_MODEL, checkedAt, error: error instanceof Error ? error.message : String(error) }
  }
}
