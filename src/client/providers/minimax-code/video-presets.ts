/** 预设档：一张**实测合法**的「模型 × 比例 × 时长 × 分辨率」表。 - H3：4-15 秒、768P/2K；H3-Max：5-15 秒、480P/768P；Hailuo：6 或 10
 * 秒、768P/1080P； - 比例是纯文本分支，所以 `adaptive` 一律不出现（那是首帧/参考媒体的分支才会有的值）。 时长都取各模型的下界，理由与
 * `defaultDuration` 相同：第一档应当是最便宜的 一次生成。更细的组合在面板的「更多参数」里调。
 */

import {
  DEFAULT_MINIMAX_VIDEO_MODEL,
  VIDEO_MODEL_RULES,
  defaultDuration,
  defaultResolution,
  videoModelRule,
  type MinimaxVideoModel,
  type MinimaxVideoRatio,
  type MinimaxVideoResolution,
} from './video-form-rules.ts'

/** 预设档。 */
export interface VideoPreset {
  readonly id: string
  readonly model: MinimaxVideoModel
  readonly ratio: MinimaxVideoRatio | undefined
  readonly durationSeconds: number
  readonly resolution: MinimaxVideoResolution
}

/** 翻译函数的最小形状：档位标签要拼「秒」。 */
type Translate = (key: 'videoDurationUnit') => string

/** 预设档表。 `label` 是**胶囊上**那行字：只留区分三档所需的最少信息（模型 + 时长），因为 三个全名并排放在 600px 宽的面板里必然换行，换行后胶囊高低不齐，比省掉几个字
 * 难看得多。`title` 是完整参数，挂在 `title` 与 `aria-label` 上——想确认分辨率 与比例的人仍然看得到。
 */
export function videoPresets(t: Translate): readonly {
  readonly preset: VideoPreset
  readonly label: string
  readonly title: string
}[] {
  const rows: { preset: VideoPreset; label: string; title: string }[] = []
  for (const rule of VIDEO_MODEL_RULES) {
    const duration = defaultDuration(rule.model)
    const resolution = defaultResolution(rule.model)
    if (duration === undefined || resolution === undefined) continue
    // 纯文本比例：H3 家族默认 16:9，Hailuo 不给（服务端用它自己的默认）。这里
    // 统一按「16:9 会真的发出去」与否决定写不写进完整说明。
    const ratio: MinimaxVideoRatio | undefined = rule.isH3Family ? '16:9' : undefined
    const seconds = String(duration) + t('videoDurationUnit')
    rows.push({
      preset: { id: rule.model + ':' + String(duration) + ':' + resolution, model: rule.model, ratio, durationSeconds: duration, resolution },
      // 三个模型都以 MiniMax- 开头，胶囊上省掉它只丢冗余、不丢区分度。
      label: rule.model.replace(/^MiniMax-/, '') + ' · ' + seconds,
      title: rule.model + ' · ' + seconds + ' · ' + resolution + (ratio === undefined ? '' : ' · ' + ratio),
    })
  }
  return rows
}

/** 默认的一档：H3 的合法下界，也就是 `DEFAULT_MINIMAX_VIDEO_MODEL` 自己的默认值。 */
export function defaultPreset(): VideoPreset | undefined {
  const rule = videoModelRule(DEFAULT_MINIMAX_VIDEO_MODEL)
  const duration = defaultDuration(DEFAULT_MINIMAX_VIDEO_MODEL)
  const resolution = defaultResolution(DEFAULT_MINIMAX_VIDEO_MODEL)
  if (rule === undefined || duration === undefined || resolution === undefined) return undefined
  return {
    id: DEFAULT_MINIMAX_VIDEO_MODEL + ':' + String(duration) + ':' + resolution,
    model: DEFAULT_MINIMAX_VIDEO_MODEL,
    ratio: rule.isH3Family ? '16:9' : undefined,
    durationSeconds: duration,
    resolution,
  }
}

/** 当前这组参数落在哪一档上；没有一档完全吻合时返回 undefined。
 */
export function presetIdOf(values: {
  readonly model: MinimaxVideoModel
  readonly durationSeconds?: number | undefined
  readonly resolution?: MinimaxVideoResolution | undefined
}): string | undefined {
  if (values.durationSeconds === undefined) return undefined
  const match = videoPresets(() => '').find(({ preset }) =>
    preset.model === values.model
    && preset.durationSeconds === values.durationSeconds
    && preset.resolution === values.resolution)
  return match?.preset.id
}
