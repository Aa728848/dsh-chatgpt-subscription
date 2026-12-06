/** MiniMax 视频渲染器身份与 `documentPreviews` 定义。字段契约保持宿主预览形状；`id` 同时是
 * keyed 槽的键，定义与正文必须使用同一个字符串。
 */

export const MINIMAX_VIDEO_PREVIEW_ID = '@eddyskywalker/dsh-chatgpt-subscription/video'

export const MINIMAX_VIDEO_EXTENSIONS = ['mp4', 'webm', 'mov', 'm4v'] as const

/** 与 `DocumentPreviewDefinition` 同形的最小面（避免为一份数据依赖宿主包）。 */
export interface MinimaxVideoPreviewDefinition {

  readonly id: string

  readonly extensions: readonly string[]
  /** 其中字节不可当文本读的后缀；**必须**是 `extensions` 的子集。 */
  readonly binaryExtensions: readonly string[]

  readonly priority: 'extension'

  readonly title: () => string

  readonly loading: 'bytes-complete'

  readonly wrap: false
}

/** 构造视频渲染器的定义。 `binaryExtensions` 与 `extensions` 用同一个数组：这四个后缀的字节都不能当文本 读，`register` 也要求前者是后者的子集。
 */
export function minimaxVideoPreviewDefinition(title: () => string): MinimaxVideoPreviewDefinition {
  return {
    id: MINIMAX_VIDEO_PREVIEW_ID,
    extensions: MINIMAX_VIDEO_EXTENSIONS,
    binaryExtensions: MINIMAX_VIDEO_EXTENSIONS,
    priority: 'extension',
    title,
    loading: 'bytes-complete',
    wrap: false,
  }
}
