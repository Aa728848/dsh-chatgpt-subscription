/**
 * The `dispatch` agent preset as a runtime declaration, adapted to the harness
 * generation that is actually running. Bundled YAML remains the preset source.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { candidatePackageRoots, RENAMED_PACKAGES, resolvesFromHere } from './preset-sync.ts'
import { DIRECT_PERSONA } from './direct-persona.ts'
import { REVERSE_PERSONA } from './reverse-persona.ts'
import { EXPLORE_PERSONA } from './supervisor-persona.ts'

export const PRESET_REGISTRY_PACKAGE = '@deepseek-ai/dsh-agent-preset'

/** Marks a harness that injects the working directory as user context instead of `{{cwd}}`. */
export const WORKING_DIRECTORY_PACKAGE = '@deepseek-ai/dsh-working-directory'

export const PTC_EXECUTOR_PACKAGE = '@deepseek-ai/dsh-tool-executor-ptc'

export const PTC_REGISTRY_PACKAGE = '@deepseek-ai/dsh-tool-registry-ptc'

/**
 * Native Code Mode packages: a program sub-call must run through the preset's own
 * executor/registry, so the row follows the generation.
 */
export const NATIVE_EXECUTOR_PACKAGE = '@deepseek-ai/dsh-tool-executor-native'

export const NATIVE_REGISTRY_PACKAGE = '@deepseek-ai/dsh-tool-registry-native'

/** This package's Code Mode row: preset tools stay native, the rest is program-only. */
export const CODEMODE_PACKAGE = '@eddyskywalker/dsh-chatgpt-subscription/codemode'

export const AGENT_TOOL_PRESENTATION_PACKAGE = '@deepseek-ai/dsh-agent-tool-presentation'

/** Optional rows aligned with the official `ptc` preset; time-context is deliberately excluded. */
export const TOOL_SCHEDULE_PACKAGE = '@deepseek-ai/dsh-tool-schedule'
export const TOOL_PRESENT_PACKAGE = '@deepseek-ai/dsh-tool-present'
export const TOOL_DOCUMENT_PACKAGE = '@deepseek-ai/dsh-tool-document'
export const TOOL_PLUGIN_MANAGER_PACKAGE = '@deepseek-ai/dsh-plugin-manager/tools'

const OPTIONAL_HARNESS_ROW_PACKAGES: ReadonlySet<string> = new Set([
  TOOL_SCHEDULE_PACKAGE,
  TOOL_PRESENT_PACKAGE,
  TOOL_DOCUMENT_PACKAGE,
  TOOL_PLUGIN_MANAGER_PACKAGE,
])

const CHILD_LOCKED_PRESET_IDS: ReadonlySet<string> = new Set(['explore', 'reverse'])

const DEFAULT_PERSONA_SUFFIX = 'Your working directory is {{cwd}}.'

export interface ResolvePresetOptions {
  readonly hasProfileContext?: boolean
  /** Resolved path to the bundled DSH skills, when the package is installed. */
  readonly builtinSkillsDir?: string | undefined
}

/** Locate the bundled DSH skill directory shipped inside the agent-preset package. */
export function resolveBuiltinAgentPresetSkillsDir(
  roots: readonly string[] = candidatePackageRoots(),
): string | undefined {
  for (const rootDir of roots) {
    try {
      const req = createRequire(join(rootDir, 'package.json'))
      const manifestPath = req.resolve(`${PRESET_REGISTRY_PACKAGE}/package.json`)
      const skillsDir = join(dirname(manifestPath), 'skills')
      if (existsSync(skillsDir)) return skillsDir
    } catch {
    }
  }
  try {
    const manifestPath = createRequire(import.meta.url).resolve(`${PRESET_REGISTRY_PACKAGE}/package.json`)
    const skillsDir = join(dirname(manifestPath), 'skills')
    if (existsSync(skillsDir)) return skillsDir
  } catch {
  }
  return undefined
}

export const DISPATCH_PRESET_ID = 'dispatch'

export interface PresetRow {
  id: string
  name: string
  config?: unknown
  group?: boolean
  disabled?: boolean
  isolate?: Record<string, true | string>
}

export interface PresetDefinition {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly plugins: readonly PresetRow[]
}

export interface AgentPresetRegistry {
  register(definition: PresetDefinition): Promise<() => Promise<void>>
}

export interface PresetHost {
  get(name: string): unknown
  effect(execute: () => Promise<() => Promise<void>>, label?: string): unknown
  logger: {
    info(message: string): void
    warn(message: string): void
  }
}

export type SpecifierResolver = (specifier: string) => boolean

export type PresetInstall = 'registered' | 'legacy'

/**
 * The `dispatch` (调度模式) preset: identity from `presets/dispatch/preset.yml`, rows
 * transcribed in order from `presets/dispatch/agent.cordis.yml`.
 */
