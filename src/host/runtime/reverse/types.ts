/** Side-effect-free contracts for the reverse graph. @module */

/** Events written by the expanded protocol; v1 remains readable for existing runs. */
export const REVERSE_EVENT_VERSION = 2
export const REVERSE_LEGACY_EVENT_VERSION = 1

export type ReversePlane = 'steward' | 'cell' | 'worker' | 'subworker'

export type ReverseNodeKind =
  | 'Goal' | 'Cell' | 'Step' | 'Fact' | 'Artifact' | 'Segment' | 'Function' | 'Symbol'
  | 'Hypothesis' | 'Experiment' | 'Finding' | 'Evidence' | 'DeadEnd' | 'Question'
  | 'Patch' | 'Script' | 'Submission'

export type ReverseNodeStatus =
  | 'proposed' | 'queued' | 'claimed' | 'running' | 'observed' | 'reproduced' | 'verified'
  | 'supported' | 'refuted' | 'inconclusive' | 'completed' | 'failed'
  | 'exhausted' | 'superseded' | 'cancelled' | 'open' | 'closed' | 'merged'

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
  /** Route-level identity used for diversity, yield and timebox accounting. */
  readonly routeId?: string
  /** Frontier action kind and target; verification writes require actionType=verify. */
  readonly actionType?: string
  readonly targetId?: string
  /** Hard upper bound for this attempt; renewals never extend past it. */
  readonly deadlineAt?: number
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

/** Why a run stopped without satisfying every required acceptance criterion. */
export type ReverseStopReason = 'deadline' | 'budget' | 'watchdog' | 'operator'

/** A terminal stop that preserves partial evidence without pretending the Goal was accepted. */
export interface ReverseStop {
  readonly status: 'stopped'
  readonly reason: ReverseStopReason
  readonly note: string
  readonly stoppedSeq: number
  readonly stoppedBy: string
  readonly stoppedAt: string
}

/** One independently checkable part of the Goal acceptance contract. */
export interface ReverseCriterion {
  readonly id: string
  readonly text: string
  readonly required: boolean
}

export interface ReverseGoal {
  readonly text: string
  readonly acceptance: string
  readonly engagement: 'reverse' | 'jeopardy'
  readonly flagFormat?: string
  /** Structured acceptance; legacy goals derive one required criterion from `acceptance`. */
  readonly criteria: readonly ReverseCriterion[]
  /** True only when criteria were projected from a pre-criteria v1 Goal event. */
  readonly legacy?: boolean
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
  /** Fraction of maxActions reserved for routes with no previous attempt (0..0.5). */
  readonly diversityReserve?: number
}

/** Explicit, orthogonal route contract carried by a non-root Cell or route node. */
export interface ReverseRouteContract {
  readonly id: string
  readonly surface: string
  readonly method: string
  readonly toolFamily: string
  readonly expectedArtifact: string
  readonly stopWhen: string
  readonly timeboxSeconds: number
  /** Zero means unlimited attempts. */
  readonly maxAttempts: number
}

export interface ReverseEvidence {
  readonly id: string
  readonly targetId: string
  readonly targetKind: ReverseNodeKind | 'Edge'
  /** Legacy alias retained only when targetKind is Finding. */
  readonly findingId?: string
  readonly routeId?: string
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
  readonly evidence: number
  readonly supported: number
  readonly refuted: number
  readonly inconclusive: number
  readonly elapsedMs: number
  readonly lastAttemptAt?: string
  readonly lastProgressAt?: string
}

export type ReverseProgressKind = 'artifact' | 'evidence' | 'experiment' | 'hypothesis' | 'finding'

/** Last substantive increment; ordinary graph churn never updates it. */
export interface ReverseProgress {
  readonly lastSeq: number
  readonly lastAt: string
  readonly fingerprint: string
  readonly kind: ReverseProgressKind
  /** Complete per-run fingerprint set so an evicted old increment cannot replay as progress. */
  readonly seen: Readonly<Record<string, true>>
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
  readonly progress: ReverseProgress
  readonly watchdog: ReverseWatchdog
  readonly finish?: ReverseFinish
  readonly stop?: ReverseStop
}

export interface ReverseAction {
  readonly actionId: string
  readonly actionType: string
  readonly cell: string
  readonly targetId: string
  readonly posture: string
  readonly island: string
  readonly routeId: string
  readonly route: ReverseRouteContract
  readonly priority: number
  readonly score: number
  readonly exploration: number
  readonly why: readonly string[]
  readonly expectedEvidence: string
  readonly params: Readonly<Record<string, unknown>>
}

export type ReverseEventKind =
  | 'goal' | 'scope' | 'budget' | 'node' | 'edge' | 'claim' | 'release' | 'lease'
  | 'evidence' | 'finish' | 'stop' | 'cell' | 'merge' | 'member' | 'handoff' | 'watchdog' | 'denied'

export interface ReverseEvent {
  readonly v: 1 | 2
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
  readonly hypotheses: readonly ReverseNode[]
  readonly experiments: readonly ReverseNode[]
  readonly unobservedFacts: readonly ReverseNode[]
  readonly acceptance: readonly ReverseAcceptanceCoverage[]
  readonly routeStats: readonly ReverseRouteReport[]
  readonly budget?: ReverseBudget
  readonly budgetUse: ReverseBudgetUse
  readonly progress: ReverseProgress
  readonly stop?: ReverseStop
  readonly metrics: ReverseMetrics
  readonly pendingHandoffs: readonly ReverseHandoff[]
  readonly watchdog: ReverseWatchdog
  readonly residualRisk: readonly string[]
}

/** Verified Finding coverage for one acceptance criterion. */
export interface ReverseAcceptanceCoverage {
  readonly criterion: ReverseCriterion
  readonly verifiedFindingIds: readonly string[]
  readonly covered: boolean
}

/** Route-level yield and cost, derived from the append-only event log. */
export interface ReverseRouteReport {
  readonly routeId: string
  readonly route?: ReverseRouteContract
  readonly stat: ReverseRouteStat
}

/** Current budget consumption and hard-stop facts. */
export interface ReverseBudgetUse {
  readonly actionsUsed: number
  readonly actionsRemaining?: number
  readonly agents: number
  readonly deadline?: string
  readonly deadlineExceeded: boolean
  readonly diversityReserve: number
}

/** Exploration-quality metrics; evidence-bearing refutations count as useful yield. */
export interface ReverseMetrics {
  readonly elapsedSeconds: number
  readonly independentHypothesesPerHour: number
  readonly evidencePerHour: number
  readonly routeSwitches: number
  readonly repeatedActionRate: number
  readonly nonProgressFactRate: number
  readonly evidenceBearingExperiments: number
  readonly verifiedFindings: number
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
    progress: { lastSeq: 0, lastAt: '', fingerprint: '', kind: 'artifact', seen: {} },
    watchdog: { lastProgressSeq: 0, rotationsWithoutProgress: 0, recoveryAttempts: 0, needsHuman: false },
  }
}
