
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { MinimaxCodeRegion } from '../../../shared/minimax-code-contracts.ts'
import { classifyMinimaxFailure, type MinimaxFailureClassification } from './adapter.ts'
import { summarizeFailureBody } from './client.ts'
import { PROVIDER_NAME, agentBaseUrl } from './types.ts'
import { asRecord } from '../../common/json-utils.ts'

/** Prefix every Matrix media tool hangs off. */
export const MATRIX_API_PREFIX = '/mavis/api/v1/mcp'

/**
 * Media calls use the measured first-party `MiniMaxAgent` user agent; telemetry headers (`yy` and peers) are never sent.
 */
export const MATRIX_USER_AGENT = 'MiniMaxAgent'

/** Default per-call time budget, matching the upstream media-tool timeout table. */
export const MATRIX_DEFAULT_TIMEOUT_MS = 120_000

/** Path segment of the video-understanding tool. */
export const MATRIX_TOOL_VIDEOS_UNDERSTAND = 'videos_understand'
/** Path segment of the async video-generation submit tool. */
export const MATRIX_TOOL_SUBMIT_VIDEO = 'submit_video_generation'
/** Path segment of the async video-generation query tool. */
export const MATRIX_TOOL_QUERY_VIDEO = 'query_video_generation'
/** Path segment of the presigned-upload broker. */
export const MATRIX_TOOL_GET_UPLOAD_URL = 'get_upload_url'

type FetchLike = typeof fetch

/**
 * Absolute Matrix endpoint URL for one region and tool.
 */
export function matrixToolUrl(region: MinimaxCodeRegion, tool: string): string {
  const segment = tool.startsWith('/') ? tool.slice(1) : tool
  return agentBaseUrl(region) + MATRIX_API_PREFIX + '/' + segment
}

/**
 * The four measured request headers; a test asserts no check-in signature or routing headers are added.
 */
export function matrixRequestHeaders(accessToken: string): Record<string, string> {
  return {
    accept: 'application/json',
    authorization: 'Bearer ' + accessToken,
    'content-type': 'application/json',
    'user-agent': MATRIX_USER_AGENT,
  }
}

/** The whole number one field holds, or undefined when it holds anything else. */
function integerOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

/**
 * One settled Matrix call: parsed envelope plus HTTP status. Payload fields are top-level,
 * and top-level `code` is the second status code already proven zero.
 */
export interface MatrixToolResponse {
  readonly tool: string
  readonly status: number
  readonly body: Record<string, unknown>
}

/** One Matrix failure, carrying the verdict the rest of the line speaks. */
export class MatrixToolError extends HarnessError {
  readonly classification: MinimaxFailureClassification
  readonly status: number | undefined
  readonly tool: string

  constructor(
    message: string,
    code: string,
    classification: MinimaxFailureClassification,
    tool: string,
    status?: number,
  ) {
    super(message, code)
    this.name = 'MatrixToolError'
    this.classification = classification
    this.tool = tool
    this.status = status
  }
}

/** Error code for a business refusal (HTTP 200, `base_resp.status_code !== 0`). */
export const MATRIX_BUSINESS_ERROR_CODE = 'MINIMAX_MATRIX_BUSINESS_ERROR'
/** Error code for a non-2xx answer. */
export const MATRIX_HTTP_ERROR_CODE = 'MINIMAX_MATRIX_HTTP_ERROR'
/** Error code for a request that never produced a response. */
export const MATRIX_TRANSPORT_ERROR_CODE = 'MINIMAX_MATRIX_TRANSPORT_ERROR'
/** Error code for a call that outlived its budget. */
export const MATRIX_TIMEOUT_ERROR_CODE = 'MINIMAX_MATRIX_TIMEOUT'