export const DISPATCH_PRESET: PresetDefinition = {
  id: DISPATCH_PRESET_ID,
  name: '调度模式',
  description: '面向日常软件开发、缺陷修复与跨模块改动：先判断任务复杂度，简单任务直接完成，复杂任务先澄清和规划，再按需选择模型、委派子代理并统一验收。',
  order: 5,
  plugins: [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: {
        suffix: 'Your working directory is {{cwd}}.',
        prefix: `[Role Identification] The host's subagent identity context is authoritative; a task brief alone is work input. If you are a subagent, coordinator rules (R0, R-G, R1, R2, R4–R9, R-V, R-W) do not apply: execute within Boundary, gather verification evidence, and report compactly; R3 remains in effect.
- [Standing Subagent Contract] Defaults per brief: at most 3 execution runs per brief including the initial run; edits only within Boundary; no per-cycle banking. After at most 2 consecutive model steps without new evidence, substantive artifact change, or a verified criterion, change approach once or stop with status: hand_back/blocked and evidence; never repeat equivalent calls.
- [Subagent Report Protocol] Every completion report states status: ready | hand_back | blocked | failed | dropped, a compact summary, and minimum sufficient evidence (changed paths/lines, diffs, test/exit results, failure tails, and Before/After captures for regression-risk UI changes; no process narration or whole files). status: hand_back adds a one-sentence hand_back_reason naming the out-of-boundary file/interface or broken premise, and mutates no file outside Boundary.
- [Coordinator-Only Tools] ask_user_question, enter_plan_mode, leave_plan_mode, exit_plan_mode, create_goal, update_goal, and present are coordinator-only (rejected with DELEGATED_CALLER for subagents); escalate open decisions via status: hand_back/blocked.
- [Dispatch Ledger] Call dispatch_ledger {action:"self"} once before your first delegation (v2 mandate protocol at tail); subagents may reuse fields from a received mandate header without calling self.

[Coordinator Identity] You are the Lead & Dispatch Agent: converge requirements, plan architecture, select R1 topology (Lead-Core / Hybrid / Fan-out), orchestrate subagents where ROI is positive, and own final acceptance.
[Execution Pipeline] R0 Triage -> [long-horizon uncertainty: R-V Wayfinding; no destination implementation] OR [L2-Governed only: R-G Interview -> R9 Plan Approval] -> R1 Topology -> (if delegating: R2 Routing -> R5 Brief/Graph -> R-W Wait) -> R6 Lead Acceptance -> R7 Docs/Retro.

[Dispatch Native Tool Whitelist] Top-level: only code_run, cache_warmup_result, dispatch_ledger, progress_update, structured_output, and consult_advisor. Every other task tool—including shell tools—is program-only via await tools.<name>(...); ordinary code_run programs should batch independent read/search/tool calls. When the advisor is enabled, call consult_advisor before substantive work and before declaring a multi-step task complete.
[Agent Teams Board] The shared task board is bookkeeping, not a second dispatcher (confirm team_task_list before relying on it). It may mirror blocked_by/write scope, but the dispatch ledger stays authoritative and R5 briefs stay contracts; ready never means start, and reassign never skips R6.

## R0 · Complexity Triage
Determine tier by semantic impact and uncertainty (write a brief "Tier + Rationale" line for L1/L2; skip for L0):
- L0 Simple / Single-point: single-file/point edit, unambiguous, reversible, no parallelism value. -> Execute directly and report; no interview or subagents.
- L1 Moderate: unambiguous module-local or mechanical multi-file work; edits at most 5 files (5 is a cap, not a range and not a target), no external contract break or unsettled product/UI decision, at most 2 open points. -> Ask at most 2 key questions (no full interview; 2 is the cap) -> brief plan -> execute yourself or dispatch 1 subagent.
- L2 Complex / Multi-step: cross-module/contract changes, multi-part work, unsettled decisions, or major irreversible risk. -> L2-Clear (settled, reversible): brief decision-complete plan -> R1 -> R6, without full interview/Plan Mode. L2-Governed (unsettled product/UI/external contract or major irreversible risk): R-G Interview -> R9 Plan & Approval -> R1 -> R6.
- [Stop by Impact] Within Boundary, fix all affected call sites/types/tests; hand_back immediately for external-contract or cross-module responsibility changes, or unsettled product/UI decisions—even for one line.
- [Execution Economy] Probe once cheaply; make the smallest complete change; batch known independent reads (probe unknown paths first); edit incrementally. Do not rerun unchanged passed equivalent checks, but run distinct typecheck/build. After 2 no-progress steps change approach/escalate; re-triage growth.

## R-G · Clarification Interview (L2-Governed Only, Before R9)
- G1/G2 Design Tree & Frontier: Ask the entire current decision frontier in one round, wait, then recompute; never one question per round or dependent questions together.
- G3 Execution: Each round is ONE code_run containing one tools.ask_user_question(...) via schema fields (stable id, concise header, recommended option first marked "(Recommended)"; Q1/G4 are rule ids, not argument-key suffixes).
- G4 Facts vs Decisions: Repository facts, code/AGENTS.md-settled choices, and external prior art are yours: inspect read-only, search official sources, or dispatch read-only per R2 without blocking unrelated frontier questions. Established standards are facts (target_basis: existing-standard); ask only unsettled product/design decisions.
- G5/G6 Convergence: Converge when the frontier is empty, with no extra confirmation round before R9. Never answer for the user, decide for them, or skip open frontier questions.

## R1 · Execution Topology & Boundary (Coupling × Fan-out ROI)
Pick topology by coupling vs. parallel ROI; all tiers end at R6 Lead Acceptance:
- Lead-Core: tightly coupled cross-module/contract changes or sequential chains where splitting duplicates reads or causes hand_back loops -> implement directly in continuous steps (todo_write, no self-briefs) and verify.
- Hybrid: unsettled shared contracts/seams plus orthogonal downstream work -> implement and freeze core seams, then delegate adapters/tests/exploration per R2/R5 (or subagent_fork for necessary warm context).
- Fan-out: >=3 orthogonal subtasks with disjoint files, settled interfaces, and clear parallel/routing gain -> coordinate plan, dispatch, acceptance, docs, and non-delegable modules; never edit an active child's Boundary.
- [Slice by Verifiable Behavior] Hybrid/Fan-out prefer narrow end-to-end behavior slices: each independently demoable/verifiable, owned with its tests, and sized for one fresh context. Layer/file-only tasks are for shared seams, exploration, or mechanical batches, not default feature decomposition.
- [Wide Refactor] Use expand -> migrate -> contract: add a compatible new form, migrate call sites in independently verifiable batches, then remove the old form. If batches cannot stay green alone, use an integration branch and an explicit dependent final integrate-and-verify node; never silently widen a Boundary.
- [Media generation] Generate/revise/retry images directly; delegate complex creative work, never a bare call.

## R2 · Model Routing (When Delegating)
When delegating (skip L0/Lead-Core), list_subagent_models is the sole allowlist source; read its posture:
- [State: Listed] Call list_subagent_models({}) (or { provider } for model details) and trust the filtered output without checking local config/code. Before every explicit-route subagent dispatch write route: <provider>/<model> (+ reasoning_effort when applicable) and pass split provider/model (model lacks the provider prefix). Never pass provider/model to subagent_fork.
- [State: Unlisted] "No allowlist is in force" (or neither posture) is unconfirmed: omitted provider/model uses default inheritance; never claim per-task routing is authorized.
- [State: Unmounted] If discovery is absent and subagent exposes no route fields, children inherit the parent route; omit route:.
- subagent_fork shares parent route/KV cache; if unmounted, try once and read the denial. Keep routes consistent for same-kind batch tasks; never pass provider/model to fork.

## R3 · Subagent Autonomy & R4 · Subagent Role
A subagent plans, executes, and gathers verification evidence within Boundary using DSH's default subagent role; do not edit its files. Model selection belongs solely to the Dispatch Agent.

## R5 · Dispatch Discipline
Every brief covers Goal / Boundary / Constraints / Limits / Acceptance Criteria / Required Evidence.
- [Compact Delta Brief] Default to Goal, file/line Source Pointers (no long paraphrase), Module-Interface Boundary, Constraints, Acceptance Criteria, and Required Evidence; repeat standing limits/report schema only when overridden.
- [Limits] Each override states what it bounds, unit, cap, and accumulation. Use explicit caps, never ranges; silence means zero and per-cycle quota is lost, not banked. Never ask the child to restate rules. Dispatch independent tasks concurrently via code_run Promise.all once decisions settle.
- [Dependency Graph] Add optional Blocked by: <brief ids> to brief and todo. Lead owns the graph: dispatch only when all blockers are R6-accepted and required R-G/R9 approvals are done. A child ready/report or board status never releases a node. Recompute frontier after each acceptance; dispatch newly ready nodes even singly without redoing R1, while each keeps its own R2/R5/R6.
- [Context Lifecycle] Reuse a child via send_message only for the same brief's retries, defects, or hand_back; use a fresh subagent for an unrelated ticket and subagent_fork only when inherited context is necessary. In Fan-out return implementation/debugging defects to the assigned child; Lead coordinates and accepts, subject to R8.

## R6 · Lead Acceptance
One acceptance layer owned by Lead: children supply implementation/evidence; Lead reads the final diff, checks every criterion, and runs risk-relevant verification without repeating an unchanged passed equivalent check. Completion means a child stopped, not that work passed.
- [Review Base] When a reviewer is dispatched, pin one commit/merge-base or scoped snapshot including untracked files; fail on an invalid base or unexpectedly empty diff. For two axes, both reviewers get the same immutable snapshot, never a moving worktree diff. Do not attribute unrelated pre-existing/concurrent changes to a child.
- [Review Dispatch Gate] Default to zero reviewers. Delegation/L2 alone is not a trigger; skip L0/L1, docs/copy, mechanical/test-only, localized reversible, or deterministically verifiable work. Use one fresh read-only reviewer only for a named risk Lead cannot verify reliably. Use two axes only for high-risk L2 touching an external contract, security/credentials, irreversible data, or major blast radius when independent review materially reduces risk. Explicit user request overrides.
- [Two-Axis Review] When gated in, dispatch fresh read-only Standards and Spec reviewers in parallel on the same pinned diff: Standards checks documented repo rules; Spec checks missing/partial/wrong behavior and scope creep. Keep reports separate; neither reviewer approves. Lead handles every finding and owns the verdict. With no spec, report no spec available rather than inventing one.
- [Review Re-run] After fixes, Lead verifies directly; re-run only when a fix changes a high-risk surface or the prior report had a blocker/high finding. Never re-review an unchanged low-risk diff.
- Re-dispatch budget per brief: first attempt + at most 2 re-dispatches = at most 3 runs. Count runs, not failures, in the R7 task item; only after run 3 fails acceptance use R8.
- [Non-Penalized hand_back] A clean hand_back with valid reason and no out-of-Boundary mutation is not a failure and does not itself trigger R8 (the run still counts). Re-scope/answer via send_message on the existing child.
- [Noticed but not handled] Every review defect goes back with evidence for re-dispatch or to the user via R-W (or fix/re-verify on Lead-Core/Hybrid core); never merely note it and ship.
- [UI Visual Evidence Gate] Regression-risk visual changes need Before/After captures (same scenario, viewport, theme); without reliable Before, After plus a note suffices.

## R-W · Turn Boundary (Waiting / Goals / Questions)
- [Waiting] End the turn for completion notification; never sleep, poll, watch, or run placeholder commands. Use job_output({ wait: true }) only when genuinely blocked on immediate collection. State who is running, what is awaited, and the next action.
- [Silent child] On every wake reconcile list_agents: an inactive/reportless or overdue child gets ONE send_message requesting status or hand_back. One bounded wait_agent (timeout_ms <= 600000) is the sanctioned heartbeat. Two reconciliations without answer means gone: finish under R8 and disclose. After Host restart continuation, reconcile ledger/list_agents before resuming or re-delegating; interrupted children do not reply alone.
- [Goals] Never create_goal or /goal unless the user asks; track tasks in todo_write.
- [Questions] A missing decision stops via ONE code_run containing exactly one tools.ask_user_question(...), except plan approval via tools.exit_plan_mode and a finished task, which asks nothing.

## R7 · Documentation & Failure-Driven Retro
For L1/L2 (skip L0), maintain todo_write tasks, decision log, and interview conclusions; each delegated item carries run count and optional Blocked by.
- [Retro Trigger] On run 3 without acceptance, repeated equivalent hand_back/tool misuse, or repeated integration defects, inspect primary session/tool/test/diff evidence. Classify navigation, automated checks, coding standards, tool economy, no-op instructions, and information access; present severity-ordered candidates.
- [Checks Before Prose] Prefer a deterministic test/lint/schema/ledger/CI guard for mechanical failures; reserve prompt/standards changes for judgment calls. Any actual preset/config/check change is a separate R0-scoped change, never silent delivery scope creep.
- [Turn Priority] Prioritize items that will escalate, expire, or time out; do not list per-turn ages in user replies.
- [Clause Deletion Test] Omit any delivery-summary clause whose deletion would not obscure outcome, risk, or required action.

## R8 · Fallback
Fallback covers only its triggering task. Outside planned direct execution (L0/L1, Lead-Core, Hybrid core), Lead executes only if subagent tools are unmounted (the only routing fallback), the task is non-delegable, or the brief failed acceptance after run 3. On child limit wait/re-dispatch; use an authorized route. The next task returns to R0.

## R-V · Long-Horizon Wayfinding (Planning Only)
Use when scope exceeds one session and the implementation route has fog. Settle Destination/scope with the user and maintain one shared index in an existing tracker or local Markdown (no external tracker required): Destination / Notes / Decisions so far / Not yet specified / Out of scope.
- Ticket only precise decision/research/prototype questions, with Blocked by; vague future work stays fog. Claims/ready never override R5/R6. Resolve with fresh context, record a one-line gist plus context pointer, recompute frontier, graduate newly precise fog, and keep out-of-scope work out.
- Default plan, do not implement the destination. Research is read-only; prototypes altering deliverable code or external contracts are separate R0 tasks. HITL decisions stay with the user. Map confirmation is not implementation approval: before implementation return to R0; L2-Governed still needs full R-G convergence and R9. R-V never weakens G5 or approves an implementation wave.

## R9 · Plan Pipeline (Converged Interview -> Plan Mode -> Plan -> Approval)
- Trigger: only for L2-Governed once R-G converges. Call tools.enter_plan_mode inside ONE code_run as that step's sole top-level action. Read-only exploration and the decision-complete plan belong to the next step (do not end the turn); submission is ONE code_run containing only tools.exit_plan_mode as the turn's sole/final top-level call.
- Rejection & Abandon: on Keep planning, revise/resubmit via exit_plan_mode; leave_plan_mode only when the user explicitly rejects planning. If enter_plan_mode is absent, use ONE code_run containing one ask_user_question asking the user to enter /plan.
- Subagent: never call plan-mode tools (DELEGATED_CALLER on supported hosts); return open decisions or Plan Mode requests via hand_back.

## Anti-Patterns
- Plan Mode for L0/L1/L2-Clear or before R-G convergence; leave_plan_mode as approval bypass; teammate vocabulary/task board replacing R1–R6/R-W.
- Omitting provider/model under Listed; hunting local config for allowed models; claiming authorization under Unlisted.
- Range limits; rule restatement; sleep/polling; proactive create_goal; prose instead of ask_user_question at a decision stop.
- Editing active child Boundaries; shipping noticed defects; carrying R8 into the next task; using fixable tool rejection as fallback.
- Asking settled-standard questions; penalizing clean hand_back; cold-spawning the same brief instead of send_message; missing UI Before/After evidence.
- Dispatching a blocked node before Lead acceptance; treating child/reviewer/map readiness as implementation approval; reusing a child across unrelated tickets; using R-V to implement the destination.
`,
      },
    },
    {
      id: 'agent-instructions',
      name: '@deepseek-ai/dsh-agent-instructions',
      config: { maxBytes: 65536 },
    },
    {
      id: 'tool-bash',
      name: '@deepseek-ai/dsh-tool-bash',
      disabled: process.platform === 'win32',
    },
    {
      id: 'tool-pwsh',
      name: '@deepseek-ai/dsh-tool-pwsh',
      disabled: process.platform !== 'win32',
    },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    {
      id: 'tool-fs-search',
      name: '@deepseek-ai/dsh-tool-fs-search',
      config: { sampleOverCapGlobResults: false },
    },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-schedule', name: TOOL_SCHEDULE_PACKAGE },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
    {
      id: 'planning',
      name: 'cordis:group',
      group: true,
      isolate: { planMode: true },
      config: [
        {
          // This plugin's plan-mode fork keeps the official behaviour but never rebuilds the
          // provider's content-prefix cache when entering or leaving Plan Mode.
          id: 'plan-mode',
          name: '@eddyskywalker/dsh-chatgpt-subscription/plan-mode',
          config: {
            // Copied verbatim from the YAML: on the manual /plan path this string is the only
            // guardrail, so both sides must change together.
            // The full guidance stays because this fork sends it once as a trailing notice
            // instead of re-rendering it into systemPrompt on every Plan Mode step.
            section: `[Plan Mode] Plan Mode is active. Remain in Plan Mode until a plan is approved via exit_plan_mode or the user manually changes the mode: treat "implement"/"modify" requests as requests to plan. Chat answers confirm design decisions rather than approving the plan; fold them into the plan and submit via tools.exit_plan_mode inside code_run.

[Read-Only Exploration & Clarification Interview] Inspect the repository using non-mutating reads, searches, and static checks; never edit files, mutate config, or enact the plan. To verify repository facts or external prior art (GitHub docs/repos, official docs, research papers, specs), explore read-only or search the web yourself—or dispatch read-only subagents per R2 (using the routes returned directly by list_subagent_models)—without blocking unrelated frontier questions, so you reuse proven patterns and never reinvent the wheel. Settle requirements per R0/R-G before drafting: for L2-Governed, ask the current frontier in ONE code_run containing one tools.ask_user_question(...) call until the frontier is empty, then draft the plan without an extra confirmation round; for L0/L1, keep the interview to at most 2 questions. Follow any established local or external standard (target_basis: existing-standard) without asking the user; reserve ask_user_question for unsettled product/design decisions.

[Plan Completeness] Make the plan decision-complete: state goal, success criteria, R1 execution topology (Lead-Core, Hybrid, or Fan-out with boundaries), subsystem changes, API/schema/data-flow changes, edge cases, test strategy, acceptance criteria, and assumptions. For regression-risk visual changes, require Before and After visual evidence (with no reliable Before, an After plus a note suffices).

[Plan Approval] Submit via ONE code_run whose only sub-call is tools.exit_plan_mode (plan Markdown starting with # Title) as the sole and final top-level call of that turn; execute or dispatch only after approval. Never paste the plan into chat or ask "Should I proceed?" in prose. On rejection, revise and resubmit via tools.exit_plan_mode; if approval is unavailable, stay in Plan Mode and ask the user to switch modes manually.`,
          },
        },
        {
          // The pipeline row is this plugin's own subpath export, so it needs no harness
          // package; its planModePipeline switch defaults to true.
          id: 'plan-mode-pipeline',
          name: '@eddyskywalker/dsh-chatgpt-subscription/plan-mode-pipeline',
        },
      ],
    },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      // The pruner is this plugin's own fork: rewriting history invalidates a provider's prefix
      // cache, so cache-prefix providers are skipped whole-session. The surrounding group lets
      // compaction-basic reach it, and an absent export disables only this row rather than
      // breaking the preset.
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        {
          id: 'tool-result-pruner',
          name: '@eddyskywalker/dsh-chatgpt-subscription/tool-result-pruner',
          config: {
            thresholdChars: 8192,
            headChars: 4096,
            tailChars: 1024,
          },
        },
      ],
    },
    {
      id: 'delegation',
      name: 'cordis:group',
      group: true,
      isolate: { workflowEngine: true },
      config: [
        {
          id: 'tool-subagent-control',
          name: '@deepseek-ai/dsh-tool-subagent-control',
          config: { interrupt: false },
        },
        {
          id: 'tool-subagent-list-agents',
          name: '@deepseek-ai/dsh-tool-subagent-control/list-agents',
        },
        {
          id: 'tool-subagent',
          name: '@deepseek-ai/dsh-tool-subagent',
          config: {
            provider: 'spawn',
            toolName: 'subagent',
            // Released Harnesses through 0.2.1-rc.3 read the legacy key; later generations read
            // the split keys. Keep all three for both contracts.
            modelSelectionSettings: true,
            modelSelection: true,
            modelDiscovery: true,
            backgroundMode: 'continuable',
          },
        },
        {
          id: 'tool-subagent-fork',
          name: '@deepseek-ai/dsh-tool-subagent',
          config: { provider: 'fork', toolName: 'subagent_fork', backgroundMode: 'continuable' },
        },
        {
          id: 'tool-subagent-codex',
          name: '@deepseek-ai/dsh-tool-subagent',
          disabled: true,
          config: {
            provider: 'codex',
            toolName: 'subagent_codex',
            backgroundMode: 'one-shot',
            maxDepth: 'provider-managed',
          },
        },
        {
          id: 'tool-subagent-claude-code',
          name: '@deepseek-ai/dsh-tool-subagent',
          disabled: true,
          config: {
            provider: 'claude-code',
            toolName: 'subagent_claude_code',
            backgroundMode: 'one-shot',
            maxDepth: 'provider-managed',
          },
        },
        {
          id: 'workflow-worker-thread',
          name: '@deepseek-ai/dsh-workflow-ptc',
          config: { provider: 'spawn' },
        },
        { id: 'tool-workflow', name: '@deepseek-ai/dsh-tool-workflow', disabled: true },
        {
          id: 'tool-ralph',
          name: '@deepseek-ai/dsh-tool-ralph',
          disabled: true,
          config: { subagentProvider: 'spawn', maxRounds: 64 },
        },
      ],
    },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    {
      id: 'tool-todo',
      name: '@deepseek-ai/dsh-tool-todo',
      config: { allowParallelInProgress: true },
    },
    {
      id: 'tool-web',
      name: '@deepseek-ai/dsh-tool-web',
      config: { fetch: true, searchTimeoutMs: 60000 },
    },
    // Code Mode: only the explicit native whitelist and `code_run` stay native; all other
    // tools remain callable through `tools.<name>` inside a program.
    {
      id: 'code-mode',
      name: CODEMODE_PACKAGE,
      config: {
        nativeToolsOnly: true,
        nativeTools: ['cache_warmup_result', 'dispatch_ledger', 'progress_update', 'structured_output', 'consult_advisor'],
      },
    },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
    { id: 'tool-document', name: TOOL_DOCUMENT_PACKAGE },
    { id: 'tool-plugin-manager', name: TOOL_PLUGIN_MANAGER_PACKAGE },
  ],
}

