import { LlmError } from '../../common/llm-compat.ts'
import { CONTEXT_OVERFLOW_CODE, isHttpContextOverflow } from '../../common/context-overflow.ts'
import {
  type ChatGptApiConnectionDto,
} from '../../../shared/chatgpt-api-contracts.ts'
import { parseLiveChatGptApiModelEntries, type ChatGptApiModelEntry } from './model-catalog.ts'
import {
  CHATGPT_API_DISCOVERY_TIMEOUT_MS,
  CHATGPT_API_MODELS_PATH,
  chatGptApiSafeDetail,
} from './types.ts'

export interface ChatGptApiRequestOptions {
  baseUrl: string
  apiKey: string
  fetchFn?: typeof fetch
  signal?: AbortSignal
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function buildChatGptApiHeaders(apiKey: string, stream = false): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    ...(stream ? { accept: 'text/event-stream' } : { accept: 'application/json' }),
  }
}

export function chatGptApiErrorDetail(status: number, raw: string, apiKey?: string): string {
  let message = raw
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') message = parsed.error.message
  } catch { /* keep the raw body */ }
  return chatGptApiSafeDetail(message, apiKey, 1200) || 'OpenAI returned HTTP ' + status + '.'
}

export function classifyChatGptApiResponse(response: Response, apiKey?: string, rawBody?: string): LlmError {
  const detail = chatGptApiErrorDetail(response.status, rawBody ?? '', apiKey)
  const options = { status: response.status }
  if (isHttpContextOverflow(response.status, detail)) return new LlmError('ChatGPT API context window exceeded: ' + detail, CONTEXT_OVERFLOW_CODE, options)
  if (response.status === 401 || response.status === 403) return new LlmError('ChatGPT API rejected the API key: ' + detail, 'AUTH', options)
  if (response.status === 404) return new LlmError('ChatGPT API model or endpoint was not found: ' + detail, 'NOT_FOUND', options)
  if (response.status === 408) return new LlmError('ChatGPT API request timed out: ' + detail, 'TIMEOUT', options)
  if (response.status === 429) return new LlmError('ChatGPT API rate limit reached: ' + detail, 'RATE_LIMIT', options)
  if (response.status >= 500) return new LlmError('ChatGPT API upstream service error (' + response.status + '): ' + detail, 'SERVER_ERROR', options)
  return new LlmError(detail, 'PROVIDER_ERROR', options)
}

function fetchWithTimeout(fetchFn: typeof fetch, url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  if (signal !== undefined) return fetchFn(url, { ...init, signal })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('ChatGPT API discovery timed out.')), CHATGPT_API_DISCOVERY_TIMEOUT_MS)
  return fetchFn(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer))
}

export async function listChatGptApiModels(options: ChatGptApiRequestOptions): Promise<ChatGptApiModelEntry[]> {
  const fetchFn = options.fetchFn ?? fetch
  const response = await fetchWithTimeout(fetchFn, options.baseUrl.replace(/\/+$/, '') + CHATGPT_API_MODELS_PATH, {
    method: 'GET',
    headers: buildChatGptApiHeaders(options.apiKey, false),
  }, options.signal)
  const raw = await response.text().catch(() => '')
  if (!response.ok) throw classifyChatGptApiResponse(response, options.apiKey, raw)
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new LlmError('ChatGPT API returned malformed model JSON.', 'PROTOCOL_ERROR') }
  const entries = parseLiveChatGptApiModelEntries(parsed)
  if (entries === undefined) throw new LlmError('ChatGPT API returned a model listing without data.', 'PROTOCOL_ERROR')
  return entries
}

export async function testChatGptApiConnection(options: ChatGptApiRequestOptions): Promise<ChatGptApiConnectionDto> {
  const started = Date.now()
  try {
    const models = await listChatGptApiModels(options)
    return { connected: true, latencyMs: Date.now() - started, checkedAt: Date.now(), modelCount: models.length }
  } catch (error) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      checkedAt: Date.now(),
      modelCount: 0,
      error: chatGptApiSafeDetail(error, options.apiKey, 1000),
    }
  }
}
