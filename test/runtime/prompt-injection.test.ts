import { afterEach, describe, expect, it } from 'vitest'
import {
  installPromptInjection,
  PROMPT_INJECTION_SECTION_NAME,
  PROMPT_INJECTION_SECTION_ORDER,
  promptInjectionAllowed,
  promptInjectionSectionText,
  setPromptInjectionSettingsReader,
  type PromptInjectionSettings,
  type PromptInjectionSystemPrompt,
} from '../../src/host/runtime/prompt-injection.ts'
import * as legacyExtension from '../../src/entries/prompt-injection-extension.ts'

const disposers: Array<() => void> = []
afterEach(() => { for (const dispose of disposers.splice(0).reverse()) dispose() })

function useSettings(settings: () => PromptInjectionSettings): void {
  disposers.push(setPromptInjectionSettingsReader(settings))
}

describe('prompt injection runtime', () => {
  it('reads user-supplied text directly while enabled, without an extension registration', () => {
    let enabled = true
    let text = '  CUSTOM PROMPT  '
    useSettings(() => ({ enabled, text }))
    expect(promptInjectionSectionText()).toBe('CUSTOM PROMPT')
    text = ''
    expect(promptInjectionSectionText()).toBe('')
    text = 'CUSTOM'
    enabled = false
    expect(promptInjectionSectionText()).toBe('')
  })

  it('registers one non-interpolated section directly on the host service', () => {
    let settings: PromptInjectionSettings = { enabled: true, text: 'PROMPT' }
    useSettings(() => settings)
    let registered: Parameters<PromptInjectionSystemPrompt['section']>[0] | undefined
    let disposed = false
    disposers.push(installPromptInjection({
      systemPrompt: {
        section(section: Parameters<PromptInjectionSystemPrompt['section']>[0]) {
          registered = section
          return () => { disposed = true }
        },
      },
    }))
    expect(registered).toMatchObject({ name: PROMPT_INJECTION_SECTION_NAME, order: PROMPT_INJECTION_SECTION_ORDER, interpolate: false })
    expect(registered?.text()).toBe('PROMPT')
    settings = { enabled: true, text: 'LIVE UPDATE' }
    expect(registered?.text()).toBe('LIVE UPDATE')
    disposers.pop()?.()
    expect(disposed).toBe(true)
  })

  it('is a harmless no-op when the optional systemPrompt service is absent', () => {
    const dispose = installPromptInjection({})
    expect(() => dispose()).not.toThrow()
  })

  it('excludes by preset ID case-insensitively and by exact session ID', () => {
    useSettings(() => ({
      enabled: true, text: 'PROMPT', excludePresets: ' direct，DISPATCH ', excludeSessions: 'session-1',
    }))
    const at = (preset: string, sessionId: string) => ({ agent: { session: { id: sessionId, agentPreset: preset } } })
    expect(promptInjectionAllowed(at('Dispatch', 'session-2'))).toBe(false)
    expect(promptInjectionSectionText(at('dispatch', 'session-2'))).toBe('')
    expect(promptInjectionAllowed(at('standard', 'session-1'))).toBe(false)
    expect(promptInjectionAllowed(at('standard', 'session-2'))).toBe(true)
    expect(promptInjectionSectionText(at('standard', 'session-2'))).toBe('PROMPT')
    expect(promptInjectionAllowed({})).toBe(false)
  })

  it('uses a mounted preset service before session metadata', () => {
    useSettings(() => ({ enabled: true, text: 'PROMPT', excludePresets: 'direct' }))
    const context = {
      ctx: { get: (name: string) => name === 'agentPresets' ? { composedPreset: () => ({ id: 'direct' }) } : undefined },
      agent: { session: { id: 'session-2', agentPreset: 'dispatch' } },
    }
    expect(promptInjectionAllowed(context)).toBe(false)
  })

  it('keeps the retired extension subpath inert so an old installed bundle cannot duplicate text', () => {
    useSettings(() => ({ enabled: true, text: 'OWNED BY MAIN' }))
    const dispose = legacyExtension.registerPromptInjectionExtension({ promptText: 'LEGACY DEFAULT' })
    expect(legacyExtension.promptInjectionExtensionActive()).toBe(false)
    expect(legacyExtension.promptInjectionSectionText()).toBe('')
    expect(legacyExtension.promptInjectionBoostSectionText()).toBe('')
    expect(legacyExtension.readPromptInjectionSettings()).toEqual({ enabled: false })
    expect(legacyExtension.setPromptInjectionSettingsReader(() => ({ enabled: true, text: 'IGNORED' }))).toBeTypeOf('function')
    expect(promptInjectionSectionText()).toBe('OWNED BY MAIN')
    dispose()
  })
})