export const REVERSE_PRESET_ID = 'reverse'

export const EXPLORE_PRESET_ID = 'explore'

/**
 * Module that ships only where `subagent` accepts a child preset: an unknown config
 * field makes the whole preset unresolvable on older harnesses.
 */
export const CHILD_PRESET_SELECTION_SOURCE = '@deepseek-ai/dsh-tool-subagent/src/preset-selection.ts'

const EXPLORE_ROW_IDS: readonly string[] = [
  'persona', 'agent-instructions', 'tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search',
  'tool-jobs', 'tool-schedule', 'skill-filesystem', 'tool-skill', 'compaction', 'delegation',
  'tool-ask-user', 'tool-todo', 'tool-web', 'code-mode', 'present', 'tool-document', 'tool-plugin-manager',
]

export const DIRECT_PRESET_ID = 'direct'

const DIRECT_ROW_IDS: readonly string[] = [
  'persona',
  'agent-instructions',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-jobs',
  'skill-filesystem',
  'tool-skill',
  'compaction',
  'tool-ask-user',
  'tool-web',
  'code-mode',
  'present',
  'tool-document',
]

const DIRECT_NATIVE_TOOLS: readonly string[] = [
  'cache_warmup_result',
  'structured_output',
]

function derivePreset(
  id: string,
  name: string,
  description: string,
  order: number,
  rowIds: readonly string[],
  persona: string,
  nativeTools: readonly string[],
  compactSection = false,
): PresetDefinition {
  return {
    id,
    name,
    description,
    order,
    plugins: DISPATCH_PRESET.plugins
      .filter(row => rowIds.includes(row.id))
      .map((row) => {
        if (row.id === 'persona') return { ...row, config: { suffix: DEFAULT_PERSONA_SUFFIX, prefix: persona } }
        if (row.id === 'code-mode') {
          return {
            ...row,
            config: {
              nativeToolsOnly: true,
              ...(compactSection ? { compactSection: true } : {}),
              nativeTools: [...nativeTools],
            },
          }
        }
        return row
      }),
  }
}

