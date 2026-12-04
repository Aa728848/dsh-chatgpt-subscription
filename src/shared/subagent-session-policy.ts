export const SUBAGENT_SESSION_POLICY_PATH = '/api/dsh-subagent-session-policy'

export interface SubagentModelRouteDto { readonly provider: string; readonly model: string }

export interface SubagentSessionPolicyDto {
  readonly version: 1
  readonly enabled: boolean
  readonly allowedModels: readonly SubagentModelRouteDto[]
  readonly defaultModel?: SubagentModelRouteDto
  readonly allowParentFork: boolean
  /** Global route catalog used by the editor; not persisted in the session snapshot. */
  readonly availableModels?: readonly SubagentModelRouteDto[]
}
