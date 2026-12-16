import { describe, expect, it } from 'vitest'
import { fetchPromptInjectionExtensionStatus, parsePromptInjectionExtensionStatus, updatePromptInjectionExtension } from '../../src/client/features/progress-updates/prompt-injection-extension.ts'
import { PROMPT_INJECTION_EXTENSION_VERSION, isPromptInjectionExtensionOutdated } from '../../src/shared/prompt-injection-extension.ts'

describe('prompt injection extension client', () => {
  it('parses extension status with versions, update flag and default prompt', () => {
    expect(parsePromptInjectionExtensionStatus(null)).toBeUndefined()
    expect(parsePromptInjectionExtensionStatus({ installed: true, installedVersion: '0.1.0', latestVersion: '0.2.1', updateAvailable: true, defaultPrompt: 'DEFAULT' })).toMatchObject({ installed: true, installedVersion: '0.1.0', latestVersion: '0.2.1', updateAvailable: true, defaultPrompt: 'DEFAULT' })
    expect(isPromptInjectionExtensionOutdated('0.1.0', '0.2.1')).toBe(true)
    expect(isPromptInjectionExtensionOutdated('0.2.1', '0.2.1')).toBe(false)
  })

  it('fetches the status and posts update requests', async () => {
    const fetchImpl = (async () => ({ ok: true, json: async () => ({ ok: true, installed: true, latestVersion: PROMPT_INJECTION_EXTENSION_VERSION, updateAvailable: false }) })) as unknown as typeof fetch
    await expect(fetchPromptInjectionExtensionStatus(fetchImpl)).resolves.toMatchObject({ installed: true, latestVersion: PROMPT_INJECTION_EXTENSION_VERSION, updateAvailable: false })
    const seen: string[] = []
    const update = (async (input: string) => { seen.push(String(input)); return { ok: true, json: async () => ({ ok: true, changed: true, version: '0.2.1', restartRequired: false }) } }) as unknown as typeof fetch
    await expect(updatePromptInjectionExtension(update)).resolves.toEqual({ ok: true, changed: true, restartRequired: false, version: '0.2.1' })
    expect(seen).toEqual(['api/dsh-chatgpt-subscription/prompt-injection/extension/update'])
  })
})