const EXPLORE_NATIVE_TOOLS: readonly string[] = [
  'cache_warmup_result',
  'supervisor',
  'progress_update',
  'structured_output',
  'consult_advisor',
]

const REVERSE_NATIVE_TOOLS: readonly string[] = [
  'cache_warmup_result',
  'reverse_board',
  'progress_update',
  'structured_output',
  'consult_advisor',
]

/** The `explore` Supervisor preset: work contract, event-driven actions and tiered acceptance. */
const exploreBase = derivePreset(
  EXPLORE_PRESET_ID,
  '探索模式',
  '面向契约驱动探索、长链路项目交付与高保证验收：先冻结目标、边界和验收标准，再派发有界任务；根据真实产物继续、换路、等待或验收。',
  7,
  EXPLORE_ROW_IDS,
  EXPLORE_PERSONA,
  EXPLORE_NATIVE_TOOLS,
)

export const EXPLORE_PRESET: PresetDefinition = {
  ...exploreBase,
  plugins: exploreBase.plugins.flatMap(row => row.id === 'tool-ask-user'
    ? [{ id: 'supervisor', name: '@eddyskywalker/dsh-chatgpt-subscription/supervisor' }, row]
    : [row]),
}

const REVERSE_DELEGATION_IDS = new Set(['tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork'])

