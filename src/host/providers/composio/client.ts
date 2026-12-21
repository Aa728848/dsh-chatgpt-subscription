import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../../common/json-utils.ts'
import { LlmError } from '../../common/llm-compat.ts'
import { t } from '../../common/i18n/index.ts'
import {
  COMPOSIO_REMOTE_WORKBENCH_SLUG,
  COMPOSIO_HELPER_MODEL,
  PROVIDER_NAME,
  composioExecuteMetaUrl,
  composioHeaders,
  composioSessionBody,
  composioSessionUrl,
} from './types.ts'

export type ComposioFinish = 'stop' | 'max-tokens'

export interface ComposioRunResult {
  readonly text: string
  readonly usage?: TokenUsage
  readonly finishReason: ComposioFinish
  readonly logId?: string
}

interface RemoteEnvelope {
  resultType?: string
  successful?: boolean
  payload: Record<string, unknown>
  logId?: string
}

const RESULT_SENTINEL = 'DSH_COMPOSIO_RESULT_7f3c2a:'

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseJsonText(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

/**
 * Current sandbox helper transport: call the session-bound internal invoke_llm RPC and print
 * its raw JSON envelope. Prompt bytes are embedded as base64, never interpolated into Python.
 * The sandbox injects session context; no project API key is placed in the generated code.
 */
export function buildComposioRpcSource(prompt: string): string {
  const encoded = Buffer.from(prompt, 'utf8').toString('base64')
  return [
    'import base64, json, os, requests',
    '_dsh_prompt = base64.b64decode("' + encoded + '").decode("utf-8")',
    '_dsh_base = os.environ.get("BACKEND_URL", "https://backend.composio.dev").rstrip("/")',
    '_dsh_url = _dsh_base + "/api/v3.1/tool_router/internal/invoke_llm"',
    '_dsh_headers = {"Content-Type": "application/json"}',
    '_dsh_request_id = os.environ.get("REQUEST_ID")',
    'if _dsh_request_id:',
    '    _dsh_headers["x-request-id"] = _dsh_request_id',
    '_dsh_response = requests.post(_dsh_url, json={"query": _dsh_prompt}, headers=_dsh_headers, timeout=180)',
    'if _dsh_response.status_code >= 400:',
    '    raise RuntimeError(str(_dsh_response.status_code) + ": " + _dsh_response.text[:1000])',
    '_dsh_data = _dsh_response.json()',
    'print(' + JSON.stringify(RESULT_SENTINEL) + ' + json.dumps(_dsh_data, ensure_ascii=False))',
    '',
  ].join('\n')
}

function redact(message: string, apiKey: string): string {
  return apiKey === '' ? message : message.split(apiKey).join('[REDACTED]')
}

async function readDetail(response: Response, apiKey: string): Promise<string> {
  try { return redact(await response.text(), apiKey).slice(0, 600) } catch { return '' }
}

function failureForStatus(status: number, detail: string, apiKey: string): LlmError {
  const safe = redact(detail, apiKey)
  const suffix = safe === '' ? '' : ' ' + safe
  if (status === 401 || status === 403) return new LlmError(PROVIDER_NAME + ' rejected the API key (' + status + ').' + suffix, 'INVALID_CREDENTIAL', { status })
  if (status === 429) return new LlmError(PROVIDER_NAME + ' rate limit reached (429).' + suffix, 'RATE_LIMIT', { status })
  if (status >= 500) return new LlmError(PROVIDER_NAME + ' upstream failed (' + status + ').' + suffix, 'SERVER', { status })
  return new LlmError(PROVIDER_NAME + ' request failed (' + status + ').' + suffix, 'INVALID_REQUEST', { status })
}

function requestFailed(error: unknown, signal?: AbortSignal, apiKey = ''): LlmError {
  if (signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) {
    return new LlmError(t('sc.requestAborted', { provider: PROVIDER_NAME }), 'ABORTED')
  }
  const safeDetail = redact(error instanceof Error ? error.message : String(error), apiKey)
  return new LlmError(t('sc.requestFailed', { provider: PROVIDER_NAME, detail: safeDetail }), 'TRANSPORT', { cause: new Error(safeDetail) })
}

async function readJsonResponse(response: Response, stage: string): Promise<Record<string, unknown>> {
  const raw = await response.text()
  const parsed = parseJsonText(raw)
  if (!isRecord(parsed)) throw new LlmError(PROVIDER_NAME + ' returned malformed JSON from ' + stage + '.', 'PROVIDER_ERROR')
  return parsed
}

function unwrapEnvelope(body: Record<string, unknown>): RemoteEnvelope {
  const inner = isRecord(body.data) && (
    body.data.result_type !== undefined || body.data.successful !== undefined || body.data.status !== undefined
  ) ? body.data : body
  const nested = isRecord(inner.data) ? inner.data : inner
  return {
    resultType: asString(inner.result_type) ?? asString(inner.status),
    successful: typeof inner.successful === 'boolean' ? inner.successful : typeof body.successful === 'boolean' ? body.successful : undefined,
    payload: nested,
    logId: asString(inner.log_id) ?? asString(body.log_id),
  }
}

function errorText(value: unknown): string {
  if (typeof value === 'string') return value
  if (isRecord(value)) return asString(value.message) ?? asString(value.error) ?? JSON.stringify(value)
  return ''
}

function safeErrorText(value: unknown, apiKey: string, limit = 500): string {
  return redact(errorText(value), apiKey).slice(0, limit)
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function parseUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) return undefined
  const prompt = integer(value.prompt_tokens ?? value.input_tokens ?? value.inputTokens)
  const output = integer(value.completion_tokens ?? value.output_tokens ?? value.outputTokens)
  if (prompt === undefined || output === undefined) return undefined
  const details = isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details : undefined
  const completion = isRecord(value.completion_tokens_details) ? value.completion_tokens_details : undefined
  const rawCached = details?.cached_tokens
  const cacheRead = rawCached === undefined || rawCached === null ? 0 : integer(rawCached)
  if (cacheRead === undefined || cacheRead > prompt) return undefined
  const reasoning = integer(completion?.reasoning_tokens)
  const aggregate = prompt + output
  const rawTotal = value.total_tokens !== undefined ? value.total_tokens : value.totalTokens
  // DSH totalTokens is the full aggregate prompt+output count, while inputTokens excludes cached reads.
  // Only a genuinely absent provider total may be derived; a present malformed or conflicting value stays omitted.
  const total = rawTotal === undefined
    ? (Number.isSafeInteger(aggregate) ? aggregate : undefined)
    : integer(rawTotal) === aggregate ? aggregate : undefined
  return {
    inputTokens: prompt - cacheRead,
    outputTokens: output,
    ...(total === undefined ? {} : { totalTokens: total }),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(reasoning === undefined ? {} : { reasoningTokens: Math.min(reasoning, output) }),
  }
}

