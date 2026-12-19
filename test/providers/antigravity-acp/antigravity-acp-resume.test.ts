/**
 * Durable ACP session resume: a second adapter must reconnect to the session the
 * first one created instead of replaying the conversation into a fresh session.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AcpClient } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { readCatalogFrom } from '../../../src/host/providers/antigravity-acp/catalog.ts'
import { probeAuth } from '../../../src/host/providers/antigravity-acp/login.ts'
import { createProvider } from '../../../src/host/providers/antigravity-acp/subagent.ts'
import { AntigravityAcpSettingsStore } from '../../../src/host/providers/antigravity-acp/settings.ts'
import {
  AntigravityAcpSessionStateStore,
  type AcpSessionStateStore,
} from '../../../src/host/providers/antigravity-acp/session-state.ts'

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
    dispose: () => {
      // The workspace owns files only. Remove each named entry, never a tree.
      for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry))
      rmdirSync(dir)
    },
  }
}

function adapterFor(
  space: Workspace,
  env: Record<string, string> = {},
  state: AcpSessionStateStore = new AntigravityAcpSessionStateStore(join(space.dir, 'pointers.json')),
): { adapter: AntigravityAcpAdapter; state: AcpSessionStateStore } {
  const settings = new AntigravityAcpSettingsStore(join(space.dir, 'settings.json'))
  const adapter = new AntigravityAcpAdapter({
    settings,
    sessionState: state,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [SERVER, space.state, space.log],
    }),
    spawnClient: (launch, cwd, handlers) => new AcpClient({ command: launch.command, args: launch.args, cwd, env }, handlers),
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
  return requests(space).map((request) => request.method)
}

function requests(space: Workspace): Array<{ method: string; params: Record<string, unknown> }> {
  return readFileSync(space.log, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
}

function promptTexts(space: Workspace): string[][] {
  return requests(space)
    .filter((request) => request.method === 'session/prompt')
    .map((request) => (request.params.prompt as Array<{ text?: string }>).map((block) => block.text ?? ''))
}

describe('one-shot ACP sessions', () => {
  it.each([
    { name: 'catalogue', readSession: readCatalogFrom },
    { name: 'auth', readSession: probeAuth },
  ])('closes the session used by $name', async ({ readSession }) => {
    const space = workspace()
    const client = new AcpClient({ command: process.execPath, args: [SERVER, space.state, space.log], cwd: space.dir })
    try {
      await readSession(client)
      expect(methods(space)).toEqual(['initialize', 'session/new', 'session/close'])
      expect(requests(space).at(-1)?.params).toEqual({ sessionId: 's1' })
    } finally {
      await client.dispose()
      space.dispose()
    }
  })

  it('reports a delegated text 400 as a failure and retires the session', async () => {
    const space = workspace()
    const provider = createProvider({
      settings: new AntigravityAcpSettingsStore(join(space.dir, 'settings.json')),
      resolveLaunch: async () => ({ command: process.execPath, args: [SERVER, space.state, space.log] }),
      spawnClient: (launch, cwd, handlers) => new AcpClient({
        ...launch, cwd, env: { ACP_TEXT_ERROR_AT: '1' },
      }, handlers),
    })
    const run = await provider.start({ cwd: space.dir, prompt: [{ type: 'text', text: 'run task' }] })
    try {
      await expect(run.result).resolves.toMatchObject({
        stopReason: 'error', output: [], diagnostic: expect.stringContaining('INVALID_ARGUMENT (code 400)'),
      })
      expect(methods(space)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/close'])
    } finally {
      await run.dispose()
      space.dispose()
    }
  })
})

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

  it('rebuilds once before trusting a pointer written by schema v1', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'dsh-legacy', [user('first')])).toBe('ok')
      const pointer = await first.state.read('dsh-legacy')
      expect(pointer).toBeDefined()
      await first.adapter.dispose()

      const { unverified: _unverified, ...legacy } = pointer!
      writeFileSync(join(space.dir, 'pointers.json'), JSON.stringify({
        version: 1,
        sessions: { 'dsh-legacy': legacy },
      }), 'utf8')

      const second = adapterFor(space)
      expect(await turn(second.adapter, 'dsh-legacy', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'replay', outcome: 'replayed' })
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(2)
      expect(called.filter((method) => method === 'session/resume')).toHaveLength(0)
      expect(called.filter((method) => method === 'session/load')).toHaveLength(0)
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

  it('loads the durable session when resume is not advertised and never leaks replay as output', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space, { ACP_RESUME: '0', ACP_LOAD: '1' })
      expect(await turn(first.adapter, 'dsh-load-1', [user('first')])).toBe('ok')
      await first.adapter.dispose()

      const second = adapterFor(space, { ACP_RESUME: '0', ACP_LOAD: '1' })
      expect(await turn(second.adapter, 'dsh-load-1', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'load', outcome: 'restored' })
      await second.adapter.forgetConversations()
      expect(second.adapter.recovery()).toBeUndefined()
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(1)
      expect(called.filter((method) => method === 'session/resume')).toHaveLength(0)
      expect(called.filter((method) => method === 'session/load')).toHaveLength(1)
      // The restored server session already owns the answer ACP produced, so only
      // the new human request is sent.
      expect(promptTexts(space).at(-1)).toEqual(['second'])
    } finally {
      space.dispose()
    }
  })

  it('tries load on a fresh process after resume fails', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'dsh-load-2', [user('first')])).toBe('ok')
      await first.adapter.dispose()

      const second = adapterFor(space, { ACP_RESUME_FAIL: '1', ACP_LOAD: '1' })
      expect(await turn(second.adapter, 'dsh-load-2', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'load', outcome: 'restored' })
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/resume')).toHaveLength(1)
      expect(called.filter((method) => method === 'session/load')).toHaveLength(1)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(1)
    } finally {
      space.dispose()
    }
  })

  it('rejects a load that replays no history and rebuilds from DSH history', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'dsh-load-3', [user('first')])).toBe('ok')
      await first.adapter.dispose()

      const second = adapterFor(space, { ACP_RESUME: '0', ACP_LOAD: '1', ACP_LOAD_EMPTY: '1' })
      expect(await turn(second.adapter, 'dsh-load-3', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'replay', outcome: 'replayed' })
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/load')).toHaveLength(1)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(2)
      expect(promptTexts(space).at(-1)?.join('\n')).toContain('first')
      expect(promptTexts(space).at(-1)?.join('\n')).toContain('[assistant]\nok')
      expect(promptTexts(space).at(-1)?.join('\n')).toContain('second')
    } finally {
      space.dispose()
    }
  })

  it('rejects a load that replayed a different conversation', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'dsh-load-4', [user('first')])).toBe('ok')
      await first.adapter.dispose()

      const second = adapterFor(space, { ACP_RESUME: '0', ACP_LOAD: '1', ACP_LOAD_REPLAY_TEXT: 'first in another conversation' })
      expect(await turn(second.adapter, 'dsh-load-4', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'replay', outcome: 'replayed' })
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/load')).toHaveLength(1)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(2)
    } finally {
      space.dispose()
    }
  })

  it('rejects a partial load replay even when it contains the latest request', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'dsh-load-5', [user('first')])).toBe('ok')
      await first.adapter.dispose()

      const second = adapterFor(space, { ACP_RESUME: '0', ACP_LOAD: '1', ACP_LOAD_SKIP_AGENT: '1' })
      expect(await turn(second.adapter, 'dsh-load-5', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'replay', outcome: 'replayed' })
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/load')).toHaveLength(1)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(2)
    } finally {
      space.dispose()
    }
  })

  it('skips a saved pointer whose corresponding assistant message is an agy error', async () => {
    const space = workspace()
    const id = 'dsh-old-error'
    try {
      const first = adapterFor(space)
      await turn(first.adapter, id, [user('first')])
      await first.adapter.dispose()
      const second = adapterFor(space)
      const error = assistant('⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.')
      expect(await turn(second.adapter, id, [user('first'), error, user('continue')])).toBe('ok')
      await second.adapter.dispose()
      expect(methods(space)).not.toContain('session/resume')
      expect(methods(space)).not.toContain('session/load')
      expect((await second.state.read(id))?.acpSessionId).toBe('s2')
    } finally {
      space.dispose()
    }
  })

  it('discards a resumed session after agy reports a split text 400 with end_turn', async () => {
    const space = workspace()
    const id = 'dsh-text-error'
    const history = [user('first'), assistant('ok'), user('second')]
    try {
      const first = adapterFor(space)
      await turn(first.adapter, id, [user('first')])
      await first.adapter.dispose()
      const { adapter, state } = adapterFor(space, { ACP_TEXT_ERROR_AT: '2' })
      try {
        await expect(turn(adapter, id, history)).rejects.toMatchObject({
          code: 'ACP_INVALID_PARAMS', message: expect.stringContaining('INVALID_ARGUMENT (code 400)'),
        })
        const policy = adapter.providerRetryPolicy()
        expect(policy.mode === 'normal' && !policy.retryableCodes.includes('ACP_INVALID_PARAMS')).toBe(true)
        expect(adapter.recovery()).toBeUndefined()
        expect(await state.read(id)).toBeUndefined()
        expect(await state.readPending(id)).toBeUndefined()
        expect(requests(space).filter(r => r.method === 'session/close').map(r => r.params.sessionId)).toEqual(['s1'])
        expect(await turn(adapter, id, [...history, user('continue')])).toBe('ok')
      } finally {
        await adapter.dispose()
      }
      expect(requests(space).filter(r => r.method === 'session/prompt').map(r => r.params.sessionId)).toEqual(['s1', 's1', 's2'])
      expect(methods(space).filter(method => method === 'session/resume')).toHaveLength(1)
      expect(methods(space)).not.toContain('session/load')
      expect(promptTexts(space).at(-1)?.join(' ')).toContain('first')
    } finally {
      space.dispose()
    }
  })

  it('never resumes a session whose previous prompt outcome is unknown', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space, { ACP_PROMPT_CRASH_AT: '2' })
      expect(await turn(first.adapter, 'dsh-pending-1', [user('first')])).toBe('ok')
      await expect(turn(first.adapter, 'dsh-pending-1', [user('first'), assistant('ok'), user('second')])).rejects.toThrow()
      await expect(first.state.readPending('dsh-pending-1')).resolves.toMatchObject({ acpSessionId: 's1' })
      await first.adapter.dispose()

      const second = adapterFor(space)
      expect(await turn(second.adapter, 'dsh-pending-1', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'replay', outcome: 'interrupted' })
      await expect(second.state.readPending('dsh-pending-1')).resolves.toBeUndefined()
      await second.adapter.dispose()

      const called = methods(space)
      expect(called.filter((method) => method === 'session/new')).toHaveLength(2)
      expect(called.filter((method) => method === 'session/resume')).toHaveLength(0)
      expect(called.filter((method) => method === 'session/load')).toHaveLength(0)
      expect(promptTexts(space).at(-1)?.join('\n')).toContain('first')
      expect(promptTexts(space).at(-1)?.join('\n')).toContain('second')
    } finally {
      space.dispose()
    }
  })

  it('does not send a prompt when its durable marker cannot be written', async () => {
    const space = workspace()
    try {
      const state: AcpSessionStateStore = {
        read: async () => undefined,
        write: async () => undefined,
        delete: async () => undefined,
        begin: async () => { throw new Error('journal unavailable') },
        readPending: async () => undefined,
        settle: async () => undefined,
        clear: async () => undefined,
      }
      const { adapter } = adapterFor(space, {}, state)
      await expect(turn(adapter, 'dsh-pending-2', [user('first')])).rejects.toThrow('journal unavailable')
      await adapter.dispose()
      expect(methods(space)).not.toContain('session/prompt')
    } finally {
      space.dispose()
    }
  })

  it('keeps auxiliary requests out of the user conversation recovery status', async () => {
    const space = workspace()
    try {
      const { adapter, state } = adapterFor(space)
      expect(await turn(adapter, 'dsh-auxiliary', [user('first')])).toBe('ok')
      const before = adapter.recovery()
      let text = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-carbon',
        sessionId: 'dsh-auxiliary',
        purpose: 'title',
        messages: [user('first'), assistant('ok')],
      } as never)) {
        if (chunk.type === 'text-delta') text += chunk.text
      }
      expect(text).toBe('ok')
      expect(adapter.recovery()).toEqual(before)
      await adapter.dispose()
      expect(requests(space).filter(r => r.method === 'session/close').map(r => r.params.sessionId)).toEqual(['s2'])
      expect((await state.read('dsh-auxiliary'))?.acpSessionId).toBe('s1')
    } finally {
      space.dispose()
    }
  })

  it.each([
    { close: '1', fail: '0' },
    { close: '1', fail: '1' },
    { close: '0', fail: '0' },
  ])('retires auxiliary sessions before pool reuse (close=$close, fail=$fail)', async ({ close, fail }) => {
    const space = workspace()
    const { adapter } = adapterFor(space, { ACP_CLOSE: close, ACP_CLOSE_FAIL: fail, ACP_TEXT_ERROR_AT: '1' })
    const auxiliary = async () => {
      let text = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp', model: 'gemini-4-neon', purpose: 'timeline-report', messages: [user('report')],
      } as never)) {
        if (chunk.type === 'text-delta') text += chunk.text
      }
      return text
    }
    try {
      await expect(auxiliary()).rejects.toMatchObject({ code: 'ACP_INVALID_PARAMS' })
      expect(await auxiliary()).toBe('ok')
      const lifecycle = methods(space).filter(method => ['session/new', 'session/prompt', 'session/close'].includes(method))
      const sequence = ['session/new', 'session/prompt']
      if (close === '1') sequence.push('session/close')
      expect(lifecycle).toEqual([...sequence, ...sequence])
    } finally {
      await adapter.dispose()
      space.dispose()
    }
  })

  it('publishes no recovery result when rebuilding fails before the stream starts', async () => {
    const space = workspace()
    try {
      const settings = new AntigravityAcpSettingsStore(join(space.dir, 'settings.json'))
      const adapter = new AntigravityAcpAdapter({
        settings,
        sessionState: new AntigravityAcpSessionStateStore(join(space.dir, 'pointers.json')),
        resolveLaunch: async () => { throw new Error('launch unavailable') },
        loadCatalog: async () => ({ models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: [] }], synced: true }),
      })
      await expect(turn(adapter, 'dsh-failed-recovery', [user('first'), assistant('ok'), user('second')])).rejects.toThrow('launch unavailable')
      expect(adapter.recovery()).toBeUndefined()
      await adapter.dispose()
    } finally {
      space.dispose()
    }
  })
})
