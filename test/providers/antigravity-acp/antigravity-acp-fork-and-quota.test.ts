/**
 * Regression coverage for fork pointer adoption, lossy cold-replay reuse and textual quota notices.
 * Offline only: child-process fixtures and in-process AcpClient mocks, never live credentials.
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AntigravityAcpAdapter } from '../../../src/host/providers/antigravity-acp/adapter.ts'
import { AcpClient, AcpError, type AcpClientHandlers } from '../../../src/host/providers/antigravity-acp/acp-client.ts'
import { createProvider } from '../../../src/host/providers/antigravity-acp/subagent.ts'
import { AntigravityAcpSettingsStore, defaultAntigravityAcpSettings } from '../../../src/host/providers/antigravity-acp/settings.ts'
import { AntigravityAcpSessionStateStore, type AcpSessionStateStore } from '../../../src/host/providers/antigravity-acp/session-state.ts'
import type { AcpUpstreamCooldownStore } from '../../../src/host/providers/antigravity-acp/cooldown.ts'
import { sessionScope } from '../../../src/host/providers/antigravity-acp/session-identity.ts'

const SERVER = join(process.cwd(), 'test/providers/antigravity-acp/fixtures/resume-server.mjs')
const MODEL = 'gemini-4-carbon'

interface Workspace {
  dir: string
  state: string
  log: string
  pointers: string
  stateStore(): AntigravityAcpSessionStateStore
  dispose(): void
}

function workspace(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), 'acp-fork-quota-'))
  return {
    dir,
    state: join(dir, 'server-state.json'),
    log: join(dir, 'requests.ndjson'),
    pointers: join(dir, 'pointers.json'),
    stateStore: () => new AntigravityAcpSessionStateStore(join(dir, 'pointers.json')),
    dispose: () => {
      // Remove named files only, never a recursive tree delete.
      for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry))
      rmdirSync(dir)
    },
  }
}

function adapterFor(
  space: Workspace,
  env: Record<string, string> = {},
  extra: {
    state?: AcpSessionStateStore
    cooldown?: AcpUpstreamCooldownStore
    dormantSessionTimeoutMs?: number
    cwd?: string
  } = {},
) {
  const state = extra.state ?? new AntigravityAcpSessionStateStore(space.pointers)
  const adapter = new AntigravityAcpAdapter({
    settings: new AntigravityAcpSettingsStore(join(space.dir, 'settings.json')),
    sessionState: state,
    ...(extra.cooldown ? { cooldown: extra.cooldown } : {}),
    resolveLaunch: async () => ({ command: process.execPath, args: [SERVER, space.state, space.log] }),
    spawnClient: (launch, cwd, handlers) => new AcpClient({ command: launch.command, args: launch.args, cwd, env }, handlers),
    ...(extra.cwd ? { cwd: () => extra.cwd! } : {}),
    loadCatalog: async () => ({ models: [{ id: MODEL, name: 'Gemini 4 Carbon', efforts: [] }], synced: true }),
    dormantSessionTimeoutMs: extra.dormantSessionTimeoutMs ?? 30,
  })
  return { adapter, state }
}

function user(text: string) {
  return { role: 'user' as const, content: [{ type: 'text' as const, text }] }
}

function assistant(text: string) {
  return { role: 'assistant' as const, content: [{ type: 'text' as const, text }] }
}

async function streamText(
  adapter: AntigravityAcpAdapter,
  sessionId: string,
  messages: readonly unknown[],
  extra: Record<string, unknown> = {},
): Promise<{ text: string; types: string[] }> {
  let text = ''
  const types: string[] = []
  for await (const chunk of adapter.stream({
    provider: 'antigravity-acp', model: MODEL, sessionId, messages, ...extra,
  } as never)) {
    types.push(chunk.type)
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return { text, types }
}

async function turn(adapter: AntigravityAcpAdapter, sessionId: string, messages: readonly unknown[]): Promise<string> {
  return (await streamText(adapter, sessionId, messages)).text
}

function requests(space: Workspace): Array<{ method: string; params: Record<string, unknown> }> {
  if (!readdirSync(space.dir).includes('requests.ndjson')) return []
  return readFileSync(space.log, 'utf8').trim().split(/\r?\n/).filter(Boolean)
    .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> })
}

function promptTexts(space: Workspace): string[][] {
  return requests(space).filter(r => r.method === 'session/prompt')
    .map(r => (r.params.prompt as Array<{ text?: string }>).map(b => b.text ?? ''))
}

describe('Antigravity ACP textual quota notices', () => {
  it('rejects a final quota warning with reset time, keeps the settled pointer and resumes after recovery', async () => {
    const space = workspace()
    const cooldown = { remaining: async () => 0, block: vi.fn(async () => undefined) }
    try {
      const { adapter, state } = adapterFor(space, { ACP_QUOTA_AT: '2' }, { cooldown })
      try {
        expect(await turn(adapter, 'quota-sess', [user('first')])).toBe('ok')
        expect(await state.read('quota-sess')).toMatchObject({ acpSessionId: 's1', covered: 1 })

        await expect(turn(adapter, 'quota-sess', [user('first'), assistant('ok'), user('second')]))
          .rejects.toMatchObject({
            code: 'ACP_UPSTREAM_BLOCKED',
            message: expect.stringContaining('Resets in 3h5m19s'),
          })
        expect(cooldown.block).toHaveBeenCalledTimes(1)
        // Pointer survives for the post-quota turn; the in-flight marker is cleared, not stuck.
        expect(await state.read('quota-sess')).toMatchObject({ acpSessionId: 's1', covered: 1 })
        expect(await state.readPending('quota-sess')).toBeUndefined()
        expect(adapter.recovery()).toBeUndefined()
        const policy = adapter.providerRetryPolicy()
        expect(policy.mode === 'normal' && !policy.retryableCodes.includes('ACP_UPSTREAM_BLOCKED')).toBe(true)
      } finally {
        await adapter.dispose()
      }

      // Quota recovered: a fresh adapter resumes s1 and sends only the new user message.
      const recovered = adapterFor(space, {}, { cooldown })
      try {
        expect(await turn(recovered.adapter, 'quota-sess', [user('first'), assistant('ok'), user('second')])).toBe('ok')
      } finally {
        await recovered.adapter.dispose()
      }
      const called = requests(space)
      expect(called.filter(r => r.method === 'session/new')).toHaveLength(1)
      expect(called.filter(r => r.method === 'session/resume').map(r => r.params.sessionId)).toEqual(['s1'])
      expect(promptTexts(space).at(-1)).toEqual(['second'])
      expect((await recovered.state.read('quota-sess'))).toMatchObject({ acpSessionId: 's1', covered: 3 })
    } finally {
      space.dispose()
    }
  })

  it('fails compaction on a quota warning instead of yielding the warning as the summary', async () => {
    const space = workspace()
    const { adapter } = adapterFor(space, { ACP_QUOTA_AT: '1' })
    try {
      let streamed = ''
      const run = async () => {
        for await (const chunk of adapter.stream({
          provider: 'antigravity-acp', model: MODEL, sessionId: 'compact-owner',
          purpose: 'compaction',
          messages: [user('old task'), assistant('old answer'), user('Summarize the conversation')],
        } as never)) {
          if (chunk.type === 'text-delta') streamed += chunk.text
        }
      }
      await expect(run()).rejects.toMatchObject({ code: 'ACP_UPSTREAM_BLOCKED' })
      expect(streamed).not.toContain('Individual quota reached')
      expect(streamed).toBe('')
    } finally {
      await adapter.dispose()
      space.dispose()
    }
  })

  it('reports a delegated quota warning as an error result with empty output and reset time', async () => {
    const space = workspace()
    try {
      const provider = createProvider({
        settings: new AntigravityAcpSettingsStore(join(space.dir, 'settings.json')),
        resolveLaunch: async () => ({ command: process.execPath, args: [SERVER, space.state, space.log] }),
        spawnClient: (launch, cwd, handlers) => new AcpClient({
          ...launch, cwd, env: { ACP_QUOTA_AT: '1' },
        }, handlers),
      })
      const run = await provider.start({ cwd: space.dir, prompt: [{ type: 'text', text: 'run task' }] })
      try {
        await expect(run.result).resolves.toMatchObject({
          stopReason: 'error',
          output: [],
          diagnostic: expect.stringContaining('Resets in 3h5m19s'),
        })
      } finally {
        await run.dispose()
      }
    } finally {
      space.dispose()
    }
  })
})

describe('Antigravity ACP lossy replay reuse and fork takeover', () => {
  function longHistory() {
    const messages: unknown[] = []
    for (let i = 0; i < 24; i++) {
      messages.push(user(`turn-${i} ` + 'u'.repeat(6_000)))
      messages.push(assistant(`answer-${i} ` + 'a'.repeat(6_000)))
    }
    messages.push(user('CURRENT_TASK_MARKER'))
    return messages
  }

  it('persists a lossy cold replay and resumes that native session on the next process instead of replaying again', async () => {
    const space = workspace()
    const history = longHistory()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'long-sess', history)).toBe('ok')
      expect(first.adapter.recovery()).toMatchObject({ source: 'replay', outcome: 'replayed' })
      const saved = await first.state.read('long-sess')
      expect(saved).toMatchObject({ acpSessionId: 's1', covered: history.length })
      expect(promptTexts(space).at(-1)!.join('').length).toBeLessThanOrEqual(180_000)
      await first.adapter.dispose()

      const second = adapterFor(space)
      expect(await turn(second.adapter, 'long-sess', [...history, assistant('ok'), user('FOLLOW_UP_ONLY')])).toBe('ok')
      expect(second.adapter.recovery()).toMatchObject({ source: 'resume', outcome: 'restored' })
      await second.adapter.dispose()

      expect(requests(space).filter(r => r.method === 'session/new')).toHaveLength(1)
      expect(requests(space).filter(r => r.method === 'session/resume')).toHaveLength(1)
      expect(promptTexts(space).at(-1)).toEqual(['FOLLOW_UP_ONLY'])
    } finally {
      space.dispose()
    }
  })

  it('reuses a parked lossy session in memory on the next turn', async () => {
    const space = workspace()
    const history = longHistory()
    const { adapter } = adapterFor(space, {}, { dormantSessionTimeoutMs: 60_000 })
    try {
      expect(await turn(adapter, 'long-park', history)).toBe('ok')
      expect(await turn(adapter, 'long-park', [...history, assistant('ok'), user('NEXT_INCREMENT')])).toBe('ok')
      expect(adapter.recovery()).toMatchObject({ source: 'parked', outcome: 'restored' })
      expect(requests(space).filter(r => r.method === 'session/new')).toHaveLength(1)
      expect(promptTexts(space).at(-1)).toEqual(['NEXT_INCREMENT'])
    } finally {
      await adapter.dispose()
      space.dispose()
    }
  })

  it('lets a fork adopt a parent pointer across restarts, sends only the fork increment, and cold-starts the parent later', async () => {
    const space = workspace()
    try {
      const first = adapterFor(space)
      expect(await turn(first.adapter, 'parent', [user('first')])).toBe('ok')
      expect(await first.state.read('parent')).toMatchObject({ acpSessionId: 's1' })
      expect(typeof (await first.state.read('parent'))?.profile).toBe('string')
      await first.adapter.dispose()

      const second = adapterFor(space, {}, { dormantSessionTimeoutMs: 60_000 })
      try {
        const forkHistory = [user('first'), assistant('ok'), user('FORK_TASK')]
        expect(await turn(second.adapter, 'fork', forkHistory)).toBe('ok')
        expect(second.adapter.recovery()).toMatchObject({ source: 'resume', outcome: 'restored' })
        expect(await second.state.read('parent')).toBeUndefined()
        expect(await second.state.read('fork')).toMatchObject({ acpSessionId: 's1', covered: 3 })
        expect(promptTexts(space).at(-1)).toEqual(['FORK_TASK'])

        // The original session lost its pointer: its next turn rebuilds on a fresh native session.
        expect(await turn(second.adapter, 'parent', [user('first'), assistant('ok'), user('PARENT_TASK')])).toBe('ok')
        expect(await second.state.read('parent')).toMatchObject({ acpSessionId: 's2' })
        const lastPrompt = requests(space).filter(r => r.method === 'session/prompt').at(-1)!
        expect(lastPrompt.params.sessionId).toBe('s2')
        expect(promptTexts(space).at(-1)!.join('\n')).toContain('PARENT_TASK')
      } finally {
        await second.adapter.dispose()
      }

      // One ACP conversation never received two competing forks and was never closed out from under the fork.
      const promptsBySession = new Map<string, number>()
      for (const r of requests(space)) {
        if (r.method === 'session/prompt') {
          const sid = String(r.params.sessionId)
          promptsBySession.set(sid, (promptsBySession.get(sid) ?? 0) + 1)
        }
      }
      expect(promptsBySession.get('s1')).toBe(2)
      expect(requests(space).filter(r => r.method === 'session/new')).toHaveLength(2)
      expect(requests(space).filter(r => r.method === 'session/close' && r.params.sessionId === 's1')).toEqual([])
    } finally {
      space.dispose()
    }
  })

  it('adopts an in-memory parked parent session without closing it on the server, then lets parent cold-start', async () => {
    const space = workspace()
    const { adapter, state } = adapterFor(space, {}, { dormantSessionTimeoutMs: 60_000 })
    try {
      expect(await turn(adapter, 'parent', [user('first')])).toBe('ok')
      expect(await turn(adapter, 'fork-local', [user('first'), assistant('ok'), user('FORK_INC')])).toBe('ok')
      expect(adapter.recovery()).toMatchObject({ source: 'resume', outcome: 'restored' })
      expect(await state.read('parent')).toBeUndefined()
      expect(await state.read('fork-local')).toMatchObject({ acpSessionId: 's1', covered: 3 })
      expect(promptTexts(space).at(-1)).toEqual(['FORK_INC'])

      expect(await turn(adapter, 'parent', [user('first'), assistant('ok'), user('PARENT_AGAIN')])).toBe('ok')
      expect(await state.read('parent')).toMatchObject({ acpSessionId: 's2' })
      expect(requests(space).filter(r => r.method === 'session/new')).toHaveLength(2)
      expect(requests(space).filter(r => r.method === 'session/close' && r.params.sessionId === 's1')).toEqual([])
    } finally {
      await adapter.dispose()
      space.dispose()
    }
  })
})

interface MockAgent {
  spawns(): number
  newSessions(): string[]
  resumed(): string[]
  prompts(): Array<{ sessionId: string; text: string }>
  closed(): string[]
  adapter(state: AcpSessionStateStore): AntigravityAcpAdapter
}

function mockAgent(): MockAgent {
  let seq = 0
  const newIds: string[] = []
  const resumedIds: string[] = []
  const promptLog: Array<{ sessionId: string; text: string }> = []
  const closedIds: string[] = []
  const known = new Set<string>()
  return {
    spawns: () => seq,
    newSessions: () => [...newIds],
    resumed: () => [...resumedIds],
    prompts: () => [...promptLog],
    closed: () => [...closedIds],
    adapter(stateStore) {
      return new AntigravityAcpAdapter({
        settings: { read: async () => defaultAntigravityAcpSettings() } as unknown as AntigravityAcpSettingsStore,
        sessionState: stateStore,
        resolveLaunch: async () => ({ command: 'mock', args: [] }),
        cwd: () => process.cwd(),
        loadCatalog: async () => ({ models: [{ id: MODEL, name: 'Gemini 4 Carbon', efforts: [] }], synced: true }),
        dormantSessionTimeoutMs: 60_000,
        spawnClient: (_launch, _cwd, initialHandlers) => {
          let bound: AcpClientHandlers = initialHandlers
          let alive = true
          return {
            get alive() { return alive },
            supportsSessionClose: true,
            supportsSessionResume: true,
            supportsSessionLoad: false,
            noteAgentCapabilities() {},
            rebind(handlers: AcpClientHandlers) { bound = handlers },
            notify() {},
            async dispose() { alive = false },
            async request(method: string, params: Record<string, unknown> = {}) {
              if (method === 'initialize') {
                return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } }
              }
              if (method === 'session/new') {
                seq += 1
                const sessionId = `s${seq}`
                known.add(sessionId)
                newIds.push(sessionId)
                return { sessionId, configOptions: [] }
              }
              if (method === 'session/resume') {
                const sid = String(params.sessionId)
                if (!known.has(sid)) throw new AcpError('unknown session', -32002)
                resumedIds.push(sid)
                return {}
              }
              if (method === 'session/prompt') {
                const sid = String(params.sessionId)
                const text = (params.prompt as Array<{ text?: string }>).map(b => b.text ?? '').join('\n')
                promptLog.push({ sessionId: sid, text })
                bound.onSessionUpdate?.(sid, { sessionUpdate: 'agent_message_chunk', content: 'ok' })
                return { stopReason: 'end_turn' }
              }
              if (method === 'session/close') closedIds.push(String(params.sessionId))
              return {}
            },
          } as unknown as AcpClient
        },
      })
    },
  }
}

describe('fork adoption boundaries and concurrency (in-process mock agent)', () => {
  it('computes the same profile for two session ids in one environment and distinct profiles for different environments', () => {
    const launch = { command: '/bin/agy', args: ['acp'], version: '1.5.21' }
    const base = { model: MODEL, messages: [user('hi')] } as never
    const a = sessionScope(base, 'dsh-a', process.cwd(), launch, 1, true, 'bridge')
    const b = sessionScope(base, 'dsh-b', process.cwd(), launch, 1, true, 'bridge')
    const otherToolMode = sessionScope(base, 'dsh-b', process.cwd(), launch, 1, true, 'auto')
    const otherLaunch = sessionScope(base, 'dsh-b', process.cwd(), { ...launch, version: '1.6.0' }, 1, true, 'bridge')
    expect(a.profile).toBe(b.profile)
    expect(a.identity).not.toBe(b.identity)
    expect(a.connection).not.toBe(b.connection)
    expect(otherToolMode.profile).not.toBe(a.profile)
    expect(otherLaunch.profile).not.toBe(a.profile)
  })
  it('lets only one of several concurrent forks adopt the parent pointer while every fork succeeds', async () => {
    const space = workspace()
    const agent = mockAgent()
    const state = new AntigravityAcpSessionStateStore(space.pointers)
    const adapters = [agent.adapter(state), agent.adapter(state), agent.adapter(state), agent.adapter(state)]
    try {
      expect(await turn(adapters[0]!, 'parent', [user('first')])).toBe('ok')
      expect(agent.newSessions()).toEqual(['s1'])
      const results = await Promise.allSettled([
        turn(adapters[0]!, 'fork-1', [user('first'), assistant('ok'), user('FORK_ONE')]),
        turn(adapters[1]!, 'fork-2', [user('first'), assistant('ok'), user('FORK_TWO')]),
        turn(adapters[2]!, 'fork-3', [user('first'), assistant('ok'), user('FORK_THREE')]),
        turn(adapters[3]!, 'fork-4', [user('first'), assistant('ok'), user('FORK_FOUR')]),
      ])
      for (const result of results) {
        expect(result.status).toBe('fulfilled')
        if (result.status === 'fulfilled') expect(result.value).toBe('ok')
      }
      // Exactly one fork ran on s1; every other fork created its own native session.
      const s1Prompts = agent.prompts().filter(p => p.sessionId === 's1').map(p => p.text)
      expect(s1Prompts.filter(text => text.includes('FORK_'))).toHaveLength(1)
      const owners = [
        await state.read('fork-1'), await state.read('fork-2'),
        await state.read('fork-3'), await state.read('fork-4'),
      ].map(ref => ref?.acpSessionId)
      expect(owners.every(id => typeof id === 'string')).toBe(true)
      expect(new Set(owners).size).toBe(4)
      expect(owners).toContain('s1')
      expect(await state.read('parent')).toBeUndefined()
      // On-disk document also keeps unique acpSessionId ownership across sessions.
      const doc = JSON.parse(readFileSync(space.pointers, 'utf8')) as { sessions: Record<string, { acpSessionId: string }> }
      const ids = Object.values(doc.sessions).map(entry => entry.acpSessionId)
      expect(new Set(ids).size).toBe(ids.length)
      expect(agent.closed()).not.toContain('s1')
    } finally {
      await Promise.all(adapters.map(a => a.dispose()))
      space.dispose()
    }
  })

  it('refuses takeover when parent has a pending marker, prefix diverged, environment differs, or pointer lacks profile', async () => {
    const space = workspace()
    const agent = mockAgent()
    const store = new AntigravityAcpSessionStateStore(space.pointers)
    const adapter = agent.adapter(store)
    try {
      expect(await turn(adapter, 'parent', [user('first')])).toBe('ok')
      const basePrompts = agent.prompts().length

      // 1. Unsettled parent marker on disk. Note parent may also have a parked session in memory;
      //    close it via an adapter restart to isolate the durable-marker branch.
      await adapter.dispose()
      const freshAdapter = agent.adapter(store)
      await store.begin('parent', {
        turnId: 'uncertain', acpSessionId: 's1', cwd: process.cwd(), covered: 2,
        fingerprint: 'unknown', tools: 't', model: MODEL,
      })
      try {
        expect(await turn(freshAdapter, 'fork-busy', [user('first'), assistant('ok'), user('FORK_BUSY')])).toBe('ok')
      } finally {
        await store.settle('parent', 'uncertain', 'keep')
      }
      expect(agent.prompts().slice(basePrompts).at(-1)!.sessionId).not.toBe('s1')
      expect((await store.read('parent'))?.acpSessionId).toBe('s1')

      // 2. Different system instruction -> different profile -> cold start.
      const beforeSystem = agent.newSessions().length
      await streamText(freshAdapter, 'fork-sys', [user('first'), assistant('ok'), user('FORK_SYS')], { system: 'CUSTOM_SYSTEM' })
      expect(agent.newSessions().length).toBe(beforeSystem + 1)
      expect((await store.read('parent'))?.acpSessionId).toBe('s1')

      // 3. Prefix diverged from parent pointer.
      const beforePrefix = agent.newSessions().length
      await turn(freshAdapter, 'fork-prefix', [user('EDITED_FIRST'), assistant('ok'), user('FORK_EDIT')])
      expect(agent.newSessions().length).toBe(beforePrefix + 1)
      expect((await store.read('parent'))?.acpSessionId).toBe('s1')

      // 4. Legacy pointer without profile is not adopted by forks, but still resumes its own session.
      const raw = JSON.parse(readFileSync(space.pointers, 'utf8')) as {
        version: number
        sessions: Record<string, Record<string, unknown>>
        pending: Record<string, unknown>
      }
      delete raw.sessions['parent']!.profile
      writeFileSync(space.pointers, JSON.stringify(raw), 'utf8')
      const beforeLegacy = agent.newSessions().length
      await turn(freshAdapter, 'fork-legacy', [user('first'), assistant('ok'), user('FORK_LEGACY')])
      expect(agent.newSessions().length).toBe(beforeLegacy + 1)
      await turn(freshAdapter, 'parent', [user('first'), assistant('ok'), user('PARENT_OWN')])
      expect(agent.newSessions().length).toBe(beforeLegacy + 1)
      expect(agent.resumed()).toContain('s1')
      await freshAdapter.dispose()
    } finally {
      space.dispose()
    }
  })
})

