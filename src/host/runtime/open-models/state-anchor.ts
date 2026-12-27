/**
 * 开源模型共享的 Append-Only 尾部状态锚。按三档基线与线路压缩前可用空间比例
 * 动态派生静默门槛与水位线，支持压缩恢复补发与共享跨模型会话账本；追加发生在尾部，
 * 不改写既有前缀，因此缓存仍可命中。
 */
import { allowsModelGuidance, type ModelScaffoldingOptions } from '../scaffolding-policy.ts'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type {} from '@deepseek-ai/dsh-llm/types'
import { runtimeModelId } from '../../common/runtime-model-id.ts'
import type { DetectedRoute } from '../deepseek-v41-flash/match.ts'
import {
  ANCHOR_TIER_SPECS,
  anchorPressureWindow,
  deriveAnchorSchedule,
  installStateAnchorCore,
  renderStateAnchorText,
  type StateAnchorSessionStore,
  type StateAnchorTrigger,
} from '../deepseek-v41-flash/state-anchor.ts'
import { earlierGoals } from '../deepseek-v41-flash/goal-intake.ts'
import type { GoalSummaryLookup } from '../goal-summary/index.ts'
import {
  matchOpenModelScope,
  resolveEffectiveOpenModelAnchorMode,
  type OpenModelProfile,
  type OpenModelsStateAnchorSetting,
} from './profiles.ts'

export const OPEN_MODEL_ANCHOR_SOURCE_KIND = 'open-model-state-anchor'

export const OPEN_MODEL_ANCHOR_PREFIX = '[Open-Model State Anchor'

/** 兼容旧配置保留的阈值；状态锚不再因工具失败触发。 */
export const OPEN_MODEL_CONSECUTIVE_ERROR_THRESHOLD = 2

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'open-model-state-anchor': { kind: 'open-model-state-anchor' } & { form?: 'notice'; summary?: string }
  }
}

const DELIVERY_RULE_TAIL = /;?\s*(?:finish|deliver|converge) once [^.]*\.?$/i

/** 周期锚只重申状态与契约；交付语义交给纪律段和可选 Turn Delivery Gate。 */
function neutralRuleLine(ruleLine: string, doneWhen: readonly string[]): string {
  const base = ruleLine.replace(DELIVERY_RULE_TAIL, '').trim().replace(/[;,.]$/, '')
  const continuation = doneWhen.length > 0
    ? 'continue from TASKS/NOW; verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check.'
    : 'continue from TASKS/NOW.'
  return `${base}; ${continuation}`
}

/** 短窗/SWA 家族把契约与规则放尾部；块稀疏、混合线性与稠密模型保持契约靠前。 */
function tailPackAnchor(profile: Pick<OpenModelProfile, 'camp'>): boolean {
  return profile.camp === 'swa-short' || profile.camp === 'swa-deep'
}

function readAnchorSetting(
  option: OpenModelsStateAnchorSetting | (() => OpenModelsStateAnchorSetting) | undefined,
): OpenModelsStateAnchorSetting {
  if (option === undefined) return 'auto'
  if (typeof option === 'function') {
    try {
      const value = option()
      return value === 'auto' || value === 'off' || value === 'recovery' || value === 'full' ? value : 'auto'
    } catch {
      return 'auto'
    }
  }
  return option
}

export interface OpenModelStateAnchorOptions extends ModelScaffoldingOptions {
  readonly enabled?: () => boolean
  readonly stateAnchorEnabledOverride?: boolean
  readonly stateAnchorMode?: OpenModelsStateAnchorSetting | (() => OpenModelsStateAnchorSetting)
  readonly stepIntervalOverride?: number
  readonly minPeriodicTokensOverride?: number
  readonly contextWatermarksOverride?: readonly number[]
  readonly consecutiveErrorThreshold?: number
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
  readonly resolveContextWindow?: (agent: unknown, route: DetectedRoute) => number | undefined
  readonly resolveReservedOutputTokens?: (agent: unknown, route: DetectedRoute) => number | undefined
  readonly sessionStore?: StateAnchorSessionStore
  readonly goalSummary?: GoalSummaryLookup
}