function rawBodyFrom(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    const parsed = parseJsonText(value)
    return isRecord(parsed) ? rawBodyFrom(parsed) : undefined
  }
  if (!isRecord(value)) return undefined
  if (typeof value.content === 'string') return value
  if (Array.isArray(value.choices)) return value
  for (const key of ['response_data', 'response', 'result', 'data', 'output'] as const) {
    const nested = rawBodyFrom(value[key])
    if (nested !== undefined) return nested
  }
  return undefined
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map(part => {
    if (typeof part === 'string') return part
    return isRecord(part) && (part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string' ? part.text : ''
  }).join('')
}

/** OpenAI-shaped text normalization. Tool-bearing responses fail because this route never declares tools. */
function parseRawCompletion(value: unknown): Omit<ComposioRunResult, 'logId'> {
  const body = rawBodyFrom(value)
  if (body === undefined) throw new LlmError(PROVIDER_NAME + ' raw response is not a recognized completion envelope.', 'PROVIDER_ERROR')
  if (typeof body.content === 'string') {
    const reason = asString(body.finish_reason)
    if (reason === 'tool_calls' || reason === 'function_call') {
      throw new LlmError(PROVIDER_NAME + ' upstream finished with finish_reason "' + reason + '", but this line does not declare tools and refuses tool-bearing output.', 'PROVIDER_ERROR')
    }
    if (reason !== undefined && reason !== 'stop' && reason !== 'length') {
      throw new LlmError(PROVIDER_NAME + ' returned unsupported finish_reason "' + reason + '".', 'PROVIDER_ERROR')
    }
    if (body.content.trim() === '') throw new LlmError(PROVIDER_NAME + ' model returned no textual answer.', 'PROVIDER_ERROR')
    const usage = parseUsage(body.usage)
    return {
      text: body.content,
      finishReason: reason === 'length' ? 'max-tokens' : 'stop',
      ...(usage === undefined ? {} : { usage }),
    }
  }
  const choice = Array.isArray(body.choices) && isRecord(body.choices[0]) ? body.choices[0] : undefined
  const message = choice !== undefined && isRecord(choice.message) ? choice.message : undefined
  if (choice === undefined || message === undefined) throw new LlmError(PROVIDER_NAME + ' raw response has no choices[0].message.', 'PROVIDER_ERROR')
  const rawToolCalls = message.tool_calls
  if (rawToolCalls !== undefined && rawToolCalls !== null && (!Array.isArray(rawToolCalls) || rawToolCalls.length > 0)) {
    throw new LlmError(PROVIDER_NAME + ' upstream returned tool_calls, but this experimental line does not send tool declarations and cannot execute them.', 'PROVIDER_ERROR')
  }
  if (message.function_call !== undefined && message.function_call !== null) {
    throw new LlmError(PROVIDER_NAME + ' upstream returned a legacy function_call, but this experimental line does not declare tools and cannot execute it.', 'PROVIDER_ERROR')
  }
  const reason = asString(choice.finish_reason)
  if (reason === 'tool_calls' || reason === 'function_call') {
    throw new LlmError(PROVIDER_NAME + ' upstream finished with finish_reason "' + reason + '", but this line does not declare tools and refuses tool-bearing output.', 'PROVIDER_ERROR')
  }
  if (reason !== undefined && reason !== 'stop' && reason !== 'length') {
    throw new LlmError(PROVIDER_NAME + ' returned unsupported finish_reason "' + reason + '".', 'PROVIDER_ERROR')
  }
  const text = contentText(message.content)
  if (text.trim() === '') throw new LlmError(PROVIDER_NAME + ' model returned no textual answer.', 'PROVIDER_ERROR')
  const finishReason: ComposioFinish = reason === 'length' ? 'max-tokens' : 'stop'
  const usage = parseUsage(body.usage)
  return { text, finishReason, ...(usage === undefined ? {} : { usage }) }
}

