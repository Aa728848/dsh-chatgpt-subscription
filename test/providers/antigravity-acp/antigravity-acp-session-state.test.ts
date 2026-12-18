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
      await expect(store.read('session')).resolves.toMatchObject({ ...pointer, unverified: true })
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
})
