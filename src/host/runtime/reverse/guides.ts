/**
 * On-demand reverse_board workflow guides and actionable error hints.
 * Keeps exhaustive node/edge vocabularies and protocol checklists out of the
 * static reverse system prompt while staying byte-stable at the session tail.
 */
import type { ReversePlane } from './types.ts'

export type ReverseGuideTopic = 'planes' | 'graph' | 'routes' | 'acceptance' | 'handoff'

export const REVERSE_GUIDE_TOPICS: readonly ReverseGuideTopic[] = Object.freeze([
  'planes',
  'graph',
  'routes',
  'acceptance',
  'handoff',
])

export const REVERSE_GUIDES: Readonly<Record<ReverseGuideTopic, string>> = Object.freeze({
  planes: [
    '## On-Demand Guide · Reverse Planes & Member Slots',
    '- Depth 0 = Steward: init, open/close/merge route Cells, read frontier without binding, answer Questions, request/cancel handoff, run watchdog, expire claims, stop/settle, report/audit. Never decompile or trace targets directly.',
    '- Depth 1 = Cell: binds to one open Cell on first frontier call, then claims or delegates distinct unclaimed actions; re-binding another Cell is denied.',
    '- Depth 2 = Worker: inherits parent Cell, claims one unclaimed action, executes, writes evidence, then stops or hands off; may spawn at most one Subworker for a bounded slice.',
    '- Depth 3 = Subworker: one bounded slice; cannot spawn agents. All delegated planes (depth >= 1) are denied ask_user_question, plugin_manager, present, ralph, and workflow.',
    '- Release finished non-Steward members with `reverse_board { action: "member", operation: "release" }` (after releasing active claims/leases) to free their `maxAgents` slot without closing the Cell.',
    '- If a required criterion needs execution, open a route Cell and record its Artifacts/Findings; do not leave build, live validation, documentation or release work outside the graph and then report it as covered.',
  ].join('\n'),
  graph: [
    '## On-Demand Guide · Graph Schema & Evidence Rules',
    '- Never edit `graph.jsonl`, Cell shards, `claims.jsonl`, `leases.jsonl`, or `audit.jsonl` directly; mutate strictly via `reverse_board`.',
    '- Node kinds: Goal, Cell, Step, Fact, Artifact, Segment, Function, Symbol, Hypothesis, Experiment, Finding, Evidence, DeadEnd, Question, Patch, Script, Submission.',
    '- Edge kinds: contains, calls, xrefs, dataflow, imports, decrypts, validates, supports, contradicts, reproduces, depends_on, supersedes (both endpoints must exist in the claiming Cell; existing edge ids are immutable).',
    '- Evidence accepts `targetId` for any node or edge: evidence on a Fact moves it to `observed`; Hypothesis outcomes and completed/failed Experiments require evidence on that node; only Finding follows `proposed/queued -> observed -> reproduced -> verified`.',
    '- Every Fact needs its own evidence event. Inline `attrs.evidence` text does not move it to `observed`; use `frontier` for the remaining `trace` actions or attach evidence explicitly. Link a Finding to its supporting Facts with `supports`/`depends_on` edges when the graph must explain the claim.',
  ].join('\n'),
  routes: [
    '## On-Demand Guide · Explicit Orthogonal Routes & Frontier',
    '- Non-root Cells open with `{ surface, method, toolFamily, expectedArtifact, stopWhen, timeboxSeconds, maxAttempts }`. Duplicate active route tuples and conflicting contract switches are denied; do not treat keyword-similar labels as orthogonal.',
    '- Host scores route value, evidence yield, outcomes, verified Findings, cost, risk, duplication, and a UCB exploration bonus while reserving `diversityReserve` of `maxActions` for untried routes.',
    '- Mutate one factor per experiment; evidence-bearing refutation is useful yield. Size Worker fan-out to `available` actions (a new Cell starts with 1 plan action); prefer `{ action: "claim", operation: "next" }` and stop on `CLAIM_CONFLICT`/`NO_ACTION` without polling.',
    '- The initial `plan` claim is intake, not an execution umbrella: record the plan/Step, release it, then claim the next trace/ingest/reproduce/verify action. Do not run an entire route under the plan token.',
  ].join('\n'),
  acceptance: [
    '## On-Demand Guide · Finding Acceptance & Finish Gate',
    '- New Findings start `proposed`/`queued` and cite Goal criterion ids in `attrs.criteriaIds` (plus `attrs.submission` for Jeopardy). Producer is immutable; criteria and submission freeze once evidence exists.',
    '- `frontier` returns the Goal criteria list; use those ids. Do not create a parallel Finding to represent independent verification: claim the producer Finding\'s `verify` action, write independent evidence and record `verified`.',
    '- `evidence` supplies tool, command, `inputHash`, and `outputHash` or `content` (persisted under `evidence/` with SHA-256). Evidence moves the Finding to `observed` -> record `reproduced` -> frontier emits a `verify` action.',
    '- Only another actor may claim `verify`, write independent evidence with reproduction steps, record `verified`, and release the verify claim (self-verification and skipped states are rejected).',
    '- `finish propose` requires verified Findings covering every required criterion (and matching `flagFormat` for Jeopardy); Steward runs `finish settle` only after graph quiet with zero active claims/leases.',
  ].join('\n'),
  handoff: [
    '## On-Demand Guide · Leases, Handoff, Heartbeat & Watchdog',
    '- Lease shared resources matching `scope.resources` (devices, emulators, IDA/Ghidra projects, Frida, ports, challenge instances) before acting; renew/release with the lease token and never steal an unexpired lease.',
    '- Interrupt cleanly via Steward `handoff request`; holder responds with `handoff complete` (`claimToken`, `factsWritten`, `leases`, `nextStep`, `safeToStop`), releasing the claim once while keeping the action open. Merge requires zero active claims in the source Cell.',
    '- Host heartbeat (~60s) wakes Steward only for actionable states (expired claim, pending handoff, proposed finish, newly verified Finding, open Question, deadline/budget exhaustion). `stalled` / `secondsSinceProgress` are monitoring observations, not stop reasons—never interrupt a working claim before its timebox/TTL.',
    '- The heartbeat also wakes when an observed/reproduced Finding has no active claim to move it through `reproduce`/`verify`. Before ending a turn, either route that gate or call `stop`; never declare completion while the report still lists uncovered required criteria.',
    '- After Host restart continuation, Steward runs `watchdog` and `frontier` first to reconcile persisted claims/leases before re-dispatching.',
  ].join('\n'),
})