/** Options for {@link callMatrixTool}. */
export interface CallMatrixToolOptions {
  readonly region: MinimaxCodeRegion
  readonly accessToken: string
  readonly tool: string
  readonly body: Record<string, unknown>
  readonly fetchFn?: FetchLike
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/** Fuse a caller signal with a timeout, without leaking the timer. */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/** One status code an envelope can refuse with, and the field that carried it. */
interface MatrixNonZeroCode {
  readonly field: 'base_resp.status_code' | 'code'
  readonly code: number
}

/**
 * Collect both non-zero status codes: `base_resp.status_code` and top-level `code`.
 * A call succeeds only when both are zero; absent means success.
 */
function businessStatusOf(body: Record<string, unknown>): readonly MatrixNonZeroCode[] {
  const found: MatrixNonZeroCode[] = []
  const base = asRecord(body.base_resp)
  const baseStatus = integerOrUndefined(base?.status_code) ?? 0
  if (baseStatus !== 0) found.push({ field: 'base_resp.status_code', code: baseStatus })
  // Read `code` only at the top level; a nested code is the tool own business field.
  const topCode = integerOrUndefined(body.code) ?? 0
  if (topCode !== 0) found.push({ field: 'code', code: topCode })
  return found
}

/** The service's own sentence for one business refusal, when it supplied one. */
function businessMessageOf(body: Record<string, unknown>): string {
  const top = body.message
  if (typeof top === 'string' && top.trim() !== '' && top.trim().toLowerCase() !== 'success') return top.trim()
  const base = asRecord(body.base_resp)
  const text = base?.status_msg
  return typeof text === 'string' ? text.trim() : ''
}

/**
 * A video query may finish the task before the delivery file is ready. The service then
 * reports `code: 503` together with `status: succeeded`; that is a poll-again signal, not
 * a terminal business failure, and repeating the same task id is free.
 */
function isVideoDeliveryPending(tool: string, codes: readonly MatrixNonZeroCode[], body: Record<string, unknown>): boolean {
  if (tool !== MATRIX_TOOL_QUERY_VIDEO) return false
  if (!codes.every(entry => entry.field === 'code' && entry.code === 503)) return false
  const status = matrixPayloadField(body, 'status')
  return typeof status === 'string' && status.trim().toLowerCase() === 'succeeded'
}

/**
 * Call one Matrix media tool and return the parsed envelope with business status already proven zero.
 */
export async function callMatrixTool(options: CallMatrixToolOptions): Promise<MatrixToolResponse> {
  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? MATRIX_DEFAULT_TIMEOUT_MS
  const url = matrixToolUrl(options.region, options.tool)
  const signal = withTimeout(options.signal, timeoutMs)

  let response: Response
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: matrixRequestHeaders(options.accessToken),
      body: JSON.stringify(options.body),
      signal,
      // Refuse redirects so a billing-bearing body is not replayed to another host.
      redirect: 'error',
    })
  } catch (error) {
    // Pass caller cancellation through; it is not this client verdict to classify.
    if (options.signal?.aborted === true) throw error
    const timedOut = (error as { name?: string } | undefined)?.name === 'TimeoutError'
    if (timedOut) {
      const classification: MinimaxFailureClassification = {
        code: 'TIMEOUT',
        retryable: true,
        accountScoped: false,
        message: PROVIDER_NAME + ' did not answer ' + options.tool + ' within '
          + Math.round(timeoutMs / 1000) + 's. The request was not refused; it was not answered in time.',
      }
      throw new MatrixToolError(
        classification.message + ' Retrying with backoff.',
        MATRIX_TIMEOUT_ERROR_CODE,
        classification,
        options.tool,
      )
    }
    const detail = error instanceof Error ? error.message : String(error)
    const classification: MinimaxFailureClassification = {
      code: 'TRANSPORT',
      retryable: true,
      accountScoped: false,
      message: PROVIDER_NAME + ' could not reach the media gateway for ' + options.tool + ': ' + detail,
    }
    throw new MatrixToolError(
      classification.message + ' Retrying with backoff.',
      MATRIX_TRANSPORT_ERROR_CODE,
      classification,
      options.tool,
    )
  }

  const raw = await response.text().catch(() => '')
  let parsed: unknown
  try {
    parsed = raw.trim() === '' ? undefined : JSON.parse(raw) as unknown
  } catch {
    parsed = undefined
  }
  const body = asRecord(parsed)

  if (!response.ok) {
    // Classify non-2xx with the line shared classifier, so a 401 names the same sign-in remedy.
    const classification = classifyMinimaxFailure(response.status, raw)
    throw new MatrixToolError(
      classification.message,
      MATRIX_HTTP_ERROR_CODE,
      classification,
      options.tool,
      response.status,
    )
  }

  if (body === undefined) {
    // A 200 body that is not a JSON object is a failure, not an empty payload.
    const detail = summarizeFailureBody(raw)
    const classification: MinimaxFailureClassification = {
      code: 'PROVIDER_ERROR',
      retryable: false,
      accountScoped: false,
      message: PROVIDER_NAME + ' answered ' + options.tool + ' with a body that is not a JSON object'
        + (detail === '' ? '' : ': ' + detail),
    }
    throw new MatrixToolError(classification.message, MATRIX_BUSINESS_ERROR_CODE, classification, options.tool, 200)
  }

  const nonZeroCodes = businessStatusOf(body)
  if (nonZeroCodes.length > 0) {
    if (isVideoDeliveryPending(options.tool, nonZeroCodes, body)) {
      return { tool: options.tool, status: response.status, body }
    }
    const detail = businessMessageOf(body)
    // Name the field each refusal code came from, including both when both are non-zero.
    const codes = nonZeroCodes.map(entry => entry.field + ' ' + String(entry.code)).join(', ')
    const classification: MinimaxFailureClassification = {
      // Business refusals are terminal; repeating the same body yields the same refusal.
      code: 'PROVIDER_ERROR',
      retryable: false,
      accountScoped: false,
      message: PROVIDER_NAME + ' refused ' + options.tool + ' (' + codes + '): '
        + (detail === '' ? 'no reason given' : detail),
    }
    throw new MatrixToolError(classification.message, MATRIX_BUSINESS_ERROR_CODE, classification, options.tool, 200)
  }

  return { tool: options.tool, status: response.status, body }
}

/**
 * Read a payload field from the top level, then `data`/`result`; undefined lets the caller refuse.
 */
export function matrixPayloadField(body: Record<string, unknown>, key: string): unknown {
  if (key in body) return body[key]
  for (const wrapper of ['data', 'result'] as const) {
    const nested = asRecord(body[wrapper])
    if (nested !== undefined && key in nested) return nested[key]
  }
  return undefined
}