function parseExecution(body: Record<string, unknown>, apiKey: string): ComposioRunResult {
  const envelope = unwrapEnvelope(body)
  const { resultType, successful, payload, logId } = envelope
  const logSuffix = logId === undefined ? '' : ' [log ' + redact(logId, apiKey) + ']'
  if (successful === false || resultType === 'failed' || resultType === 'blocked' || resultType === 'input_required') {
    const why = safeErrorText(payload.error, apiKey) || safeErrorText(body.error, apiKey) || redact(asString(payload.stderr)?.trim() ?? '', apiKey).slice(0, 500) || redact(resultType ?? '', apiKey) || 'unsuccessful'
    throw new LlmError(PROVIDER_NAME + ' execution did not complete: ' + why + logSuffix, 'PROVIDER_ERROR')
  }
  if (resultType !== undefined && resultType !== 'completed') {
    throw new LlmError(PROVIDER_NAME + ' returned unsupported result_type "' + redact(resultType, apiKey) + '".' + logSuffix, 'PROVIDER_ERROR')
  }
  if (resultType !== 'completed' && successful !== true) {
    throw new LlmError(PROVIDER_NAME + ' returned neither completed nor a successful marker.' + logSuffix, 'PROVIDER_ERROR')
  }
  const stdout = asString(payload.stdout) ?? asString(body.stdout)
  if (stdout === undefined) {
    const why = safeErrorText(payload.error, apiKey) || safeErrorText(body.error, apiKey) || 'missing data.stdout'
    throw new LlmError(PROVIDER_NAME + ' completed without a stdout result: ' + why + logSuffix, 'PROVIDER_ERROR')
  }
  if (stdout.trim() === '') throw new LlmError(PROVIDER_NAME + ' completed with empty stdout; the bridge produced no answer.' + logSuffix, 'PROVIDER_ERROR')
  const outerLines = stdout.split(/\r?\n/).filter(line => line.startsWith(RESULT_SENTINEL))
  if (outerLines.length !== 1) {
    throw new LlmError(PROVIDER_NAME + ' completed with ' + outerLines.length + ' structured raw-response lines; expected exactly one at the start of an outer stdout line.' + logSuffix, 'PROVIDER_ERROR')
  }
  const raw = parseJsonText(outerLines[0]!.slice(RESULT_SENTINEL.length))
  if (raw === undefined) throw new LlmError(PROVIDER_NAME + ' structured raw-response line is not valid JSON.' + logSuffix, 'PROVIDER_ERROR')
  try {
    const parsed = parseRawCompletion(raw)
    return { ...parsed, ...(logId === undefined ? {} : { logId }) }
  } catch (error) {
    if (error instanceof LlmError) throw new LlmError(redact(error.message, apiKey) + logSuffix, error.code, { cause: error })
    throw error
  }
}

