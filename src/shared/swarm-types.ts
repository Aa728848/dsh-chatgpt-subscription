/** Side-effect-free DTOs shared by the host swarm runtime and the browser board. */
export type SwarmRole = 'scout' | 'builder' | 'critic'
export type SwarmStage = 'planned' | 'running' | 'blocked' | 'review' | 'accepted' | 'stopped'
export type SwarmTaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export interface SwarmRoute { provider: string; model: string }

/** Optional per-plan tuning; omitted fields fall back to bounded runtime defaults. */
export interface SwarmRunOptions {
  summaryChars?: number
  unchangedSummaryChars?: number
  prereqSummaryChars?: number
  prereqTotalChars?: number
  stopGraceMs?: number
  routeCooldownMs?: number
  launchStaggerMs?: number
  includePrerequisites?: boolean
  enforceReadOnly?: boolean
  roleRoutes?: Partial<Record<SwarmRole, SwarmRoute>>
}

/** Bounded summary of one earlier attempt so a retry can build on existing work. */
export interface SwarmAttemptRecord {
  attempt: number
  status?: SwarmTaskStatus
  route?: SwarmRoute
  memberId?: string
  summary?: string
  error?: string
  finishedAt?: number
}

/** Compact record of a previous swarm run replaced inside the same session. */
export interface SwarmHistoryEntry {
  id: string
  instanceId?: string
  goal: string
  stage: SwarmStage
  done: number
  total: number
  failed: number
  cancelled: number
  verified: number
  criteriaTotal: number
  acceptanceSummary?: string
  createdAt: number
  endedAt: number
  interruptedByRestart?: boolean
}

export interface SwarmTask {
  id: string; title: string; brief: string; role: SwarmRole; dependsOn: string[]; writeScope: string[];
  status: SwarmTaskStatus; attempts: number; route?: SwarmRoute; memberId?: string; summary?: string;
  error?: string; startedAt?: number; finishedAt?: number;
  criteriaIds?: string[]; partial?: boolean; summaryEmpty?: boolean; stopReason?: string;
  priorAttempts?: SwarmAttemptRecord[]
}
export interface SwarmCriterion { id: string; text: string; verified: boolean; evidence?: string; previousEvidence?: string; verifiedAt?: number }
export interface SwarmState {
  version: 1; id: string; sessionId: string; goal: string; stage: SwarmStage;
  instanceId?: string; options?: SwarmRunOptions;
  limits: { maxActiveMembers: number; maxDepth: number };
  criteria: SwarmCriterion[]; tasks: SwarmTask[]; revision: number; createdAt: number; updatedAt: number;
  acceptanceSummary?: string; acceptedAt?: number;
  stopping?: boolean;
  interruptedByRestart?: boolean;
  history?: SwarmHistoryEntry[];
}