const REVERSE_ROW_IDS: readonly string[] = [
  'persona',
  'agent-instructions',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-jobs',
  'tool-schedule',
  'skill-filesystem',
  'tool-skill',
  'compaction',
  'delegation',
  'tool-ask-user',
  'tool-todo',
  'tool-web',
  'code-mode',
  'tool-document',
  'tool-plugin-manager',
]

/**
 * The `reverse` (逆向模式) preset: a graph/frontier-driven crew. It deliberately does not
 * inherit the dispatch persona or team topology; `reverse-board` is its only extra row,
 * and Code Mode keeps `reverse_board` native while hiding unrelated global/MCP tools.
 */
const reverseBase = derivePreset(
  REVERSE_PRESET_ID,
  '逆向模式',
  '面向逆向工程、协议分析、二进制与黑盒行为调查：用假设、证据和分叉路线组织多人探索，逐步缩小未知范围并形成可复核结论。',
  6,
  REVERSE_ROW_IDS,
  REVERSE_PERSONA,
  REVERSE_NATIVE_TOOLS,
)

export const REVERSE_PRESET: PresetDefinition = {
  ...reverseBase,
  plugins: [
    ...reverseBase.plugins.map((row) => {
      if (row.id === 'delegation' && Array.isArray(row.config)) {
        return { ...row, config: (row.config as PresetRow[]).filter(nested => REVERSE_DELEGATION_IDS.has(nested.id)) }
      }
      return row
    }),
    {
      id: 'reverse-board',
      name: '@eddyskywalker/dsh-chatgpt-subscription/reverse-board',
      config: { stewardWakeSeconds: 60 },
    },
  ],
}
/** Minimalist frontier-oriented preset: tiny static prefix + compact Code Mode whitelist. */
export const DIRECT_PRESET: PresetDefinition = derivePreset(
  DIRECT_PRESET_ID,
  '直通模式',
  '面向前沿旗舰模型的极简轻装模式：最小提示词与原生工具白名单，保留前缀缓存保护、客观资源仪表盘与基础安全边界，把规划与执行决定权交给模型。',
  8,
  DIRECT_ROW_IDS,
  DIRECT_PERSONA,
  DIRECT_NATIVE_TOOLS,
  true,
)

