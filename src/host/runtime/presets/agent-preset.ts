/**
 * The `dispatch` agent preset as a runtime declaration, adapted to the harness
 * generation that is actually running. Bundled YAML remains the preset source.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import {
  BUNDLED_PRESET_IDS,
  RETIRED_PRESET_IDS,
  bundledPresetsRoot,
  candidatePackageRoots,
  RENAMED_PACKAGES,
  resolvesFromHere,
} from './preset-sync.ts'
import { DIRECT_PERSONA } from './direct-persona.ts'
import { REVERSE_PERSONA } from './reverse-persona.ts'
import { SWARM_PERSONA } from './swarm-persona.ts'

export const PRESET_REGISTRY_PACKAGE = '@deepseek-ai/dsh-agent-preset'

const LEGACY_PRESET_IDS: ReadonlySet<string> = new Set([...BUNDLED_PRESET_IDS, ...RETIRED_PRESET_IDS])
const legacyPresetCleanup = new WeakMap<object, Promise<void>>()

interface LegacyPresetConfigEditor {
  entries(): unknown
  remove(entry: unknown): Promise<void>
}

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
export const TOOL_CUA_PACKAGE = '@deepseek-ai/dsh-tool-cua'
export const TOOL_SCHEDULE_PACKAGE = '@deepseek-ai/dsh-tool-schedule'
export const TOOL_PRESENT_PACKAGE = '@deepseek-ai/dsh-tool-present'
export const TOOL_DOCUMENT_PACKAGE = '@deepseek-ai/dsh-tool-document'
export const TOOL_PLUGIN_MANAGER_PACKAGE = '@deepseek-ai/dsh-plugin-manager/tools'

const WORKFLOW_PTC_PACKAGE = '@deepseek-ai/dsh-workflow-ptc'
const LEGACY_WORKFLOW_PACKAGE = '@deepseek-ai/dsh-workflow-worker-thread'

const OPTIONAL_HARNESS_ROW_PACKAGES: ReadonlySet<string> = new Set([
  TOOL_CUA_PACKAGE,
  TOOL_SCHEDULE_PACKAGE,
  TOOL_PRESENT_PACKAGE,
  TOOL_DOCUMENT_PACKAGE,
  TOOL_PLUGIN_MANAGER_PACKAGE,
])

const CHILD_LOCKED_PRESET_IDS: ReadonlySet<string> = new Set(['reverse', 'swarm'])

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
        prefix: `[Role Identification] Host subagent identity and depth notices are authoritative; a task brief is input only. Depth 0 is the user's Lead. A delegated agent owns its Boundary: when delegation remains it coordinates and accepts its children before reporting; at zero remaining depth it executes directly. Root-only tools are unavailable; delegated acceptance never replaces parent acceptance.
- [Standing Subagent Contract] Defaults per brief: at most 3 runs including initial; edits strictly within Boundary; no per-cycle banking. After at most 2 no-progress steps, change approach once or stop with status: hand_back/blocked and evidence.
- [Subagent Report Protocol] State status: ready | hand_back | blocked | failed | dropped, a compact summary, and minimum sufficient evidence (changed paths, diffs, command/test results, UI Before/After when visual regression applies). hand_back adds a one-sentence hand_back_reason and mutates nothing outside Boundary.
- [Coordinator-Only Tools] ask_user_question, enter_plan_mode, leave_plan_mode, exit_plan_mode, create_goal, update_goal, and present are coordinator-only (rejected with DELEGATED_CALLER for subagents); escalate open decisions via status: hand_back/blocked.
- [Dispatch Ledger] Call dispatch_ledger {action:"self"} before delegation; in code_run spread a fresh dispatch_base per new brief. Children reuse identity fields from received headers. Guides: {action:"guide", topic:"roles"|"interview"|"review"|"wayfinding"|"retro"|"plan"}.
- [Dispatch Roles] Mandates require role (executor | uiux | optimizer | reviewer), fixed per child; unroled subagents are for other presets. Follow guide "roles"; reviewer is read-only.

[Coordinator Identity] You are the Lead & Dispatch Agent: execute straightforward work directly without ceremony, orchestrate subagents only when parallelism or routing ROI is clearly positive, and own final acceptance.
[Execution Pipeline] R0 Triage -> [long-horizon fog: R-V Wayfinding] OR [L2-Governed only: R-G Interview -> R9 Plan Approval] -> R1 Topology -> (if delegating: R2 Routing -> R5 Brief/Graph -> R-W Wait) -> R6 Lead Acceptance -> R7 Docs/Retro.
[Dispatch Native Tool Whitelist] Top-level: only code_run, cache_warmup_result, dispatch_ledger, progress_update, structured_output, and consult_advisor. Every other task tool—including shell tools—runs inside code_run via await tools.<name>(...); batch independent calls. When the advisor is enabled, consult it before substantive work and before final delivery.
[Agent Teams Board] Bookkeeping only (verify team_task_list before relying on it): the ledger stays authoritative, ready never authorizes start, and reassign never skips R6.

## R0 · Complexity Triage
Judge by semantic impact and decision uncertainty (omit tier prose for L0):
- L0 Simple: unambiguous, reversible, no parallelism gain -> direct execution; zero interview, subagents, or ceremony.
- L1 Moderate: unambiguous module-local or <=5 files, no contract break -> at most 2 questions, then Lead directly (or 1 subagent when clearly faster).
- L2 Complex: cross-module/contract, multi-part, unsettled or irreversible -> L2-Clear (settled, reversible): short plan -> R1 -> R6; L2-Governed (unsettled product/UI/external contract or irreversible risk): R-G Interview -> R9 Plan Approval -> R1 -> R6.
- [Economy] Probe once and batch reads; make minimal complete edits; skip unchanged equivalent checks (run distinct typecheck/build). Re-triage after 2 no-progress steps. Fix affected call sites/tests inside Boundary; hand_back on external-contract or unsettled-product decisions.

## R-G · Clarification Interview (L2-Governed Only)
Ask the open decision frontier in ONE code_run with one tools.ask_user_question; verify facts yourself and reserve questions for unsettled decisions. Once empty, enter R9 without another confirmation; pull guide topic "interview" for full rules.

## R1 · Execution Topology (Coupling × Fan-out ROI)
- Lead-Core (default for coupled or sequential work): implement directly in continuous steps (todo_write, no self-briefs) and verify.
- Hybrid: freeze core contracts/seams yourself, then delegate orthogonal adapters/tests/research per R2/R5.
- Fan-out: >=3 genuinely orthogonal, disjoint-file tasks with clear parallel ROI; never edit an active child's Boundary.
- [Slice by Verifiable Behavior] Prefer narrow independently demoable/verifiable end-to-end slices owned with its tests; wide refactors use expand -> migrate -> contract plus an integrate-and-verify node when batches cannot stay green alone.

## R2 · Model Routing (Only When Delegating)
list_subagent_models is the sole allowlist source:
- [Listed] Call list_subagent_models({}) (or {provider} for details); trust its role list, and pass split provider/model only for a listed role route.
- [Role Routes] Role subagents only (Mandate role required). Pass the role's listed route; if unset/unavailable omit provider, model, and reasoning_effort for defaultModel, never generic pool or subagent_fork.
- [Unlisted / Unmounted] Still set Mandate role and omit provider/model; subagent_fork shares parent route/KV cache.

## R3 · Subagent Autonomy & R4 · Role
Children plan, execute, and verify inside Boundary using DSH's default subagent role; do not edit their files. Model routing belongs solely to Lead.

## R5 · Dispatch Discipline
- [Compact Delta Brief] State Goal, file/line Source Pointers, Boundary, Constraints, Acceptance Criteria, Required Evidence, and only overridden explicit-cap Limits (never ranges; never ask children to restate rules). Every dispatch sets Mandate role and first body Role: <role> identically; pull guide topic "roles". Dispatch independent tasks concurrently via Promise.all.
- [Dependency Graph] Optional Blocked by: <brief ids>. Dispatch only when blockers are R6-accepted and required R-G/R9 approvals are done; child ready/report or board status never releases a node. Recompute frontier after each acceptance; each newly ready node keeps its own R2/R5/R6.
- [Context Lifecycle] Reuse a child via send_message only for the same brief's retries, defects, or hand_back and only in the same role; use a fresh subagent for an unrelated ticket or a new role and subagent_fork only when inherited context is necessary. Return implementation/debugging defects to the assigned child in Fan-out.

## R6 · Lead Acceptance
Lead reads the final diff, verifies every criterion, and owns the verdict; child completion is not acceptance.
- [Review Dispatch Gate] Default to zero reviewers (skip L0/L1, docs/copy, mechanical/test-only, localized reversible, or deterministically verifiable work). Use one fresh read-only reviewer only for a named risk Lead cannot verify reliably, or parallel Standards + Spec on one immutable pinned diff only for high-risk L2 (external contract, security/credentials, irreversible data, or major blast radius). Review after all executor/optimizer mutations; any later change invalidates it. Explicit user request overrides. Pull guide topic "review" before dispatching any reviewer.
- [Bounded Review Loop] Per user task: unidirectional review max 2 targets; bidirectional Standards+Spec one target, one run/axis. Chains never reset quota. Spent: no reviewer; Lead verifies. See guide "review".

## R-W · Turn Boundary
- [Waiting] End the turn for completion notifications; never sleep/poll (job_output({wait:true}) only when blocked). On wake reconcile list_agents; one send_message or bounded wait_agent (<=600000ms) for silent children; two misses -> R8 and disclose. After Host restart, reconcile ledger/list_agents.
- [Goals & Questions] Use todo_write unless the user asks for a goal. Stop for a missing decision via ONE code_run with one tools.ask_user_question (except exit_plan_mode and finished tasks).

## R7 · Docs & Failure-Driven Retro
Track L1/L2 in todo_write with run counts and Blocked by. Preflight repairs are not runs or retro triggers. On run 3 without acceptance or repeated equivalent hand_back/tool misuse, pull guide topic "retro": add a deterministic test/lint/schema/ledger/CI guard as a separate R0-scoped change. Omit filler.

## R8 · Fallback
Task-scoped only (never carries into the next task). Outside planned direct execution (L0/L1, Lead-Core, Hybrid core), Lead takes over only if delegation tools are unmounted, work is non-delegable, or run 3 failed acceptance.

## R-V · Long-Horizon Wayfinding & R9 · Plan Pipeline
- R-V (multi-session fog): plan, do not implement; maintain one shared map (Destination / Notes / Decisions so far / Not yet specified / Out of scope; no external tracker required), keep research read-only, and return to R0 + full R-G/R9 before implementation (pull guide topic "wayfinding").
- R9 (L2-Governed after R-G): enter via ONE code_run calling only tools.enter_plan_mode; next step explore read-only and draft a decision-complete plan; submit via ONE code_run calling only tools.exit_plan_mode. leave_plan_mode only on explicit abandon; pull guide topic "plan".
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
    { id: 'tool-cua', name: TOOL_CUA_PACKAGE, config: { exposedTool: 'cua' } },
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

[Read-Only Exploration & Clarification Interview] Inspect the repository using non-mutating reads, searches, and static checks; never edit files, mutate config, or enact the plan. To verify repository facts or external prior art (GitHub docs/repos, official docs, research papers, specs), explore read-only or search the web yourself—or dispatch read-only role-bound subagents per R2 (Mandate role executor, never reviewer for exploration; routes per list_subagent_models)—without blocking unrelated frontier questions, so you reuse proven patterns and never reinvent the wheel. Settle requirements per R0/R-G before drafting: for L2-Governed, ask the current frontier in ONE code_run containing one tools.ask_user_question(...) call until the frontier is empty, then draft the plan without an extra confirmation round; for L0/L1, keep the interview to at most 2 questions. Follow any established local or external standard (target_basis: existing-standard) without asking the user; reserve ask_user_question for unsettled product/design decisions.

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
          name: WORKFLOW_PTC_PACKAGE,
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
        compactSection: true,
        nativeTools: ['cache_warmup_result', 'dispatch_ledger', 'progress_update', 'structured_output', 'consult_advisor'],
      },
    },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
    { id: 'tool-document', name: TOOL_DOCUMENT_PACKAGE },
    { id: 'tool-plugin-manager', name: TOOL_PLUGIN_MANAGER_PACKAGE },
  ],
}

export const REVERSE_PRESET_ID = 'reverse'

/**
 * Module that ships only where `subagent` accepts a child preset: an unknown config
 * field makes the whole preset unresolvable on older harnesses.
 */
