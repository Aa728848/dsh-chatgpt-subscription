/** Side-effect-free DTOs shared by the host swarm runtime and the browser board. */
export type SwarmRole = 'scout' | 'builder' | 'critic'
export type SwarmStage = 'planned' | 'running' | 'blocked' | 'review' | 'accepted' | 'stopped'
export type SwarmTaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export interface SwarmRoute { provider: string; model: string }
export interface SwarmTask {
  id: string; title: string; brief: string; role: SwarmRole; dependsOn: string[]; writeScope: string[];
  status: SwarmTaskStatus; attempts: number; route?: SwarmRoute; memberId?: string; summary?: string;
  error?: string; startedAt?: number; finishedAt?: number;
}
export interface SwarmCriterion { id: string; text: string; verified: boolean; evidence?: string }
export interface SwarmState {
  version: 1; id: string; sessionId: string; goal: string; stage: SwarmStage;
  limits: { maxActiveMembers: number; maxDepth: number };
  criteria: SwarmCriterion[]; tasks: SwarmTask[]; revision: number; createdAt: number; updatedAt: number;
  acceptanceSummary?: string; acceptedAt?: number;
}
