/** Durable upstream cooldown: no credential, no transcript, just a timestamp. */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AntigravityAcpUpstreamCooldownStore,
  UPSTREAM_COOLDOWN_MS,
} from '../../../src/host/providers/antigravity-acp/cooldown.ts'

describe('upstream cooldown', () => {
  it('persists one cooldown across store instances and expires by time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-cooldown-test-'))
    try {
      let now = 1_000
      const file = join(dir, 'cooldown.json')
      const first = new AntigravityAcpUpstreamCooldownStore(file, () => now)
      expect(await first.remaining()).toBe(0)
      await first.block()
      expect(await first.remaining()).toBe(UPSTREAM_COOLDOWN_MS)

      const second = new AntigravityAcpUpstreamCooldownStore(file, () => now)
      expect(await second.remaining()).toBe(UPSTREAM_COOLDOWN_MS)
      now += UPSTREAM_COOLDOWN_MS + 1
      expect(await second.remaining()).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
