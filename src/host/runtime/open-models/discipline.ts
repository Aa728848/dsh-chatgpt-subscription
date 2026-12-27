/**
 * 已登记模型画像的静态尾部纪律注入器。仅在画像命中并声明了 `disciplineText` 时注入；
 * DeepSeek V4.1 Flash（走专属模块）与未登记画像的模型保持原引用，零字节改动。正文随当前状态锚开关恒定。
 */
import { CHECKPOINT_GUIDANCE, hasProgressGuidance } from '../../common/progress-guidance.ts'
import { allowsModelGuidance, type ModelScaffoldingOptions } from '../scaffolding-policy.ts'
import {
  matchOpenModelScope,
  resolveEffectiveOpenModelAnchorMode,
  type OpenModelProfile,
  type OpenModelsStateAnchorSetting,
} from './profiles.ts'
import { installSystemPromptTailSection } from '../event-host.ts'

/** 恒定排序值，高于所有内置分节，保证纪律段落于系统提示词末尾且跨步不触发增量更新。 */
export const OPEN_MODEL_DISCIPLINE_ORDER = 20_000

/** 仅当该模型实际启用状态锚时追加的指引句，避免关闭时引用不存在的尾部提醒。 */
export const OPEN_MODEL_STATE_ANCHOR_DISCIPLINE_LINE =
  'Follow `[Open-Model State Anchor]` notices on long tasks to stay aligned on the primary goal and active file paths.'

export function resolveOpenModelDisciplineText(
  profile: OpenModelProfile,
  setting: OpenModelsStateAnchorSetting = 'auto',
  enabledOverride?: boolean,
): string | undefined {
  if (profile.disciplineText === undefined) return undefined
  const activeMode = resolveEffectiveOpenModelAnchorMode(profile, setting, enabledOverride)
  if (activeMode === 'off') return profile.disciplineText
  return `${profile.disciplineText}\n\n${OPEN_MODEL_STATE_ANCHOR_DISCIPLINE_LINE}`
}

export interface OpenModelDisciplineOptions extends ModelScaffoldingOptions {
  readonly enabled?: () => boolean
  readonly stateAnchorMode?: OpenModelsStateAnchorSetting | (() => OpenModelsStateAnchorSetting)
  readonly stateAnchorEnabledOverride?: boolean
}

function readMode(
  option: OpenModelDisciplineOptions['stateAnchorMode'],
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

/** 安装面向各开源模型家族的静态尾部纪律注入器。 */
export function installOpenModelDiscipline(
  ctx: unknown,
  options: OpenModelDisciplineOptions = {},
): () => void {
  return installSystemPromptTailSection(ctx, {
    enabled: options.enabled,
    resolveSection: (scope, modelSelection, sections) => {
      const matched = matchOpenModelScope(scope, modelSelection)
      if (matched === undefined || !allowsModelGuidance(options, scope, matched.route)) return undefined
      const { disciplineSectionName } = matched.profile
      const text = resolveOpenModelDisciplineText(
        matched.profile,
        readMode(options.stateAnchorMode),
        options.stateAnchorEnabledOverride,
      )
      if (disciplineSectionName === undefined || text === undefined) return undefined
      return {
        name: disciplineSectionName,
        order: OPEN_MODEL_DISCIPLINE_ORDER,
        text: matched.profile.family === 'kimi-k32-flash' && sections.some(s => hasProgressGuidance(s?.text))
          ? text.replace(CHECKPOINT_GUIDANCE + '\n', '') : text,
        interpolate: false,
      }
    },
  })
}
