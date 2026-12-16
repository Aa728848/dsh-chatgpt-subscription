import { afterEach, describe, expect, it } from 'vitest'
import { promptInjectionAllowed, promptInjectionExtensionActive, promptInjectionSectionText, promptInjectionBoostSectionText, readPromptInjectionExtension, registerPromptInjectionExtension, setPromptInjectionSettingsReader } from '../../src/host/runtime/prompt-injection.ts'

describe('prompt injection bridge', () => {
  it('returns the default prompt and boost only while enabled and the extension is registered', () => {
    expect(promptInjectionExtensionActive()).toBe(false)
    expect(promptInjectionSectionText()).toBe('')
    const dispose = registerPromptInjectionExtension({ promptText: 'BASE', boostText: 'BOOST' })
    const disposeReader = setPromptInjectionSettingsReader(() => ({ enabled: true, text: '' }))
    try {
      expect(promptInjectionExtensionActive()).toBe(true)
      expect(readPromptInjectionExtension()).toEqual({ promptText: 'BASE', boostText: 'BOOST' })
      expect(promptInjectionSectionText()).toBe('BASE')
      expect(promptInjectionBoostSectionText()).toBe('BOOST')
    } finally { disposeReader(); dispose() }
    expect(promptInjectionExtensionActive()).toBe(false)
  })

  it('uses a non-empty custom prompt and disables both sections when the switch is off', () => {
    const dispose = registerPromptInjectionExtension({ promptText: 'BASE', boostText: 'BOOST' })
    let enabled = true
    const disposeReader = setPromptInjectionSettingsReader(() => ({ enabled, text: 'CUSTOM' }))
    try {
      expect(promptInjectionSectionText()).toBe('CUSTOM')
      enabled = false
      expect(promptInjectionSectionText()).toBe('')
      expect(promptInjectionBoostSectionText()).toBe('')
    } finally { disposeReader(); dispose() }
  })
  it('excludes prompt injection by preset ID case-insensitively and by exact session ID', () => {
    const dispose = registerPromptInjectionExtension({ promptText: 'BASE', boostText: 'BOOST' })
    const disposeReader = setPromptInjectionSettingsReader(() => ({
      enabled: true, text: '', excludePresets: ' direct, DISPATCH ', excludeSessions: 'session-1',
    }))
    const at = (preset: string, sessionId: string) => ({ agent: { session: { id: sessionId, agentPreset: preset } } })
    try {
      expect(promptInjectionAllowed(at('Dispatch', 'session-2'))).toBe(false)
      expect(promptInjectionSectionText(at('dispatch', 'session-2'))).toBe('')
      expect(promptInjectionBoostSectionText(at('dispatch', 'session-2'))).toBe('')
      expect(promptInjectionAllowed(at('standard', 'session-1'))).toBe(false)
      expect(promptInjectionAllowed(at('standard', 'session-2'))).toBe(true)
      expect(promptInjectionSectionText(at('standard', 'session-2'))).toBe('BASE')
      expect(promptInjectionAllowed({})).toBe(false)
    } finally { disposeReader(); dispose() }
  })
})
