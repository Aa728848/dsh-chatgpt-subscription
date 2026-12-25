/**
 * Durable ACP recovery state: legacy pointer migration, uncertain-turn markers and
 * the ordering rules that keep a late callback from clearing a newer turn.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AntigravityAcpSessionStateStore,
  SESSION_STATE_TTL_MS,
  SESSION_STATE_VERSION,
} from '../../../src/host/providers/antigravity-acp/session-state.ts'

interface Workspace {
  file: string
  dispose(): void
}

function workspace(): Workspace {
  const directory = mkdtempSync(join(tmpdir(), 'acp-session-state-'))
  const file = join(directory, 'state.json')
  return {
    file,
    dispose: () => {
      // The workspace owns files only. Remove each named entry, never a tree.
      for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry))
      rmdirSync(directory)
    },
  }
}

const pointer = {
  acpSessionId: 's1',
  cwd: '/workspace',
  covered: 2,
  fingerprint: 'history',
  tools: 'tools',
  model: 'model',
}

const pending = {
  turnId: 'turn-1',
  acpSessionId: 's1',
  cwd: '/workspace',
  covered: 3,
  fingerprint: 'pending-history',
  tools: 'tools',
  model: 'model',
}

describe('Antigravity ACP durable session state', () => {
  it('migrates a v1 pointer and keeps it beside a v2 uncertain-turn marker', async () => {
    const space = workspace()
    try {
      writeFileSync(space.file, JSON.stringify({ version: 1, sessions: { session: { ...pointer, updatedAt: 10 } } }), 'utf8')
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      const migrated = await store.read('session')
      expect(migrated).toMatchObject({ ...pointer, unverified: true })
      expect(migrated).not.toHaveProperty('identity')
      expect(migrated).not.toHaveProperty('lossy')
      await store.begin('session', pending)

      const reloaded = new AntigravityAcpSessionStateStore(space.file, () => 30)
      await expect(reloaded.read('session')).resolves.toMatchObject({ ...pointer, unverified: true })
      await expect(reloaded.readPending('session')).resolves.toEqual({ ...pending, startedAt: 20 })
      const document = JSON.parse(readFileSync(space.file, 'utf8')) as Record<string, unknown>
      expect(document.version).toBe(SESSION_STATE_VERSION)
      expect(document.pending).toEqual({ session: { ...pending, startedAt: 20 } })
      // The marker is metadata only: no prompt or tool payload is persisted.
      expect(Object.keys((document.pending as Record<string, unknown>).session as object).sort()).toEqual([
        'acpSessionId', 'covered', 'cwd', 'fingerprint', 'model', 'startedAt', 'tools', 'turnId',
      ])
    } finally {
      space.dispose()
    }
  })

  it('clears only the marker owned by the settling turn', async () => {
    const space = workspace()
    try {
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await store.write('session', pointer)
      await store.begin('session', pending)
      await store.settle('session', 'late-turn', 'discard')
      await expect(store.read('session')).resolves.toMatchObject(pointer)
      await expect(store.readPending('session')).resolves.toMatchObject({ turnId: 'turn-1' })
      await store.settle('session', 'turn-1')
      await expect(store.readPending('session')).resolves.toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('drops the completed pointer when its uncertain marker is corrupt', async () => {
    const space = workspace()
    try {
      writeFileSync(space.file, JSON.stringify({
        version: SESSION_STATE_VERSION,
        sessions: { session: { ...pointer, updatedAt: 10 } },
        pending: { session: { turnId: 'turn-1' } },
      }), 'utf8')
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await expect(store.read('session')).resolves.toBeUndefined()
      await expect(store.readPending('session')).resolves.toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('drops every pointer when the v2 marker table itself is unreadable', async () => {
    const space = workspace()
    try {
      writeFileSync(space.file, JSON.stringify({
        version: SESSION_STATE_VERSION,
        sessions: { session: { ...pointer, updatedAt: 10 } },
        pending: 'corrupt',
      }), 'utf8')
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await expect(store.read('session')).resolves.toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('never leaves an old pointer behind when an uncertain marker is evicted', async () => {
    const space = workspace()
    try {
      let now = 1
      const store = new AntigravityAcpSessionStateStore(space.file, () => now)
      for (let index = 0; index < 65; index += 1) {
        const id = `session-${index}`
        now += 1
        await store.write(id, { ...pointer, acpSessionId: `s${index}` })
        now += 1
        await store.begin(id, { ...pending, turnId: `turn-${index}`, acpSessionId: `s${index}` })
      }
      await expect(store.readPending('session-0')).resolves.toBeUndefined()
      await expect(store.read('session-0')).resolves.toBeUndefined()
      await expect(store.readPending('session-64')).resolves.toMatchObject({ turnId: 'turn-64' })
      await expect(store.read('session-64')).resolves.toMatchObject({ acpSessionId: 's64' })
    } finally {
      space.dispose()
    }
  })

  it('forgets pointers and markers together', async () => {
    const space = workspace()
    try {
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await store.write('session', pointer)
      await store.begin('session', pending)
      await store.clear()
      await expect(store.read('session')).resolves.toBeUndefined()
      await expect(store.readPending('session')).resolves.toBeUndefined()
      expect(existsSync(space.file)).toBe(true)
    } finally {
      space.dispose()
    }
  })

  it('rereads the same path across store instances without losing updates', async () => {
    const space = workspace()
    try {
      const first = new AntigravityAcpSessionStateStore(space.file, () => 20)
      const second = new AntigravityAcpSessionStateStore(space.file, () => 30)
      await first.write('left', { ...pointer, acpSessionId: 'left-session' })
      await second.write('right', { ...pointer, acpSessionId: 'right-session' })
      await first.write('left', { ...pointer, acpSessionId: 'left-session', model: 'updated-model' })
      await second.begin('right', { ...pending, turnId: 'right-turn', acpSessionId: 'right-session' })

      await expect(first.read('right')).resolves.toMatchObject({ acpSessionId: 'right-session', updatedAt: 30 })
      await expect(first.read('left')).resolves.toMatchObject({ model: 'updated-model' })
      await expect(first.readPending('right')).resolves.toMatchObject({ turnId: 'right-turn', startedAt: 30 })

      // A third writer using an older instance must not erase the newer marker.
      await first.write('left', { ...pointer, acpSessionId: 'left-session', model: 'later-model' })
      const reloaded = new AntigravityAcpSessionStateStore(space.file, () => 40)
      await expect(reloaded.readPending('right')).resolves.toEqual({ ...pending, turnId: 'right-turn', acpSessionId: 'right-session', startedAt: 30 })
      await expect(reloaded.read('left')).resolves.toMatchObject({ model: 'later-model', updatedAt: 20 })
    } finally {
      space.dispose()
    }
  })

  it('does not let a stale writer resurrect pointers after another instance clears state', async () => {
    const space = workspace()
    try {
      const stale = new AntigravityAcpSessionStateStore(space.file, () => 20)
      const clearer = new AntigravityAcpSessionStateStore(space.file, () => 30)
      await stale.write('session', pointer)
      await stale.begin('session', pending)
      await expect(stale.readPending('session')).resolves.toMatchObject({ turnId: 'turn-1' })

      await clearer.clear()
      await expect(stale.read('session')).resolves.toBeUndefined()
      await expect(stale.readPending('session')).resolves.toBeUndefined()
      await stale.settle('session', 'turn-1', 'keep')

      const document = JSON.parse(readFileSync(space.file, 'utf8')) as Record<string, unknown>
      expect(document.sessions).toEqual({})
      expect(document.pending).toEqual({})
      await expect(stale.read('session')).resolves.toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('keeps a replacement marker when its previous owner settles or writes late', async () => {
    const space = workspace()
    try {
      const previous = new AntigravityAcpSessionStateStore(space.file, () => 20)
      const current = new AntigravityAcpSessionStateStore(space.file, () => 30)
      await previous.write('session', pointer)
      await previous.begin('session', pending)
      await current.begin('session', { ...pending, turnId: 'turn-2', acpSessionId: 's2', fingerprint: 'newer-history' })

      await previous.settle('session', 'turn-1', 'discard')
      await expect(previous.read('session')).resolves.toMatchObject(pointer)
      await expect(previous.readPending('session')).resolves.toEqual({
        ...pending, turnId: 'turn-2', acpSessionId: 's2', fingerprint: 'newer-history', startedAt: 30,
      })

      await previous.write('session', { ...pointer, model: 'late-model' })
      await expect(previous.readPending('session')).resolves.toMatchObject({ turnId: 'turn-2', acpSessionId: 's2' })
      await expect(previous.read('session')).resolves.toMatchObject({ model: 'late-model', updatedAt: 20 })
    } finally {
      space.dispose()
    }
  })

  it('atomically commits a matching turn to a new pointer and clears its marker', async () => {
    const space = workspace()
    try {
      let now = 20
      const store = new AntigravityAcpSessionStateStore(space.file, () => now)
      const next = { ...pointer, acpSessionId: 's2', covered: 3, fingerprint: 'committed-history', model: 'next-model' }
      await store.write('session', { ...pointer, identity: 'previous-identity' })
      await store.begin('session', { ...pending, turnId: 'turn-2', acpSessionId: 's2', identity: 'next-identity' })
      now = 40

      await expect(store.commit('session', 'turn-2', { ...next, identity: 'next-identity', lossy: true })).resolves.toBe(true)
      await expect(store.readPending('session')).resolves.toBeUndefined()
      await expect(store.read('session')).resolves.toEqual({
        ...next, identity: 'next-identity', lossy: true, updatedAt: 40,
      })
      const reloaded = new AntigravityAcpSessionStateStore(space.file, () => 50)
      await expect(reloaded.read('session')).resolves.toMatchObject({ acpSessionId: 's2', updatedAt: 40, lossy: true })
      const document = JSON.parse(readFileSync(space.file, 'utf8')) as Record<string, unknown>
      expect(document.version).toBe(SESSION_STATE_VERSION)
      expect(document.pending).toEqual({})
    } finally {
      space.dispose()
    }
  })

  it('refuses a stale or mismatched commit without rewriting the durable document', async () => {
    const space = workspace()
    try {
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await store.write('session', pointer)
      await store.begin('session', { ...pending, turnId: 'turn-2', acpSessionId: 's2' })
      const document = JSON.parse(readFileSync(space.file, 'utf8')) as unknown
      writeFileSync(space.file, JSON.stringify(document), 'utf8')
      const compact = readFileSync(space.file, 'utf8')

      await expect(store.commit('session', 'turn-1', { ...pointer, acpSessionId: 's2' })).resolves.toBe(false)
      await expect(store.commit('session', 'turn-2', { ...pointer, acpSessionId: 's1' })).resolves.toBe(false)
      expect(readFileSync(space.file, 'utf8')).toBe(compact)
      await expect(store.read('session')).resolves.toMatchObject({ ...pointer, updatedAt: 20 })
      await expect(store.readPending('session')).resolves.toMatchObject({ turnId: 'turn-2', acpSessionId: 's2' })
    } finally {
      space.dispose()
    }
  })

  it('refuses a commit whose pending marker is corrupt and keeps the old pointer unsafe', async () => {
    const space = workspace()
    try {
      writeFileSync(space.file, JSON.stringify({
        version: SESSION_STATE_VERSION,
        sessions: { session: { ...pointer, updatedAt: 10 } },
        pending: { session: { turnId: 'turn-1' } },
      }), 'utf8')
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await expect(store.commit('session', 'turn-1', pointer)).resolves.toBe(false)
      await expect(store.read('session')).resolves.toBeUndefined()
      await expect(store.readPending('session')).resolves.toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('conditionally deletes only the expected ACP session id and keeps the marker', async () => {
    const space = workspace()
    try {
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await store.write('session', { ...pointer, acpSessionId: 's1' })
      await store.write('session', { ...pointer, acpSessionId: 's2' })
      await store.begin('session', { ...pending, acpSessionId: 's2' })
      const document = JSON.parse(readFileSync(space.file, 'utf8')) as unknown
      writeFileSync(space.file, JSON.stringify(document), 'utf8')
      const compact = readFileSync(space.file, 'utf8')

      await store.delete('session', 's1')
      expect(readFileSync(space.file, 'utf8')).toBe(compact)
      await expect(store.read('session')).resolves.toMatchObject({ acpSessionId: 's2' })

      await store.delete('session', 's2')
      await expect(store.read('session')).resolves.toBeUndefined()
      await expect(store.readPending('session')).resolves.toMatchObject({ turnId: 'turn-1', acpSessionId: 's2' })

      await store.write('session', { ...pointer, acpSessionId: 's3' })
      await store.delete('session')
      await expect(store.read('session')).resolves.toBeUndefined()
      await expect(store.readPending('session')).resolves.toMatchObject({ turnId: 'turn-1', acpSessionId: 's2' })
    } finally {
      space.dispose()
    }
  })

  it('roundtrips isolated identity and lossy proofs without inventing fields', async () => {
    const space = workspace()
    try {
      const identityA = 'a'.repeat(64)
      const identityB = 'b'.repeat(64)
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await store.write('with-proof', { ...pointer, acpSessionId: 's1', identity: identityA, lossy: true })
      await store.write('non-lossy', { ...pointer, acpSessionId: 's2', identity: identityB, lossy: false })
      await store.begin('with-proof', { ...pending, acpSessionId: 's1', identity: identityA })

      const reloaded = new AntigravityAcpSessionStateStore(space.file, () => 30)
      await expect(reloaded.read('with-proof')).resolves.toEqual({
        ...pointer, acpSessionId: 's1', identity: identityA, lossy: true, updatedAt: 20,
      })
      await expect(reloaded.read('non-lossy')).resolves.toEqual({
        ...pointer, acpSessionId: 's2', identity: identityB, lossy: false, updatedAt: 20,
      })
      await expect(reloaded.readPending('with-proof')).resolves.toEqual({
        ...pending, acpSessionId: 's1', identity: identityA, startedAt: 20,
      })
      const document = JSON.parse(readFileSync(space.file, 'utf8')) as {
        sessions: Record<string, Record<string, unknown>>
        pending: Record<string, Record<string, unknown>>
      }
      expect(document.sessions['with-proof']).toMatchObject({ identity: identityA, lossy: true })
      expect(document.sessions['non-lossy']).toMatchObject({ identity: identityB, lossy: false })
      expect(document.pending['with-proof']).toMatchObject({ identity: identityA })
      expect(document.pending['with-proof']).not.toHaveProperty('lossy')
      expect(Object.keys(document.pending['with-proof']!).sort()).toEqual([
        'acpSessionId', 'covered', 'cwd', 'fingerprint', 'identity', 'model', 'startedAt', 'tools', 'turnId',
      ])
    } finally {
      space.dispose()
    }
  })

  it('ignores malformed optional identity and lossy fields', async () => {
    const space = workspace()
    try {
      writeFileSync(space.file, JSON.stringify({
        version: SESSION_STATE_VERSION,
        sessions: {
          malformed: { ...pointer, identity: '', lossy: 'yes', updatedAt: 10 },
          numeric: { ...pointer, identity: 42, lossy: 1, updatedAt: 10 },
        },
        pending: { malformed: { ...pending, identity: 42, startedAt: 15 } },
      }), 'utf8')
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      const malformed = await store.read('malformed')
      expect(malformed).toMatchObject({ ...pointer, updatedAt: 10 })
      expect(malformed).not.toHaveProperty('identity')
      expect(malformed).not.toHaveProperty('lossy')
      const numeric = await store.read('numeric')
      expect(numeric).toMatchObject({ ...pointer, updatedAt: 10 })
      expect(numeric).not.toHaveProperty('identity')
      expect(numeric).not.toHaveProperty('lossy')
      const pendingValue = await store.readPending('malformed')
      expect(pendingValue).toMatchObject({ ...pending, startedAt: 15 })
      expect(pendingValue).not.toHaveProperty('identity')
    } finally {
      space.dispose()
    }
  })

  it('rejects fractional, negative, and unsafe numeric fields at the durable boundary', async () => {
    const space = workspace()
    try {
      const cases: Array<{ document: unknown; dshSessionId: string }> = [
        {
          dshSessionId: 'unsafe-covered',
          document: { version: SESSION_STATE_VERSION, sessions: { 'unsafe-covered': { ...pointer, covered: Number.MAX_SAFE_INTEGER + 1, updatedAt: 10 } }, pending: {} },
        },
        {
          dshSessionId: 'fractional-updated',
          document: { version: SESSION_STATE_VERSION, sessions: { 'fractional-updated': { ...pointer, updatedAt: 10.5 } }, pending: {} },
        },
        {
          dshSessionId: 'negative-updated',
          document: { version: SESSION_STATE_VERSION, sessions: { 'negative-updated': { ...pointer, updatedAt: -1 } }, pending: {} },
        },
        {
          dshSessionId: 'unsafe-updated',
          document: { version: SESSION_STATE_VERSION, sessions: { 'unsafe-updated': { ...pointer, updatedAt: Number.MAX_SAFE_INTEGER + 1 } }, pending: {} },
        },
        {
          dshSessionId: 'session',
          document: {
            version: SESSION_STATE_VERSION,
            sessions: { session: { ...pointer, updatedAt: 10 } },
            pending: { session: { ...pending, startedAt: 15.5 } },
          },
        },
        {
          dshSessionId: 'session',
          document: {
            version: SESSION_STATE_VERSION,
            sessions: { session: { ...pointer, updatedAt: 10 } },
            pending: { session: { ...pending, covered: Number.MAX_SAFE_INTEGER + 1, startedAt: 15 } },
          },
        },
      ]
      for (const item of cases) {
        writeFileSync(space.file, JSON.stringify(item.document), 'utf8')
        const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
        await expect(store.read(item.dshSessionId)).resolves.toBeUndefined()
        if (item.dshSessionId === 'session') {
          await expect(store.readPending('session')).resolves.toBeUndefined()
        }
      }

      writeFileSync(space.file, JSON.stringify({
        version: SESSION_STATE_VERSION,
        sessions: { session: { ...pointer, covered: Number.MAX_SAFE_INTEGER, updatedAt: 0 } },
        pending: { session: { ...pending, covered: Number.MAX_SAFE_INTEGER, startedAt: 0 } },
      }), 'utf8')
      const valid = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await expect(valid.read('session')).resolves.toMatchObject({ covered: Number.MAX_SAFE_INTEGER, updatedAt: 0 })
      await expect(valid.readPending('session')).resolves.toMatchObject({ covered: Number.MAX_SAFE_INTEGER, startedAt: 0 })
    } finally {
      space.dispose()
    }
  })

  it('preserves the pointer TTL boundary on fresh reads', async () => {
    const space = workspace()
    try {
      let now = 10
      const store = new AntigravityAcpSessionStateStore(space.file, () => now)
      await store.write('session', pointer)
      now += SESSION_STATE_TTL_MS
      await expect(store.read('session')).resolves.toMatchObject(pointer)
      now += 1
      await expect(store.read('session')).resolves.toBeUndefined()
      const reloaded = new AntigravityAcpSessionStateStore(space.file, () => now)
      await expect(reloaded.read('session')).resolves.toBeUndefined()
    } finally {
      space.dispose()
    }
  })

  it('roundtrips profile, ignores malformed profile, and lists only settled unshared adoptable pointers', async () => {
    const space = workspace()
    try {
      writeFileSync(space.file, JSON.stringify({
        version: SESSION_STATE_VERSION,
        sessions: {
          parent: { ...pointer, acpSessionId: 's10', profile: 'prof-a', updatedAt: 10 },
          newer: { ...pointer, acpSessionId: 's11', profile: 'prof-a', updatedAt: 30 },
          selfPending: { ...pointer, acpSessionId: 's12', profile: 'prof-a', updatedAt: 40 },
          markerReferencesSession: { ...pointer, acpSessionId: 's13', profile: 'prof-a', updatedAt: 41 },
          duplicated: { ...pointer, acpSessionId: 's14', profile: 'prof-a', updatedAt: 42 },
          duplicatedTwin: { ...pointer, acpSessionId: 's14', profile: 'prof-a', updatedAt: 43 },
          malformed: { ...pointer, acpSessionId: 's15', profile: 42, updatedAt: 12 },
          unverified: { ...pointer, acpSessionId: 's16', unverified: true, updatedAt: 13 },
        },
        pending: {
          selfPending: { ...pending, turnId: 't1', acpSessionId: 's99', startedAt: 44 },
          otherOwner: { ...pending, turnId: 't2', acpSessionId: 's13', startedAt: 45 },
        },
      }), 'utf8')
      const store = new AntigravityAcpSessionStateStore(space.file, () => 50)
      expect(await store.read('parent')).toMatchObject({ profile: 'prof-a' })
      expect(await store.read('malformed')).not.toHaveProperty('profile')
      const list = await store.adoptable()
      // Newest first; self-pending, referenced elsewhere, duplicated, unverified and
      // malformed-profile (valid pointer, no profile field) handling is explicit.
      expect(list.map(entry => entry.dshSessionId)).toEqual(['newer', 'malformed', 'parent'])
      expect(list.find(entry => entry.dshSessionId === 'malformed')?.ref).not.toHaveProperty('profile')
    } finally {
      space.dispose()
    }
  })

  it('transfer moves a pointer atomically with a reservation marker and admits only one claimant', async () => {
    const space = workspace()
    try {
      const store = new AntigravityAcpSessionStateStore(space.file, () => 20)
      await store.write('parent', { ...pointer, profile: 'prof-a' })
      const expected = (await store.read('parent'))!
      const next = {
        acpSessionId: expected.acpSessionId, cwd: expected.cwd, covered: expected.covered,
        fingerprint: expected.fingerprint, tools: expected.tools, model: expected.model,
        identity: 'fork-identity', profile: 'prof-a',
      }
      // Stale prefix or wrong session must fail without touching the source.
      await expect(store.transfer('parent', 'fork', { ...expected, covered: 99 }, next, 'res-0')).resolves.toBe(false)
      await expect(store.transfer('parent', 'fork', expected, { ...next, acpSessionId: 'other' }, 'res-0')).resolves.toBe(false)
      expect(await store.read('parent')).toBeDefined()

      const [first, second] = await Promise.all([
        new AntigravityAcpSessionStateStore(space.file, () => 21).transfer('parent', 'fork-a', expected, { ...next }, 'res-a'),
        new AntigravityAcpSessionStateStore(space.file, () => 22).transfer('parent', 'fork-b', expected, { ...next }, 'res-b'),
      ])
      expect([first, second].filter(Boolean)).toHaveLength(1)
      const winner = first ? 'fork-a' : 'fork-b'
      const loser = first ? 'fork-b' : 'fork-a'
      expect(await store.read('parent')).toBeUndefined()
      expect(await store.read(winner)).toMatchObject({ acpSessionId: 's1', profile: 'prof-a' })
      const reservation = await store.readPending(winner)
      expect(reservation?.turnId).toMatch(/^res-/)
      expect(reservation?.acpSessionId).toBe('s1')
      // While reserved (and before begin), the winner's ACP session is not adoptable.
      expect(await store.adoptable()).toEqual([])

      // The winner's own begin() replaces the reservation and commit settles it.
      await store.begin(winner, { ...pending, turnId: 'real-turn', acpSessionId: 's1' })
      await expect(store.commit?.(winner, 'real-turn', next)).resolves.toBe(true)
      expect(await store.readPending(winner)).toBeUndefined()
      expect(await store.read(loser)).toBeUndefined()
      // An already-settled winner pointer is adoptable again once no marker references it,
      // and a settled claim clears its own marker via settle('keep').
      await store.transfer(winner, loser, (await store.read(winner))!, { ...next, acpSessionId: 's1' }, 'res-c')
      expect(await store.read(winner)).toBeUndefined()
      await store.settle(loser, 'res-c', 'keep')
      expect(await store.read(loser)).toBeDefined()
      expect(await store.readPending(loser)).toBeUndefined()
    } finally {
      space.dispose()
    }
  })
})
