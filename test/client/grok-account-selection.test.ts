// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { selectGrokActiveAccount } from '../../src/client/providers/grok/useGrokSection.ts'

describe('Grok settings compatibility', () => {
  it('does not crash when a pre-pool host status has no accounts field', () => {
    expect(selectGrokActiveAccount({ providerId: 'grok' } as never)).toBeUndefined()
  })
  it('prefers the active account, then the primary account', () => {
    const accounts = [
      { id: 'a', alias: 'A', isPrimary: true, authMode: 'subscription' },
      { id: 'b', alias: 'B', isPrimary: false, authMode: 'api-key' },
    ]
    expect(selectGrokActiveAccount({ accounts, activeAccountId: 'b' } as never)?.id).toBe('b')
    expect(selectGrokActiveAccount({ accounts } as never)?.id).toBe('a')
  })
})