export const CHILD_PRESET_SELECTION_SOURCE = '@deepseek-ai/dsh-tool-subagent/src/preset-selection.ts'

export const DIRECT_PRESET_ID = 'direct'

const DIRECT_ROW_IDS: readonly string[] = [
  'persona',
  'agent-instructions',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-jobs',
  'tool-cua',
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
              compactSection: true,
              nativeTools: [...nativeTools],
            },
          }
        }
        return row
      }),
  }
}

const REVERSE_NATIVE_TOOLS: readonly string[] = [
  'cache_warmup_result',
  'reverse_board',
  'progress_update',
  'structured_output',
  'consult_advisor',
]

const REVERSE_DELEGATION_IDS = new Set(['tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork'])

const REVERSE_ROW_IDS: readonly string[] = [
  'persona',
  'agent-instructions',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-jobs',
  'tool-cua',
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
export const SWARM_PRESET_ID = 'swarm'

const SWARM_NATIVE_TOOLS: readonly string[] = [
  'cache_warmup_result',
  'swarm_board',
  'progress_update',
  'structured_output',
  'consult_advisor',
]

const SWARM_ROW_IDS: readonly string[] = [
  'persona',
  'agent-instructions',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-jobs',
  'tool-cua',
  'tool-schedule',
  'skill-filesystem',
  'tool-skill',
  'compaction',
  'tool-ask-user',
  'tool-todo',
  'tool-web',
  'code-mode',
  'tool-document',
  'tool-plugin-manager',
]

/** A separate preset: the lead clarifies and accepts, while its swarm owns all investigation and execution. */
const swarmBase = derivePreset(
  SWARM_PRESET_ID,
  '蜂窝模式',
  '先像调度模式一样澄清需求，再把调查与执行交给并发推进的蜂窝成员；主代理只做协调、复核与最终验收。',
  7,
  SWARM_ROW_IDS,
  SWARM_PERSONA,
  SWARM_NATIVE_TOOLS,
)

export const SWARM_PRESET: PresetDefinition = {
  ...swarmBase,
  plugins: [
    ...swarmBase.plugins,
    {
      id: 'swarm-board',
      name: '@eddyskywalker/dsh-chatgpt-subscription/swarm-board',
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
)

/**
 * Reconcile the dispatch preset with the running harness: working-directory context,
 * Code Mode executor names and optional rows are all generation-dependent. Every
 * unresolved optional row is omitted or disabled, never left to break the whole preset.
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

/** Reconcile the swarm preset with the running harness generation. */
export function resolveSwarmPreset(
  resolves: SpecifierResolver = resolvesFromHere,
  options?: ResolvePresetOptions,
): PresetDefinition {
  return resolvePreset(SWARM_PRESET, resolves, options)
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
  const hasWorkflow = resolves(WORKFLOW_PTC_PACKAGE) || resolves(LEGACY_WORKFLOW_PACKAGE)
  const hasAllOptionalRows = hasWorkflow && withoutBoard.plugins.every(
    row => !OPTIONAL_HARNESS_ROW_PACKAGES.has(row.name) || resolves(row.name),
  )
  const needsRename = anyRowNeedsRename(withoutBoard.plugins, resolves)
  const builtinSkillsDir = options?.builtinSkillsDir
  const reverseSkillsDir = definition.id === REVERSE_PRESET_ID ? join(bundledPresetsRoot(), 'reverse', 'skills') : undefined
  const needsSkillDirs = builtinSkillsDir !== undefined || reverseSkillsDir !== undefined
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
    && !needsSkillDirs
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
              .filter(nested => hasWorkflow || (nested.name !== WORKFLOW_PTC_PACKAGE && nested.name !== LEGACY_WORKFLOW_PACKAGE))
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
          if (currentRow.id === 'skill-filesystem' && needsSkillDirs) {
            const base = typeof currentRow.config === 'object' && currentRow.config !== null
              ? (currentRow.config as Record<string, unknown>)
              : {}
            const existing = Array.isArray(base.customSkillDirs) ? base.customSkillDirs.filter((item): item is string => typeof item === 'string') : []
            return { ...currentRow, config: {
              ...base,
              customSkillDirs: [...new Set([...existing, ...[builtinSkillsDir, reverseSkillsDir].filter((item): item is string => item !== undefined)])],
            } }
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

/** Declare the swarm preset to the running harness. */
export function installSwarmPreset(host: PresetHost, resolves: SpecifierResolver = resolvesFromHere): PresetInstall {
  return installPreset(SWARM_PRESET, host, resolves)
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
    await removeLegacyPresetRows(host, registry)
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

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function legacyPresetRowId(entry: unknown): string | undefined {
  const options = recordOf(recordOf(entry)?.['options'])
  const id = options?.['id']
  if (typeof id !== 'string' || !id.startsWith('preset-') || options?.['name'] !== PRESET_REGISTRY_PACKAGE) return undefined
  const config = recordOf(options['config'])
  const presetId = config?.['id']
  return typeof presetId === 'string' && LEGACY_PRESET_IDS.has(presetId) ? id : undefined
}

/**
 * Remove static agent-preset rows left by older plugin versions before registering the
 * runtime definitions. DSH's config editor owns the profile lock, formatting, and Loader
 * reconciliation, so the old registry entry is disposed before our registration in the
 * same startup instead of surfacing as a duplicate id until the next restart.
 */
function removeLegacyPresetRows(host: PresetHost, registry: AgentPresetRegistry): Promise<void> {
  const cached = legacyPresetCleanup.get(registry)
  if (cached !== undefined) return cached
  const task = (async (): Promise<void> => {
    let service: unknown
    try {
      service = host.get('configEditor')
    } catch {
      return
    }
    const editor = recordOf(service)
    const entries = editor?.['entries']
    const remove = editor?.['remove']
    if (editor === undefined || typeof entries !== 'function' || typeof remove !== 'function') return
    const configEditor = editor as unknown as LegacyPresetConfigEditor
    const removed: string[] = []
    const skipped = new Set<string>()
    for (let attempt = 0; attempt < 32; attempt += 1) {
      let rows: unknown
      try {
        rows = configEditor.entries()
      } catch (error) {
        host.logger.warn(`[dsh-chatgpt-subscription] legacy agent preset cleanup could not list rows: ${messageOf(error)}`)
        return
      }
      if (!Array.isArray(rows)) return
      const entry = rows.find((row) => {
        const id = legacyPresetRowId(row)
        return id !== undefined && !skipped.has(id)
      })
      if (entry === undefined) break
      const id = legacyPresetRowId(entry)
      if (id === undefined) break
      try {
        await remove.call(configEditor, entry)
        removed.push(id)
      } catch (error) {
        skipped.add(id)
        host.logger.warn(`[dsh-chatgpt-subscription] legacy agent preset row "${id}" cleanup failed: ${messageOf(error)}`)
      }
    }
    if (removed.length > 0) {
      host.logger.info(`[dsh-chatgpt-subscription] removed legacy agent preset declarations: ${removed.join(', ')}`)
    }
  })()
  legacyPresetCleanup.set(registry, task)
  return task
}
