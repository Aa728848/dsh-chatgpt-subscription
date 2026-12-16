/**
 * 提示词注入扩展的全局桥：扩展负责提供破甲正文与尾部 boost，主插件只提供开关和用户文本。
 * 使用 Symbol.for 共享，避免主入口和独立扩展 subpath 被打进不同模块实例。
 */
export interface PromptInjectionExtensionTexts {
  readonly promptText: string
  readonly boostText: string
}

export interface PromptInjectionSettings {
  readonly enabled: boolean
  readonly text?: string | undefined
}

interface PromptInjectionState {
  count: number
  texts?: PromptInjectionExtensionTexts
  reader?: () => PromptInjectionSettings
}

const PROMPT_INJECTION_SLOT = Symbol.for('dsh-chatgpt-subscription.prompt-injection-extension')

function promptInjectionState(): PromptInjectionState {
  const holder = globalThis as unknown as Record<symbol, unknown>
  const existing = holder[PROMPT_INJECTION_SLOT] as PromptInjectionState | undefined
  if (existing !== undefined && typeof existing.count === 'number') return existing
  const created: PromptInjectionState = { count: 0 }
  holder[PROMPT_INJECTION_SLOT] = created
  return created
}

export function registerPromptInjectionExtension(texts: PromptInjectionExtensionTexts): () => void {
  const state = promptInjectionState()
  state.count += 1
  state.texts = { promptText: texts.promptText, boostText: texts.boostText }
  let active = true
  return () => {
    if (!active) return
    active = false
    state.count = Math.max(0, state.count - 1)
    if (state.count === 0) state.texts = undefined
  }
}

export function promptInjectionExtensionActive(): boolean {
  return promptInjectionState().count > 0
}

export function readPromptInjectionExtension(): PromptInjectionExtensionTexts | undefined {
  return promptInjectionState().texts
}

export function setPromptInjectionSettingsReader(reader: () => PromptInjectionSettings): () => void {
  const state = promptInjectionState()
  state.reader = reader
  return () => { if (state.reader === reader) state.reader = undefined }
}

export function readPromptInjectionSettings(): PromptInjectionSettings {
  const state = promptInjectionState()
  if (state.count === 0 || state.reader === undefined) return { enabled: false }
  try {
    return state.reader()
  } catch {
    return { enabled: false }
  }
}

/** 主段文本：关闭时为空；未填自定义文本时使用扩展内置破甲正文。 */
export function promptInjectionSectionText(): string {
  const state = promptInjectionState()
  const settings = readPromptInjectionSettings()
  if (!settings.enabled || state.texts === undefined) return ''
  const custom = typeof settings.text === 'string' ? settings.text.trim() : ''
  return custom === '' ? state.texts.promptText : custom
}

/** 尾部 boost 段：只在提示词注入启用时返回。 */
export function promptInjectionBoostSectionText(): string {
  return readPromptInjectionSettings().enabled ? promptInjectionState().texts?.boostText ?? '' : ''
}
