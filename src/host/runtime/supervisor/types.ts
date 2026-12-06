/** Side-effect-free contracts for the general Supervisor state. @module */

export const SUPERVISOR_PROJECTION_KEY = 'supervisor' as const
export const SUPERVISOR_STATE_VERSION = 3

export type SupervisorAcceptanceKind = 'command' | 'artifact' | 'manual'
export type SupervisorAcceptanceStatus = 'pending' | 'pass' | 'fail'
export type SupervisorActionStatus = 'open' | 'reported' | 'dead-end'

export interface SupervisorBudget {
  readonly maxActions?: number
  readonly maxConsecutiveStalls?: number
  readonly maxParallel?: number
}

export interface SupervisorContract {
  readonly goal: string
  readonly deliverable: string
  readonly acceptance: string
  readonly constraints: readonly string[]
  readonly budget: SupervisorBudget
}

export interface SupervisorArtifact {
  readonly path: string
  readonly hash?: string
  readonly note?: string
  readonly seq: number
}

export interface SupervisorActionRecord {
  readonly fingerprint: string
  readonly action: string
  readonly basis: string
  readonly expectedArtifact: string
  readonly toolRequirements: readonly string[]
  readonly stopWhen: string
  readonly alternative: string
  readonly status: SupervisorActionStatus
  readonly artifactCountAtCreation: number
  readonly externalChangesAtCreation: number
  readonly seq: number
}

export interface SupervisorAcceptance {
  readonly kind: SupervisorAcceptanceKind
  readonly status: SupervisorAcceptanceStatus
  readonly evidence: string
}

export interface SupervisorState {
  readonly contract?: SupervisorContract
  readonly actions: Readonly<Record<string, SupervisorActionRecord>>
  /** Every accepted Action registration, including repeated fingerprints. */
  readonly actionCount: number
  readonly open: readonly string[]
  readonly artifacts: readonly SupervisorArtifact[]
  readonly deadEnds: readonly string[]
  readonly externalChanges: number
  /** Deduplicated external-state evidence; repeating one string is not progress. */
  readonly externalEvidence: readonly string[]
  readonly stalls: number
  readonly waiting?: string
  readonly acceptance?: SupervisorAcceptance
  /** Opaque code the human must echo in a real user message for manual acceptance. */
  readonly manualConfirmationCode?: string
  readonly complete: boolean
  readonly pendingCalls?: Readonly<Record<string, string>>
}

export interface SupervisorActionInput {
  readonly action: string
  readonly basis: string
  readonly expectedArtifact: string
  readonly toolRequirements: readonly string[]
  readonly stopWhen: string
  readonly alternative: string
}

export interface SupervisorReportInput {
  readonly fingerprint: string
  readonly summary: string
  readonly artifacts: readonly { path: string; hash?: string; note?: string }[]
  readonly externalChange?: boolean
  readonly externalEvidence?: string
}

export interface SupervisorCommand {
  readonly action: string
  readonly [key: string]: unknown
}

export function emptySupervisorState(): SupervisorState {
  return {
    actions: {},
    actionCount: 0,
    open: [],
    artifacts: [],
    deadEnds: [],
    externalChanges: 0,
    externalEvidence: [],
    stalls: 0,
    complete: false,
  }
}

/** Stable input used to deduplicate one bounded Action. */
export function fingerprintOf(input: SupervisorActionInput): string {
  const normalized = {
    action: input.action.trim(),
    basis: input.basis.trim(),
    expectedArtifact: input.expectedArtifact.trim(),
    toolRequirements: input.toolRequirements.map(item => item.trim()).filter(Boolean),
    stopWhen: input.stopWhen.trim(),
    alternative: input.alternative.trim(),
  }
  return JSON.stringify(normalized)
}

/** Read a non-empty string from model input. */
export function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Read a string array from model input. */
export function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean) : []
}

/** Parse the model's supervisor arguments into a command. */
export function commandOf(value: unknown): SupervisorCommand | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const action = stringOf((value as { action?: unknown }).action)
  return action === undefined ? undefined : { ...(value as Record<string, unknown>), action }
}
