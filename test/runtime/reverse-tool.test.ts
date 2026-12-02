import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installReverseBoard } from '../../src/host/runtime/reverse/index.ts'
import { apply as applyReverseBoardEntry } from '../../src/entries/reverse-board.ts'
import { createReverseTool } from '../../src/host/runtime/reverse/tool.ts'
import { clearReverseStoreRegistry, openReverseStore } from '../../src/host/runtime/reverse/store.ts'

interface FrontierReply {
  data: {
    status: string
    available: number
    actions: Array<{ actionId: string }>
    activeClaims: Array<{ actionId: string; actor: string; heldByYou: boolean }>
    hint?: string
  }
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
      effect(run: () => () => void) { effectDisposer = run() },
    }
    applyReverseBoardEntry(ctx as never)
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
    await expect(tool.execute({ action: 'frontier' }, { agent: { session: root } } as never))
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
})
