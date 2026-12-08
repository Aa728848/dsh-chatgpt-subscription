/**
 * 开源模型家族静态尾部纪律注入器。仅在画像命中并声明了 `disciplineText` 时注入；
 * DeepSeek V4.1 Flash 与闭源模型保持原引用，零字节改动。正文逐字节恒定。
 */
import { matchOpenModelScope } from './profiles.ts'
import { installSystemPromptTailSection } from '../event-host.ts'

/** 恒定排序值，高于所有内置分节，保证纪律段落于系统提示词末尾且跨步不触发增量更新。 */
export const OPEN_MODEL_DISCIPLINE_ORDER = 20_000

export interface OpenModelDisciplineOptions {
  readonly enabled?: () => boolean
}

/** 安装面向各开源模型家族的静态尾部纪律注入器。 */
export function installOpenModelDiscipline(
  ctx: unknown,
  options: OpenModelDisciplineOptions = {},
): () => void {
  return installSystemPromptTailSection(ctx, {
    enabled: options.enabled,
    resolveSection: (scope, modelSelection) => {
      const matched = matchOpenModelScope(scope, modelSelection)
      if (matched === undefined) return undefined
      const { disciplineSectionName, disciplineText } = matched.profile
      if (disciplineSectionName === undefined || disciplineText === undefined) return undefined
      return {
        name: disciplineSectionName,
        order: OPEN_MODEL_DISCIPLINE_ORDER,
        text: disciplineText,
        interpolate: false,
      }
    },
  })
}