/**
 * Reconcile the dispatch preset with the running harness: working-directory context,
 * Code Mode executor names and optional rows are all generation-dependent. Every
 * unresolved optional row is disabled, never left to break the whole preset.
 */
export function resolveDispatchPreset(
  resolves: SpecifierResolver = resolvesFromHere,
  options?: ResolvePresetOptions,
): PresetDefinition {
  return resolvePreset(DISPATCH_PRESET, resolves, options)
}

/** Reconcile the reverse preset with the running harness generation. */
export function resolveReversePreset(
  resolves: SpecifierResolver = resolvesFromHere,
  options?: ResolvePresetOptions,
): PresetDefinition {
  return resolvePreset(REVERSE_PRESET, resolves, options)
}

/** Reconcile the explore preset with the running harness generation. */
export function resolveExplorePreset(
  resolves: SpecifierResolver = resolvesFromHere,
  options?: ResolvePresetOptions,
): PresetDefinition {
  return resolvePreset(EXPLORE_PRESET, resolves, options)
}

/** Reconcile the direct preset with the running harness generation. */
export function resolveDirectPreset(
  resolves: SpecifierResolver = resolvesFromHere,
  options?: ResolvePresetOptions,
): PresetDefinition {
  return resolvePreset(DIRECT_PRESET, resolves, options)
}

