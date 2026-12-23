/**
 * On-demand reverse_board workflow guides and actionable error hints.
 * Keeps exhaustive node/edge vocabularies and protocol checklists out of the
 * static reverse system prompt while staying byte-stable at the session tail.
 */
import type { ReversePlane } from './types.ts'

export type ReverseGuideTopic = 'planes' | 'graph' | 'routes' | 'acceptance' | 'handoff' | 'tooling' | 'evidence'

export const REVERSE_GUIDE_TOPICS: readonly ReverseGuideTopic[] = Object.freeze([
  'planes',
  'graph',
  'routes',
  'acceptance',
  'handoff',
  'tooling',
  'evidence',
])

export const REVERSE_GUIDES: Readonly<Record<ReverseGuideTopic, string>> = Object.freeze({
  planes: [
    '## On-Demand Guide · Reverse Planes & Member Slots',
    '- Depth 0 = Steward: init, open/close/merge route Cells, read frontier without binding, answer Questions, request/cancel handoff, run watchdog, expire claims, stop/settle, report/audit. Never decompile or trace targets directly.',
    '- Depth 1 = Cell: pass `cell` on the first frontier call (`{ action: "frontier", cell: "<id>" }`); omission defaults to root. An unclaimed Cell member may correct an implicit binding once, then claims or delegates distinct unclaimed actions; after its first claim, re-binding another Cell is denied.',
    '- Depth 2 = Worker: inherits parent Cell, claims one unclaimed action, executes, writes evidence, then stops or hands off; may spawn at most one Subworker for a bounded slice.',
    '- Depth 3 = Subworker: one bounded slice; cannot spawn agents. All delegated planes (depth >= 1) are denied ask_user_question, plugin_manager, present, ralph, and workflow.',
    '- Inspect `activeMembers` from Steward `watchdog` to recover exact member session ids. Release finished non-Steward members with `reverse_board { action: "member", operation: "release", targetActor }` or self-release by omitting `targetActor`, after active claims/leases are released by their holder. Only the holder may release a live claim or lease; do not retry a `MEMBER_BUSY` target or pass an agent display name.',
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
    '- Non-root Cells open with `{ surface, method, toolFamily, expectedArtifact, stopWhen, timeboxSeconds, maxAttempts }` plus optional permissions/resources. Duplicate active tuples and conflicting switches are denied; do not treat keyword-similar labels as orthogonal.',
    '- scope.permissions defaults to empty. Dynamic/emulation/debug routes need target-execute; annotate, patch, debugger-write and network routes need their matching permission. open rechecks scope and claim rechecks both permission and every declared resource lease held by the claimant in that Cell.',
    '- Host scores route value, evidence yield, outcomes, verified Findings, cost, risk, duplication, and a UCB exploration bonus while reserving `diversityReserve` of `maxActions` for untried routes.',
    '- Mutate one factor per experiment; evidence-bearing refutation is useful yield. Size Worker fan-out to `available` actions (a new Cell starts with 1 plan action); prefer `{ action: "claim", operation: "next" }` and stop on `CLAIM_CONFLICT`/`NO_ACTION` without polling.',
    '- The initial `plan` claim is intake, not an execution umbrella: record the plan/Step, release it, then claim the next trace/ingest/reproduce/verify action. Do not run an entire route under the plan token.',
  ].join('\n'),
  acceptance: [
    '## On-Demand Guide · Finding Acceptance & Finish Gate',
    '- New Findings start `proposed`/`queued` and cite Goal criterion ids in `attrs.criteriaIds` (plus `attrs.submission` for Jeopardy). Producer is immutable; criteria and submission freeze once evidence exists.',
    '- `frontier` returns the Goal criteria list; use those ids. Do not create a parallel Finding to represent independent verification: claim the producer Finding\'s `verify` action, write independent evidence and record `verified`.',
    '- `evidence` supplies tool, command, `inputHash`, and `outputHash`, `content`, or `rawOutputPath` (inline content is persisted under `evidence/` with SHA-256). Evidence moves the Finding to `observed` -> record `reproduced` -> frontier emits a `verify` action. Only Steward runs `report` and `audit`; Workers return their summary in their final reply.',
    '- Only another actor may claim `verify`, write independent evidence with reproduction steps, record `verified`, and release the verify claim (self-verification and skipped states are rejected).',
    '- criterion.proof defaults to independent. cross-engine additionally needs the independent verifier to use a different canonical engine family; behavioral needs verifier-owned execute evidence in dynamic/emulation/rebuild mode with reproduction, coverage and limitations. Producer-only diversity or execution does not satisfy either gate.',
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
  tooling: [
    '## On-Demand Guide · Tool Discovery & Target Triage',
    '- Start with reverse-triage and the frontier subject metadata. Native PE/ELF/Mach-O routes to native-static; APK/DEX routes to managed-mobile. Unknown stays unknown until bytes or a real engine establish more.',
    '- Call { action: "tooling", operation: "detect" } for bounded CLI/install discovery. It does not install components, start servers, or open the target. GHIDRA_INSTALL_DIR, IDADIR and BINARY_NINJA_INSTALL_DIR select install roots; radare2/JADX use PATH.',
    '- MCP documentation is not availability. Use the live Code Mode tool list and schemas, prefer focused read-only calls with pagination, and preserve engine/version and limitations in evidence.',
    '- Sample execution, debugger writes, patches and analysis-database writes need explicit operator authorization and matching leases. Shell commands remain governed by the DSH sandbox and operator boundary, not by a claim that every command can be classified.',
    '- The execution guard allows classified read-only MCP operations, maps sensitive verbs to scope.permissions, and fails closed for scripts/eval/raw commands and unknown MCP operations. It does not parse or sandbox arbitrary shell commands.',
  ].join('\n'),
  evidence: [
    '## On-Demand Guide · Enriched Evidence & Raw Output',
    '- Put metadata inside the nested `evidence` object; top-level `operation` is reserved for `reverse_board` control verbs. Required fields are tool, command and inputHash. Add provider, operation, mode (static/dynamic/emulation/rebuild), effect (read-only/annotate/patch/execute/external), coverage, limitations (a string array; one string is accepted as one item) and mutation when relevant. Unknown coverage is text to explain, not something to invent.',
    '- location uses artifactSha256 plus space (va/rva/file-offset/managed-token/dex-offset/symbol), value and optional size/module. Never compare an RVA with a VA or file offset; size is not part of location identity.',
    '- content stores a bounded inline result or summary and host-computed outputHash authenticates it. rawOutputPath separately retains a larger raw result under an authorized root; its actual sha256 digest and size are computed. A raw-only item may pass rawOutputPath by itself; if outputHash is also supplied it must match those bytes, with or without a `sha256:` prefix. Do not reuse a hash for two different byte sequences.',
    '- effect execute/debug-write/annotate/patch/external requires target-execute/debugger-write/analysis-database-write/target-patch/network-egress respectively; the write is rejected before raw-output hashing when permission is absent.',
    '- Legacy evidence keeps its original idempotency identity. Enriched evidence includes normalized metadata. Reports expose provider/mode coverage and flag missing location, limitations or retained output as residual risk.',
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
    || normalized === 'tooling'
    || normalized === 'evidence'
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
  if (code === 'AGENT_BUDGET') {
    return 'Next: call reverse_board { action: "watchdog" } and inspect activeMembers; release an idle finished member by its exact session id with { action: "member", operation: "release", targetActor } or close its Cell before binding another.'
  }
  if (code === 'MEMBER_NOT_FOUND') {
    return 'Next: targetActor must be the exact bound session id, not an agent display name; inspect activeMembers from reverse_board { action: "watchdog" } and omit targetActor to self-release.'
  }
  if (code === 'MEMBER_BUSY') {
    return 'Next: only the holder can release its active claim or lease; ask that member to release them and exit, then retry member release. Do not pass a live member to another actor\'s claim release.'
  }
  if (code === 'CELL_MISMATCH') {
    return 'Next: a delegated member stays on its bound Cell after its first claim; inspect that Cell in frontier or have Steward spawn a new member whose first frontier call passes the intended cell.'
  }
  if (code === 'STALE_FENCING' || code === 'CLAIM_EXPIRED') {
    return 'Next: release or re-acquire a fresh claim instead of writing with a stale claimToken.'
  }
  if (code === 'SCOPE_PERMISSION_DENIED') return 'Next: use a read-only route or have Steward explicitly grant the named permission in scope.permissions; do not bypass the guard through another adapter.'
  if (code === 'ROUTE_LEASE_REQUIRED') return 'Next: acquire every route resource with the claiming actor in the same Cell, then retry the claim; another actor\'s lease does not count.'
  if (code === 'SCOPE_CAPABILITY_UNKNOWN') return 'Next: use a classified read-only MCP operation or keep the unclassified tool outside this reverse run; scripts/eval/raw commands are not treated as safe.'
  if (code === 'ACCEPTANCE_INCOMPLETE') return 'Next: inspect criterion.proof and the Finding evidence; the independent verifier must satisfy cross-engine or behavioral proof, not merely change status to verified.'
  if (code === 'INVALID_INPUT') {
    if (action === 'tooling') return 'Next: use reverse_board { action: "tooling", operation: "detect" }; MCP availability requires the live Code Mode tool list.'
    if (action === 'evidence') return 'Next: send { action: "evidence", claimToken, targetId, evidence: { tool, command, inputHash, outputHash|content|rawOutputPath, limitations?: string[] } }; top-level operation is reserved, and location requires artifactSha256 (file SHA-256), space and value.'
    if (action === 'init') return 'Next: each artifacts entry needs key or id plus attrs.path naming an authorized file, for example [{ key: "sample", attrs: { path: "C:/authorized/sample.exe" } }].'
    if (action === 'claim') return 'Next: use operation next, or provide actionId; renew/release also accept the held claimToken alone (or token alias).'
    return `Next: check required fields for "${action}" or call reverse_board { action: "guide" } for exact contracts.`
  }
  if (code === 'EVIDENCE_ARTIFACT_MISMATCH' || code === 'EVIDENCE_HASH_MISMATCH') {
    return 'Next: for raw-only output, rawOutputPath alone is enough; if outputHash is supplied it must match the raw bytes and may use bare hex or a sha256: prefix. Preserve exact bytes and do not reuse a hash from another target or representation.'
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
