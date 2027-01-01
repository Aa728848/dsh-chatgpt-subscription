/**
 * On-demand dispatch workflow guides delivered via `dispatch_ledger { action: "guide", topic }`.
 * Keeps heavyweight governance checklists out of the static prefix while remaining
 * byte-stable when requested at the tail of a session.
 */

export type DispatchGuideTopic = 'roles' | 'interview' | 'review' | 'wayfinding' | 'retro' | 'plan' | 'collaboration'

export const DISPATCH_GUIDE_TOPICS: readonly DispatchGuideTopic[] = Object.freeze([
  'roles',
  'interview',
  'review',
  'wayfinding',
  'retro',
  'plan',
  'collaboration',
])

export const DISPATCH_GUIDES: Readonly<Record<DispatchGuideTopic, string>> = Object.freeze({
  collaboration: [
    '## R-C · Lead orchestration',
    'Choose execution automatically by coupling and cost: direct for coherent work, ordinary roles for bounded slices, managed graphs for wide DAGs or gated alternatives. L0/L1 never spawn competitors automatically. Stay with one engine per phase. User decisions, R-G/R9 and final R6 still apply.',
    'Compare approaches automatically only for material alternatives, costly rollbacks or unresolved competing causes. For a read-only comparison before approval use permitted fresh executor briefs under R2/R5, never reviewers. Same sources, goal and constraints; different approaches, no sibling answers. Require source, cost, risk, counterexample and smallest discriminating check. Label observed, measured, derived, inherited and unverified claims. Challenge assumptions once; choose by evidence, not votes. One model suffices. No construction in Plan Mode.',
    'After approval use code_run tools.swarm_board({action:"guide",topic:"collaboration"}) for wide DAGs, independent investigation or gated competition. Open with goal, criteria:[{id,text}], tasks:[{id,title,brief,role,dependsOn,writeScope}], options:{strategy}. Roles are scout, builder, uiux, architect and critic. Architect is read-only system design; for tournament use distinct root scouts plus gated writable tasks (builder or uiux). For adversarial use a focused counterexample critic, never bypass R6 review limits. Freeze shared seams, separate writes. Managed workers use the board, not ordinary Mandates. If unavailable, use ordinary R1.',
    'Dispatch once and yield. On wake read status. Resolve holds with decide/revalidate + taskId + evidence, or repair only invalid tasks (retry). Dispatch only newly ready work. Personally inspect each artifact; verify with criterionId + evidence, then accept with summary. Board acceptance covers this phase only. Finish R6 on the integrated result.',
  ].join('\n'),
  roles: [
    '## On-Demand Guide · Dispatch Roles & Routes',
    '- [Header] In code_run spread (await tools.dispatch_ledger({action:"self"})).dispatch_base per new brief; add role, task, boundary, followup and any reviewer fields before JSON.stringify. Never reuse one base for siblings. Preserve valid IDs on preflight repair.',
    '- [Role Contract] Every Dispatch subagent Mandate must carry executor, uiux, architect, optimizer, or reviewer and start the body with the identical `Role: <role>` line; generic unroled subagents belong to other presets (never use reviewer for exploration because reviewer requires review budget). Keep one role per child; a new role needs a fresh child.',
    '- [Role Routes] Role preferences are Dispatch-only additions to the Host upper bound, never generic-pool additions. When the role\'s configured route is available, pass its exact provider/model. When the role model is unset or unavailable, omit provider, model, and reasoning_effort so the configured default subagent model runs (parent inheritance when no default subagent model is set) — never fall back to the generic pool or another role\'s model. subagent_fork keeps the parent route and is accepted only when that route matches the role\'s effective route and fork is enabled. Other presets use only the generic pool and never role-only preferences.',
    '- [Architect] Read-only system design: inspect the real code, define module boundaries, interfaces, data flow, invariants, trade-offs, risks and falsifiable validation steps. Do not write code or make final product decisions; hand an actionable design to Lead.',
    '- [Executor] Implement one bounded slice and its tests inside Boundary; report real diffs and verification. Parallelize only disjoint slices.',
    '- [UIUX] Own UI/UX design and implementation for a bounded visual slice: preserve the existing design system, keep copy concise, cover responsive and accessible states, and provide Before/After evidence for visual regressions. Do not share write ownership with another role on the same files.',
    '- [Optimizer] Research and planning, plus optional measurable optimization. Investigate requirements, dependencies and prior evidence, then consolidate a bounded plan without inventing unsupported architecture. For optimization, act only after a correct green baseline; freeze a measurable objective and the same or narrower Boundary, never hide defects by changing requirements/contracts/tests/thresholds, and report before/after measurements or hand_back when no defensible improvement exists.',
    '- [Reviewer] Use a fresh spawn after all Executor/Optimizer mutations finish. Review one immutable final diff, stay read-only, and report findings with evidence; never edit deliverables or accept the work. Any later mutation invalidates the review.',
    '- [Lead Acceptance] Use Architect or Research/Planning when design or scope is genuinely open; then Executor or UIUX → optional Optimizer → Reviewer only when each stage earns its cost. This is not a fixed pipeline. Return defects to the responsible role and keep final integration and R6 acceptance with Lead.',
  ].join('\n'),
  interview: [
    '## On-Demand Guide · R-G Clarification Interview (L2-Governed)',
    '- G1/G2 Design Tree & Frontier: Ask the entire current open decision frontier in one `tools.ask_user_question(...)` call, wait, then recompute; never ask one question per round or bundle dependent questions together.',
    '- G3 Execution: Each round is ONE `code_run` containing one `tools.ask_user_question(...)` using schema fields (stable id, concise header, recommended option first marked "(Recommended)"; do not duplicate options in prose).',
    '- G4 Facts vs Decisions: Verify repository files, `AGENTS.md`, and official external specs/prior art read-only yourself (or via read-only subagents per R2) without blocking unrelated frontier questions. Established standards are facts (`target_basis: existing-standard`); ask only unsettled product/UX/contract decisions.',
    '- G5/G6 Convergence: Once the open frontier is empty, enter Plan Mode (`tools.enter_plan_mode`) directly with no extra confirmation round. Never answer for the user or skip open frontier questions.',
  ].join('\n'),
  review: [
    '## On-Demand Guide · R6 Independent Review & Two-Axis Gate',
    '- [Review Dispatch Gate] Default to zero reviewers. Delegation/L2 alone is not a trigger; skip L0/L1, docs/copy, mechanical/test-only, localized reversible, or deterministically verifiable work. Use one fresh read-only reviewer only for a named risk Lead cannot verify reliably. Explicit user request overrides.',
    '- [Two-Axis Review] Use parallel Standards + Spec reviewers only for high-risk L2 touching an external contract, security/credentials, irreversible data, or major blast radius when independent review materially reduces risk. Standards checks documented repo rules; Spec checks missing/partial/wrong behavior and scope creep. Keep reports separate; neither reviewer approves; Lead handles every finding and owns the verdict. With no spec, report `no spec available`.',
    '- [Review Base] Pin one commit/merge-base or scoped immutable snapshot including untracked files; fail on an invalid base or unexpectedly empty diff. Give both reviewers the same pinned diff / same immutable snapshot, never a moving worktree diff, and never attribute unrelated pre-existing changes to a child.',
    '- [Target] Use a stable review_target ID (1-64 characters) or a pair of full Git hashes of the same length (40 or 64 hex) separated by two or three dots. Keep both endpoints pinned; never shorten a range to just its tip to fix a formatting error.',
    '- [Review Re-run] After fixes, Lead verifies directly; re-run only when a fix changes a high-risk surface or the prior report had a blocker/high finding. Never re-review an unchanged low-risk diff.',
    '- [Bounded Review Loop] Unidirectional review allows at most 2 immutable targets per user task; bidirectional Standards + Spec allows exactly 1 shared target, one run per axis. review_chain groups a loop but never resets the user-task budget. Reviewer dispatches carry review_chain + review_target and optional review_axis; the ledger rejects missing fields, mixed modes, duplicate targets/axes, and every extra round. Once quota is exhausted, the whole user task is review-locked: never open a new review_chain or dispatch another reviewer; Lead verifies the final diff directly. Findings never automatically start executor -> reviewer: Lead fixes and verifies directly or sends one bounded correction, then uses only the remaining review budget.',
    '- [UI Visual Evidence Gate] Regression-risk visual changes need Before/After captures (same scenario, viewport, theme); without reliable Before, After plus a note suffices.',
  ].join('\n'),
  wayfinding: [
    '## On-Demand Guide · R-V Long-Horizon Wayfinding (Planning Only)',
    '- Use when scope exceeds one session and the implementation route has fog. Settle Destination/scope with the user and maintain one shared index in an existing tracker or local Markdown (no external tracker required): Destination / Notes / Decisions so far / Not yet specified / Out of scope.',
    '- Ticket only precise decision, research, or prototype questions with `Blocked by`; vague future work stays fog. Claims/ready never override R5/R6. Resolve with fresh context, record a one-line gist + context pointer, recompute frontier, and graduate newly precise fog.',
    '- Default plan, do not implement the destination. Research is read-only; prototypes altering deliverable code or external contracts are separate R0 tasks. HITL decisions stay with the user.',
    '- Map confirmation is not implementation approval: return to R0 before implementation; L2-Governed still needs full R-G convergence and R9. R-V never weakens G5.',
  ].join('\n'),
  retro: [
    '## On-Demand Guide · R7 Failure-Driven Retro',
    '- Trigger on run 3 without acceptance, repeated equivalent hand_back/tool misuse, or repeated integration defects: inspect primary session, tool, test, and diff evidence.',
    '- A rejected header starts no run. Apply the field hints in one correction. If still rejected, surface the error; do not wait for a child or investigate plugin internals as part of the delegated work.',
    '- Classify findings across navigation, automated checks, coding standards, tool economy, no-op instructions, and information access; present severity-ordered improvement candidates.',
    '- [Checks Before Prose] Prefer a deterministic test/lint/schema/ledger/CI guard for mechanical failures; reserve prompt/standards edits for judgment calls. Any actual preset/config/check change is a separate R0-scoped change, never silent delivery scope creep.',
    '- Prioritize items that escalate, expire, or time out; omit per-turn ages and any summary clause whose deletion would not obscure outcome, risk, or required action.',
  ].join('\n'),
  plan: [
    '## On-Demand Guide · R9 Plan Pipeline',
    '- Trigger only for L2-Governed once R-G converges (never for L0/L1/L2-Clear or before frontier convergence).',
    '- Call `tools.enter_plan_mode` inside ONE `code_run` as that step\'s sole top-level action. Perform read-only exploration and draft the decision-complete plan on the next step without ending the turn.',
    '- Submit via ONE `code_run` containing only `tools.exit_plan_mode` (Markdown starting with `# Title`) as the turn\'s sole and final top-level call.',
    '- On rejection (`Keep planning`), revise and resubmit via `exit_plan_mode`; call `leave_plan_mode` only when the user explicitly abandons planning. If `enter_plan_mode` is unavailable, ask the user via one `tools.ask_user_question` call to enter `/plan`.',
  ].join('\n'),
})

export function resolveDispatchGuideTopic(raw: unknown): DispatchGuideTopic | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === 'roles'
    || normalized === 'interview'
    || normalized === 'review'
    || normalized === 'wayfinding'
    || normalized === 'retro'
    || normalized === 'plan'
    || normalized === 'collaboration'
  ) {
    return normalized
  }
  return undefined
}
