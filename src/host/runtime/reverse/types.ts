/** Side-effect-free contracts for the reverse graph. @module */

export const REVERSE_EVENT_VERSION = 1

export type ReversePlane = 'steward' | 'cell' | 'worker' | 'subworker'

export type ReverseNodeKind =
  | 'Goal' | 'Cell' | 'Step' | 'Fact' | 'Artifact' | 'Segment' | 'Function' | 'Symbol'
  | 'Hypothesis' | 'Experiment' | 'Finding' | 'Evidence' | 'DeadEnd' | 'Question'
  | 'Patch' | 'Script' | 'Submission'

export type ReverseNodeStatus =
  | 'proposed' | 'queued' | 'claimed' | 'running' | 'observed' | 'reproduced' | 'verified'
  | 'refuted' | 'exhausted' | 'superseded' | 'cancelled' | 'open' | 'closed' | 'merged'

export interface ReverseNode {
  readonly id: string
  readonly kind: ReverseNodeKind
  readonly key: string
  readonly label: string
  readonly status: ReverseNodeStatus
  readonly attrs: Readonly<Record<string, unknown>>
  readonly evidenceIds: readonly string[]
  readonly revision: number
}

export interface ReverseEdge {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly kind: string
  readonly confidence: number
  readonly evidenceIds: readonly string[]
}

export interface ReverseClaim {
  readonly actionId: string
  readonly actor: string
  readonly cell: string
  readonly fencing: number
  readonly expiresAt: number
  readonly createdAt: number
  readonly status: 'active' | 'released' | 'expired'
  readonly token: string
}

export interface ReverseLease {
  readonly resource: string
  readonly actor: string
  readonly cell: string
  readonly fencing: number
  readonly expiresAt: number
  readonly createdAt: number
  readonly status: 'active' | 'released' | 'expired'
  readonly token: string
}

export interface ReverseMember {
  readonly actor: string
  readonly parentActor?: string
  readonly plane: ReversePlane
  readonly cell: string
  readonly boundAt: string
}

export interface ReverseHandoff {
  readonly id: string
  readonly actionId: string
  readonly actor: string
  readonly cell: string
  readonly status: 'requested' | 'completed' | 'cancelled'
  readonly note: string
  readonly factsWritten: readonly string[]
  readonly leases: readonly string[]
  readonly nextStep: string
  readonly safeToStop: boolean
  readonly requestedAt: string
  readonly completedAt?: string
}

export interface ReverseWatchdog {
  readonly lastProgressSeq: number
  readonly rotationsWithoutProgress: number
  readonly recoveryAttempts: number
  readonly needsHuman: boolean
}

export interface ReverseFinish {
  readonly status: 'proposed' | 'settled' | 'invalidated'
  readonly findingIds: readonly string[]
  readonly note: string
  readonly proposedSeq: number
  readonly proposedBy: string
  readonly settledSeq?: number
}

export interface ReverseGoal {
  readonly text: string
  readonly acceptance: string
  readonly engagement: 'reverse' | 'jeopardy'
  readonly flagFormat?: string
}

export interface ReverseScope {
  readonly authorization: string
  readonly roots: readonly string[]
  readonly resources: readonly string[]
  readonly deny: readonly string[]
}

export interface ReverseBudget {
  readonly deadline?: string
  readonly maxActions?: number
  readonly maxAgents?: number
}

export interface ReverseEvidence {
  readonly id: string
  readonly findingId: string
  readonly tool: string
  readonly command: string
  readonly toolVersion: string
  readonly inputHash: string
  readonly outputHash: string
  readonly offset?: string
  readonly artifactPath?: string
  readonly contentPath?: string
  readonly sizeBytes: number
  readonly reproduction: readonly string[]
  readonly producer: string
  readonly verifier?: string
  readonly createdAt: string
}

export interface ReverseRouteStat {
  readonly attempts: number
  readonly successes: number
}

export interface ReverseState {
  readonly runId: string
  readonly seq: number
  readonly lastHash: string
  readonly lastFactSeq: number
  readonly goal?: ReverseGoal
  readonly scope?: ReverseScope
  readonly budget?: ReverseBudget
  readonly nodes: Readonly<Record<string, ReverseNode>>
  readonly edges: Readonly<Record<string, ReverseEdge>>
  readonly claims: Readonly<Record<string, ReverseClaim>>
  readonly leases: Readonly<Record<string, ReverseLease>>
  readonly members: Readonly<Record<string, ReverseMember>>
  readonly handoffs: Readonly<Record<string, ReverseHandoff>>
  readonly evidence: Readonly<Record<string, ReverseEvidence>>
  readonly routes: Readonly<Record<string, ReverseRouteStat>>
  readonly watchdog: ReverseWatchdog
  readonly finish?: ReverseFinish
}

export interface ReverseAction {
  readonly actionId: string
  readonly actionType: string
  readonly cell: string
  readonly targetId: string
  readonly posture: string
  readonly island: string
  readonly priority: number
  readonly score: number
  readonly exploration: number
  readonly why: readonly string[]
  readonly expectedEvidence: string
  readonly params: Readonly<Record<string, unknown>>
}

export type ReverseEventKind =
  | 'goal' | 'scope' | 'budget' | 'node' | 'edge' | 'claim' | 'release' | 'lease'
  | 'evidence' | 'finish' | 'cell' | 'merge' | 'member' | 'handoff' | 'watchdog' | 'denied'

export interface ReverseEvent {
  readonly v: 1
  readonly seq: number
  readonly time: string
  readonly runId: string
  readonly cell?: string
  readonly actor: string
  readonly kind: ReverseEventKind
  readonly payload: Readonly<Record<string, unknown>>
  readonly prev: string
  readonly hash: string
}

export interface ReverseReport {
  readonly runId: string
  readonly goal?: ReverseGoal
  readonly status: string
  readonly cells: readonly ReverseNode[]
  readonly findings: readonly ReverseNode[]
  readonly deadEnds: readonly ReverseNode[]
  readonly openQuestions: readonly ReverseNode[]
  readonly evidence: readonly ReverseEvidence[]
  readonly pendingHandoffs: readonly ReverseHandoff[]
  readonly watchdog: ReverseWatchdog
  readonly residualRisk: readonly string[]
}

export const REVERSE_ERROR_PREFIX = 'REVERSE_DENIED'

export class ReverseError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`${REVERSE_ERROR_PREFIX}:${code}: ${message}`)
    this.name = 'ReverseError'
    this.code = code
  }
}

export function emptyReverseState(runId: string): ReverseState {
  return {
    runId,
    seq: 0,
    lastHash: '',
    lastFactSeq: 0,
    nodes: {},
    edges: {},
    claims: {},
    leases: {},
    members: {},
    handoffs: {},
    evidence: {},
    routes: {},
    watchdog: { lastProgressSeq: 0, rotationsWithoutProgress: 0, recoveryAttempts: 0, needsHuman: false },
  }
}