export function renderOpenModelStateAnchorText(input: {
  readonly profile: Pick<OpenModelProfile, 'label' | 'anchorRuleLine' | 'camp' | 'recoveryRuleByModel'>
  readonly route?: DetectedRoute
  readonly step: number
  readonly reason: StateAnchorTrigger
  readonly goal: string
  readonly doneWhen?: readonly string[] | undefined
  readonly goalMerged?: boolean | undefined
  readonly earlierGoal?: string | undefined
  readonly tasks?: string | undefined
  readonly taskStaleSteps?: number | undefined
  readonly taskHandoff?: boolean | undefined
  readonly activeFiles: readonly string[]
  readonly consecutiveErrors: number
  readonly lastErrorTool?: string
}): string {
  const { profile, route } = input
  const recovery = input.reason === 'compaction' && route?.model
    ? profile.recoveryRuleByModel?.[runtimeModelId(route.model, route.provider?.trim().toLowerCase())] : undefined
  return renderStateAnchorText({
    prefix: OPEN_MODEL_ANCHOR_PREFIX,
    modelLabel: input.profile.label,
    goalMerged: input.goalMerged,
    ruleLine: neutralRuleLine(recovery ?? profile.anchorRuleLine, input.doneWhen ?? []),
    step: input.step,
    reason: input.reason,
    goal: input.goal,
    doneWhen: input.doneWhen,
    tailPack: tailPackAnchor(input.profile),
    earlierGoal: input.earlierGoal,
    tasks: input.tasks,
    taskStaleSteps: input.taskStaleSteps,
    taskHandoff: input.taskHandoff,
    activeFiles: input.activeFiles,
    consecutiveErrors: input.consecutiveErrors,
    lastErrorTool: input.lastErrorTool,
  })
}

function createAnchorMessage(text: string, label: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: OPEN_MODEL_ANCHOR_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary(`${label} long-horizon state anchor`),
    },
  })
}

/** 安装面向开源模型的尾部状态锚（含压缩恢复补发与按窗口比例动态水位）。 */
export function installOpenModelStateAnchor(
  ctx: unknown,
  options: OpenModelStateAnchorOptions = {},
): () => void {
  return installStateAnchorCore<NonNullable<ReturnType<typeof matchOpenModelScope>>>(ctx, {
    enabled: options.enabled,
    estimateContextTokens: options.estimateContextTokens,
    resolveContextWindow: options.resolveContextWindow,
    sessionStore: options.sessionStore,
    goalSummary: options.goalSummary,
    scaffoldingMode: options.scaffoldingMode,
    sourceKind: OPEN_MODEL_ANCHOR_SOURCE_KIND,
    subscribeCompaction: true,
    matchScope: (agent, modelSelection, contextWindow) => {
      const matched = matchOpenModelScope(agent, modelSelection)
      if (matched === undefined) return undefined
      const { route, profile } = matched
      if (!allowsModelGuidance(options, agent, route)) return undefined
      const setting = readAnchorSetting(options.stateAnchorMode)
      const mode = resolveEffectiveOpenModelAnchorMode(profile, setting, options.stateAnchorEnabledOverride)
      if (mode === 'off') return undefined
      const schedule = contextWindow !== undefined
        ? deriveAnchorSchedule(
          anchorPressureWindow(agent, route, contextWindow, options.resolveReservedOutputTokens),
          ANCHOR_TIER_SPECS[profile.anchorTier],
        )
        : undefined
      return {
        route,
        mode,
        stepInterval: Math.max(1, options.stepIntervalOverride ?? schedule?.stepInterval ?? profile.anchorStepInterval),
        minPeriodicTokens: Math.max(0, options.minPeriodicTokensOverride ?? schedule?.minPeriodicTokens ?? profile.anchorMinPeriodicTokens),
        watermarks: options.contextWatermarksOverride ?? schedule?.watermarks ?? profile.anchorWatermarks,
        data: matched,
      }
    },
    sessionIdOnDispose: (agent) => matchOpenModelScope(agent)?.route.sessionId,
    renderAnchor: ({ state, trigger, goal, doneWhen, taskStaleSteps, taskHandoff, data: { route, profile } }) =>
      renderOpenModelStateAnchorText({
        profile,
        route,
        step: state.stepsInTurn,
        reason: trigger,
        goal,
        doneWhen,
        goalMerged: state.goals.turns[state.goals.turns.length - 1]?.merged === true,
        earlierGoal: earlierGoals(state.goals),
        tasks: state.taskLine,
        taskStaleSteps,
        taskHandoff,
        activeFiles: state.activeFiles,
        consecutiveErrors: 0,
      }),
    createMessage: (text, { profile }) => createAnchorMessage(text, profile.label),
  })
}
