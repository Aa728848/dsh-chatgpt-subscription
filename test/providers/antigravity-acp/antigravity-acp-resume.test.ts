/**
 * Durable ACP session resume: a second adapter must reconnect to the session the
 * first one created instead of replaying the conversation into a fresh session.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import { AntigravityAcpSessionStateStore } from '../../../src/host/providers/antigravity-acp/session-state.ts'

const SERVER = join(process.cwd(), 'test/providers/antigravity-acp/fixtures/resume-server.mjs')

interface Workspace {
  dir: string
  state: string
  log: string
  dispose(): void
}

function workspace(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), 'acp-resume-test-'))
  return {
    dir,
    state: join(dir, 'server-state.json'),
    log: join(dir, 'requests.ndjson'),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function adapterFor(space: Workspace): { adapter: AntigravityAcpAdapter; state: AntigravityAcpSessionStateStore } {
  const settings = new AntigravityAcpSettingsStore(join(space.dir, 'settings.json'))
  const state = new AntigravityAcpSessionStateStore(join(space.dir, 'pointers.json'))
  const adapter = new AntigravityAcpAdapter({
    settings,
    sessionState: state,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [SERVER, space.state, space.log],
    }),
    loadCatalog: async () => ({
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: [] }],
      synced: true,
    }),
    dormantSessionTimeoutMs: 30,
  })
  return { adapter, state }
}

function user(text: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text }] }
}

function assistant(text: string) {
  return { role: 'assistant' as const, content: [{ type: 'text' as const, text }] }
}

async function turn(adapter: AntigravityAcpAdapter, sessionId: string, messages: readonly unknown[]): Promise<string> {
  let text = ''
  for await (const chunk of adapter.stream({
    provider: 'antigravity-acp',
    model: 'gemini-4-carbon',
    sessionId,
    messages,
  } as never)) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text
}

function methods(space: Workspace): string[] {
  return readFileSync(space.log, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as { method: string }).method)
}

describe('durable ACP session resume', () => {
  it('reuses the official session from a previous adapter process', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'dsh-resume-1', [user('first')])).toBe('ok')
      const pointer = await first.state.read('dsh-resume-1')
      expect(pointer).toMatchObject({ acpSessionId: 's1', covered: 1 })
      // Let the parked session expire. Releasing the process must not discard the
      // durable pointer; the next message can still resume after the host restart.
      await new Promise((resolve) => setTimeout(resolve, 60))
      await first.adapter.dispose()

      // A second adapter gets a fresh object graph and a fresh agent process,
      // exactly as it would after a host restart.
      const second = adapterFor(space)
      const output = await turn(second.adapter, 'dsh-resume-1', [
        user('first'),
        assistant('ok'),
        user('second'),
      ])
      expect(output).toBe('ok')
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(1)
      expect(called.filter((method) => method === 'session/resume')).toHaveLength(1)
    } finally {
      space.dispose()
    }
  })

  it('falls back to a new session when the history prefix no longer matches', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'dsh-resume-2', [user('original')])).toBe('ok')
      await first.adapter.dispose()

      const second = adapterFor(space)
      expect(await turn(second.adapter, 'dsh-resume-2', [user('rewritten'), user('next')])).toBe('ok')
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(2)
      expect(called.filter((method) => method === 'session/resume')).toHaveLength(0)
    } finally {
      space.dispose()
    }
  })
})
