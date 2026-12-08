import { asString, isRecord, nonNegativeNumber } from '../../common/json-utils.ts'
import {
  CONTEXT_OVERFLOW_CODE,
  isContextOverflow,
  isHttpContextOverflow,
} from '../../common/context-overflow.ts'
import {
  LlmError,
  type GenerateOptions,
  type StreamChunk,
} from '../../common/llm-compat.ts'
import {
  NO_RESOLVED_IMAGES,
  offloadOldestRequestImages as offloadOldestImagesWithinBudget,
  resolveRequestImages,
  unavailableImageText,
  type AttachmentImageReader,
  type ResolvedRequestImage,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import { retryAfterMs } from '../../infra/network/wire-auth.ts'
import {
  assertOpenAiCompatStreamComplete,
  buildOpenAiCompatMessages,
  closeOpenAiCompatStream,
  createOpenAiCompatStreamBase,
  feedOpenAiCompatChunk,
  formatCompatTokenUsage,
  mapOpenAiCompatTools,
  processOpenAiCompatSseLine,
  type OpenAiCompatStreamStateBase,
} from '../_shared/openai-chat-compat-mapper.ts'
import {
  CHAT_PATH_OPENAI,
  DEFAULT_MAX_TOKENS,
  ERROR_CODE,
  PROVIDER_NAME,
  USER_AGENT,
  apiBaseForRegion,
  convergeGlmEffort,
} from './types.ts'

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImage, ResolvedRequestImages }

/** 本线路在发请求前即可判定的不支持选项错误码（区别于上游业务码 `ERROR_CODE`，不可重试）。 */
export const UNSUPPORTED_OPTION_CODE = 'UNSUPPORTED_OPTION'

export const CHAT_COMPLETIONS_SEGMENT = '/chat/completions'
export const MODELS_SEGMENT = '/models'

export function chatCompletionsUrl(region: GlmRegion, env: NodeJS.ProcessEnv = process.env): string {
  return apiBaseForRegion(region, env) + CHAT_PATH_OPENAI + CHAT_COMPLETIONS_SEGMENT
}

export function modelsUrl(region: GlmRegion, env: NodeJS.ProcessEnv = process.env): string {
  return apiBaseForRegion(region, env) + CHAT_PATH_OPENAI + MODELS_SEGMENT
}

