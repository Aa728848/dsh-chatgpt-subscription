import { describe, expect, it } from 'vitest'
import { mergeGrokSettings, parseGrokBuildAuthFile, parseGrokCredentials, parseGrokSettings } from '../../../src/host/providers/grok/token-store.ts'

describe('Grok credentials', () => {
  it('imports the official Grok Build auth.json map without changing it', () => {
    const credentials = parseGrokBuildAuthFile({
      'https://auth.x.ai::client': {
        key: 'access-token', auth_mode: 'oidc', refresh_token: 'refresh-token',
        expires_at: '2026-12-01T00:00:00Z', oidc_issuer: 'https://auth.x.ai',
        oidc_client_id: 'client', email: 'grok@example.test',
      },
      'xai::api_key': { key: 'api-key', auth_mode: 'api_key' },
    })
    expect(credentials).toMatchObject({ mode: 'subscription', accessToken: 'access-token', refreshToken: 'refresh-token', accountLabel: 'grok@example.test' })
    expect(credentials.expiresAt).toBe(Date.parse('2026-12-01T00:00:00Z'))
  })

  it('keeps the credential mode and never keeps the other mode token', () => {
    expect(parseGrokCredentials({ mode: 'api-key', apiKey: 'key', accessToken: 'stale' })).toMatchObject({ mode: 'api-key', apiKey: 'key', accessToken: null })
    expect(parseGrokCredentials({ mode: 'subscription', accessToken: 'token', apiKey: 'stale' })).toMatchObject({ mode: 'subscription', accessToken: 'token', apiKey: null })
  })
})

describe('Grok model settings', () => {
  it('preserves unset, explicit all-off and a named selection', () => {
    expect(parseGrokSettings({}).enabledModelIds).toBeNull()
    expect(parseGrokSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
    expect(parseGrokSettings({ enabledModelIds: ['grok-4.6'] }).enabledModelIds).toEqual(['grok-4.6'])
    expect(parseGrokSettings({ imageTools: true }).imageTools).toBe(true)
    expect(parseGrokSettings({ imageTools: 'yes' }).imageTools).toBe(false)
  })
  it('merges a patch without turning an all-off selection into unset', () => {
    const current = { enabled: true, enabledModelIds: [], contextWindowOverrides: {}, defaultReasoningEffort: null }
    expect(mergeGrokSettings(current, { enabled: false })).toMatchObject({ enabled: false, enabledModelIds: [] })
    expect(mergeGrokSettings(current, { imageTools: true })).toMatchObject({ imageTools: true })
  })
})
