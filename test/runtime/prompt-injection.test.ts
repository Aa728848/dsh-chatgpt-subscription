import { afterEach, describe, expect, it } from 'vitest'
import { promptInjectionAllowed, promptInjectionExtensionActive, promptInjectionSectionText, promptInjectionBoostSectionText, registerPromptInjectionExtension, setPromptInjectionSettingsReader } from '../../src/host/runtime/prompt-injection.ts'

describe('prompt injection bridge', () => {
  it('injects only the user-supplied text while enabled and registered', () => {
    expect(promptInjectionExtensionActive()).toBe(false)
    expect(promptInjectionSectionText()).toBe('')
    const dispose = registerPromptInjectionExtension({ promptText: 'LEGACY DEFAULT', boostText: 'LEGACY BOOST' })
    const disposeReader = setPromptInjectionSettingsReader(() => ({ enabled: true, text: '  CUSTOM PROMPT  ' }))
    try {
      expect(promptInjectionExtensionActive()).toBe(true)
      expect(promptInjectionSectionText()).toBe('CUSTOM PROMPT')
      expect(promptInjectionBoostSectionText()).toBe('')
    } finally { disposeReader(); dispose() }
    expect(promptInjectionExtensionActive()).toBe(false)
  })

  it('does not inject without user text and disables when the switch is off', () => {
    const dispose = registerPromptInjectionExtension()
    let enabled = true
    let text = ''
    const disposeReader = setPromptInjectionSettingsReader(() => ({ enabled, text }))
    try {
      expect(promptInjectionSectionText()).toBe('')
      text = 'CUSTOM'
      expect(promptInjectionSectionText()).toBe('CUSTOM')
      enabled = false
      expect(promptInjectionSectionText()).toBe('')
      expect(promptInjectionBoostSectionText()).toBe('')
    } finally { disposeReader(); dispose() }
  })

  it('excludes prompt injection by preset ID case-insensitively and by exact session ID', () => {
    const dispose = registerPromptInjectionExtension()
    const disposeReader = setPromptInjectionSettingsReader(() => ({
      enabled: true, text: 'PROMPT', excludePresets: ' direct, DISPATCH ', excludeSessions: 'session-1',
    }))
    const at = (preset: string, sessionId: string) => ({ agent: { session: { id: sessionId, agentPreset: preset } } })
    try {
      expect(promptInjectionAllowed(at('Dispatch', 'session-2'))).toBe(false)
      expect(promptInjectionSectionText(at('dispatch', 'session-2'))).toBe('')
      expect(promptInjectionAllowed(at('standard', 'session-1'))).toBe(false)
      expect(promptInjectionAllowed(at('standard', 'session-2'))).toBe(true)
      expect(promptInjectionSectionText(at('standard', 'session-2'))).toBe('PROMPT')
      expect(promptInjectionAllowed({})).toBe(false)
    } finally { disposeReader(); dispose() }
  })
})
