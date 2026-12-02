/** Public Advisor contracts shared by Host and Web; never include credentials or transcript content. */
export const CONSULT_ADVISOR_TOOL_NAME = 'consult_advisor'
export const ADVISOR_STATE_PATH = '/advisor/state'
/**
 * 顾问请求的默认预算：9 分钟。
 *
 * 工具/Code Run 的外层上限是 PTC 的 600 秒硬顶；请求留 60 秒收尾，避免
 * 顾问刚好在工具截止点返回时被外层抢先取消。
 */
export const ADVISOR_DEFAULT_TIMEOUT_MS = 540_000
/** 顾问工具的时限：吃满 PTC 的 600 秒上限，给请求留出收尾余量。 */
export const ADVISOR_TOOL_TIMEOUT_MS = 600_000
export const ADVISOR_DEFAULT_MAX_TOKENS = 4_096
export const ADVISOR_DEFAULT_CONTEXT_TOKENS = 100_000
export const ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET = 200_000

export type AdvisorFocus = 'plan' | 'stuck' | 'direction' | 'completion' | 'other'
export interface AdvisorRoute {
  provider: string
  model: string
  reasoningEffort?: string
}
export interface AdvisorLimits {
  maxTokens: number
  timeoutMs: number
  maxRetries: number
  contextTokenBudget: number
  /** Cumulative advisor tokens one conversation may spend before consultations stop. */
  sessionTokenBudget: number
}
/** Cumulative advisor spend for one conversation, reported separately from main-model usage. */
export interface AdvisorUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** How many consultations were actually answered. */
  calls: number
}
export interface AdvisorStateDto {
  sessionId: string
  enabled: boolean
  selection: AdvisorRoute | null
  defaultEnabled: boolean
  defaultSelection: AdvisorRoute | null
  /** True when this session has no choice of its own and follows an inherited one (an ancestor session or the user-level default). */
  inherited: boolean
  limits: AdvisorLimits
  usage: AdvisorUsage
}
export type AdvisorResultStatus = 'ok' | 'truncated' | 'declined' | 'disabled' | 'unconfigured' | 'unavailable' | 'cancelled' | 'budget-exhausted'
export interface AdvisorTokenUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}
export interface AdvisorResult {
  status: AdvisorResultStatus
  advice: string
  advisor?: AdvisorRoute
  usage?: AdvisorTokenUsage
  omittedMessages?: number
  detail?: string
}
