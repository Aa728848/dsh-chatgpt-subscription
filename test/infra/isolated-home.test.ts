import { describe, expect, it } from 'vitest'

/**
 * Every storage path falls back to `$DSH_HOME`; losing the isolated home would
 * write the developer's real profile, so this canary must stay green.
 */
describe('test isolation', () => {
  it('runs every test file against a private DSH_HOME', () => {
    const home = process.env.DSH_HOME
    expect(typeof home).toBe('string')
    expect(home).not.toBe('')
    expect(home).toContain('dsh-test-home-')
  })
})
