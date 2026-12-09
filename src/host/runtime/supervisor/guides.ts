/**
 * On-demand Supervisor workflow guides and actionable rejection hints.
 * Keeps detailed checklists out of the static explore system prefix while
 * delivering exact guidance at the tail whenever requested or rejected.
 */

export type SupervisorGuideTopic = 'contract' | 'worker' | 'verifier' | 'acceptance'

export const SUPERVISOR_GUIDE_TOPICS: readonly SupervisorGuideTopic[] = Object.freeze([
  'contract',
  'worker',
  'verifier',
  'acceptance',
])

export const SUPERVISOR_GUIDES: Readonly<Record<SupervisorGuideTopic, string>> = Object.freeze({
  contract: [
    '## On-Demand Guide · Unified Work Contract & Actions',
    '- Call `supervisor { action: "contract", goal, deliverable, acceptance, constraints, budget }` before registering any Action. Budget enforces positive integer `maxActions`, `maxConsecutiveStalls`, and `maxParallel`.',
    '- Each `action` requires `actionText`, `basis`, `expectedArtifact`, and `stopWhen` (plus `toolRequirements` and a genuinely different `alternative` once the route stalls).',
    '- Preflight tools before dispatch: distinguish registered, statically missing, and runtime-only permissions; never promise external credentials or authorization exist.',
    '- Use one Worker when the route is clear; open 2-3 parallel routes only for genuinely different branches with settled interfaces and stop once one converges.',
  ].join('\n'),
  worker: [
    '## On-Demand Guide · Worker Execution & Progress Envelope',
    '- Start child prompts with `Role: worker`. A Worker executes one bounded Action inside Boundary, batches independent reads, verifies real behavior (not grep-only), and returns: status (`ready | hand_back | blocked | failed | dropped`), compact summary, workspace Artifact path + SHA-256, commands/outputs, new facts/DeadEnds, and recommended next Action.',
    '- Fold child results via `supervisor { action: "report", fingerprint?, summary, artifacts, externalChange?, externalEvidence? }`.',
    '- Progress requires a new workspace file path, a changed verified SHA-256 hash, or new `externalEvidence`; re-reporting an unchanged path, only adding its first hash, or prose-only analysis is a stall.',
  ].join('\n'),
  verifier: [
    '## On-Demand Guide · Independent Verifier Gate & Protocol',
    '- Default to zero Verifiers. Never dispatch a Verifier for intermediate Actions, read-only research, audits, assessments, docs/copy, mechanical/test-only batches, localized reversible edits, or double-checking another review/advisor conclusion.',
    '- At most one `Role: verifier` child may run immediately before final delivery acceptance, only for a named high-risk gap (external contract, security/credentials, irreversible data/change, major blast radius, or contract-required independent reproduction) that deterministic checks and `consult_advisor` cannot cover.',
    '- A Verifier never edits deliverables or relaxes tests; it reproduces independently and reports `verdict` (`pass | fail | undecidable`), criteria checked, exact commands/outputs, and smallest reproducible defect.',
    '- Fold a read-only Verifier report via `supervisor { action: "report", verdict, summary }` so it closes without requiring a throwaway file or counting as a stall.',
  ].join('\n'),
  acceptance: [
    '## On-Demand Guide · Acceptance Tiers & Completion',
    '- Exploration: hypothesis/investigation/audit may fail fast and only needs a reported Artifact with concrete evidence.',
    '- Delivery: call `supervisor { action: "accept", kind: "command" | "artifact" | "manual", ... }` only after at least one Action reported progress and zero Actions remain open.',
    '- `artifact` acceptance must name a path already reported by an Action; `command` runs a real verification command; `manual` returns a one-time code—ask the human to send `supervisor confirm <code> pass` or `fail` verbatim (never forge it).',
    '- Starting another Action invalidates earlier Acceptance. Call `supervisor { action: "complete" }` only after Acceptance passes.',
  ].join('\n'),
})

export function resolveSupervisorGuideTopic(raw: unknown): SupervisorGuideTopic | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === 'contract'
    || normalized === 'worker'
    || normalized === 'verifier'
    || normalized === 'acceptance'
  ) {
    return normalized
  }
  return undefined
}

/** Attach a concise, actionable recovery hint while preserving the original rejection phrase. */
export function actionableSupervisorRejection(reason: string): string {
  if (reason.includes('set the work contract before any other action')) {
    return `${reason}. Next: call supervisor { action: "contract", goal, deliverable, acceptance } first (or { action: "guide", topic: "contract" }).`
  }
  if (reason.includes('call resume before starting another Action')) {
    return `${reason}. Next: call supervisor { action: "resume" } once the awaited event arrives.`
  }
  if (reason.includes('already attempted without a new Artifact')) {
    return `${reason}. Next: change the Action approach/basis or record a genuinely different alternative instead of repeating.`
  }
  if (reason.includes('provide an Alternative before continuing')) {
    return `${reason}. Next: pass a non-empty alternative describing a genuinely different route.`
  }
  if (reason.includes('report every open Action before')) {
    return `${reason}. Next: close open Actions with supervisor { action: "report", summary, artifacts } first.`
  }
  if (reason.includes('requires reported progress')) {
    return `${reason}. Next: report at least one Action with a new workspace artifact or externalEvidence before accepting.`
  }
  if (reason.includes('requires a passing Acceptance')) {
    return `${reason}. Next: pass supervisor { action: "accept", kind: "command" | "artifact" | "manual", ... } before calling complete.`
  }
  if (reason.includes('reported by an Action')) {
    return `${reason}. Next: report that workspace file path via supervisor { action: "report", artifacts: [{ path }] } first.`
  }
  if (reason.includes('needs externalEvidence')) {
    return `${reason}. Next: provide a new, non-empty externalEvidence string proving the external state change.`
  }
  return reason
}
