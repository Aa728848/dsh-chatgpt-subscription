import { describe, expect, it, vi } from 'vitest'
import { COPILOT_MAX_POLL_MISSES, CopilotLoginManager } from '../../../src/host/providers/copilot/oauth.ts'
import { jsonResponse, queuedFetch } from './copilot-test-helpers.ts'
import { t } from '../../../src/host/common/i18n/index.ts'

const DEVICE = { device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }

function facts(): Array<() => Response> {
  return [
    () => jsonResponse({ login: 'octocat' }),
    () => jsonResponse({ copilot_plan: 'individual', access_type_sku: 'individual', quota_snapshots: {} }),
  ]
}

describe('Copilot device flow', () => {
  it('walks pending → complete and hands the token to the pool', async () => {
    const { fetchFn } = queuedFetch([
      () => jsonResponse(DEVICE),
      () => jsonResponse({ error: 'authorization_pending' }),
      () => jsonResponse({ error: 'slow_down' }),
      () => jsonResponse({ access_token: 'ghu_live' }),
      ...facts(),
    ])
    const onComplete = vi.fn()
    const manager = new CopilotLoginManager({ fetchFn, now: () => 1_000, sleep: async () => {}, onComplete })
    const started = await manager.start()
    expect(started.status).toBe('pending')
    expect(started.userCode).toBe('ABCD-1234')
    expect((await manager.step()).status).toBe('pending')
    expect((await manager.step()).status).toBe('pending') // slow_down keeps it alive
    const done = await manager.step()
    expect(done.status).toBe('complete')
    expect(done.login).toBe('octocat')
    expect(done.plan).toBe('Pro')
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('fails after five consecutive transport misses, and not before', async () => {
    const answers = [() => jsonResponse(DEVICE)]
    for (let index = 0; index < COPILOT_MAX_POLL_MISSES; index += 1) {
      answers.push(() => { throw new Error('network down') })
    }
    const { fetchFn } = queuedFetch(answers)
    const manager = new CopilotLoginManager({ fetchFn, now: () => 1_000, sleep: async () => {} })
    await manager.start()
    for (let index = 0; index < COPILOT_MAX_POLL_MISSES - 1; index += 1) {
      const state = await manager.step()
      expect(state.status).toBe('pending')
      expect(state.misses).toBe(index + 1)
    }
    const failed = await manager.step()
    expect(failed.status).toBe('error')
    expect(failed.misses).toBe(COPILOT_MAX_POLL_MISSES)
    expect(failed.error).toContain('network down')
  })

  it('fails on a declined sign-in and on an expired code', async () => {
    const declined = queuedFetch([() => jsonResponse(DEVICE), () => jsonResponse({ error: 'access_denied' })])
    const manager = new CopilotLoginManager({ fetchFn: declined.fetchFn, now: () => 1_000, sleep: async () => {} })
    await manager.start()
    const denied = await manager.step()
    expect(denied.status).toBe('error')
    expect(denied.error).toBe(t('copilot.signInDenied'))

    const expiring = queuedFetch([() => jsonResponse({ ...DEVICE, expires_in: 0 })])
    const second = new CopilotLoginManager({ fetchFn: expiring.fetchFn, now: () => 2_000, sleep: async () => {} })
    const started = await second.start()
    expect(started.expiresAt).toBe(2_000)
    const expired = await second.step()
    expect(expired.status).toBe('error')
    expect(expired.error).toBe(t('copilot.signInExpired'))
  })

  it('reports no subscription instead of a transport error', async () => {
    const { fetchFn } = queuedFetch([
      () => jsonResponse(DEVICE),
      () => jsonResponse({ access_token: 'ghu_live' }),
      () => jsonResponse({ login: 'octocat' }),
      () => jsonResponse({ message: 'no copilot' }, 403),
    ])
    const manager = new CopilotLoginManager({ fetchFn, now: () => 1_000, sleep: async () => {} })
    await manager.start()
    const failed = await manager.step()
    expect(failed.status).toBe('error')
    expect(failed.error).toContain('no Copilot subscription')
  })
})
