/** Prompt-injection runtime owned by the main plugin; independent extensions are no longer required. */

import { parsePromptInjectionIdList } from '../../shared/prompt-injection.ts'

export const PROMPT_INJECTION_SECTION_NAME = 'dsh-chatgpt-subscription:prompt-injection'
export const PROMPT_INJECTION_SECTION_ORDER = -100000

export interface PromptInjectionSettings {
  readonly enabled: boolean
  readonly text?: string | undefined
  /** Comma-separated preset IDs (case-insensitive); empty excludes none. */
  readonly excludePresets?: string | undefined
  /** Comma-separated session IDs (exact match); empty excludes none. */
  readonly excludeSessions?: string | undefined
}

export interface PromptInjectionContextLike {
  readonly agent?: unknown
  readonly session?: unknown
  readonly sessionId?: unknown
  readonly ctx?: unknown
}

export interface PromptInjectionSystemPrompt {
  section(section: {
    readonly name: string
    readonly order: number
    readonly interpolate?: boolean
    readonly text: (context?: PromptInjectionContextLike) => string
  }): () => void
}

export interface PromptInjectionHostContext {
  readonly systemPrompt?: unknown
  get?(name: string): unknown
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

/** Follow the host's identification order: mounted preset, selection event, projection, then session header. */
export function sessionAgentPreset(context: PromptInjectionContextLike | undefined): string {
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

/** Exclude by preset ID or exact session ID; an unidentifiable preset is conservatively excluded. */
export function promptInjectionAllowed(context?: PromptInjectionContextLike): boolean {
  const settings = readPromptInjectionSettings()
  if (!settings.enabled) return false
  const excludedPresets = parsePromptInjectionIdList(settings.excludePresets).map((entry) => entry.toLowerCase())
  if (excludedPresets.length > 0) {
    const preset = sessionAgentPreset(context).trim().toLowerCase()
    if (preset === '' || excludedPresets.includes(preset)) return false
  }
  const sessionId = sessionIdOf(context)
  if (sessionId !== '' && parsePromptInjectionIdList(settings.excludeSessions).includes(sessionId)) return false
  return true
}

interface PromptInjectionState {
  reader?: () => PromptInjectionSettings
}

const PROMPT_INJECTION_SLOT = Symbol.for('dsh-chatgpt-subscription.prompt-injection-settings')

function promptInjectionState(): PromptInjectionState {
  const holder = globalThis as unknown as Record<symbol, unknown>
  const existing = holder[PROMPT_INJECTION_SLOT] as PromptInjectionState | undefined
  if (existing !== undefined && typeof existing === 'object') return existing
  const created: PromptInjectionState = {}
  holder[PROMPT_INJECTION_SLOT] = created
  return created
}

export function setPromptInjectionSettingsReader(reader: () => PromptInjectionSettings): () => void {
  const state = promptInjectionState()
  state.reader = reader
  return () => { if (state.reader === reader) state.reader = undefined }
}

export function readPromptInjectionSettings(): PromptInjectionSettings {
  const reader = promptInjectionState().reader
  if (reader === undefined) return { enabled: false }
  try {
    return reader()
  } catch {
    return { enabled: false }
  }
}

/** Returns only user-supplied text when enabled and not excluded. */
export function promptInjectionSectionText(context?: PromptInjectionContextLike): string {
  if (!promptInjectionAllowed(context)) return ''
  const text = readPromptInjectionSettings().text
  return typeof text === 'string' ? text.trim() : ''
}

function systemPromptOf(ctx: PromptInjectionHostContext): PromptInjectionSystemPrompt | undefined {
  let candidate: unknown
  if (typeof ctx.get === 'function') {
    try { candidate = ctx.get('systemPrompt') } catch { candidate = undefined }
  }
  if (candidate === undefined) {
    try { candidate = ctx.systemPrompt } catch { candidate = undefined }
  }
  return recordOf(candidate) !== undefined && typeof (candidate as { section?: unknown }).section === 'function'
    ? candidate as PromptInjectionSystemPrompt
    : undefined
}

/** Mount the plugin's single prompt section; the optional host service makes this a no-op when absent. */
export function installPromptInjection(ctx: PromptInjectionHostContext): () => void {
  const systemPrompt = systemPromptOf(ctx)
  if (systemPrompt === undefined) return () => undefined
  return systemPrompt.section({
    name: PROMPT_INJECTION_SECTION_NAME,
    order: PROMPT_INJECTION_SECTION_ORDER,
    interpolate: false,
    text: (context?: PromptInjectionContextLike): string => promptInjectionSectionText(context),
  })
}
