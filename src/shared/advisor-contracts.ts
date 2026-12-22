export const CONSULT_ADVISOR_TOOL_NAME = 'consult_advisor'
export const ADVISOR_STATE_PATH = '/advisor/state'
/**
 * 默认预算 9 分钟：PTC 外层硬顶 600 秒，留 60 秒收尾，避免顾问返回时
 * 被外层取消。
 */
export const ADVISOR_DEFAULT_TIMEOUT_MS = 540_000
export const ADVISOR_TOOL_TIMEOUT_MS = 600_000
export const ADVISOR_DEFAULT_MAX_TOKENS = 4_096
export const ADVISOR_DEFAULT_CONTEXT_TOKENS = 100_000
export const ADVISOR_DEFAULT_SESSION_TOKEN_BUDGET = 1_000_000

export type AdvisorFocus = 'plan' | 'stuck' | 'direction' | 'completion' | 'other'
export interface AdvisorRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Whether the main model and the advisor name the same provider route; reasoning effort is irrelevant. */
export function isSameAdvisorModel(
  main: Pick<AdvisorRoute, 'provider' | 'model'> | null | undefined,
  advisor: Pick<AdvisorRoute, 'provider' | 'model'> | null | undefined,
): boolean {
  return main !== null && main !== undefined && advisor !== null && advisor !== undefined
    && main.provider === advisor.provider && main.model === advisor.model
}
export interface AdvisorLimits {
  maxTokens: number
  timeoutMs: number
  maxRetries: number
  contextTokenBudget: number
  sessionTokenBudget: number
}
export interface AdvisorUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  calls: number
}
export interface AdvisorStateDto {
  sessionId: string
  enabled: boolean
  selection: AdvisorRoute | null
  defaultEnabled: boolean
  defaultSelection: AdvisorRoute | null
  /** 本会话无独立选择，继承祖先会话或用户级默认。 */
  inherited: boolean
  limits: AdvisorLimits
  usage: AdvisorUsage
}
export type AdvisorResultStatus = 'running' | 'ok' | 'truncated' | 'declined' | 'empty-output' | 'disabled' | 'unconfigured' | 'unavailable' | 'cancelled' | 'budget-exhausted'
export interface AdvisorTokenUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}
export interface AdvisorResult {
  consultationId?: string
  status: AdvisorResultStatus
  advice: string
  advisor?: AdvisorRoute
  usage?: AdvisorTokenUsage
  omittedMessages?: number
  detail?: string
}