/** OpenAI 兼容面的请求头（仅 Bearer 认证，不发 Anthropic 面的 `x-api-key`）。 */
export function glmOpenAiHeaders(
  credential: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${credential}`,
    'user-agent': USER_AGENT,
    ...extra,
  }
}

/** 调用方交给本映射的逐模型能力声明。 */
export interface GlmOpenAiModelRoute {
  /** 模型真实接受的思考档位梯子；空数组表示不发 `reasoning_effort`。 */
  readonly reasoningEfforts: readonly string[]
  readonly supportsImages: boolean
  /** 未传 `maxTokens` 时的请求输出上限，缺省回退 `DEFAULT_MAX_TOKENS`。 */
  readonly defaultMaxTokens?: number
}

/** 目录尚未落地时的保守声明：不发 `reasoning_effort`，不主张识图能力。 */
export const UNDECLARED_MODEL_ROUTE: GlmOpenAiModelRoute = {
  reasoningEfforts: [],
  supportsImages: false,
}

/** 单次请求允许携带的 base64 图片上限：12 MB。 */
export const MAX_REQUEST_IMAGE_BYTES = 12 * 1024 * 1024

/** 超出 {@link MAX_REQUEST_IMAGE_BYTES} 时将最老的内联图片替换为占位文本，不改写持久化历史。 */
export function offloadOldestRequestImages(options: GenerateOptions): GenerateOptions {
  return offloadOldestImagesWithinBudget(options, MAX_REQUEST_IMAGE_BYTES)
}

export function stripMetaSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) return { type: 'object', properties: {} }
  const copy: Record<string, unknown> = { ...schema }
  delete copy.$schema
  return copy
}

/**
 * 构造 `/api/coding/paas/v4/chat/completions` 请求体。
 * 不发 `stream_options` 与 `thinking` 字段；`reasoning_effort` 先经 `convergeGlmEffort` 收敛以免触发 1214。
 */
export function buildChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
  route: GlmOpenAiModelRoute = UNDECLARED_MODEL_ROUTE,
): Record<string, unknown> {
  const messages = buildOpenAiCompatMessages(options, images, {
    supportsImages: route.supportsImages,
    imageFallbackText: (block) => unavailableImageText(block),
    toolResultImages: 'always-inline',
    fallbackEmptyToolCallId: true,
  })
  const requested = options.reasoningEffort === undefined ? '' : String(options.reasoningEffort).trim()
  const effort = requested === '' ? null : convergeGlmEffort(requested, route.reasoningEfforts)

  return {
    model: options.model,
    messages,
    stream: true,
    max_tokens: options.maxTokens ?? route.defaultMaxTokens ?? DEFAULT_MAX_TOKENS,
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop && options.stop.length > 0 ? { stop: options.stop } : {}),
    ...(options.tools && options.tools.length > 0
      ? {
          tools: mapOpenAiCompatTools(options.tools, stripMetaSchema),
          tool_choice: 'auto',
        }
      : {}),
    ...(effort === null ? {} : { reasoning_effort: effort }),
  }
}

/** 从响应正文中提取平台数字业务码（同一 HTTP 429 覆盖多种不同处置语义）。 */
export function readGlmErrorCode(detail: string): number | null {
  const matched = /"code"\s*:\s*(\d+)/.exec(detail)
  if (matched === null) return null
  const parsed = Number(matched[1])
  return Number.isFinite(parsed) ? parsed : null
}

const AUTH_BUSINESS_CODES = new Set<number>([
  ERROR_CODE.AUTH_MISSING,
  ERROR_CODE.AUTH_INVALID,
  ERROR_CODE.AUTH_EXPIRED,
])

/** 除鉴权码外的全部已知业务码，避免 403+1220 等套餐权限错误被状态行误判为 AUTH。 */
const NON_AUTH_BUSINESS_CODES = new Set<number>(
  Object.values(ERROR_CODE).filter((value) => !AUTH_BUSINESS_CODES.has(value)),
)

/** 将非 2xx HTTP 响应按业务码优先于状态行的顺序映射为 DSH 错误。 */
export function classifyGlmOpenAiFailure(
  status: number,
  detail: string,
  headers?: Headers,
): LlmError {
  const code = readGlmErrorCode(detail)
  const suffix = detail ? ` ${detail}` : ''

  const isAuthCode = code !== null && AUTH_BUSINESS_CODES.has(code)
  const statusSaysAuth = (status === 401 || status === 403)
    && (code === null || !NON_AUTH_BUSINESS_CODES.has(code))
  if (isAuthCode || statusSaysAuth) {
    return new LlmError(
      `${PROVIDER_NAME} 拒绝了当前 Coding Plan Key（${status}）。请重新登录该账号。${suffix}`,
      'AUTH',
      { status },
    )
  }

  if (code === ERROR_CODE.MODEL_NOT_IN_PLAN) {
    return new LlmError(
      `${PROVIDER_NAME} 当前套餐不包含这个模型。请在设置里换一个模型。${suffix}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  if (code === ERROR_CODE.PLAN_EXPIRED) {
    return new LlmError(
      `${PROVIDER_NAME} 套餐已失效，暂不可用。续费后恢复。${suffix}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  if (code === ERROR_CODE.UNKNOWN_MODEL) {
    return new LlmError(
      `${PROVIDER_NAME} 不提供这个模型 id。刷新目录后重新选一个。${suffix}`,
      'NOT_FOUND',
      { status },
    )
  }

  if (code === ERROR_CODE.WRONG_METHOD) {
    return new LlmError(
      `${PROVIDER_NAME} 不为这个模型提供这个调用方式。检查目录里该模型声明的协议面。${suffix}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  if (code === ERROR_CODE.PROMPT_TOO_LONG || isHttpContextOverflow(status, detail)) {
    return new LlmError(
      `${PROVIDER_NAME} 拒绝了请求：提示词超出模型上下文窗口。请压缩会话或调低上下文窗口覆盖值。${suffix}`,
      CONTEXT_OVERFLOW_CODE,
      { status },
    )
  }

  if (code === ERROR_CODE.INVALID_PARAM || code === ERROR_CODE.MISSING_PARAM) {
    return new LlmError(
      `${PROVIDER_NAME} 拒绝了请求参数（${code}）。可能是不支持的思考档位。${suffix}`,
      'INVALID_ARGS',
      { status },
    )
  }

  if (code === ERROR_CODE.NO_PERMISSION || code === ERROR_CODE.CONTENT_FILTERED) {
    return new LlmError(
      `${PROVIDER_NAME} 拒绝了这次请求（${code}）。账号权限不足，或输入被上游内容过滤拒绝。${suffix}`,
      'PROVIDER_ERROR',
      { status },
    )
  }

  // 必须排在 429 状态行分支之前：这三个码上游以 429 返回，但属于不可重试的额度耗尽。
  if (code === ERROR_CODE.USAGE_LIMIT || code === ERROR_CODE.PLAN_LIMIT || code === ERROR_CODE.NO_BALANCE) {
    return new LlmError(
      `${PROVIDER_NAME} 的用量窗口或套餐额度已用尽，请等窗口重置。${suffix}`,
      'QUOTA',
      { status },
    )
  }

  if (code === ERROR_CODE.OVERLOADED) {
    const after = headers ? retryAfterMs(headers) : undefined
    return new LlmError(
      `${PROVIDER_NAME} 瞬时过载，请退避后重试。${suffix}`,
      'SERVER',
      { status, ...(after === undefined ? {} : { providerRetryAfterMs: after }) },
    )
  }

  if (code === ERROR_CODE.RATE_LIMITED) {
    const after = headers ? retryAfterMs(headers) : undefined
    return new LlmError(
      `${PROVIDER_NAME} 触发了频率限制。${suffix}`,
      'RATE_LIMIT',
      {
        status: status === 429 ? 429 : undefined,
        ...(after === undefined ? {} : { providerRetryAfterMs: after }),
      },
    )
  }

  // 裸 429（无业务码）保守判不可重试，避免在已用尽窗口上反复退避。
  if (status === 429) {
    const after = headers ? retryAfterMs(headers) : undefined
    return new LlmError(
      `${PROVIDER_NAME} 拒绝了这次请求（429，正文没有说明原因）。`
      + `本线路的 429 大多是额度用尽，请查看配额卡片或稍后再试。${suffix}`,
      'PROVIDER_ERROR',
      { status: 429, ...(after === undefined ? {} : { providerRetryAfterMs: after }) },
    )
  }

  if (status >= 500) {
    return new LlmError(`${PROVIDER_NAME} 上游服务错误（${status}）:${suffix || '无响应正文'}`, 'SERVER', { status })
  }

  return new LlmError(`${PROVIDER_NAME} 接口错误（${status}）:${suffix || '无响应正文'}`, 'PROVIDER_ERROR', { status })
}

export interface GlmOpenAiStreamState extends OpenAiCompatStreamStateBase {
  hasContent: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
}

export function createStreamState(): GlmOpenAiStreamState {
  return {
    ...createOpenAiCompatStreamBase(),
    hasContent: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
  }
}

function recordGlmUsage(rawUsage: unknown, state: GlmOpenAiStreamState): void {
  if (!isRecord(rawUsage)) return
  state.sawUsage = true
  const prompt = nonNegativeNumber(rawUsage.prompt_tokens, 0)
  const details = isRecord(rawUsage.prompt_tokens_details) ? rawUsage.prompt_tokens_details : undefined
  const cached = details ? nonNegativeNumber(details.cached_tokens, 0) : 0
  state.inputTokens = Math.max(0, prompt - cached)
  state.cacheReadTokens = cached
  state.outputTokens = nonNegativeNumber(rawUsage.completion_tokens, state.outputTokens)
  if (isRecord(rawUsage.completion_tokens_details)) {
    state.reasoningTokens = nonNegativeNumber(rawUsage.completion_tokens_details.reasoning_tokens, state.reasoningTokens)
  }
}

export function processStreamLine(line: string, state: GlmOpenAiStreamState): StreamChunk[] {
  return processOpenAiCompatSseLine(line, state, closeStream, (currentState, payload) => {
    if (!isRecord(payload)) return []
    const errorPayload = isRecord(payload.error) ? payload.error : undefined
    if (errorPayload !== undefined) {
      const message = asString(errorPayload.message) ?? 'unknown error'
      const code = readGlmErrorCode(JSON.stringify(errorPayload))
      throw new LlmError(
        `${PROVIDER_NAME} 流内错误${code === null ? '' : `（业务码 ${code}）`}: ${message}`,
        isContextOverflow(errorPayload) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
      )
    }
    return feedOpenAiCompatChunk(currentState, payload, {
      onUsage: recordGlmUsage,
      splitToolCallOnDifferentId: true,
    })
  })
}

/** 冲掉所有打开的块，然后先发 `usage`、再发 `finish`（幂等）。 */
export function closeStream(state: GlmOpenAiStreamState): StreamChunk[] {
  return closeOpenAiCompatStream(state, {
    tokenUsage: (currentState) => formatCompatTokenUsage(currentState),
    includeFunctionCall: false,
  })
}

/** 流在 `finish_reason` 与 `[DONE]` 之前断开即视为截断错误。 */
export function assertStreamComplete(state: GlmOpenAiStreamState): void {
  assertOpenAiCompatStreamComplete(state, `${PROVIDER_NAME} 的流在终局事件之前就结束了`, 'PROVIDER_ERROR')
}