export function resolveReverseGuideTopic(raw: unknown): ReverseGuideTopic | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === 'planes'
    || normalized === 'graph'
    || normalized === 'routes'
    || normalized === 'acceptance'
    || normalized === 'handoff'
  ) {
    return normalized
  }
  return undefined
}

/** Attach a concise recovery hint while preserving the original ReverseError code and message. */
export function actionableReverseErrorHint(
  code: string,
  plane: ReversePlane,
  action: string,
): string | undefined {
  if (code === 'PLANE_DENIED') {
    return plane === 'steward'
      ? 'Next: Steward owns init/cell/watchdog/handoff-request/settle/report; dispatch a Cell or Worker to claim and execute actions.'
      : 'Next: delegated planes cannot run Steward-only actions; record a Question node or report back to Steward.'
  }
  if (code === 'SCOPE_REQUIRED') {
    return 'Next: pass a non-empty authorization reference in reverse_board { action: "init", goal, authorization, ... }.'
  }
  if (code === 'CLAIM_CONFLICT' || code === 'NO_ACTION') {
    return 'Next: do not poll or wait for TTL; check frontier once or stop/hand off.'
  }
  if (code === 'STALE_FENCING' || code === 'CLAIM_EXPIRED') {
    return 'Next: release or re-acquire a fresh claim instead of writing with a stale claimToken.'
  }
  if (code === 'INVALID_INPUT') {
    return `Next: check required fields for "${action}" or call reverse_board { action: "guide" } for exact contracts.`
  }
  if (code === 'ROUTE_CONFLICT') {
    return 'Next: choose a genuinely orthogonal (surface, method, toolFamily) tuple or reuse the existing Cell.'
  }
  if (code === 'SCOPE_PATH_DENIED') {
    return plane === 'steward'
      ? 'Next: add the intended root through init, or write the artifact under an existing authorized root.'
      : 'Next: only Steward can add a root through init; ask Steward or write under an existing authorized root.'
  }
  if (code === 'CRITERIA_UNKNOWN' || code === 'CRITERIA_REQUIRED') {
    return action === 'init'
      ? 'Next: provide at least one required acceptance criterion in init.'
      : 'Next: call frontier and use one of the returned Goal criteria ids in attrs.criteriaIds.'
  }
  return undefined
}
