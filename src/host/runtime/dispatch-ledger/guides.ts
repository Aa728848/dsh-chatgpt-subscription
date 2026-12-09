/**
 * On-demand dispatch workflow guides delivered via `dispatch_ledger { action: "guide", topic }`.
 * Keeps heavyweight governance checklists out of the static prefix while remaining
 * byte-stable when requested at the tail of a session.
 */

export type DispatchGuideTopic = 'interview' | 'review' | 'wayfinding'

export const DISPATCH_GUIDE_TOPICS: readonly DispatchGuideTopic[] = Object.freeze([
  'interview',
  'review',
  'wayfinding',
])

export const DISPATCH_GUIDES: Readonly<Record<DispatchGuideTopic, string>> = Object.freeze({
  interview: [
    '## On-Demand Guide · R-G Clarification Interview (L2-Governed)',
    '- Ask the entire current open decision frontier in one `tools.ask_user_question(...)` call, then recompute after the reply.',
    '- Separate facts from decisions: verify repository files, `AGENTS.md`, and official external specs read-only yourself; ask the user only unsettled product, UX, or contract decisions.',
    '- Put the recommended option first marked `(Recommended)` using the structured tool schema fields without duplicating option lists inside prose.',
    '- Once the open frontier is empty, enter Plan Mode (`tools.enter_plan_mode`) directly without an extra confirmation round.',
  ].join('\n'),
  review: [
    '## On-Demand Guide · R6 Independent Review & Two-Axis Gate',
    '- Default to zero reviewers; dispatch one fresh read-only reviewer only for a named risk Lead cannot verify deterministically.',
    '- Enable parallel Standards + Spec two-axis review only for high-risk L2 changes touching external contracts, security/credentials, irreversible data, or wide blast radius.',
    '- Pin one immutable commit/merge-base or worktree snapshot (including untracked files) for all reviewers; fail on an invalid base or unexpectedly empty diff.',
    '- Neither reviewer approves: keep reports separate, resolve every confirmed finding, and re-run a reviewer only if the fix altered a high-risk surface or addressed a blocker/high finding.',
  ].join('\n'),
  wayfinding: [
    '## On-Demand Guide · R-V Long-Horizon Wayfinding',
    '- Maintain one shared planning map (tracker or local Markdown) with: Destination / Notes / Decisions so far / Not yet specified / Out of scope.',
    '- Ticket only precise decision, research, or prototype questions with explicit `Blocked by` edges; keep vague future work in fog.',
    '- Keep research read-only; prototypes modifying deliverable code or external contracts are separate R0 tasks.',
    '- Confirming the map is not implementation approval: return to R0 before implementation, and run full R-G/R9 for L2-Governed waves.',
  ].join('\n'),
})

export function resolveDispatchGuideTopic(raw: unknown): DispatchGuideTopic | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'interview' || normalized === 'review' || normalized === 'wayfinding') {
    return normalized
  }
  return undefined
}
