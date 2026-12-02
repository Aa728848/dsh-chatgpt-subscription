import { mkdtemp, readdir, rmdir, unlink, writeFile, readFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearReverseStoreRegistry, openReverseStore, type ReverseStore } from '../../src/host/runtime/reverse/store.ts'

async function cleanup(base: string): Promise<void> {
  let entries: Dirent<string>[] = []
  try { entries = await readdir(base, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const path = join(base, entry.name)
    if (!entry.isDirectory()) { await unlink(path); continue }
    for (const dir of ['cells', 'evidence', 'briefs']) {
      try { for (const file of await readdir(join(path, dir))) await unlink(join(path, dir, file)) } catch { /* absent */ }
      try { await rmdir(join(path, dir)) } catch { /* absent */ }
    }
    for (const file of ['graph.jsonl', 'claims.jsonl', 'leases.jsonl', 'audit.jsonl', 'run.lock']) {
      try { await unlink(join(path, file)) } catch { /* absent */ }
    }
    try { await rmdir(path) } catch { /* retain unexpected content */ }
  }
  try { await rmdir(base) } catch { /* retain unexpected content */ }
}

describe('reverse graph store', () => {
  let base = ''

  beforeEach(async () => {
    clearReverseStoreRegistry()
    base = await mkdtemp(join(tmpdir(), 'dsh-reverse-'))
  })

  afterEach(async () => {
    clearReverseStoreRegistry()
    await cleanup(base)
  })

  async function makeStore(runId: string, artifacts: Array<Record<string, unknown>> = []): Promise<ReverseStore> {
    const store = await openReverseStore(runId, base)
    await store.init({
      goal: 'recover the algorithm', acceptance: 'independently reproduce it', authorization: 'offline-test-scope',
      roots: [base], resources: ['device:*'], artifacts: artifacts as never,
    }, 'steward')
    return store
  }

  async function verifiedFinding(store: ReverseStore) {
    const plan = store.frontier()[0]!
    const producer = await store.claim(plan.actionId, 'producer')
    await store.record(producer.token, 'producer', { node: { kind: 'Finding', key: 'candidate-key', label: 'candidate' } })
    const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding')!
    await store.evidence(producer.token, 'producer', {
      findingId: finding.id, tool: 'jadx', command: 'jadx Check', inputHash: 'sha256:input', content: 'observed output',
    })
    await store.record(producer.token, 'producer', { node: { id: finding.id, kind: 'Finding', status: 'reproduced' } })
    await expect(store.record(producer.token, 'producer', { node: { id: finding.id, kind: 'Finding', status: 'verified' } }))
      .rejects.toMatchObject({ code: 'VERIFIER_INDEPENDENCE' })
    await store.claim(plan.actionId, 'producer', 900, 'release', producer.token)
    const verify = store.frontier().find(action => action.actionType === 'verify')!
    const verifier = await store.claim(verify.actionId, 'verifier')
    await store.evidence(verifier.token, 'verifier', {
      findingId: finding.id, tool: 'python', command: 'python reproduce.py', inputHash: 'sha256:input',
      content: 'independent output', reproduction: ['python reproduce.py'],
    })
    await store.record(verifier.token, 'verifier', { node: { id: finding.id, kind: 'Finding', status: 'verified' } })
    return { finding, producer, verifier }
  }

  it('projects a deterministic frontier and lets exactly one concurrent claim win', async () => {
    const store = await makeStore('run-claim', [{ key: 'sample.apk' }])
    const actions = store.frontier()
    expect(actions).toHaveLength(1)
    expect(actions[0]!.actionType).toBe('ingest')
    expect(actions[0]!.actionId).toMatch(/^action:[a-f0-9]{16}$/)
    const results = await Promise.allSettled([store.claim(actions[0]!.actionId, 'worker-a'), store.claim(actions[0]!.actionId, 'worker-b')])
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find(item => item.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason.code).toBe('CLAIM_CONFLICT')
    expect(rejected.reason.message).toContain('do not wait for expiry')
  })

  it('renews and releases claims and rejects stale fencing', async () => {
    const store = await makeStore('run-renew')
    const action = store.frontier()[0]!
    const first = await store.claim(action.actionId, 'worker-a')
    const renewed = await store.claim(action.actionId, 'worker-a', 1200, 'renew', first.token)
    expect(renewed.token).toBe(first.token)
    expect(renewed.expiresAt).toBeGreaterThan(first.expiresAt)
    await store.claim(action.actionId, 'worker-a', 900, 'release', first.token)
    const second = await store.claim(action.actionId, 'worker-b')
    expect(second.fencing).toBe(first.fencing + 1)
    await expect(store.record(first.token, 'worker-a', { node: { kind: 'Step', key: 'stale' } }))
      .rejects.toMatchObject({ code: 'STALE_FENCING' })
  })

  it('hides only the claimed action in a Cell and lets another actor take the independent action', async () => {
    const store = await makeStore('run-multi-action', [{ key: 'a.bin' }, { key: 'b.bin' }])
    const [first, second] = store.frontier()
    const open = store.frontierView({ limit: 1 })
    expect(open.actions).toHaveLength(1)
    expect(open.available).toBe(2)
    await store.claim(first!.actionId, 'worker-a')

    const view = store.frontierView({ limit: 1 })
    expect(view.actions).toHaveLength(1)
    expect(view.available).toBe(1)
    expect(view.activeClaims.map(claim => claim.actionId)).toEqual([first!.actionId])
    expect((await store.claim(second!.actionId, 'worker-b')).actor).toBe('worker-b')
  })

  it('claims distinct actions atomically for concurrent next requests', async () => {
    const store = await makeStore('run-next', [{ key: 'a.bin' }, { key: 'b.bin' }])
    const [first, second] = await Promise.all([store.claimNext('worker-a'), store.claimNext('worker-b')])

    expect(first.actionId).not.toBe(second.actionId)
    expect(store.frontierView().available).toBe(0)
    await expect(store.claimNext('worker-c')).rejects.toMatchObject({ code: 'NO_ACTION' })
  })

  it('keeps a claim visible by action id after its Cell is merged', async () => {
    const store = await makeStore('run-merge-claim')
    await store.cell('open', 'apk', 'steward')
    await store.bindMember('cell-a', 'cell', undefined, 'apk')
    const plan = store.frontier({ cell: 'apk' })[0]!
    const planClaim = await store.claim(plan.actionId, 'cell-a')
    await store.record(planClaim.token, 'cell-a', { node: { kind: 'Artifact', key: 'sample' } })
    const artifact = Object.values(store.state.nodes).find(node => node.kind === 'Artifact')!
    const artifactAction = store.frontier({ cell: 'apk' }).find(action => action.targetId === artifact.id)!
    const artifactClaim = await store.claim(artifactAction.actionId, 'cell-a')

    await store.cell('merge', 'apk', 'steward', 'root')
    const view = store.frontierView({ cell: 'root' })
    expect(view.actions.some(action => action.actionId === artifactClaim.actionId)).toBe(false)
    expect(view.activeClaims.map(claim => claim.actionId)).toContain(artifactClaim.actionId)
  })

  it('restores an expired action and lets another actor reacquire it', async () => {
    const store = await makeStore('run-expire', [{ key: 'expire.bin' }])
    const action = store.frontier()[0]!
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(1_000_000)
      const first = await store.claim(action.actionId, 'worker-a', 10)
      clock.mockReturnValue(1_000_000 + 10_001)

      expect(store.frontier({ excludeClaimed: true }).map(item => item.actionId)).toEqual([action.actionId])
      const second = await store.claim(action.actionId, 'worker-b', 10)
      expect(second.actor).toBe('worker-b')
      expect(second.fencing).toBe(first.fencing + 1)
    } finally {
      clock.mockRestore()
    }
  })

  it('persists evidence and requires independent verification before finish', async () => {
    const store = await makeStore('run-evidence')
    const { finding, verifier } = await verifiedFinding(store)
    expect(store.state.nodes[finding.id]?.status).toBe('verified')
    expect(store.state.nodes[finding.id]?.evidenceIds).toHaveLength(2)
    const evidence = Object.values(store.state.evidence)
    expect(evidence.some(item => item.producer === 'verifier' && item.verifier === 'verifier')).toBe(true)
    for (const item of evidence) expect(await readFile(join(base, 'run-evidence', item.contentPath!), 'utf8')).toContain('output')
    const proposed = await store.finish('propose', 'verifier', [finding.id])
    expect(proposed.status).toBe('proposed')
    await expect(store.finish('settle', 'steward')).rejects.toMatchObject({ code: 'CLAIMS_ACTIVE' })
    await store.claim(verifier.actionId, 'verifier', 900, 'release', verifier.token)
    expect((await store.finish('settle', 'steward')).status).toBe('settled')
    expect(store.report()).toContain(finding.id)
    expect(store.report('json')).toMatchObject({ status: 'settled', findings: [{ id: finding.id }] })
  })

  it('invalidates finish when a later fact arrives', async () => {
    const store = await makeStore('run-finish')
    const { finding, verifier } = await verifiedFinding(store)
    await store.finish('propose', 'verifier', [finding.id])
    await store.record(verifier.token, 'verifier', { node: { kind: 'Step', key: 'late-step' } })
    expect(store.state.finish?.status).toBe('invalidated')
    await store.claim(verifier.actionId, 'verifier', 900, 'release', verifier.token)
    await expect(store.finish('settle', 'steward')).rejects.toMatchObject({ code: 'FINISH_NOT_PROPOSED' })
  })

  it('enforces resource scope and lease fencing', async () => {
    const store = await makeStore('run-lease')
    await expect(store.lease('acquire', 'network:80', 'worker-a')).rejects.toMatchObject({ code: 'SCOPE_RESOURCE_DENIED' })
    const first = await store.lease('acquire', 'device:phone', 'worker-a', 60)
    await expect(store.lease('acquire', 'device:phone', 'worker-b', 60)).rejects.toMatchObject({ code: 'LEASE_BUSY' })
    expect((await store.lease('renew', 'device:phone', 'worker-a', 60, first.token)).fencing).toBe(first.fencing)
    await store.lease('release', 'device:phone', 'worker-a', 60, first.token)
    expect((await store.lease('acquire', 'device:phone', 'worker-b', 60)).fencing).toBe(first.fencing + 1)
  })

  it('indexes artifact content deterministically and rejects out-of-scope paths before init', async () => {
    const path = join(base, 'sample.bin')
    await writeFile(path, Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    const store = await makeStore('run-index', [{ attrs: { path } }])
    const artifact = Object.values(store.state.nodes).find(node => node.kind === 'Artifact')!
    expect(artifact.id).toMatch(/^artifact:sha256:[a-f0-9]{64}$/)
    expect(artifact.attrs.sizeBytes).toBe(4)
    expect(artifact.attrs.magic).toBe('504b0304')
    const outside = await openReverseStore('run-outside', base)
    await expect(outside.init({ goal: 'x', authorization: 'test', roots: [base], artifacts: [{ attrs: { path: join(base, '..', 'outside.bin') } }] }, 'steward'))
      .rejects.toMatchObject({ code: 'SCOPE_PATH_DENIED' })
    expect(outside.state.goal).toBeUndefined()
  })

  it('binds workers to the parent Cell and rejects cross-Cell claims/writes', async () => {
    const store = await makeStore('run-cells')
    await store.cell('open', 'apk', 'steward')
    await store.bindMember('cell-a', 'cell', undefined, 'apk')
    const worker = await store.bindMember('worker-a', 'worker', 'cell-a')
    expect(worker.cell).toBe('apk')
    const rootPlan = store.frontier({ cell: 'root' })[0]!
    await expect(store.claim(rootPlan.actionId, 'cell-a')).rejects.toMatchObject({ code: 'ACTION_NOT_FOUND' })
    const apkPlan = store.frontier({ cell: 'apk' })[0]!
    const claim = await store.claim(apkPlan.actionId, 'worker-a')
    await expect(store.record(claim.token, 'worker-a', { node: { kind: 'Step', key: 'bad', attrs: { cell: 'root' } } }))
      .rejects.toMatchObject({ code: 'CELL_MISMATCH' })
  })

  it('requests handoff after three stalled rotations and leaves the action open', async () => {
    const store = await makeStore('run-watchdog')
    const action = store.frontier()[0]!
    const claim = await store.claim(action.actionId, 'worker-a')
    await store.watchdog('steward')
    await store.watchdog('steward')
    await store.watchdog('steward')
    const result = await store.watchdog('steward')
    expect(result.requests).toHaveLength(1)
    expect(result.watchdog.recoveryAttempts).toBe(1)
    const handoff = await store.completeHandoff(claim.token, 'worker-a', {
      factsWritten: [], leases: [], nextStep: 'reclaim plan', safeToStop: true,
    })
    expect(handoff.status).toBe('completed')
    expect(store.state.claims[action.actionId]?.status).toBe('released')
    expect(store.frontier().some(item => item.actionId === action.actionId)).toBe(true)
  })

  it('requests handoff for a claim older than ten minutes even while graph progress is observed', async () => {
    const store = await makeStore('run-claim-age')
    const action = store.frontier()[0]!
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(2_000_000)
      await store.claim(action.actionId, 'worker-a')
      clock.mockReturnValue(2_000_000 + 10 * 60_000 + 1)
      const result = await store.watchdog('steward')
      expect(result.requests).toHaveLength(1)
      expect(result.claims).toEqual([expect.objectContaining({ actionId: action.actionId, ageSeconds: 600 })])
      expect(result.watchdog.needsHuman).toBe(false)
    } finally {
      clock.mockRestore()
    }
  })

  it('detects evidence content tampering during rebuild', async () => {
    const store = await makeStore('run-tamper')
    await verifiedFinding(store)
    const item = Object.values(store.state.evidence)[0]!
    await writeFile(join(base, 'run-tamper', item.contentPath!), 'tampered evidence')
    clearReverseStoreRegistry()
    await expect(openReverseStore('run-tamper', base)).rejects.toMatchObject({ code: 'CORRUPT_EVIDENCE' })
  })

  it('rebuilds state and validates the event hash chain', async () => {
    const store = await makeStore('run-rebuild', [{ key: 'a.bin' }])
    const before = store.state.seq
    clearReverseStoreRegistry()
    const rebuilt = await openReverseStore('run-rebuild', base)
    expect(rebuilt.state.seq).toBe(before)
    expect(rebuilt.state.goal?.text).toBe('recover the algorithm')
    expect(rebuilt.frontier()[0]?.actionType).toBe('ingest')
    expect(JSON.parse(await readFile(join(base, 'run-rebuild', 'run.lock'), 'utf8')).pid).toBe(process.pid)
  })

  it('enforces Cell, agent and action budgets', async () => {
    const store = await openReverseStore('run-budget', base)
    await store.init({ goal: 'x', authorization: 'test', budget: { maxAgents: 1, maxActions: 1 } }, 'steward')
    await store.bindMember('cell-a', 'cell', undefined, 'root')
    await expect(store.bindMember('worker-a', 'worker', 'cell-a')).rejects.toMatchObject({ code: 'AGENT_BUDGET' })
    const action = store.frontier()[0]!
    await store.claim(action.actionId, 'cell-a')
    await expect(store.claim(action.actionId, 'cell-a')).rejects.toMatchObject({ code: 'BUDGET_EXHAUSTED' })
    const cells = await makeStore('run-cell-limit')
    for (const cell of ['c1', 'c2', 'c3', 'c4']) await cells.cell('open', cell, 'steward')
    for (const cell of ['c1', 'c2', 'c3']) await cells.bindMember(`agent-${cell}`, 'cell', undefined, cell)
    await expect(cells.bindMember('agent-c4', 'cell', undefined, 'c4')).rejects.toMatchObject({ code: 'CELL_LIMIT' })
  })

  it('uses the Jeopardy goal template without weakening verification', async () => {
    const store = await openReverseStore('run-jeopardy', base)
    await store.init({ goal: 'solve challenge', authorization: 'ctf-scope', engagement: 'jeopardy', flagFormat: 'CTF{...}' }, 'steward')
    expect(store.state.goal?.acceptance).toContain('CTF{...}')
    expect(store.state.goal?.acceptance).toContain('independently verify')
  })
})
