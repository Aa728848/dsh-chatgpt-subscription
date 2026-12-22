/** Swarm/honeycomb limits are plugin-owned and never read the host-wide subagent limits. */
export const SWARM_MODE_ID = 'swarm' as const
export const SWARM_BOARD_TOOL_NAME = 'swarm_board' as const
export const SWARM_DEFAULT_MAX_ACTIVE_MEMBERS = 6
export const SWARM_DEFAULT_MAX_DEPTH = 2
export const SWARM_MAX_ACTIVE_MEMBERS_CEILING = 32
export const SWARM_MAX_DEPTH_CEILING = 4

export interface SwarmLimits {
  maxActiveMembers: number
  maxDepth: number
}

export const DEFAULT_SWARM_LIMITS: SwarmLimits = {
  maxActiveMembers: SWARM_DEFAULT_MAX_ACTIVE_MEMBERS,
  maxDepth: SWARM_DEFAULT_MAX_DEPTH,
}

export function isValidSwarmMaxActiveMembers(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= SWARM_MAX_ACTIVE_MEMBERS_CEILING
}

/** Depth counts the root at 0: 1 means the lead may start workers, 2 lets those workers delegate once more. */
export function isValidSwarmMaxDepth(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= SWARM_MAX_DEPTH_CEILING
}

export function normalizeSwarmLimits(source?: { swarmMaxActiveMembers?: unknown; swarmMaxDepth?: unknown }): SwarmLimits {
  return {
    maxActiveMembers: isValidSwarmMaxActiveMembers(source?.swarmMaxActiveMembers)
      ? source!.swarmMaxActiveMembers as number
      : DEFAULT_SWARM_LIMITS.maxActiveMembers,
    maxDepth: isValidSwarmMaxDepth(source?.swarmMaxDepth)
      ? source!.swarmMaxDepth as number
      : DEFAULT_SWARM_LIMITS.maxDepth,
  }
}
