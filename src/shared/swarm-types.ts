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
  taskTimeoutMs?: number
  wallClockMs?: number
  stopGraceMs?: number
  routeCooldownMs?: number
  includePrerequisites?: boolean
  enforceReadOnly?: boolean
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

export interface SwarmTask {
  id: string; title: string; brief: string; role: SwarmRole; dependsOn: string[]; writeScope: string[];
  status: SwarmTaskStatus; attempts: number; route?: SwarmRoute; memberId?: string; summary?: string;
  error?: string; startedAt?: number; finishedAt?: number;
  criteriaIds?: string[]; timeoutMs?: number; partial?: boolean; summaryEmpty?: boolean; stopReason?: string;
  priorAttempts?: SwarmAttemptRecord[]
}
export interface SwarmCriterion { id: string; text: string; verified: boolean; evidence?: string; previousEvidence?: string; verifiedAt?: number }
export interface SwarmState {
  version: 1; id: string; sessionId: string; goal: string; stage: SwarmStage;
  instanceId?: string; options?: SwarmRunOptions;
  limits: { maxActiveMembers: number; maxDepth: number };
  criteria: SwarmCriterion[]; tasks: SwarmTask[]; revision: number; createdAt: number; updatedAt: number;
  acceptanceSummary?: string; acceptedAt?: number;
}
