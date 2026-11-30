import { afterEach, describe, expect, it, vi } from 'vitest'
import { GrokLoginManager } from '../../../src/host/providers/grok/oauth.ts'
import { GrokCredentialStore, type GrokCredentials } from '../../../src/host/providers/grok/token-store.ts'

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('Grok Build device flow', () => {
  afterEach(() => { vi.useRealTimers() })
  it('starts a device code, polls once approved, and stores only the credential', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    let saved: GrokCredentials | null = null
    const backend = {
      load: async () => saved,
      save: async (value: GrokCredentials) => { saved = value },
      clear: async () => { saved = null },
    }
    const store = new GrokCredentialStore('/tmp/grok-device-test.json', backend as never)
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/.well-known/openid-configuration')) return json({
        token_endpoint: 'https://auth.x.ai/oauth2/token',
        device_authorization_endpoint: 'https://auth.x.ai/oauth2/device/code',
      })
      if (url.endsWith('/oauth2/device/code')) return json({
        device_code: 'device-secret', user_code: 'ABCD-EFGH', verification_uri_complete: 'https://accounts.x.ai/device?code=ABCD-EFGH', expires_in: 600, interval: 1,
      })
      if (url.endsWith('/oauth2/token')) return json({
        access_token: 'access-token', refresh_token: 'refresh-token', expires_in: 3600,
        id_token: 'x.' + Buffer.from(JSON.stringify({ email: 'grok@example.test' })).toString('base64url') + '.y',
      })
      throw new Error('unexpected URL ' + url)
    }) as unknown as typeof fetch
    const login = new GrokLoginManager(store)
    const started = await login.start(fetchFn)
    expect(started).toMatchObject({ state: 'pending', userCode: 'ABCD-EFGH' })
    expect(JSON.stringify(started)).not.toContain('device-secret')
    vi.advanceTimersByTime(1000)
    const completed = await login.poll(fetchFn)
    expect(completed.state).toBe('complete')
    expect(saved).toMatchObject({ mode: 'subscription', accessToken: 'access-token', refreshToken: 'refresh-token', accountLabel: 'grok@example.test' })
    expect(JSON.stringify(completed)).not.toContain('access-token')
  })
})