async function deleteSession(fetchFn: typeof fetch, apiKey: string, sessionId: string): Promise<void> {
  try {
    await fetchFn(composioSessionUrl(sessionId), {
      method: 'DELETE', headers: composioHeaders(apiKey), signal: AbortSignal.timeout(5_000),
    })
  } catch { /* best-effort cleanup must not mask the response or original failure */ }
}

/** One per-call Tool Router session running the current sandbox-bound invoke_llm RPC. */
export async function runComposioSandbox(
  fetchFn: typeof fetch,
  apiKey: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<ComposioRunResult> {
  if (apiKey.trim() === '') throw new LlmError(t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }), 'MISSING_CREDENTIAL')
  if (signal?.aborted === true) throw requestFailed(new DOMException('The operation was aborted', 'AbortError'), signal, apiKey)
  let sessionId: string
  try {
    const created = await fetchFn(composioSessionUrl(), {
      method: 'POST', headers: composioHeaders(apiKey), body: JSON.stringify(composioSessionBody()), signal,
    })
    if (!created.ok) throw failureForStatus(created.status, await readDetail(created, apiKey), apiKey)
    const body = await readJsonResponse(created, 'session creation')
    const id = asString(body.session_id) ?? (isRecord(body.data) ? asString(body.data.session_id) : undefined)
    if (id === undefined) throw new LlmError(PROVIDER_NAME + ' session creation returned no session_id.', 'PROVIDER_ERROR')
    sessionId = id
  } catch (error) {
    if (error instanceof LlmError) throw error
    throw requestFailed(error, signal, apiKey)
  }
  try {
    let response: Response
    try {
      response = await fetchFn(composioExecuteMetaUrl(sessionId), {
        method: 'POST',
        headers: composioHeaders(apiKey),
        body: JSON.stringify({ slug: COMPOSIO_REMOTE_WORKBENCH_SLUG, arguments: { code_to_execute: buildComposioRpcSource(prompt) } }),
        signal,
      })
    } catch (error) {
      throw requestFailed(error, signal, apiKey)
    }
    if (!response.ok) throw failureForStatus(response.status, await readDetail(response, apiKey), apiKey)
    let body: Record<string, unknown>
    try { body = await readJsonResponse(response, 'execute_meta') } catch (error) {
      if (error instanceof LlmError) throw error
      throw requestFailed(error, signal, apiKey)
    }
    return parseExecution(body, apiKey)
  } finally {
    await deleteSession(fetchFn, apiKey, sessionId)
  }
}

/** Explicit user-triggered probe. It performs one tiny real sandbox call and is never run automatically. */
export async function testComposioConnection(store: { read(): Promise<{ apiKey: string } | null> }, fetchFn: typeof fetch = fetch): Promise<{ connected: boolean; latencyMs: number; model: string | null; checkedAt: number; error?: string }> {
  const startedAt = Date.now()
  const credentials = await store.read()
  const checkedAt = Date.now()
  if (credentials === null || credentials.apiKey.trim() === '') {
    return { connected: false, latencyMs: 0, model: null, checkedAt, error: t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }) }
  }
  try {
    await runComposioSandbox(fetchFn, credentials.apiKey, 'Reply with exactly: OK')
    return { connected: true, latencyMs: Math.max(0, Date.now() - startedAt), model: COMPOSIO_HELPER_MODEL, checkedAt }
  } catch (error) {
    return { connected: false, latencyMs: Math.max(0, Date.now() - startedAt), model: COMPOSIO_HELPER_MODEL, checkedAt, error: error instanceof Error ? error.message : String(error) }
  }
}
