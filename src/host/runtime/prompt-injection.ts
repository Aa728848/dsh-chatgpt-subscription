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
  /** 逗号分隔的预设 ID（大小写不敏感），为空表示不排除。 */
  readonly excludePresets?: string | undefined
  /** 逗号分隔的会话 ID（精确匹配），为空表示不排除。 */
  readonly excludeSessions?: string | undefined
}

export interface PromptInjectionContextLike {
  readonly agent?: unknown
  readonly session?: unknown
  readonly sessionId?: unknown
  readonly ctx?: unknown
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function presetLabel(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  const record = recordOf(value)
  if (record === undefined) return ''
  if (typeof record.id === 'string' && record.id.trim() !== '') return record.id.trim()
  if (typeof record.name === 'string' && record.name.trim() !== '') return record.name.trim()
  return ''
}

function eventList(session: Record<string, unknown> | undefined): readonly unknown[] {
  if (session === undefined) return []
  try {
    if (typeof session.snapshotEvents === 'function') {
      const events = (session.snapshotEvents as () => unknown)()
      if (Array.isArray(events)) return events
    }
  } catch { /* unavailable context */ }
  return Array.isArray(session.events) ? session.events : []
}

/** 尽量按 dsh-purge 的 sessionAgentPreset 口径：mounted preset → 选择事件 → projection → header。 */
function sessionAgentPreset(context: PromptInjectionContextLike | undefined): string {
  const agent = recordOf(context?.agent)
  const ctx = recordOf(agent?.ctx) ?? recordOf(context?.ctx)
  if (ctx !== undefined) {
    try {
      const presets = typeof ctx.get === 'function' ? (ctx.get as (name: string) => unknown)('agentPresets') : ctx.agentPresets
      const service = recordOf(presets)
      if (service !== undefined && typeof service.composedPreset === 'function') {
        const mounted = presetLabel((service.composedPreset as (value: unknown) => unknown)(ctx))
        if (mounted !== '') return mounted
      }
    } catch { /* unavailable context */ }
  }
  const session = recordOf(agent?.session) ?? recordOf(context?.session)
  if (session !== undefined) {
    for (const raw of eventList(session)) {
      const event = recordOf(raw)
      if (event?.type !== 'agent-preset/selected') continue
      const data = recordOf(event.data)
      const name = presetLabel(data?.agentPreset ?? data?.preset ?? data?.name)
      if (name !== '') return name
    }
    const projected = presetLabel(recordOf(session.projectionValues)?.agentPreset)
    if (projected !== '') return projected
    const headerPreset = presetLabel(session.agentPreset)
    if (headerPreset !== '') return headerPreset
    const fromHeader = presetLabel(recordOf(session.header)?.agentPreset)
    if (fromHeader !== '') return fromHeader
  }
  return ''
}

function sessionIdOf(context: PromptInjectionContextLike | undefined): string {
  const agent = recordOf(context?.agent)
  const session = recordOf(agent?.session) ?? recordOf(context?.session)
  const id = session?.id ?? context?.sessionId
  return typeof id === 'string' ? id.trim() : ''
}

function excludedIds(raw: string | undefined): string[] {
  if (typeof raw !== 'string') return []
  return raw.split(/[,，\n\r]+/).map((entry) => entry.trim()).filter((entry) => entry !== '')
}

/** 依 dsh-purge 口径：按预设 ID / 会话 ID 排除；有预设排除项但无法识别预设时保守不注入。 */
export function promptInjectionAllowed(context?: PromptInjectionContextLike): boolean {
  const settings = readPromptInjectionSettings()
  if (!settings.enabled) return false
  const excludedPresets = excludedIds(settings.excludePresets).map((entry) => entry.toLowerCase())
  if (excludedPresets.length > 0) {
    const preset = sessionAgentPreset(context).trim().toLowerCase()
    if (preset === '' || excludedPresets.includes(preset)) return false
  }
  const sessionId = sessionIdOf(context)
  if (sessionId !== '' && excludedIds(settings.excludeSessions).includes(sessionId)) return false
  return true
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
export function promptInjectionSectionText(context?: PromptInjectionContextLike): string {
  const state = promptInjectionState()
  const settings = readPromptInjectionSettings()
  if (!promptInjectionAllowed(context) || state.texts === undefined) return ''
  const custom = typeof settings.text === 'string' ? settings.text.trim() : ''
  return custom === '' ? state.texts.promptText : custom
}

/** 尾部 boost 段：只在提示词注入启用且未被排除时返回。 */
export function promptInjectionBoostSectionText(context?: PromptInjectionContextLike): string {
  return promptInjectionAllowed(context) ? promptInjectionState().texts?.boostText ?? '' : ''
}