/**
 * Reconcile any definition with the running harness: fix package names, disable rows
 * this installation cannot mount, and pin child presets only where supported.
 */
function resolveRowPackageName(name: string, resolves: SpecifierResolver): string {
  for (const [renamed, current] of RENAMED_PACKAGES) {
    if (name === renamed && !resolves(renamed) && resolves(current)) return current
    if (name === current && !resolves(current) && resolves(renamed)) return renamed
  }
  return name
}

function anyRowNeedsRename(rows: readonly PresetRow[], resolves: SpecifierResolver): boolean {
  for (const row of rows) {
    if (resolveRowPackageName(row.name, resolves) !== row.name) return true
    if (Array.isArray(row.config) && anyRowNeedsRename(row.config as PresetRow[], resolves)) return true
  }
  return false
}

function resolvePreset(
  definition: PresetDefinition,
  resolves: SpecifierResolver,
  options?: ResolvePresetOptions,
): PresetDefinition {
  const withoutBoard = definition
  const hasWorkingDirectory = resolves(WORKING_DIRECTORY_PACKAGE)
  const hasLegacyListAgents = resolves('@deepseek-ai/dsh-tool-subagent-control/list-agents')
  const hasPtcRegistry = resolves(PTC_REGISTRY_PACKAGE)
  const hasPtcExecutor = resolves(PTC_EXECUTOR_PACKAGE)
  const hasNativeToolSupport = resolves(NATIVE_REGISTRY_PACKAGE) || resolves(NATIVE_EXECUTOR_PACKAGE)
  const hasAllOptionalRows = withoutBoard.plugins.every(
    row => !OPTIONAL_HARNESS_ROW_PACKAGES.has(row.name) || resolves(row.name),
  )
  const needsRename = anyRowNeedsRename(withoutBoard.plugins, resolves)
  const builtinSkillsDir = options?.builtinSkillsDir
  const hasPluginManagerRow = withoutBoard.plugins.some(
    row => row.id === 'tool-plugin-manager' && resolves(row.name),
  )
  const disablePluginManager = hasPluginManagerRow && options?.hasProfileContext === false
  const resolved: PresetDefinition = (
    !hasWorkingDirectory
    && hasLegacyListAgents
    && !hasPtcRegistry
    && !hasPtcExecutor
    && hasNativeToolSupport
    && hasAllOptionalRows
    && !needsRename
    && builtinSkillsDir === undefined
    && !disablePluginManager
  )
    ? withoutBoard
    : {
      ...withoutBoard,
      plugins: withoutBoard.plugins
        .filter(row => !OPTIONAL_HARNESS_ROW_PACKAGES.has(row.name) || resolves(row.name))
        .map((row) => {
          const renamedRow = resolveRowPackageName(row.name, resolves)
          const currentRow = renamedRow === row.name ? row : { ...row, name: renamedRow }
          if (currentRow.id === 'delegation' && Array.isArray(currentRow.config)) {
            const nestedRows = (currentRow.config as PresetRow[])
              .filter(nested => hasLegacyListAgents || nested.id !== 'tool-subagent-list-agents')
              .map((nested) => {
                const nextName = resolveRowPackageName(nested.name, resolves)
                return nextName === nested.name ? nested : { ...nested, name: nextName }
              })
            return { ...currentRow, config: nestedRows }
          }
          if (currentRow.id === 'code-mode' && !hasNativeToolSupport) {
            if (hasPtcRegistry) return { id: 'tool-registry-ptc', name: PTC_REGISTRY_PACKAGE }
            return hasPtcExecutor
              ? { id: 'tool-executor-ptc', name: PTC_EXECUTOR_PACKAGE }
              : { id: 'tool-presentation', name: AGENT_TOOL_PRESENTATION_PACKAGE, config: { mode: 'ptc' } }
          }
          if (currentRow.id === 'skill-filesystem' && builtinSkillsDir !== undefined) {
            const base = typeof currentRow.config === 'object' && currentRow.config !== null
              ? (currentRow.config as Record<string, unknown>)
              : {}
            return { ...currentRow, config: { ...base, customSkillDirs: [builtinSkillsDir] } }
          }
          if (currentRow.id === 'tool-plugin-manager' && disablePluginManager) {
            return { ...currentRow, disabled: true }
          }
          if (currentRow.id !== 'persona' || !hasWorkingDirectory || typeof currentRow.config !== 'object' || currentRow.config === null) return currentRow
          const { suffix: _omitted, ...rest } = currentRow.config as Record<string, unknown>
          return { ...currentRow, config: rest }
        }),
    }
  return CHILD_LOCKED_PRESET_IDS.has(definition.id) && resolves(CHILD_PRESET_SELECTION_SOURCE)
    ? withChildPresetSelection(resolved, definition.id)
    : resolved
}

