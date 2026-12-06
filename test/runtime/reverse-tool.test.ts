import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installReverseBoard, installStewardHeartbeat } from '../../src/host/runtime/reverse/index.ts'
import { apply as applyReverseBoardEntry } from '../../src/entries/reverse-board.ts'
import { createReverseTool } from '../../src/host/runtime/reverse/tool.ts'
import { clearReverseStoreRegistry, openReverseStore, type ReverseStore } from '../../src/host/runtime/reverse/store.ts'

interface FrontierReply {
  data: {
    cell: string
    status: string
    available: number
    actions: Array<{ actionId: string }>
    activeClaims: Array<{ actionId: string; actor: string; heldByYou: boolean }>
    hint?: string
  }
}

const route = {
  surface: 'java', method: 'static', toolFamily: 'jadx', expectedArtifact: 'call graph',
  stopWhen: 'entry point identified', timeboxSeconds: 600, maxAttempts: 3,
}

describe('reverse_board mounting and planes', () => {
  let base = ''

  beforeEach(async () => {
    clearReverseStoreRegistry()
    base = await mkdtemp(join(tmpdir(), 'dsh-reverse-tool-'))
  })

  afterEach(async () => {
    clearReverseStoreRegistry()
    const dir = join(base, 'root')
    for (const child of ['cells', 'evidence', 'briefs']) {
      try { for (const file of await readdir(join(dir, child))) await unlink(join(dir, child, file)) } catch { /* absent */ }
      try { await rmdir(join(dir, child)) } catch { /* absent */ }
    }
    for (const file of ['graph.jsonl', 'claims.jsonl', 'leases.jsonl', 'audit.jsonl', 'run.lock']) {
      try { await unlink(join(dir, file)) } catch { /* absent */ }
    }
    try { await rmdir(dir) } catch { /* absent */ }
    try { await rmdir(base) } catch { /* absent */ }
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
    const claimed = (await tool.execute({ action: 'claim', actionId }, { agent: { session: cell } } as never)) as { data: { claim: { token: string } } }

    const blocked = await tool.execute({ action: 'frontier' }, { agent: { session: worker } } as never) as FrontierReply
    expect(blocked.data.status).toBe('blocked')
    expect(blocked.data.actions).toEqual([])
    expect(blocked.data.available).toBe(0)
    expect(blocked.data.activeClaims).toEqual([
      expect.objectContaining({ actionId, actor: 'cell-a', heldByYou: false }),
    ])
    expect(blocked.data.hint).toContain('Do not poll')

    await tool.execute({ action: 'claim', actionId, operation: 'release', claimToken: claimed.data.claim.token }, { agent: { session: cell } } as never)
    const ready = await tool.execute({ action: 'frontier' }, { agent: { session: worker } } as never) as FrontierReply
    expect(ready.data.status).toBe('ready')
    expect(ready.data.actions.map(action => action.actionId)).toEqual([actionId])
    const reclaimed = (await tool.execute({ action: 'claim', operation: 'next' }, { agent: { session: worker } } as never)) as { data: { claim: { actor: string; actionId: string } } }
    expect(reclaimed.data.claim.actor).toBe('worker-b')
    expect(reclaimed.data.claim.actionId).toBe(actionId)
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
})

describe('reverse Steward heartbeat', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function fakeAgent(depth: number) {
    return {
      session: { id: depth === 0 ? 'root' : 'child', header: { delegationDepth: depth } },
      ctx: { effect(run: () => (() => void) | undefined) { return run() } },
      followup: vi.fn(),
      whenIdle: vi.fn(async () => undefined),
    }
  }

  it('wakes only the root Steward, deduplicates active work and disposes cleanly', async () => {
    vi.useFakeTimers()
    const listeners = new Map<string, (payload: { agent: unknown }) => void>()
    const host = {
      get: () => undefined,
      on(event: string, listener: (payload: { agent: unknown }) => void) { listeners.set(event, listener); return () => listeners.delete(event) },
    }
    const store = { state: {} } as ReverseStore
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
    expect(root.followup).toHaveBeenCalledTimes(2)
    heartbeat.dispose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(root.followup).toHaveBeenCalledTimes(2)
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
    const listeners = new Map<string, (payload: { agent: unknown }) => void>()
    const host = {
      get: () => undefined,
      on(event: string, listener: (payload: { agent: unknown }) => void) { listeners.set(event, listener); return () => listeners.delete(event) },
    }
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
    const heartbeat = installStewardHeartbeat({ get: () => undefined } as never, {
      intervalMs: Number.NaN,
      storeFor: async () => ({ state: {} } as ReverseStore),
    })
    const root = fakeAgent(0)
    heartbeat.start('root', root)
    await vi.advanceTimersByTimeAsync(0)
    expect(root.followup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(90_000)
    expect(root.followup).toHaveBeenCalledTimes(1)
    heartbeat.dispose()
  })
})
