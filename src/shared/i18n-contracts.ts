/**
 * Host 没有自己的 locale 服务：浏览器决定语言再回传。两端必须共用同一套
 * 归一化规则，因此放在无依赖的共享模块。
 */

export const SUPPORTED_LOCALES = ['zh', 'en', 'ru'] as const

export type LocaleId = (typeof SUPPORTED_LOCALES)[number]

/**
 * 默认 `zh`：从未同步过 locale 的安装在升级后保持原有中文文案，不会静默
 * 切换语言。
 */
export const DEFAULT_LOCALE: LocaleId = 'zh'

/**
 * 把 BCP 47 标签归一到受支持语言：`zh-CN`/`zh_TW`/`ZH` 均为 `zh`，
 * `ru-RU` 为 `ru`；不支持或缺失时回退 `DEFAULT_LOCALE`，不因语言提示
 * 让请求失败。
 */
export function normalizeLocale(tag: unknown): LocaleId {
  if (typeof tag !== 'string') return DEFAULT_LOCALE
  const base = tag.trim().toLowerCase().split(/[-_]/)[0]
  const match = SUPPORTED_LOCALES.find((id) => id === base)
  return match ?? DEFAULT_LOCALE
}
