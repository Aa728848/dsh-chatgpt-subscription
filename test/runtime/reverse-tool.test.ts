import { mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { evaluateHeartbeatWake, installReverseBoard, installStewardHeartbeat, reverseRoleGuard } from '../../src/host/runtime/reverse/index.ts'
import { apply as applyReverseBoardEntry } from '../../src/entries/reverse-board.ts'
import { clearReverseLineageCache, createReverseTool } from '../../src/host/runtime/reverse/tool.ts'
import { clearReverseStoreRegistry, findReverseRunByMember, openReverseStore, type ReverseStore } from '../../src/host/runtime/reverse/store.ts'
import { sha256Hex } from '../../src/host/runtime/reverse/ids.ts'

interface FrontierReply {
  data: {
    cell: string
    status: string
    available: number
    actions: Array<{ actionId: string }>
    activeClaims: Array<{ actionId: string; actor: string; heldByYou: boolean }>
    criteria: Array<{ id: string; text: string; required: boolean }>
    hint?: string
  }
}

const route = {
  surface: 'java', method: 'static', toolFamily: 'jadx', expectedArtifact: 'call graph',
  stopWhen: 'entry point identified', timeboxSeconds: 600, maxAttempts: 3,
}

function fakeAgent(depth: number) {
  return {
    session: { id: depth === 0 ? 'root' : 'child', header: { delegationDepth: depth } },
    ctx: { effect(run: () => (() => void) | undefined) { return run() } },
    followup: vi.fn(),
    whenIdle: vi.fn(async () => undefined),
  }
}

function heartbeatHost() {
  const listeners = new Map<string, (session: unknown, event?: unknown) => void>()
  const host = {
    get: () => undefined,
    on(event: string, listener: (session: unknown, event?: unknown) => void) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
  }
  const emit = (type: string, data = {}) => listeners.get('session/event')?.({ id: 'root' }, { type, data })
  return { host, listeners, emit }
}

describe('reverse_board mounting and planes', () => {
  let base = ''

  beforeEach(async () => {
    clearReverseStoreRegistry()
    clearReverseLineageCache()
    base = await mkdtemp(join(tmpdir(), 'dsh-reverse-tool-'))
  })

  afterEach(async () => {
    clearReverseStoreRegistry()
    clearReverseLineageCache()
    const dir = join(base, 'root')
    for (const child of ['cells', 'evidence', 'briefs']) {
      try { for (const file of await readdir(join(dir, child))) await unlink(join(dir, child, file)) } catch {  }
      try { await rmdir(join(dir, child)) } catch {  }
    }
    for (const file of ['graph.jsonl', 'claims.jsonl', 'leases.jsonl', 'audit.jsonl', 'run.lock']) {
      try { await unlink(join(dir, file)) } catch {  }
    }
    try { await rmdir(dir) } catch {  }
    try { await rmdir(base) } catch {  }
  })

  it('registers only when the reverse installer is invoked', () => {
    const registered: Array<{ name: string }> = []
    const host = {
      get(name: string) {
        return name === 'tools' ? { register(tool: { name: string }) { registered.push(tool); return () => undefined } } : undefined
      },
    }
    const dispose = installReverseBoard(host as never)
    expect(registered.map(tool => tool.name)).toEqual(['reverse_board'])
    dispose()
  })

  it('shares initialized scope permissions with the installed MCP guard', async () => {
    let guard: ((execution: { name: string, agent: unknown }) => string | undefined) | undefined
    let tool: ReturnType<typeof createReverseTool> | undefined
    const host = {
      get(name: string) {
        if (name !== 'tools') return undefined
        return {
          register(value: ReturnType<typeof createReverseTool>) { tool = value; return () => undefined },
          guard(value: NonNullable<typeof guard>) { guard = value; return () => undefined },
        }
      },
    }
    const dispose = installReverseBoard(host as never, { storeFor: runId => openReverseStore(runId, base) })
    const root = { id: 'root', header: { delegationDepth: 0 } }
    try {
      await tool!.execute({
        action: 'init', goal: 'guard test', authorization: 'test', roots: [base], permissions: ['analysis-database-write'],
      }, { agent: { session: root } } as never)
      expect(guard!({ name: 'mcp__ida__rename_function', agent: { session: root } })).toBeUndefined()
      expect(guard!({ name: 'mcp__runtime__run_target', agent: { session: root } })).toContain('target-execute')
    } finally {
      dispose()
    }
    expect(guard!({ name: 'mcp__ida__rename_function', agent: { session: root } })).toContain('SCOPE_PERMISSION_DENIED')
  })

  it('mounts and disposes through the preset entry effect', () => {
    const registered: Array<{ name: string }> = []
    let disposed = false
    let effectDisposer: (() => void) | undefined
    const ctx = {
      get(name: string) {
        return name === 'tools' ? { register(tool: { name: string }) { registered.push(tool); return () => { disposed = true } } } : undefined
      },
      // Row config arrives as apply's second argument; touching ctx.config would
      // fail on the Cordis proxy and mark the reverse preset broken.
      get config(): never { throw new Error('ctx.config must not be read') },
      effect(run: () => () => void) { effectDisposer = run() },
    }
    applyReverseBoardEntry(ctx as never, { stewardWakeSeconds: 1 })
    expect(registered.map(tool => tool.name)).toEqual(['reverse_board'])
    effectDisposer?.()
    expect(disposed).toBe(true)
  })

  it('enforces planes, inherits a root Cell and audits denials', async () => {
    const root = { id: 'root', header: { delegationDepth: 0 } }
    const cell = { id: 'cell-a', header: { parentSession: 'root', delegationDepth: 1 } }
    const sessions = { get: (id: string) => id === 'root' ? root : undefined }
    const tool = createReverseTool({ sessions: () => sessions, storeFor: runId => openReverseStore(runId, base) })
    await expect(tool.execute({ action: 'init', goal: 'missing scope' }, { agent: { session: root } } as never))
      .rejects.toMatchObject({ code: 'SCOPE_REQUIRED' })
    await tool.execute({ action: 'init', goal: 'recover the algorithm', authorization: 'test-scope' }, { agent: { session: root } } as never)
    const stewardFrontier = await tool.execute({ action: 'frontier' }, { agent: { session: root } } as never) as FrontierReply
    expect(stewardFrontier.data.cell).toBe('all')
    expect(stewardFrontier.data.status).toBe('ready')
    await expect(tool.execute({ action: 'claim', operation: 'next' }, { agent: { session: root } } as never))
      .rejects.toMatchObject({ code: 'PLANE_DENIED' })
    const result = await tool.execute({ action: 'frontier' }, { agent: { session: cell } } as never) as { ok: boolean; data: { actions: unknown[]; cell: string } }
    expect(result.ok).toBe(true)
    expect(result.data.cell).toBe('root')
    expect(result.data.actions.length).toBeGreaterThan(0)
    const audit = await tool.execute({ action: 'audit', limit: 20 }, { agent: { session: root } } as never) as { data: { events: Array<{ kind: string; payload: { code?: string } }> } }
    expect(audit.data.events.some(event => event.kind === 'denied' && event.payload.code === 'PLANE_DENIED')).toBe(true)
    expect(audit.data.events.some(event => event.kind === 'denied' && event.payload.code === 'SCOPE_REQUIRED')).toBe(true)
  })

  it('hides a claimed action from a sibling Worker and restores it after release', async () => {
    const root = { id: 'root', header: { delegationDepth: 0 } }
    const cell = { id: 'cell-a', header: { parentSession: 'root', delegationDepth: 1 } }
    const worker = { id: 'worker-b', header: { parentSession: 'cell-a', delegationDepth: 2 } }
    const sessions = { get: (id: string) => id === 'root' ? root : id === 'cell-a' ? cell : undefined }
    const tool = createReverseTool({ sessions: () => sessions, storeFor: runId => openReverseStore(runId, base) })
    await tool.execute({ action: 'init', goal: 'recover the algorithm', authorization: 'test-scope' }, { agent: { session: root } } as never)

    const first = await tool.execute({ action: 'frontier' }, { agent: { session: cell } } as never) as FrontierReply
    expect(first.data.status).toBe('ready')
    expect(first.data.available).toBe(1)
    const actionId = first.data.actions[0]!.actionId
    const claimed = (await tool.execute({ action: 'claim', actionId }, { agent: { session: cell } } as never)) as { data: { claim: { token: string }; hint?: string } }
    expect(claimed.data.hint).toContain('plan claim is intake only')

    const blocked = await tool.execute({ action: 'frontier' }, { agent: { session: worker } } as never) as FrontierReply
    expect(blocked.data.status).toBe('blocked')
    expect(blocked.data.actions).toEqual([])
    expect(blocked.data.available).toBe(0)
    expect(blocked.data.activeClaims).toEqual([
      expect.objectContaining({ actionId, actor: 'cell-a', heldByYou: false }),
    ])
    expect(blocked.data.hint).toContain('Do not poll')

    await tool.execute({ action: 'claim', operation: 'release', claimToken: claimed.data.claim.token }, { agent: { session: cell } } as never)
    const ready = await tool.execute({ action: 'frontier' }, { agent: { session: worker } } as never) as FrontierReply
    expect(ready.data.status).toBe('ready')
    expect(ready.data.actions.map(action => action.actionId)).toEqual([actionId])
    const reclaimed = (await tool.execute({ action: 'claim', operation: 'next' }, { agent: { session: worker } } as never)) as { data: { claim: { actor: string; actionId: string } } }
    expect(reclaimed.data.claim.actor).toBe('worker-b')
    expect(reclaimed.data.claim.actionId).toBe(actionId)
  })

  it('lets an unclaimed Cell correct its implicit root binding once and locks it after the first claim', async () => {
    const root = { id: 'root', header: { delegationDepth: 0 } }
    const cell = { id: 'cell-a', header: { parentSession: 'root', delegationDepth: 1 } }
    const sessions = { get: (id: string) => id === 'root' ? root : undefined }
    const tool = createReverseTool({ sessions: () => sessions, storeFor: runId => openReverseStore(runId, base) })
    await tool.execute({ action: 'init', goal: 'correct binding', authorization: 'test-scope' }, { agent: { session: root } } as never)
    await tool.execute({ action: 'cell', operation: 'open', cell: 'java', route }, { agent: { session: root } } as never)
    const implicit = await tool.execute({ action: 'frontier' }, { agent: { session: cell } } as never) as FrontierReply
    expect(implicit.data.cell).toBe('root')
    const corrected = await tool.execute({ action: 'frontier', cell: 'java' }, { agent: { session: cell } } as never) as FrontierReply
    expect(corrected.data.cell).toBe('java')
    expect(corrected.data.actions.length).toBeGreaterThan(0)
    const actionId = corrected.data.actions[0]!.actionId
    await tool.execute({ action: 'claim', actionId }, { agent: { session: cell } } as never)
    await expect(tool.execute({ action: 'frontier', cell: 'root' }, { agent: { session: cell } } as never))
      .rejects.toMatchObject({ code: 'CELL_MISMATCH' })
    const store = await openReverseStore('root', base)
    expect((await store.watchdog('steward')).activeMembers).toEqual([
      expect.objectContaining({ actor: 'cell-a', cell: 'java', activeClaims: 1 }),
    ])
    const second = { id: 'cell-b', header: { parentSession: 'root', delegationDepth: 1 } }
    const secondImplicit = await tool.execute({ action: 'frontier' }, { agent: { session: second } } as never) as FrontierReply
    expect(secondImplicit.data.cell).toBe('root')
    await tool.execute({ action: 'member', operation: 'release' }, { agent: { session: second } } as never)
    const secondCorrected = await tool.execute({ action: 'frontier', cell: 'java' }, { agent: { session: second } } as never) as FrontierReply
    expect(secondCorrected.data.cell).toBe('java')
  })

  it('accepts raw-only evidence with a bare digest and single limitation string through the tool', async () => {
    const root = { id: 'root', header: { delegationDepth: 0 } }
    const cell = { id: 'cell-a', header: { parentSession: 'root', delegationDepth: 1 } }
    const sessions = { get: (id: string) => id === 'root' ? root : undefined }
    const tool = createReverseTool({ sessions: () => sessions, storeFor: runId => openReverseStore(runId, base) })
    await tool.execute({ action: 'init', goal: 'raw evidence', authorization: 'test-scope', roots: [base] }, { agent: { session: root } } as never)
    const frontier = await tool.execute({ action: 'frontier' }, { agent: { session: cell } } as never) as FrontierReply
    const claimed = await tool.execute({ action: 'claim', operation: 'next' }, { agent: { session: cell } } as never) as { data: { claim: { token: string } } }
    expect(claimed.data.claim.token).toBeTruthy()
    expect(frontier.data.actions.length).toBeGreaterThan(0)
    await tool.execute({ action: 'record', claimToken: claimed.data.claim.token, node: { kind: 'Step', key: 'raw' } }, { agent: { session: cell } } as never)
    const store = await openReverseStore('root', base)
    const step = Object.values(store.state.nodes).find(node => node.kind === 'Step')!
    const rawOutputPath = join(base, 'tool-raw-only.txt')
    const raw = 'raw output attached through the public tool'
    await writeFile(rawOutputPath, raw)
    try {
      const result = await tool.execute({
        action: 'evidence', claimToken: claimed.data.claim.token, targetId: step.id,
        evidence: {
          tool: 'file', command: 'inspect raw', inputHash: 'sha256:in', rawOutputPath,
          outputHash: sha256Hex(raw), limitations: 'static only',
        },
      }, { agent: { session: cell } } as never) as { data: { evidence: { outputHash: string; rawOutputHash: string; limitations: string[] } } }
      expect(result.data.evidence).toMatchObject({
        outputHash: `sha256:${sha256Hex(raw)}`, rawOutputHash: `sha256:${sha256Hex(raw)}`, limitations: ['static only'],
      })
      await tool.execute({ action: 'claim', operation: 'release', claimToken: claimed.data.claim.token }, { agent: { session: cell } } as never)
      expect(store.state.claims[frontier.data.actions[0]!.actionId]?.status).toBe('released')
    } finally {
      await unlink(rawOutputPath).catch(() => undefined)
    }
  })

  it('opens explicit route Cells, writes generic evidence and stops without acceptance', async () => {
    const root = { id: 'root', header: { delegationDepth: 0 } }
    const cell = { id: 'cell-a', header: { parentSession: 'root', delegationDepth: 1 } }
    const sessions = { get: (id: string) => id === 'root' ? root : undefined }
    const initialized = vi.fn()
    const tool = createReverseTool({ sessions: () => sessions, storeFor: runId => openReverseStore(runId, base), onInitialized: initialized })
    await tool.execute({
      action: 'init', goal: 'recover the algorithm', authorization: 'test-scope',
      criteria: [{ id: 'algorithm', text: 'recover it', required: true }],
      budget: { maxActions: 10 },
    }, { agent: { session: root } } as never)
    expect(initialized).toHaveBeenCalledWith('root', expect.anything())
    await expect(tool.execute({ action: 'cell', operation: 'open', cell: 'java', route }, { agent: { session: cell } } as never))
      .rejects.toMatchObject({ code: 'PLANE_DENIED' })
    await tool.execute({ action: 'cell', operation: 'open', cell: 'java', route }, { agent: { session: root } } as never)
    const frontier = await tool.execute({ action: 'frontier', cell: 'java' }, { agent: { session: cell } } as never) as FrontierReply
    expect(frontier.data.criteria).toEqual([expect.objectContaining({ id: 'algorithm', required: true })])
    const claim = (await tool.execute({ action: 'claim', actionId: frontier.data.actions[0]!.actionId }, { agent: { session: cell } } as never)) as { data: { claim: { token: string } } }
    await tool.execute({ action: 'record', claimToken: claim.data.claim.token, node: { kind: 'Fact', key: 'fact' } }, { agent: { session: cell } } as never)
    const store = await openReverseStore('root', base)
    const fact = Object.values(store.state.nodes).find(node => node.kind === 'Fact')!
    const evidence = await tool.execute({
      action: 'evidence', claimToken: claim.data.claim.token, targetId: fact.id,
      evidence: { tool: 'file', command: 'file sample', inputHash: 'sha256:in', content: 'ELF' },
    }, { agent: { session: cell } } as never) as { data: { evidence: { targetId: string; targetKind: string } } }
    expect(evidence.data.evidence).toMatchObject({ targetId: fact.id, targetKind: 'Fact' })
    const stopped = await tool.execute({ action: 'stop', reason: 'budget', note: 'done exploring' }, { agent: { session: root } } as never) as { data: { stop: { reason: string } } }
    expect(stopped.data.stop.reason).toBe('budget')
    await expect(tool.execute({ action: 'claim', operation: 'next' }, { agent: { session: cell } } as never))
      .rejects.toMatchObject({ code: 'RUN_STOPPED' })
  })

  it('recovers root run and plane when parent session is unloaded, and fails closed if lineage is missing', async () => {
    const root = { id: 'root', header: { delegationDepth: 0 } }
    const cell = { id: 'cell-a', header: { parentSession: 'root', delegationDepth: 1 } }
    const worker = { id: 'worker-b', header: { parentSession: 'cell-a' } }
    const emptySessions = { get: () => undefined }
    const tool = createReverseTool({
      sessions: () => emptySessions,
      storeFor: runId => openReverseStore(runId, base),
      findRunByMember: actor => findReverseRunByMember(actor, base),
    })
    await tool.execute({ action: 'init', goal: 'recover lineage', authorization: 'test-scope', budget: { maxAgents: 2 } }, { agent: { session: root } } as never)
    await tool.execute({ action: 'frontier' }, { agent: { session: cell } } as never)
    // Simulate restart: drop both in-memory store registry and lineage cache.
    clearReverseStoreRegistry()
    clearReverseLineageCache()
    const recovered = await tool.execute({ action: 'frontier' }, { agent: { session: worker } } as never) as { data: { runId: string; cell: string } }
    expect(recovered.data.runId).toBe('root')
    expect(recovered.data.cell).toBe('root')
    const store = await openReverseStore('root', base)
    expect(store.state.members['worker-b']?.plane).toBe('worker')

    await tool.execute({ action: 'member', operation: 'release' }, { agent: { session: worker } } as never)
    expect((await openReverseStore('root', base)).state.members['worker-b']?.releasedAt).toBeTruthy()

    const orphan = { id: 'worker-orphan', header: { parentSession: 'unknown-cell', delegationDepth: 2 } }
    await expect(tool.execute({ action: 'frontier' }, { agent: { session: orphan } } as never))
      .rejects.toMatchObject({ code: 'NO_SESSION' })
  })

  it('enforces reverseRoleGuard for Subworker spawning and delegated root-only tools', () => {
    const steward = { session: { id: 'root', header: { delegationDepth: 0 } } }
    const worker = { session: { id: 'worker', header: { parentSession: 'cell', delegationDepth: 2 } } }
    const subworker = { session: { id: 'sub', header: { parentSession: 'worker', delegationDepth: 3 } } }
    expect(reverseRoleGuard({ name: 'subagent', agent: steward })).toBeUndefined()
    expect(reverseRoleGuard({ name: 'ask_user_question', agent: steward })).toBeUndefined()
    expect(reverseRoleGuard({ name: 'subagent', agent: worker })).toBeUndefined()
    expect(reverseRoleGuard({ name: 'subagent', agent: subworker })).toContain('PLANE_DENIED')
    expect(reverseRoleGuard({ name: 'subagent_fork', agent: subworker })).toContain('PLANE_DENIED')
    expect(reverseRoleGuard({ name: 'ask_user_question', agent: worker })).toContain('Question node')
    expect(reverseRoleGuard({ name: 'plugin_manager', agent: worker })).toContain('PLANE_DENIED')
    expect(reverseRoleGuard({ name: 'present', agent: subworker })).toContain('PLANE_DENIED')
    expect(reverseRoleGuard({ name: 'ralph', agent: worker })).toContain('PLANE_DENIED')
    expect(reverseRoleGuard({ name: 'reverse_board', agent: subworker })).toBeUndefined()
  })

  it('reopens an expired claim twice without a turn, then resumes on real input and allows explicit cleanup', async () => {
    vi.useFakeTimers()
    try {
      const store = await openReverseStore('root', base)
      await store.init({ goal: 'resume work', authorization: 'test' }, 'steward')
      const claim = await store.claimNext('worker-a', 10)
      const seq = store.state.seq
      vi.setSystemTime(Date.now() + 4 * 86_400_000)

      for (const resume of [false, true]) {
        clearReverseStoreRegistry()
        const replay = await openReverseStore('root', base)
        const { host, listeners, emit } = heartbeatHost()
        const heartbeat = installStewardHeartbeat(host as never, { storeFor: async () => replay, runExists: async () => true })
        const root = fakeAgent(0)
        try {
          listeners.get('agent/created')?.({ agent: root })
          await vi.advanceTimersByTimeAsync(120_000)
          expect(root.whenIdle).toHaveBeenCalled()
          expect(root.followup).not.toHaveBeenCalled()
          expect(replay.state.seq).toBe(seq)
          if (!resume) continue

          emit('turn/start')
          emit('user/message', { source: { kind: 'dsh-chatgpt-subscription', form: 'notice' }, message: { role: 'user', content: 'notice' } })
          emit('turn/end', { reason: { kind: 'completed' } })
          await vi.advanceTimersByTimeAsync(60_000)
          expect(root.followup).not.toHaveBeenCalled()

          emit('turn/start')
          emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] })
          emit('turn/end', { reason: { kind: 'completed' } })
          await vi.advanceTimersByTimeAsync(60_000)
          expect(root.followup).toHaveBeenCalledTimes(1)
          expect((await replay.watchdog('steward')).expiredClaims).toMatchObject([{ actionId: claim.actionId }])
          await replay.expireClaims('steward')
          expect((await replay.watchdog('steward')).expiredClaims).toEqual([])
        } finally {
          heartbeat.dispose()
        }
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('lists and clears expired claims and pending handoffs', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T00:00:00.000Z'))
    const store = await openReverseStore('root', base)
    await store.init({ goal: 'recover stuck work', authorization: 'test' }, 'steward')
    const action = store.frontier({ limit: 20 })[0]
    if (action === undefined) throw new Error('expected an action')
    await store.claim(action.actionId, 'worker-a', 10)
    const handoff = await store.requestHandoff(action.actionId, 'worker-a')

    await vi.advanceTimersByTimeAsync(11_000)
    const stale = await store.watchdog('steward')
    expect(stale.expiredClaims).toMatchObject([{ actionId: action.actionId, actor: 'worker-a' }])
    expect(stale.handoffs).toMatchObject([{ id: handoff.id, actionId: action.actionId }])

    const expired = await store.expireClaims('steward')
    expect(expired).toMatchObject([{ actionId: action.actionId, status: 'expired' }])
    const cancelled = await store.cancelHandoff(handoff.id, 'steward', 'holder stopped')
    expect(cancelled).toMatchObject({ id: handoff.id, status: 'cancelled', note: 'holder stopped' })

    const clean = await store.watchdog('steward')
    expect(clean.expiredClaims).toEqual([])
    expect(clean.handoffs).toEqual([])
    vi.useRealTimers()
  })
})

describe('reverse Steward heartbeat', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function stalledStore(nowMs: number, pendingHandoff = false, expiresAt = nowMs + 600_000): ReverseStore {
    return {
      state: {
        seq: 3,
        claims: {
          a1: {
            actionId: 'a1', actor: 'w1', cell: 'root', fencing: 1,
            createdAt: nowMs - 125_000, expiresAt, status: 'active', token: 't1',
          },
        },
        handoffs: pendingHandoff ? { h1: { status: 'requested' } } : {},
        progress: { lastSeq: 1, lastAt: new Date(nowMs - 125_000).toISOString(), fingerprint: '', kind: 'evidence', seen: {} },
      },
    } as unknown as ReverseStore
  }

  it('wakes only the root Steward for a real action item, deduplicates and disposes cleanly', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const { host, listeners } = heartbeatHost()
    const store = stalledStore(Date.now(), true)
    const heartbeat = installStewardHeartbeat(host as never, { intervalMs: 1000, storeFor: async () => store, runExists: async () => true })
    const root = fakeAgent(0)
    const child = fakeAgent(1)
    listeners.get('agent/created')?.({ agent: root })
    listeners.get('agent/created')?.({ agent: child })
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    expect(child.followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(root.followup).toHaveBeenCalledTimes(1)
  })

  it.each([-1, 0, 1, 1500])('distinguishes historical and new claim expiry at adoption offset %i ms', async offset => {
    vi.useFakeTimers()
    const store = stalledStore(Date.now(), false, Date.now() + offset)
    const root = fakeAgent(0)
    const heartbeat = installStewardHeartbeat({ get: () => undefined }, { intervalMs: 1000, storeFor: async () => store })
    heartbeat.start('root', root, false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(offset > 0 ? 1 : 0)
    heartbeat.dispose()
  })

  it('resumes on user input while the run probe is pending', async () => {
    vi.useFakeTimers()
    const { host, listeners, emit } = heartbeatHost()
    const root = fakeAgent(0)
    const store = stalledStore(Date.now(), false, Date.now() - 1)
    const heartbeat = installStewardHeartbeat(host as never, { storeFor: async () => store, runExists: async () => true })
    listeners.get('agent/created')?.({ agent: root })
    emit('turn/start')
    emit('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'resume' }] })
    emit('turn/end', { reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('does not mistake an old expiry for a new one when another claim is still live', async () => {
    vi.useFakeTimers()
    const live = stalledStore(Date.now()).state.claims['a1']
    const stale = stalledStore(Date.now(), false, Date.now() - 1).state.claims['a1']
    const store = { state: { claims: { a1: live, a2: { ...stale, actionId: 'a2' } } } } as unknown as ReverseStore
    const root = fakeAgent(0)
    const heartbeat = installStewardHeartbeat({ get: () => undefined }, { storeFor: async () => store })
    heartbeat.start('root', root, false)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(root.followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(480_000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('never wakes for silent active work', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const store = stalledStore(Date.now())
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => store })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(180_000)
    expect(root.followup).not.toHaveBeenCalled()
    heartbeat.dispose()
  })

  it('waits for the current round to end before delivering a heartbeat', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const store = stalledStore(Date.now(), true)
    let releaseIdle: () => void = () => undefined
    const idle = new Promise<undefined>(resolve => { releaseIdle = () => resolve(undefined) })
    const root = fakeAgent(0)
    root.whenIdle.mockImplementation(() => idle)
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => store })
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(5000)
    expect(root.followup).not.toHaveBeenCalled()
    releaseIdle()
    await Promise.resolve()
    await Promise.resolve()
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('wakes once for a newly verified Finding and not again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const store = {
      state: {
        seq: 10, claims: {}, handoffs: {}, routes: {},
        nodes: { f1: { id: 'f1', kind: 'Finding', status: 'verified' } },
      },
      frontierView: () => ({ actions: [{ actionId: 'a1' }], activeClaims: [] }),
    } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => store })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('wakes once for a new open Question', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const store = {
      state: {
        seq: 11, claims: {}, handoffs: {}, routes: {},
        nodes: { q1: { id: 'q1', kind: 'Question', status: 'open' } },
      },
      frontierView: () => ({ actions: [{ actionId: 'a1' }], activeClaims: [] }),
    } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => store })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('stays asleep when every subagent is stopped and the frontier is empty', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const store = {
      state: { seq: 12, claims: {}, handoffs: {}, routes: {}, nodes: {} },
      frontierView: () => ({ actions: [], activeClaims: [] }),
    } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => store })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(root.followup).not.toHaveBeenCalled()
    heartbeat.dispose()
  })

  it('stays asleep on idle or freshly progressing runs and wakes once per static deadline/budget alert', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    let current = { state: { seq: 1, claims: {}, handoffs: {}, routes: {} } } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => current })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).not.toHaveBeenCalled()

    // Active claim with fresh progress within intervalMs stays asleep.
    current = {
      state: {
        seq: 2,
        claims: { a1: { actionId: 'a1', actor: 'w1', cell: 'root', fencing: 1, createdAt: Date.now(), expiresAt: Date.now() + 60_000, status: 'active', token: 't1' } },
        progress: { lastSeq: 2, lastAt: new Date(Date.now() + 500).toISOString(), fingerprint: '', kind: 'evidence', seen: {} },
      },
    } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).not.toHaveBeenCalled()

    // Static deadline exhaustion without active claims wakes once per alert instead of spinning every tick.
    current = {
      state: {
        seq: 3,
        claims: {},
        budget: { deadline: new Date(Date.now() - 1000).toISOString() },
      },
    } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(1)

    // An unrelated graph event advances seq; the same static alert must not fire again.
    current = { state: { ...current.state, seq: 4 } } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('treats a silent claim as observation only', () => {
    const now = Date.parse('2026-12-08T00:00:00.000Z')
    const claim = {
      actionId: 'a1', actor: 'w1', cell: 'root', fencing: 1,
      createdAt: now - 60_000, expiresAt: now + 600_000, status: 'active', token: 't1',
    }
    const state = {
      seq: 1,
      claims: { a1: claim },
      handoffs: {},
      routes: {},
      progress: { lastSeq: 1, lastAt: new Date(now - 60_000).toISOString(), fingerprint: '', kind: 'evidence', seen: {} },
    } as never
    expect(evaluateHeartbeatWake(state, now)).toMatchObject({ wake: false })
    expect(evaluateHeartbeatWake(state, now + 60_000)).toMatchObject({ wake: false })
    expect(evaluateHeartbeatWake(state, now + 300_000)).toMatchObject({ wake: false })
  })

  it('wakes when an observed Finding has no reproduce claim', () => {
    const now = Date.parse('2026-12-08T00:00:00.000Z')
    const state = {
      goal: {
        text: 'recover the algorithm', acceptance: 'reproduce it independently', engagement: 'reverse',
        criteria: [{ id: 'C1', text: 'recover it', required: true }],
      },
      nodes: {
        f1: { id: 'f1', kind: 'Finding', key: 'f1', label: 'f1', status: 'observed', attrs: { cell: 'root' }, evidenceIds: ['e1'], revision: 2 },
      },
      claims: {}, handoffs: {}, routes: {}, leases: {}, members: {}, edges: {}, evidence: {},
    } as never
    expect(evaluateHeartbeatWake(state, now)).toMatchObject({
      wake: true,
      key: expect.stringContaining('gate:reproduce:f1'),
    })
  })

  function gateState(keys: string[], claims: Record<string, unknown> = {}) {
    const goal = {
      text: 'recover the algorithm', acceptance: 'reproduce it independently', engagement: 'reverse',
      criteria: [{ id: 'C1', text: 'recover it', required: true }],
    }
    return {
      seq: 1, goal,
      nodes: Object.fromEntries(keys.map(key => [key, {
        id: key, kind: 'Finding', key, label: key, status: 'observed', attrs: { cell: 'root' }, evidenceIds: ['evidence:test'], revision: 2,
      }])),
      claims, handoffs: {}, routes: {}, leases: {}, members: {}, edges: {}, evidence: {},
    }
  }

  it('baselines an existing gate and other static alerts, then wakes for a new gate', async () => {
    vi.useFakeTimers()
    const alerts = {
      handoffs: { h1: { id: 'h1', status: 'requested' } },
      finish: { status: 'proposed', proposedSeq: 1, findingIds: ['f1'] },
      budget: { deadline: new Date(Date.now() - 1000).toISOString() },
    }
    let current = { state: { ...gateState(['f1']), ...alerts } } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat({ get: () => undefined }, { intervalMs: 1000, storeFor: async () => current })
    const root = fakeAgent(0)
    heartbeat.start('root', root, false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).not.toHaveBeenCalled()
    current = { state: { ...gateState(['f1', 'f2']), ...alerts } } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('delivers one heartbeat per gate state, suppresses active claims and re-arms for a new gate', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const { host, listeners } = heartbeatHost()
    let current = { state: gateState(['f1']) } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat(host as never, { intervalMs: 1000, storeFor: async () => current })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(1)

    // A new turn resets the delivery lock, but the same gate state stays deduplicated.
    listeners.get('session/event')?.(root.session, { type: 'turn/start' })
    listeners.get('session/event')?.(root.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)

    current = { state: gateState(['f1', 'f2']) } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(2)

    listeners.get('session/event')?.(root.session, { type: 'turn/start' })
    listeners.get('session/event')?.(root.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    current = { state: gateState(['f1', 'f2'], {
      a1: { actionId: 'a1', actor: 'worker', cell: 'root', fencing: 1, createdAt: Date.now(), expiresAt: Date.now() + 600_000, status: 'active', token: 't1' },
    }) } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(2)

    current = { state: gateState([]) } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).toHaveBeenCalledTimes(2)
    current = { state: gateState(['f3']) } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(3)
    heartbeat.dispose()
  })

  it('baselines gates already present at a final answer and wakes only for a genuinely new gate', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const { host, emit } = heartbeatHost()
    let current = { state: gateState(['f1']) } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat(host as never, { intervalMs: 1000, storeFor: async () => current })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    emit('turn/start')
    emit('turn/end', { reason: { kind: 'completed' } })
    await vi.advanceTimersByTimeAsync(4000)
    expect(root.followup).not.toHaveBeenCalled()

    current = { state: gateState(['f1', 'f2']) } as unknown as ReverseStore
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('still wakes for a pending handoff while a claim is silent', () => {
    const now = Date.parse('2026-12-08T00:00:00.000Z')
    const claim = {
      actionId: 'a1', actor: 'w1', cell: 'root', fencing: 1,
      createdAt: now - 60_000, expiresAt: now + 600_000, status: 'active', token: 't1',
    }
    const state = {
      seq: 7,
      claims: { a1: claim },
      handoffs: { h1: { id: 'h1', status: 'requested' } },
      routes: {},
      progress: { lastSeq: 3, lastAt: new Date(now - 10 * 60_000).toISOString(), fingerprint: '', kind: 'evidence', seen: {} },
    } as never
    expect(evaluateHeartbeatWake(state, now)).toMatchObject({ wake: true, key: 'handoff:h1' })
  })

  it('does not wake a terminal run', async () => {
    vi.useFakeTimers()
    const store = { state: { stop: { status: 'stopped' } } } as ReverseStore
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => store })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).not.toHaveBeenCalled()
    heartbeat.dispose()
  })

  it('does not start after an Agent is disposed while its run probe is pending', async () => {
    vi.useFakeTimers()
    let resolveExists: (value: boolean) => void = () => undefined
    const { host, listeners } = heartbeatHost()
    const heartbeat = installStewardHeartbeat(host as never, {
      intervalMs: 1000,
      storeFor: async () => ({ state: {} } as ReverseStore),
      runExists: () => new Promise<boolean>(resolve => { resolveExists = resolve }),
    })
    const root = fakeAgent(0)
    listeners.get('agent/created')?.({ agent: root })
    listeners.get('agent/disposed')?.({ agent: root })
    resolveExists(true)
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).not.toHaveBeenCalled()
    heartbeat.dispose()
  })

  it('never lets heartbeat installation failure escape into reverse_board init', () => {
    const warn = vi.fn()
    const heartbeat = installStewardHeartbeat({ get: () => undefined, logger: { warn } } as never, {
      intervalMs: 1000,
      storeFor: async () => ({ state: {} } as ReverseStore),
    })
    const root = fakeAgent(0)
    root.ctx.effect = () => { throw new Error('effect unavailable') }
    expect(() => heartbeat.start('root', root)).not.toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('heartbeat could not start'))
    heartbeat.dispose()
  })

  it('does not wake after disposal while the run store is still opening', async () => {
    vi.useFakeTimers()
    let resolveStore: (store: ReverseStore) => void = () => undefined
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, {
      intervalMs: 1000,
      storeFor: () => new Promise<ReverseStore>(resolve => { resolveStore = resolve }),
    })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(1000)
    heartbeat.dispose()
    resolveStore({ state: {} } as ReverseStore)
    await Promise.resolve()
    await Promise.resolve()
    expect(root.followup).not.toHaveBeenCalled()
  })

  it('falls back to the safe default for a NaN heartbeat interval', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const store = stalledStore(Date.now(), true)
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, {
      intervalMs: Number.NaN,
      storeFor: async () => store,
    })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(0)
    expect(root.followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(root.followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('does not wake a session that is archived', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const heartbeat = installStewardHeartbeat({
      get: (name: string) => name === 'workspaceRegistry' ? { archivedSessionIds: ['root'] } : undefined,
    } as never, { intervalMs: 1000, storeFor: async () => stalledStore(Date.now(), true) })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(3000)
    expect(root.followup).not.toHaveBeenCalled()
    heartbeat.dispose()
  })

  it('pauses after a user abort until the next turn starts', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const { host, listeners } = heartbeatHost()
    const heartbeat = installStewardHeartbeat(host as never, { intervalMs: 1000, storeFor: async () => stalledStore(Date.now(), true) })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    listeners.get('session/event')?.({ id: 'root' }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    await vi.advanceTimersByTimeAsync(5000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    listeners.get('session/event')?.({ id: 'root' }, { type: 'turn/start' })
    listeners.get('session/event')?.({ id: 'root' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('baselines existing milestones after a restart and wakes only for a new one', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'))
    const state: Record<string, unknown> = {
      seq: 1, claims: {}, handoffs: {}, routes: {},
      nodes: { f1: { id: 'f1', kind: 'Finding', status: 'verified' } },
    }
    const store = { state } as unknown as ReverseStore
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, { intervalMs: 1000, storeFor: async () => store })
    const root = fakeAgent(0)
    heartbeat.start('root', root, false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).not.toHaveBeenCalled()
    state.nodes = { ...(state.nodes as object), f2: { id: 'f2', kind: 'Finding', status: 'verified' } }
    await vi.advanceTimersByTimeAsync(1000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })

  it('serves on-demand guide checklists across planes before init and attaches actionable Next hints on denial', async () => {
    const guideBase = await mkdtemp(join(tmpdir(), 'dsh-reverse-guide-'))
    const root = { id: 'root-g', header: { delegationDepth: 0 } }
    const worker = { id: 'worker-g', header: { parentSession: 'root-g', delegationDepth: 2 } }
    const sessions = { get: (id: string) => (id === 'root-g' ? root : undefined) }
    const tool = createReverseTool({ sessions: () => sessions, storeFor: runId => openReverseStore(runId, guideBase) })
    try {
      for (const topic of ['planes', 'graph', 'routes', 'acceptance', 'handoff', 'tooling', 'evidence'] as const) {
        const result = await tool.execute({ action: 'guide', topic }, { agent: { session: worker } } as never) as {
          ok: boolean
          data: { plane: string; topic: string; guide: string }
        }
        expect(result.ok).toBe(true)
        expect(result.data.plane).toBe('worker')
        expect(result.data.topic).toBe(topic)
        expect(result.data.guide.length).toBeGreaterThan(80)
      }
      await expect(tool.execute({ action: 'init', goal: 'missing auth' }, { agent: { session: root } } as never))
        .rejects.toMatchObject({
          code: 'SCOPE_REQUIRED',
          message: expect.stringMatching(/^REVERSE_DENIED:SCOPE_REQUIRED: .*Next:/),
        })
    } finally {
      clearReverseStoreRegistry()
      clearReverseLineageCache()
      const dir = join(guideBase, 'root-g')
      for (const child of ['cells', 'evidence', 'briefs']) {
        try { for (const file of await readdir(join(dir, child))) await unlink(join(dir, child, file)) } catch { }
        try { await rmdir(join(dir, child)) } catch { }
      }
      for (const file of ['graph.jsonl', 'claims.jsonl', 'leases.jsonl', 'audit.jsonl', 'run.lock']) {
        try { await unlink(join(dir, file)) } catch { }
      }
      try { await rmdir(dir) } catch { }
      try { await rmdir(guideBase) } catch { }
    }
  })

  it('detects tooling before init and returns actionable rejection hints', async () => {
    const root = { id: 'root', header: { delegationDepth: 0 } }
    const detectTooling = vi.fn(async () => ({ tools: [], available: 0, notes: ['offline'] }))
    const storeFor = vi.fn(async () => { throw new Error('tooling must not open the run store') })
    const tool = createReverseTool({ sessions: () => undefined, storeFor, detectTooling })
    const result = await tool.execute({ action: 'tooling', operation: 'detect' }, { agent: { session: root } } as never) as { data: { tooling: { available: number } } }
    expect(result.data.tooling.available).toBe(0)
    expect(detectTooling).toHaveBeenCalledTimes(1)
    expect(storeFor).not.toHaveBeenCalled()
    await expect(tool.execute({ action: 'tooling', operation: 'open' }, { agent: { session: root } } as never))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('Next: use reverse_board') })
    expect(storeFor).not.toHaveBeenCalled()
  })
})