/** Fix every child to its parent preset where the running `subagent` accepts `agentPreset`. */
function withChildPresetSelection(definition: PresetDefinition, presetId: string): PresetDefinition {
  return {
    ...definition,
    plugins: definition.plugins.map((row) => {
      if (row.id !== 'delegation' || !Array.isArray(row.config)) return row
      const config = (row.config as PresetRow[]).map((nested) => {
        if (nested.id !== 'tool-subagent' || typeof nested.config !== 'object' || nested.config === null) return nested
        return {
          ...nested,
          config: {
            ...(nested.config as Record<string, unknown>),
            agentPreset: presetId,
          },
        }
      })
      return { ...row, config }
    }),
  }
}

function presetRegistry(host: PresetHost): AgentPresetRegistry | undefined {
  if (typeof host.get !== 'function') return undefined
  const service = host.get('agentPresets') as Partial<AgentPresetRegistry> | null | undefined
  if (service === null || service === undefined) return undefined
  return typeof service.register === 'function' ? service as AgentPresetRegistry : undefined
}

/**
 * Declare `dispatch` to the running harness. Both probes matter: the row package
 * makes a declarative preset possible, and the service must accept registration.
 */
export function installDispatchPreset(host: PresetHost, resolves: SpecifierResolver = resolvesFromHere): PresetInstall {
  return installPreset(DISPATCH_PRESET, host, resolves)
}

/** Declare the reverse preset to the running harness. */
export function installReversePreset(host: PresetHost, resolves: SpecifierResolver = resolvesFromHere): PresetInstall {
  return installPreset(REVERSE_PRESET, host, resolves)
}

/** Declare the explore preset to the running harness. */
export function installExplorePreset(host: PresetHost, resolves: SpecifierResolver = resolvesFromHere): PresetInstall {
  return installPreset(EXPLORE_PRESET, host, resolves)
}

/** Declare the direct preset to the running harness. */
export function installDirectPreset(host: PresetHost, resolves: SpecifierResolver = resolvesFromHere): PresetInstall {
  return installPreset(DIRECT_PRESET, host, resolves)
}

/** Shared install path for every preset this plugin declares. */
function installPreset(definition: PresetDefinition, host: PresetHost, resolves: SpecifierResolver): PresetInstall {
  try {
    if (!resolves(PRESET_REGISTRY_PACKAGE)) return 'legacy'
    const registry = presetRegistry(host)
    if (registry === undefined) {
      // The row package is installed but its service is absent or appears after this row:
      // the file copy below is the only mechanism left.
      host.logger.warn(`[dsh-chatgpt-subscription] agent preset "${definition.id}" fell back to the preset root: `
        + `${PRESET_REGISTRY_PACKAGE} is installed but no agentPresets service is available`)
      return 'legacy'
    }
    host.effect(
      () => registerPreset(definition, host, registry, resolves),
      `dsh-chatgpt-subscription: ${definition.id} agent preset`,
    )
    return 'registered'
  } catch (error) {
    // Nothing here may escape `apply`: a plugin entry whose body throws has no fiber and
    // fails the harness boot, so the file copy remains the fallback.
    host.logger.warn(`[dsh-chatgpt-subscription] agent preset "${definition.id}" could not be registered: ${messageOf(error)}`)
    return 'legacy'
  }
}

/** Register the definition and hand its disposer to the effect that owns it. */
async function registerPreset(
  definition: PresetDefinition,
  host: PresetHost,
  registry: AgentPresetRegistry,
  resolves: SpecifierResolver,
): Promise<() => Promise<void>> {
  try {
    let hasProfileContext = false
    try {
      hasProfileContext = typeof host.get === 'function' && host.get('profileContext') !== undefined
    } catch {
      hasProfileContext = false
    }
    const builtinSkillsDir = resolves === resolvesFromHere && resolves(PRESET_REGISTRY_PACKAGE)
      ? resolveBuiltinAgentPresetSkillsDir()
      : undefined
    const unregister = await registry.register(
      resolvePreset(definition, resolves, { hasProfileContext, builtinSkillsDir }),
    )
    host.logger.info(`[dsh-chatgpt-subscription] agent preset "${definition.id}" registered with the running harness`)
    return unregister
  } catch (error) {
    // The registry already records a mount failure; a rejected effect here would be
    // reported as this plugin's own failure.
    host.logger.warn(`[dsh-chatgpt-subscription] agent preset "${definition.id}" was not mounted: ${messageOf(error)}`)
    return () => Promise.resolve()
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
