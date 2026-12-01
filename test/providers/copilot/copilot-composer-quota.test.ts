import { describe, expect, it } from 'vitest'
import type { CopilotWebStatus } from '../../../src/shared/copilot-contracts.ts'
import { selectCopilotFacts } from '../../../src/client/providers/copilot/CopilotComposerQuota.tsx'

function statusWith(percentUsed: number, authenticated = true): CopilotWebStatus {
  return {
    authenticated,
    accounts: [{
      id: 'a1', alias: 'octocat', login: 'octocat', authStatus: 'valid', isPrimary: true,
      authKind: 'oauth',
      quota: { windows: [{ label: 'Premium requests', usedPercent: percentUsed, resetsAt: null }], fetchedAt: 1 },
    }],
  } as unknown as CopilotWebStatus
}

describe('Copilot composer badge', () => {
  it('shows what is left and grades the remaining share', () => {
    // 3% used leaves 97% -> healthy; 96% used leaves 4% -> danger.
    expect(selectCopilotFacts(statusWith(3))?.level).toBe('normal')
    expect(selectCopilotFacts(statusWith(96))?.level).toBe('danger')
    expect(selectCopilotFacts(statusWith(96))?.text).toBe('4%')
  })

  it('renders nothing when no account has been read', () => {
    expect(selectCopilotFacts(statusWith(3, false))).toBeNull()
    expect(selectCopilotFacts(null)).toBeNull()
  })
})
