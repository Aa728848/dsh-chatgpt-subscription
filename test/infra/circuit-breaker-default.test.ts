import { describe, expect, it } from 'vitest'
import { Config } from '../../src/index.ts'
import { installReasoningCollapseGuard } from '../../src/host/runtime/reasoning-collapse-guard/index.ts'

/**
 * The reasoning-collapse guard is off by default but must stay installable:
 * wiring must not install it, and opting in must still work.
 */
describe('reasoning-collapse guard: switched off by default, kept functional', () => {
  it('resolves the config to an explicit off switch when the plugin passes none', () => {
    expect(Config({}).reasoningCollapseGuard).toBe(false)
  })

  it('still lets a deployment opt back in with its own tuning object', () => {
    expect(Config({ reasoningCollapseGuard: {} }).reasoningCollapseGuard).toEqual({})
    const tuned = { reasoningCollapseGuard: { threshold: 0.9, maxBreaksPerTurn: 1 } }
    expect(Config(tuned).reasoningCollapseGuard).toEqual(tuned.reasoningCollapseGuard)
    expect(Config({ reasoningCollapseGuard: false }).reasoningCollapseGuard).toBe(false)
  })

  it('keeps the implementation installable, so the switch is the only thing that changed', () => {
    expect(typeof installReasoningCollapseGuard).toBe('function')
    // A fake Context without an event bus reports "not installed" rather than throwing.
    expect(installReasoningCollapseGuard({} as never, {})).toBeUndefined()
  })
})
