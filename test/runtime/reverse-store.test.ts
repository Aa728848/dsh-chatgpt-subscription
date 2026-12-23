import { mkdir, mkdtemp, readdir, rmdir, unlink, writeFile, readFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearReverseStoreRegistry, foldReverseEvent, openReverseStore, type ReverseEvidenceInput, type ReverseStore } from '../../src/host/runtime/reverse/store.ts'
import { normalizeRouteContract } from '../../src/host/runtime/reverse/route-policy.ts'
import { computeFrontier } from '../../src/host/runtime/reverse/frontier.ts'
import { sha256Hex, shortHash } from '../../src/host/runtime/reverse/ids.ts'
import { emptyReverseState, type ReverseEvent, type ReverseRouteContract } from '../../src/host/runtime/reverse/types.ts'

async function cleanup(base: string): Promise<void> {
  let entries: Dirent<string>[] = []
  try { entries = await readdir(base, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const path = join(base, entry.name)
    if (!entry.isDirectory()) { await unlink(path); continue }
    for (const dir of ['cells', 'evidence', 'briefs']) {
      try { for (const file of await readdir(join(path, dir))) await unlink(join(path, dir, file)) } catch {  }
      try { await rmdir(join(path, dir)) } catch {  }
    }
    for (const file of ['graph.jsonl', 'claims.jsonl', 'leases.jsonl', 'audit.jsonl', 'run.lock']) {
      try { await unlink(join(path, file)) } catch {  }
    }
    try { await rmdir(path) } catch {  }
  }
  try { await rmdir(base) } catch {  }
}

const javaRoute = {
  surface: 'java', method: 'static', toolFamily: 'jadx', expectedArtifact: 'Java call graph',
  stopWhen: 'entry and validation call chain are identified', timeboxSeconds: 600, maxAttempts: 3,
}
const nativeRoute = {
  surface: 'native', method: 'dynamic', toolFamily: 'frida', expectedArtifact: 'runtime trace',
  stopWhen: 'native boundary and arguments are observed', timeboxSeconds: 300, maxAttempts: 2,
}

function signedEvents(runId: string, entries: Array<{ kind: ReverseEvent['kind'], payload: Record<string, unknown>, actor?: string }>): ReverseEvent[] {
  const events: ReverseEvent[] = []
  let previous = ''
  for (const [index, entry] of entries.entries()) {
    const baseEvent = {
      v: 1 as const,
      seq: index + 1,
      time: new Date((index + 1) * 1000).toISOString(),
      runId,
      actor: entry.actor ?? 'steward',
      kind: entry.kind,
      payload: entry.payload,
      prev: previous,
    }
    const hash = `sha256:${sha256Hex(JSON.stringify(baseEvent))}`
    events.push({ ...baseEvent, hash })
    previous = hash
  }
  return events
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

  async function makeStore(
    runId: string,
    artifacts: Array<Record<string, unknown>> = [],
    options: { budget?: Record<string, unknown>, criteria?: Array<Record<string, unknown>>, permissions?: string[] } = {},
  ): Promise<ReverseStore> {
    const store = await openReverseStore(runId, base)
    await store.init({
      goal: 'recover the algorithm',
      acceptance: 'independently reproduce it',
      authorization: 'offline-test-scope',
      roots: [base],
      resources: ['device:*'],
      // Existing dynamic-route fixtures explicitly grant execution; default-denial tests initialize their own scope.
      permissions: (options.permissions ?? ['target-execute']) as never,
      artifacts: artifacts as never,
      budget: options.budget as never,
      criteria: (options.criteria ?? [{ id: 'criterion:goal', text: 'independently reproduce it', required: true }]) as never,
    }, 'steward')
    return store
  }

  async function claimPlan(store: ReverseStore, actor = 'producer') {
    const plan = store.frontier()[0]!
    return store.claim(plan.actionId, actor)
  }

  async function verifiedFinding(
    store: ReverseStore, criterionId = 'criterion:goal', key = 'candidate-key', attrs: Record<string, unknown> = {},
    evidence: { producer?: Partial<ReverseEvidenceInput>, verifier?: Partial<ReverseEvidenceInput> } = {},
  ) {
    const producer = await claimPlan(store, 'producer')
    await store.record(producer.token, 'producer', {
      node: { kind: 'Finding', key, label: key, attrs: { criteriaIds: [criterionId], ...attrs } },
    })
    const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding' && node.key === key)!
    await store.evidence(producer.token, 'producer', {
      targetId: finding.id, tool: 'jadx', command: 'jadx Check', inputHash: 'sha256:input', content: `observed output ${key}`,
      ...evidence.producer,
    })
    await store.record(producer.token, 'producer', { node: { id: finding.id, kind: 'Finding', status: 'reproduced' } })
    await expect(store.record(producer.token, 'producer', { node: { id: finding.id, kind: 'Finding', status: 'verified' } }))
      .rejects.toMatchObject({ code: 'VERIFY_CLAIM_REQUIRED' })
    await store.claim(producer.actionId, 'producer', 900, 'release', producer.token)
    const verify = store.frontier().find(action => action.actionType === 'verify' && action.targetId === finding.id)!
    await expect(store.claim(verify.actionId, 'producer')).rejects.toMatchObject({ code: 'VERIFIER_INDEPENDENCE' })
    const verifier = await store.claim(verify.actionId, 'verifier')
    await store.evidence(verifier.token, 'verifier', {
      targetId: finding.id, tool: 'python', command: 'python reproduce.py', inputHash: 'sha256:input',
      content: `independent output ${key}`, reproduction: ['python reproduce.py'],
      ...evidence.verifier,
    })
    await store.record(verifier.token, 'verifier', { node: { id: finding.id, kind: 'Finding', status: 'verified' } })
    await store.claim(verifier.actionId, 'verifier', 900, 'release', verifier.token)
    return { finding, producer, verifier }
  }

  async function openRouteCell(store: ReverseStore, cell: string, route: ReverseRouteContract): Promise<void> {
    await store.cell('open', cell, 'steward', undefined, undefined, route)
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
    const first = await store.claim(action.actionId, 'worker-a', 100)
    const renewed = await store.claim(action.actionId, 'worker-a', 200, 'renew', first.token)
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

  it('keeps reproduce ahead of artifact ingest under the elite cap', async () => {
    const store = await makeStore('run-gate-cap')
    await openRouteCell(store, 'apk', normalizeRouteContract(javaRoute))
    await store.bindMember('cell-a', 'cell', undefined, 'apk')
    const plan = store.frontier({ cell: 'apk' })[0]!
    const claim = await store.claim(plan.actionId, 'cell-a')
    for (const key of ['a.bin', 'b.bin']) {
      await store.record(claim.token, 'cell-a', { node: { kind: 'Artifact', key } })
    }
    await store.record(claim.token, 'cell-a', {
      node: { kind: 'Finding', key: 'summary', attrs: { criteriaIds: ['criterion:goal'] } },
    })
    const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding')!
    await store.evidence(claim.token, 'cell-a', {
      targetId: finding.id, tool: 'tool', command: 'run', inputHash: 'sha256:in', content: 'observed',
    })
    await store.claim(plan.actionId, 'cell-a', 900, 'release', claim.token)

    const capped = store.frontier({ cell: 'apk', eliteCap: 2 })
    expect(capped.filter(action => action.actionType === 'ingest')).toHaveLength(1)
    expect(capped.filter(action => action.actionType === 'reproduce')).toHaveLength(1)
    expect(store.frontier({ cell: 'apk', eliteCap: 2, limit: 1 })[0]?.actionType).toBe('reproduce')
    expect(store.frontierView({ cell: 'apk' }).actions.map(action => action.actionType))
      .toEqual(expect.arrayContaining(['ingest', 'reproduce']))
  })

  it('keeps verify ahead of high-priority ingest and bounds gate actions by the cap', async () => {
    const store = await makeStore('run-gate-verify')
    await openRouteCell(store, 'apk', normalizeRouteContract(javaRoute))
    await store.bindMember('cell-a', 'cell', undefined, 'apk')
    const plan = store.frontier({ cell: 'apk' })[0]!
    const claim = await store.claim(plan.actionId, 'cell-a')
    for (const key of ['a.bin', 'b.bin']) {
      await store.record(claim.token, 'cell-a', { node: { kind: 'Artifact', key } })
    }
    const addFinding = async (key: string, token = claim.token) => {
      await store.record(token, 'cell-a', {
        node: { kind: 'Finding', key, attrs: { criteriaIds: ['criterion:goal'] } },
      })
      const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding' && node.key === key)!
      await store.evidence(token, 'cell-a', {
        targetId: finding.id, tool: 'tool', command: 'run', inputHash: 'sha256:in', content: `observed ${key}`,
      })
      return finding
    }
    const first = await addFinding('first')
    await store.record(claim.token, 'cell-a', { node: { id: first.id, kind: 'Finding', status: 'reproduced' } })
    await store.claim(plan.actionId, 'cell-a', 900, 'release', claim.token)

    const capped = store.frontier({ cell: 'apk', eliteCap: 2 })
    expect(capped).toHaveLength(2)
    expect(capped.filter(action => action.actionType === 'verify')).toHaveLength(1)
    expect(capped.some(action => action.actionType === 'ingest')).toBe(true)
    expect(store.frontier({ cell: 'apk', eliteCap: 2, limit: 1 })[0]?.actionType).toBe('verify')

    const extra = store.frontier({ cell: 'apk', eliteCap: 2 }).find(action => action.actionType === 'ingest')!
    const extraClaim = await store.claim(extra.actionId, 'cell-a')
    const second = await addFinding('second', extraClaim.token)
    const third = await addFinding('third', extraClaim.token)
    await store.claim(extra.actionId, 'cell-a', 900, 'release', extraClaim.token)
    const crowded = store.frontier({ cell: 'apk', eliteCap: 2 })
    expect(crowded).toHaveLength(2)
    expect(crowded.every(action => action.actionType === 'verify' || action.actionType === 'reproduce')).toBe(true)
    expect(crowded.some(action => action.targetId === second.id || action.targetId === third.id)).toBe(true)
  })

  it('claims distinct actions atomically for concurrent next requests', async () => {
    const store = await makeStore('run-next', [{ key: 'a.bin' }, { key: 'b.bin' }])
    const [first, second] = await Promise.all([store.claimNext('worker-a'), store.claimNext('worker-b')])

    expect(first.actionId).not.toBe(second.actionId)
    expect(store.frontierView().available).toBe(0)
    await expect(store.claimNext('worker-c')).rejects.toMatchObject({ code: 'NO_ACTION' })
  })

  it('moves work into the target Cell only after source claims are released', async () => {
    const store = await makeStore('run-merge-claim')
    const route = normalizeRouteContract(javaRoute)
    await openRouteCell(store, 'apk', route)
    await store.bindMember('cell-a', 'cell', undefined, 'apk')
    const plan = store.frontier({ cell: 'apk' })[0]!
    const planClaim = await store.claim(plan.actionId, 'cell-a')
    await store.record(planClaim.token, 'cell-a', { node: { kind: 'Artifact', key: 'sample' } })
    const artifact = Object.values(store.state.nodes).find(node => node.kind === 'Artifact' && node.key === 'sample')!
    const artifactAction = store.frontier({ cell: 'apk' }).find(action => action.targetId === artifact.id)!
    const artifactClaim = await store.claim(artifactAction.actionId, 'cell-a')

    await expect(store.cell('merge', 'apk', 'steward', 'root')).rejects.toMatchObject({ code: 'CELL_BUSY' })
    await store.claim(artifactAction.actionId, 'cell-a', 900, 'release', artifactClaim.token)
    await store.claim(plan.actionId, 'cell-a', 900, 'release', planClaim.token)
    await store.cell('merge', 'apk', 'steward', 'root')
    const view = store.frontierView({ cell: 'root' })
    expect(view.actions.some(action => action.targetId === artifact.id)).toBe(true)
    expect(view.activeClaims.map(claim => claim.actionId)).not.toContain(artifactClaim.actionId)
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

  it('persists generic evidence and requires independent verification before finish', async () => {
    const store = await makeStore('run-evidence')
    const { finding } = await verifiedFinding(store)
    expect(store.state.nodes[finding.id]?.status).toBe('verified')
    expect(store.state.nodes[finding.id]?.evidenceIds).toHaveLength(2)
    const evidence = Object.values(store.state.evidence)
    expect(evidence.every(item => item.targetId === finding.id && item.findingId === finding.id)).toBe(true)
    expect(evidence.some(item => item.producer === 'verifier' && item.verifier === 'verifier')).toBe(true)
    for (const item of evidence) expect(await readFile(join(base, 'run-evidence', item.contentPath!), 'utf8')).toContain('output')
    const proposed = await store.finish('propose', 'verifier', [finding.id])
    expect(proposed.status).toBe('proposed')
    expect((await store.finish('settle', 'steward')).status).toBe('settled')
    expect(store.report()).toContain(finding.id)
    expect(store.report('json')).toMatchObject({ status: 'settled', findings: [{ id: finding.id }], acceptance: [{ covered: true }] })
  })

  it('persists enriched evidence with independent raw output and normalized location', async () => {
    const store = await makeStore('run-enriched-evidence')
    const claim = await claimPlan(store, 'producer')
    await store.record(claim.token, 'producer', { node: { kind: 'Function', key: '0x401000', attrs: { address: '0x401000' } } })
    const fn = Object.values(store.state.nodes).find(node => node.kind === 'Function')!
    const rawOutputPath = join(base, 'ghidra-raw.txt')
    const rawContent = 'complete decompiler output that is larger than the inline summary'
    await writeFile(rawOutputPath, rawContent)
    try {
      const input = {
        targetId: fn.id, tool: 'ghidra', command: 'decompile 0x401000', inputHash: 'sha256:input',
        content: 'bounded summary', rawOutputPath, provider: 'ghidra', operation: 'decompile',
        mode: 'static' as const, effect: 'read-only' as const, coverage: 'one function', limitations: ['static analysis only'],
        location: { artifactSha256: 'ab'.repeat(32), space: 'va' as const, value: '0x00401000' },
      }
      const item = await store.evidence(claim.token, 'producer', input)
      expect(item).toMatchObject({
        outputHash: `sha256:${sha256Hex('bounded summary')}`, rawOutputPath,
        rawOutputHash: `sha256:${sha256Hex(rawContent)}`, rawOutputSizeBytes: Buffer.byteLength(rawContent),
        provider: 'ghidra', operation: 'decompile', mode: 'static', effect: 'read-only',
        location: { artifactSha256: 'ab'.repeat(32), space: 'va', value: '0x401000' },
      })
      expect((await store.evidence(claim.token, 'producer', input)).id).toBe(item.id)
      expect(store.report('json').evidenceSummary).toMatchObject({
        total: 1, withLocation: 1, retainedOutput: 1, byProvider: { ghidra: 1 }, byMode: { static: 1 },
      })
      clearReverseStoreRegistry()
      const reopened = await openReverseStore('run-enriched-evidence', base)
      expect(reopened.state.evidence[item.id]).toMatchObject({ rawOutputHash: item.rawOutputHash, location: { value: '0x401000' }, limitations: ['static analysis only'] })
    } finally {
      await unlink(rawOutputPath).catch(() => undefined)
    }
  })

  it('keeps the legacy evidence id stable and verifies raw output hashes', async () => {
    const store = await makeStore('run-legacy-evidence-id')
    const claim = await claimPlan(store, 'producer')
    await store.record(claim.token, 'producer', { node: { kind: 'Step', key: 'legacy' } })
    const step = Object.values(store.state.nodes).find(node => node.kind === 'Step')!
    const item = await store.evidence(claim.token, 'producer', {
      targetId: step.id, tool: 'tool', command: 'run', inputHash: 'sha256:in', outputHash: 'sha256:out',
    })
    const legacyId = `evidence:${shortHash(JSON.stringify([step.id, 'producer', 'tool', 'run', 'sha256:in', 'sha256:out', undefined]))}`
    expect(item.id).toBe(legacyId)
    const rawOutputPath = join(base, 'raw.txt')
    await writeFile(rawOutputPath, 'actual bytes')
    try {
      await expect(store.evidence(claim.token, 'producer', {
        targetId: step.id, tool: 'tool', command: 'run raw', inputHash: 'sha256:in', rawOutputPath, outputHash: 'sha256:wrong',
      })).rejects.toMatchObject({ code: 'EVIDENCE_HASH_MISMATCH' })
    } finally {
      await unlink(rawOutputPath).catch(() => undefined)
    }
  })

  it('accepts raw-only evidence with a bare digest, normalizes a string limitation and resolves release from its token', async () => {
    const store = await makeStore('run-legacy-evidence-inputs')
    const claim = await claimPlan(store)
    await store.record(claim.token, 'producer', { node: { kind: 'Step', key: 'raw-only' } })
    const step = Object.values(store.state.nodes).find(node => node.kind === 'Step')!
    const rawOutputPath = join(base, 'raw-only.txt')
    const raw = 'exact raw bytes for the only retained output'
    await writeFile(rawOutputPath, raw)
    const digest = sha256Hex(raw)
    const withBareDigest = await store.evidence(claim.token, 'producer', {
      targetId: step.id, tool: 'file', command: 'inspect raw', inputHash: 'sha256:in',
      rawOutputPath, outputHash: digest, limitations: 'static analysis only',
    })
    expect(withBareDigest).toMatchObject({
      outputHash: `sha256:${digest}`, rawOutputHash: `sha256:${digest}`, limitations: ['static analysis only'],
    })
    const pathOnly = await store.evidence(claim.token, 'producer', {
      targetId: step.id, tool: 'file', command: 'raw path only', inputHash: 'sha256:in', rawOutputPath,
    })
    expect(pathOnly.outputHash).toBe(`sha256:${digest}`)
    const released = await store.claim(undefined, 'producer', 900, 'release', claim.token)
    expect(released.status).toBe('released')
    await unlink(rawOutputPath).catch(() => undefined)
  })

  it('accepts the top-level artifact path alias while retaining normalized attrs.path', async () => {
    const sample = join(base, 'sample-alias.bin')
    await writeFile(sample, 'MZ alias input')
    const store = await makeStore('run-artifact-path-alias', [{ path: sample }])
    const artifact = Object.values(store.state.nodes).find(node => node.kind === 'Artifact')
    expect(artifact?.attrs).toMatchObject({ path: sample, cell: 'root' })
  })

  it('rejects finish until verified Findings cover every required criterion', async () => {
    const store = await makeStore('run-criteria', [], {
      criteria: [
        { id: 'algorithm', text: 'recover the algorithm', required: true },
        { id: 'reproduction', text: 'reproduce it independently', required: true },
      ],
    })
    const first = await verifiedFinding(store, 'algorithm', 'algorithm-finding')
    await expect(store.finish('propose', 'verifier', [first.finding.id])).rejects.toMatchObject({ code: 'ACCEPTANCE_INCOMPLETE' })
    const second = await verifiedFinding(store, 'reproduction', 'reproduction-finding')
    const proposed = await store.finish('propose', 'verifier', [first.finding.id, second.finding.id])
    expect(proposed.status).toBe('proposed')
    expect(store.report('json')).toMatchObject({ acceptance: [{ covered: true }, { covered: true }] })
  })

  it('names valid Goal criteria when a Finding cites an unknown id', async () => {
    const store = await makeStore('run-criteria-hint', [], {
      criteria: [{ id: 'algorithm', text: 'recover the algorithm', required: true }],
    })
    const plan = store.frontier()[0]!
    const claim = await store.claim(plan.actionId, 'producer')
    await expect(store.record(claim.token, 'producer', {
      node: { kind: 'Finding', key: 'unknown', attrs: { criteriaIds: ['missing'] } },
    })).rejects.toMatchObject({ code: 'CRITERIA_UNKNOWN', message: expect.stringContaining('valid criteria: algorithm') })
    await expect(store.record(claim.token, 'producer', {
      node: { kind: 'Finding', key: 'empty', attrs: {} },
    })).rejects.toMatchObject({ code: 'CRITERIA_REQUIRED', message: expect.stringContaining('valid criteria: algorithm') })
  })

  it('flags observed Findings awaiting reproduce/verify in the report', async () => {
    const store = await makeStore('run-pending-finding')
    const plan = store.frontier()[0]!
    const claim = await store.claim(plan.actionId, 'producer')
    await store.record(claim.token, 'producer', {
      node: { kind: 'Finding', key: 'pending', attrs: { criteriaIds: ['criterion:goal'] } },
    })
    const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding')!
    await store.evidence(claim.token, 'producer', {
      targetId: finding.id, tool: 'tool', command: 'run', inputHash: 'sha256:in', content: 'observed',
    })
    expect(store.report('json').residualRisk).toContain('1 Finding(s) awaiting reproduce/verify')
  })

  it('refuses finish while a Finding is only observed', async () => {
    const store = await makeStore('run-observed-finish')
    const plan = store.frontier()[0]!
    const claim = await store.claim(plan.actionId, 'producer')
    await store.record(claim.token, 'producer', {
      node: { kind: 'Finding', key: 'observed-only', attrs: { criteriaIds: ['criterion:goal'] } },
    })
    const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding')!
    await store.evidence(claim.token, 'producer', {
      targetId: finding.id, tool: 'tool', command: 'run', inputHash: 'sha256:in', content: 'observed',
    })
    await expect(store.finish('propose', 'producer', [finding.id])).rejects.toMatchObject({ code: 'FINDING_NOT_READY' })
  })

  it('rejects an all-optional acceptance contract and enforces the Jeopardy flag format', async () => {
    const optional = await openReverseStore('run-optional', base)
    await expect(optional.init({
      goal: 'x', authorization: 'test', criteria: [{ id: 'optional', text: 'nice to have', required: false }],
    }, 'steward')).rejects.toMatchObject({ code: 'CRITERIA_REQUIRED' })

    const store = await openReverseStore('run-flag', base)
    await store.init({
      goal: 'solve', authorization: 'test', engagement: 'jeopardy', flagFormat: 'CTF{...}',
      criteria: [{ id: 'flag', text: 'caller supplied optional flag', required: false }],
    }, 'steward')
    expect(store.state.goal?.criteria).toEqual([expect.objectContaining({ id: 'flag', required: true })])
    const { finding } = await verifiedFinding(store, 'flag', 'flag-finding', { submission: 'CTF{verified}' })
    await expect(store.finish('propose', 'verifier', [finding.id])).resolves.toMatchObject({ status: 'proposed' })

    const invalid = await openReverseStore('run-flag-invalid', base)
    await invalid.init({ goal: 'solve', authorization: 'test', engagement: 'jeopardy', flagFormat: 'CTF{...}' }, 'steward')
    const wrong = await verifiedFinding(invalid, 'flag', 'wrong-flag', { submission: 'flag{wrong}' })
    await expect(invalid.finish('propose', 'verifier', [wrong.finding.id])).rejects.toMatchObject({ code: 'FLAG_FORMAT_MISMATCH' })
    const rewrite = await claimPlan(invalid, 'rewriter')
    await expect(invalid.record(rewrite.token, 'rewriter', { node: { id: wrong.finding.id, kind: 'Finding', attrs: { submission: 'CTF{rewritten}' } } }))
      .rejects.toMatchObject({ code: 'SUBMISSION_IMMUTABLE' })
  })

  it('allows a fully covered run to finalize after its deadline', async () => {
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(3_000_000)
      const store = await makeStore('run-finish-after-deadline', [], { budget: { deadline: new Date(3_060_000).toISOString() } })
      const { finding } = await verifiedFinding(store)
      clock.mockReturnValue(3_061_000)
      await expect(store.finish('propose', 'verifier', [finding.id])).resolves.toMatchObject({ status: 'proposed' })
      await expect(store.finish('settle', 'steward')).resolves.toMatchObject({ status: 'settled' })
    } finally {
      clock.mockRestore()
    }
  })

  it('rejects skipped or reversed Finding transitions', async () => {
    const store = await makeStore('run-finding-transitions')
    const claim = await claimPlan(store, 'producer')
    await store.record(claim.token, 'producer', { node: { kind: 'Finding', key: 'candidate', attrs: { criteriaIds: ['criterion:goal'] } } })
    const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding')!
    await expect(store.record(claim.token, 'producer', { node: { id: finding.id, kind: 'Finding', status: 'reproduced' } }))
      .rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' })
    await store.evidence(claim.token, 'producer', { targetId: finding.id, tool: 'tool', command: 'run', inputHash: 'sha256:in', content: 'observed' })
    await expect(store.record(claim.token, 'producer', { node: { id: finding.id, kind: 'Finding', status: 'proposed' } }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION' })
  })

  it('keeps Finding identity and acceptance tags immutable and binds verification to the verify action', async () => {
    const store = await makeStore('run-finding-identity', [], {
      criteria: [{ id: 'a', text: 'criterion a', required: true }, { id: 'b', text: 'criterion b', required: true }],
    })
    const producer = await claimPlan(store, 'producer')
    await store.record(producer.token, 'producer', { node: { kind: 'Finding', key: 'candidate', attrs: { criteriaIds: ['a'] } } })
    const finding = Object.values(store.state.nodes).find(node => node.kind === 'Finding')!
    await expect(store.record(producer.token, 'producer', { node: { id: finding.id, kind: 'Finding', attrs: { producedBy: 'verifier' } } }))
      .rejects.toMatchObject({ code: 'IDENTITY_IMMUTABLE' })
    await store.evidence(producer.token, 'producer', { targetId: finding.id, tool: 'tool', command: 'run', inputHash: 'sha256:in', content: 'observed' })
    await expect(store.record(producer.token, 'producer', { node: { id: finding.id, kind: 'Finding', attrs: { criteriaIds: ['a', 'b'] } } }))
      .rejects.toMatchObject({ code: 'CRITERIA_IMMUTABLE' })
    await store.record(producer.token, 'producer', { node: { kind: 'Step', key: 'unrelated' } })
    await store.record(producer.token, 'producer', { node: { id: finding.id, kind: 'Finding', status: 'reproduced' } })
    await store.claim(producer.actionId, 'producer', 900, 'release', producer.token)

    const unrelated = store.frontier().find(action => action.actionType === 'trace')!
    const attacker = await store.claim(unrelated.actionId, 'attacker')
    await expect(store.evidence(attacker.token, 'attacker', { targetId: finding.id, tool: 'tool', command: 'fake', inputHash: 'sha256:fake', content: 'fake', reproduction: ['fake'] }))
      .rejects.toMatchObject({ code: 'VERIFY_CLAIM_REQUIRED' })
    await expect(store.record(attacker.token, 'attacker', { node: { id: finding.id, kind: 'Finding', status: 'verified' } }))
      .rejects.toMatchObject({ code: 'VERIFY_CLAIM_REQUIRED' })
    await store.claim(unrelated.actionId, 'attacker', 900, 'release', attacker.token)

    const verify = store.frontier().find(action => action.actionType === 'verify' && action.targetId === finding.id)!
    const verifier = await store.claim(verify.actionId, 'verifier')
    await store.evidence(verifier.token, 'verifier', { targetId: finding.id, tool: 'tool', command: 'verify', inputHash: 'sha256:in', content: 'verified', reproduction: ['verify'] })
    await store.record(verifier.token, 'verifier', { node: { id: finding.id, kind: 'Finding', status: 'verified' } })
    await expect(store.record(verifier.token, 'verifier', { node: { id: finding.id, kind: 'Finding', attrs: { criteriaIds: ['a', 'b'] } } }))
      .rejects.toMatchObject({ code: 'CRITERIA_IMMUTABLE' })
  })

  it('rejects work from a closed Cell', async () => {
    const store = await makeStore('run-closed-cell')
    await openRouteCell(store, 'java', normalizeRouteContract(javaRoute))
    await store.bindMember('cell-a', 'cell', undefined, 'java')
    const plan = store.frontier({ cell: 'java' })[0]!
    const claim = await store.claim(plan.actionId, 'cell-a')
    await store.record(claim.token, 'cell-a', { node: { kind: 'Step', key: 'queued-step' } })
    await store.claim(plan.actionId, 'cell-a', 900, 'release', claim.token)
    const lease = await store.lease('acquire', 'device:phone', 'cell-a', 600)
    await store.cell('close', 'java', 'steward')
    expect(store.frontier({ cell: 'java' })).toEqual([])
    expect(() => store.frontierView({ cell: 'java' })).toThrowError(expect.objectContaining({ code: 'CELL_CLOSED' }))
    await expect(store.bindMember('cell-a', 'cell', undefined, 'java')).rejects.toMatchObject({ code: 'CELL_CLOSED' })
    await expect(store.claimNext('cell-a')).rejects.toMatchObject({ code: 'CELL_CLOSED' })
    await expect(store.lease('release', 'device:phone', 'cell-a', 600, lease.token)).resolves.toMatchObject({ status: 'released' })
  })

  it('rejects merging a Cell while one of its claims is still active', async () => {
    const store = await makeStore('run-merge-busy')
    await openRouteCell(store, 'java', normalizeRouteContract(javaRoute))
    await store.bindMember('cell-a', 'cell', undefined, 'java')
    const plan = store.frontier({ cell: 'java' })[0]!
    const claim = await store.claim(plan.actionId, 'cell-a')
    await expect(store.cell('merge', 'java', 'steward', 'root')).rejects.toMatchObject({ code: 'CELL_BUSY' })
    await store.record(claim.token, 'cell-a', { node: { kind: 'Step', key: 'still-open' } })
    await store.claim(plan.actionId, 'cell-a', 900, 'release', claim.token)
    await expect(store.cell('merge', 'java', 'steward', 'root')).resolves.toMatchObject({ seq: expect.any(Number) })
  })

  it('rejects conflicting contracts for one route tuple and node overrides inside a route Cell', async () => {
    const store = await makeStore('run-route-contract')
    const first = normalizeRouteContract(javaRoute)
    const claim = await claimPlan(store, 'planner')
    await store.record(claim.token, 'planner', { node: { kind: 'Hypothesis', key: 'java-h', attrs: { route: first } } })
    await expect(store.record(claim.token, 'planner', { node: { kind: 'Hypothesis', key: 'java-h-2', attrs: { route: { ...javaRoute, maxAttempts: 100 } } } }))
      .rejects.toMatchObject({ code: 'ROUTE_CONTRACT_CONFLICT' })
    await expect(store.cell('open', 'java', 'steward', undefined, undefined, { ...javaRoute, timeboxSeconds: 30 }))
      .rejects.toMatchObject({ code: 'ROUTE_CONTRACT_CONFLICT' })
    await store.claim(claim.actionId, 'planner', 900, 'release', claim.token)
    const native = normalizeRouteContract(nativeRoute)
    await openRouteCell(store, 'native', native)
    await store.bindMember('cell-a', 'cell', undefined, 'native')
    const plan = store.frontier({ cell: 'native' })[0]!
    const cellClaim = await store.claim(plan.actionId, 'cell-a')
    await expect(store.record(cellClaim.token, 'cell-a', { node: { kind: 'Hypothesis', key: 'override', attrs: { route: javaRoute } } }))
      .rejects.toMatchObject({ code: 'ROUTE_OVERRIDE' })
  })

  it('rejects cross-Cell edges and mutation of an existing edge identity', async () => {
    const store = await makeStore('run-edges')
    await openRouteCell(store, 'java', normalizeRouteContract(javaRoute))
    await openRouteCell(store, 'native', normalizeRouteContract(nativeRoute))
    await store.bindMember('cell-a', 'cell', undefined, 'java')
    await store.bindMember('cell-b', 'cell', undefined, 'native')
    const nativePlan = store.frontier({ cell: 'native' })[0]!
    const nativeClaim = await store.claim(nativePlan.actionId, 'cell-b')
    await store.record(nativeClaim.token, 'cell-b', { node: { kind: 'Fact', key: 'native-fact' } })
    await store.claim(nativePlan.actionId, 'cell-b', 900, 'release', nativeClaim.token)
    const javaPlan = store.frontier({ cell: 'java' })[0]!
    const javaClaim = await store.claim(javaPlan.actionId, 'cell-a')
    await store.record(javaClaim.token, 'cell-a', { node: { kind: 'Fact', key: 'java-fact-a' } })
    await store.record(javaClaim.token, 'cell-a', { node: { kind: 'Fact', key: 'java-fact-b' } })
    const facts = Object.values(store.state.nodes).filter(node => node.kind === 'Fact')
    const javaA = facts.find(node => node.key === 'java-fact-a')!
    const javaB = facts.find(node => node.key === 'java-fact-b')!
    const nativeFact = facts.find(node => node.key === 'native-fact')!
    await expect(store.record(javaClaim.token, 'cell-a', { edge: { from: javaA.id, to: nativeFact.id, kind: 'supports' } }))
      .rejects.toMatchObject({ code: 'CELL_MISMATCH' })
    await store.record(javaClaim.token, 'cell-a', { edge: { id: 'edge:stable', from: javaA.id, to: javaB.id, kind: 'supports' } })
    await expect(store.record(javaClaim.token, 'cell-a', { edge: { id: 'edge:stable', from: javaA.id, to: javaB.id, kind: 'contradicts' } }))
      .rejects.toMatchObject({ code: 'EDGE_IMMUTABLE' })
  })

  it('invalidates finish when a later fact arrives', async () => {
    const store = await makeStore('run-finish')
    const { finding } = await verifiedFinding(store)
    await store.finish('propose', 'verifier', [finding.id])
    const claim = await claimPlan(store, 'late-worker')
    await store.record(claim.token, 'late-worker', { node: { kind: 'Step', key: 'late-step' } })
    expect(store.state.finish?.status).toBe('invalidated')
    await store.claim(claim.actionId, 'late-worker', 900, 'release', claim.token)
    await expect(store.finish('settle', 'steward')).rejects.toMatchObject({ code: 'FINISH_NOT_PROPOSED' })
  })

  it('attaches evidence to Facts, Hypotheses, Experiments and edges with enforced transitions', async () => {
    const store = await makeStore('run-generic-evidence')
    const claim = await claimPlan(store, 'explorer')
    await store.record(claim.token, 'explorer', { node: { kind: 'Fact', key: 'fact', label: 'fact' } })
    const fact = Object.values(store.state.nodes).find(node => node.kind === 'Fact')!
    await expect(store.record(claim.token, 'explorer', { node: { id: fact.id, kind: 'Fact', status: 'observed' } }))
      .rejects.toMatchObject({ code: 'USE_EVIDENCE' })
    await store.evidence(claim.token, 'explorer', { targetId: fact.id, tool: 'file', command: 'file sample', inputHash: 'sha256:fact', content: 'ELF' })
    expect(store.state.nodes[fact.id]?.status).toBe('observed')

    await store.record(claim.token, 'explorer', { node: { kind: 'Hypothesis', key: 'hypothesis', label: 'hypothesis' } })
    const hypothesis = Object.values(store.state.nodes).find(node => node.kind === 'Hypothesis')!
    await expect(store.record(claim.token, 'explorer', { node: { id: hypothesis.id, kind: 'Hypothesis', status: 'supported' } }))
      .rejects.toMatchObject({ code: 'INVALID_TRANSITION' })
    await store.record(claim.token, 'explorer', { node: { id: hypothesis.id, kind: 'Hypothesis', status: 'running' } })
    await expect(store.record(claim.token, 'explorer', { node: { id: hypothesis.id, kind: 'Hypothesis', status: 'supported' } }))
      .rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' })
    await store.evidence(claim.token, 'explorer', { targetId: hypothesis.id, tool: 'jadx', command: 'jadx H', inputHash: 'sha256:h', content: 'supports H' })
    await store.record(claim.token, 'explorer', { node: { id: hypothesis.id, kind: 'Hypothesis', status: 'supported' } })

    await store.record(claim.token, 'explorer', { node: { kind: 'Experiment', key: 'experiment', label: 'experiment' } })
    const experiment = Object.values(store.state.nodes).find(node => node.kind === 'Experiment')!
    await store.record(claim.token, 'explorer', { node: { id: experiment.id, kind: 'Experiment', status: 'running' } })
    await expect(store.record(claim.token, 'explorer', { node: { id: experiment.id, kind: 'Experiment', status: 'completed' } }))
      .rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' })
    await store.evidence(claim.token, 'explorer', { targetId: experiment.id, tool: 'frida', command: 'frida E', inputHash: 'sha256:e', content: 'refutes H' })
    await expect(store.record(claim.token, 'explorer', { node: { id: experiment.id, kind: 'Experiment', status: 'completed' } }))
      .rejects.toMatchObject({ code: 'OUTCOME_REQUIRED' })
    await store.record(claim.token, 'explorer', { node: { id: experiment.id, kind: 'Experiment', status: 'completed', attrs: { outcome: 'refuted' } } })

    await store.record(claim.token, 'explorer', { edge: { from: fact.id, to: hypothesis.id, kind: 'supports' } })
    const edge = Object.values(store.state.edges)[0]!
    await store.evidence(claim.token, 'explorer', { targetId: edge.id, tool: 'graph', command: 'graph verify', inputHash: 'sha256:edge', content: 'edge checked' })
    expect(store.state.edges[edge.id]?.evidenceIds).toHaveLength(1)
  })

  it('counts only substantive increments and ignores duplicate evidence or graph churn', async () => {
    const store = await makeStore('run-progress')
    const claim = await claimPlan(store, 'explorer')
    const initial = store.state.progress.lastSeq
    await store.record(claim.token, 'explorer', { node: { kind: 'Step', key: 'analysis-only' } })
    await store.record(claim.token, 'explorer', { node: { kind: 'Step', key: 'analysis-only' } })
    expect(store.state.progress.lastSeq).toBe(initial)
    const step = Object.values(store.state.nodes).find(node => node.kind === 'Step')!
    const first = await store.evidence(claim.token, 'explorer', { targetId: step.id, tool: 'tool', command: 'tool run', inputHash: 'sha256:input', content: 'output' })
    const progressed = store.state.progress.lastSeq
    expect(progressed).toBeGreaterThan(initial)
    const duplicate = await store.evidence(claim.token, 'explorer', { targetId: step.id, tool: 'tool', command: 'tool run', inputHash: 'sha256:input', content: 'output' })
    expect(duplicate.id).toBe(first.id)
    expect(store.state.progress.lastSeq).toBe(progressed)
    await store.record(claim.token, 'explorer', { node: { kind: 'Artifact', key: 'inventory', attrs: { sha256: 'abc' } } })
    expect(store.state.progress.lastSeq).toBeGreaterThan(progressed)
    const artifactProgress = store.state.progress.lastSeq
    await store.record(claim.token, 'explorer', { node: { id: Object.values(store.state.nodes).find(node => node.key === 'inventory')!.id, kind: 'Artifact', attrs: { sha256: 'abc' } } })
    expect(store.state.progress.lastSeq).toBe(artifactProgress)
  })

  it('requires failure output evidence before a failed Experiment counts as progress', async () => {
    const store = await makeStore('run-failed-experiment')
    const claim = await claimPlan(store, 'explorer')
    await store.record(claim.token, 'explorer', { node: { kind: 'Experiment', key: 'experiment' } })
    const experiment = Object.values(store.state.nodes).find(node => node.kind === 'Experiment')!
    await store.record(claim.token, 'explorer', { node: { id: experiment.id, kind: 'Experiment', status: 'running' } })
    const before = store.state.progress.lastSeq
    await expect(store.record(claim.token, 'explorer', { node: { id: experiment.id, kind: 'Experiment', status: 'failed' } }))
      .rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' })
    expect(store.state.progress.lastSeq).toBe(before)
    await store.evidence(claim.token, 'explorer', { targetId: experiment.id, tool: 'frida', command: 'frida run', inputHash: 'sha256:in', content: 'attach failed' })
    await store.record(claim.token, 'explorer', { node: { id: experiment.id, kind: 'Experiment', status: 'failed' } })
    expect(store.state.progress.lastSeq).toBeGreaterThan(before)
  })

  it('enforces the run deadline for new work while allowing an existing attempt to persist its result', async () => {
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(1_000_000)
      const store = await makeStore('run-deadline', [], { budget: { deadline: new Date(1_060_000).toISOString(), maxActions: 10 } })
      const claim = await claimPlan(store, 'worker-a')
      clock.mockReturnValue(1_061_000)
      await expect(store.claimNext('worker-b')).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
      await expect(store.claim(claim.actionId, 'worker-a', 900, 'renew', claim.token)).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' })
      await store.record(claim.token, 'worker-a', { node: { kind: 'Step', key: 'late-result' } })
      expect((await store.watchdog('steward')).deadlineExceeded).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it('stops without acceptance, blocks new work and preserves partial results', async () => {
    const store = await makeStore('run-stop')
    const claim = await claimPlan(store, 'worker-a')
    const stop = await store.stop('budget', 'steward', 'budget exhausted')
    expect(stop).toMatchObject({ status: 'stopped', reason: 'budget' })
    await expect(store.claimNext('worker-b')).rejects.toMatchObject({ code: 'RUN_STOPPED' })
    await store.record(claim.token, 'worker-a', { node: { kind: 'Step', key: 'partial-result' } })
    await expect(store.stop('operator', 'steward')).rejects.toMatchObject({ code: 'ALREADY_STOPPED' })
    expect(store.report('json')).toMatchObject({ status: 'stopped', stop: { reason: 'budget' } })
  })

  it('requires explicit orthogonal route Cells and enforces route timeboxes and attempt budgets', async () => {
    const store = await makeStore('run-routes')
    const route = normalizeRouteContract({ ...javaRoute, timeboxSeconds: 10, maxAttempts: 1 })
    await expect(store.cell('open', 'java', 'steward')).rejects.toMatchObject({ code: 'INVALID_ROUTE' })
    await openRouteCell(store, 'java', route)
    await expect(store.cell('open', 'java-copy', 'steward', undefined, undefined, route)).rejects.toMatchObject({ code: 'ROUTE_DUPLICATE' })
    await store.bindMember('cell-a', 'cell', undefined, 'java')
    const plan = store.frontier({ cell: 'java' })[0]!
    expect(plan.routeId).toBe(route.id)
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(2_000_000)
      const claim = await store.claim(plan.actionId, 'cell-a')
      clock.mockReturnValue(2_011_000)
      await expect(store.claim(plan.actionId, 'cell-a', 900, 'renew', claim.token)).rejects.toMatchObject({ code: 'TIMEBOX_EXPIRED' })
      await expect(store.record(claim.token, 'cell-a', { node: { kind: 'Step', key: 'too-late' } })).rejects.toMatchObject({ code: 'CLAIM_EXPIRED' })
    } finally {
      clock.mockRestore()
    }
    expect(store.frontier({ cell: 'java' })).toEqual([])
    expect(store.state.routes[route.id]).toMatchObject({ attempts: 1 })
  })

  it('reserves the configured action share for an unexplored route', async () => {
    const store = await makeStore('run-diversity', [], { budget: { maxActions: 6, diversityReserve: 0.2 } })
    const first = normalizeRouteContract({ ...javaRoute, maxAttempts: 0 })
    const second = normalizeRouteContract(nativeRoute)
    const plan = await claimPlan(store, 'planner')
    await store.record(plan.token, 'planner', { node: { kind: 'Hypothesis', key: 'java-h', attrs: { route: first } } })
    await store.record(plan.token, 'planner', { node: { kind: 'Hypothesis', key: 'native-h', attrs: { route: second } } })
    await store.claim(plan.actionId, 'planner', 900, 'release', plan.token)
    await store.bindMember('cell-a', 'cell', undefined, 'root')
    const javaAction = store.frontier().find(action => action.routeId === first.id)!
    for (let index = 0; index < 3; index += 1) {
      const claim = await store.claim(javaAction.actionId, 'cell-a')
      await store.claim(javaAction.actionId, 'cell-a', 900, 'release', claim.token)
    }
    await expect(store.claim(javaAction.actionId, 'cell-a')).rejects.toMatchObject({ code: 'DIVERSITY_RESERVE' })
    const reserved = await store.claimNext('cell-a')
    expect(reserved.routeId).toBe(second.id)
    expect(store.report('json').metrics.routeSwitches).toBeGreaterThanOrEqual(2)
  })

  it('denies sensitive routes by default and requires a lease held by the claimant in the same Cell', async () => {
    const denied = await makeStore('run-route-denied', [], { permissions: [] })
    await expect(openRouteCell(denied, 'native', normalizeRouteContract(nativeRoute)))
      .rejects.toMatchObject({ code: 'SCOPE_PERMISSION_DENIED' })
    const deniedClaim = await claimPlan(denied, 'producer')
    await denied.record(deniedClaim.token, 'producer', { node: { kind: 'Step', key: 'sensitive-evidence' } })
    const step = Object.values(denied.state.nodes).find(node => node.kind === 'Step')!
    await expect(denied.evidence(deniedClaim.token, 'producer', {
      targetId: step.id, tool: 'debugger', command: 'write register', inputHash: 'sha256:in', content: 'written', effect: 'debug-write',
    })).rejects.toMatchObject({ code: 'SCOPE_PERMISSION_DENIED' })

    const store = await makeStore('run-route-lease')
    await openRouteCell(store, 'native', normalizeRouteContract({ ...nativeRoute, resources: ['device:phone'] }))
    await store.bindMember('worker', 'cell', undefined, 'native')
    const action = store.frontier({ cell: 'native' })[0]!
    const otherLease = await store.lease('acquire', 'device:phone', 'other', 600)
    await expect(store.claim(action.actionId, 'worker')).rejects.toMatchObject({ code: 'ROUTE_LEASE_REQUIRED' })
    await store.lease('release', 'device:phone', 'other', 600, otherLease.token)
    const workerLease = await store.lease('acquire', 'device:phone', 'worker', 600)
    const claim = await store.claim(action.actionId, 'worker')
    expect(claim.actor).toBe('worker')
    await store.claim(action.actionId, 'worker', 900, 'release', claim.token)
    await store.lease('release', 'device:phone', 'worker', 600, workerLease.token)
  })

  it('requires a different canonical engine family for cross-engine proof', async () => {
    const criteria = [{ id: 'criterion:goal', text: 'verify across engines', required: true, proof: 'cross-engine' }]
    const same = await makeStore('run-cross-same', [], { criteria })
    const sameFinding = await verifiedFinding(same, 'criterion:goal', 'same-engine', {}, {
      producer: { provider: 'ghidra-mcp', limitations: ['static'] },
      verifier: { provider: 'pyghidra', limitations: ['static'] },
    })
    await expect(same.finish('propose', 'verifier', [sameFinding.finding.id]))
      .rejects.toMatchObject({ code: 'ACCEPTANCE_INCOMPLETE' })

    const distinct = await makeStore('run-cross-distinct', [], { criteria })
    const distinctFinding = await verifiedFinding(distinct, 'criterion:goal', 'distinct-engine', {}, {
      producer: { provider: 'ghidra-mcp', limitations: ['static'] },
      verifier: { provider: 'idalib', limitations: ['static'] },
    })
    await expect(distinct.finish('propose', 'verifier', [distinctFinding.finding.id])).resolves.toMatchObject({ status: 'proposed' })
  })

  it('requires the independent verifier to supply behavioral evidence', async () => {
    const criteria = [{ id: 'criterion:goal', text: 'verify behavior independently', required: true, proof: 'behavioral' }]
    const producerOnly = await makeStore('run-behavior-producer', [], { criteria })
    const unproven = await verifiedFinding(producerOnly, 'criterion:goal', 'producer-behavior', {}, {
      producer: { mode: 'rebuild', effect: 'execute', coverage: 'producer suite', limitations: ['producer only'], reproduction: ['run producer suite'] },
      verifier: { mode: 'static', effect: 'read-only', limitations: ['static review only'] },
    })
    await expect(producerOnly.finish('propose', 'verifier', [unproven.finding.id]))
      .rejects.toMatchObject({ code: 'ACCEPTANCE_INCOMPLETE' })

    const independent = await makeStore('run-behavior-independent', [], { criteria })
    const proven = await verifiedFinding(independent, 'criterion:goal', 'independent-behavior', {}, {
      producer: { provider: 'ghidra', mode: 'static', effect: 'read-only', limitations: ['static draft'] },
      verifier: {
        provider: 'local-compiler', mode: 'rebuild', effect: 'execute', coverage: 'independent functional tests',
        limitations: ['tested paths only'], reproduction: ['compile and run independent tests'],
      },
    })
    await expect(independent.finish('propose', 'verifier', [proven.finding.id])).resolves.toMatchObject({ status: 'proposed' })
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

  it('does not settle while a resource lease is active', async () => {
    const store = await makeStore('run-settle-lease')
    const { finding } = await verifiedFinding(store)
    const lease = await store.lease('acquire', 'device:phone', 'worker-a', 600)
    await store.finish('propose', 'verifier', [finding.id])
    await expect(store.finish('settle', 'steward')).rejects.toMatchObject({ code: 'LEASES_ACTIVE' })
    expect(store.report('json').residualRisk).toContain('1 active lease(s)')
    await store.lease('release', 'device:phone', 'worker-a', 600, lease.token)
    await expect(store.finish('settle', 'steward')).resolves.toMatchObject({ status: 'settled' })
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
    await openRouteCell(store, 'apk', normalizeRouteContract(javaRoute))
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

  it('does not treat repeated watchdog calls as elapsed stall time', async () => {
    const store = await makeStore('run-watchdog')
    const action = store.frontier()[0]!
    const clock = vi.spyOn(Date, 'now')
    try {
      const start = Date.now()
      clock.mockReturnValue(start)
      await store.claim(action.actionId, 'worker-a')
      for (let index = 0; index < 3; index += 1) await store.watchdog('steward')
      const result = await store.watchdog('steward')
      expect(result.stalled).toBe(false)
      expect(store.state.claims[action.actionId]?.status).toBe('active')
    } finally {
      clock.mockRestore()
    }
  })

  it('reports two minutes of silence as an observation without interrupting the claim', async () => {
    const store = await makeStore('run-watchdog-time')
    const action = store.frontier()[0]!
    const clock = vi.spyOn(Date, 'now')
    try {
      const start = Date.now()
      clock.mockReturnValue(start)
      await store.claim(action.actionId, 'worker-a')
      clock.mockReturnValue(start + 119_999)
      const before = await store.watchdog('steward')
      expect(before.stalled).toBe(false)

      clock.mockReturnValue(start + 120_000)
      const result = await store.watchdog('steward')
      expect(result.stalled).toBe(true)
      expect(result.secondsSinceProgress).toBe(120)
      expect(store.state.claims[action.actionId]?.status).toBe('active')

      clock.mockReturnValue(start + 300_000)
      const later = await store.watchdog('steward')
      expect(later.stalled).toBe(true)
      expect(store.state.claims[action.actionId]?.status).toBe('active')
    } finally {
      clock.mockRestore()
    }
  })

  it('rejects handoff completion after a direct release or a completed handoff', async () => {
    const direct = await makeStore('run-handoff-direct-release')
    const directAction = direct.frontier()[0]!
    const directClaim = await direct.claim(directAction.actionId, 'worker-a')
    await direct.requestHandoff(directAction.actionId, 'steward')
    await direct.claim(directAction.actionId, 'worker-a', 900, 'release', directClaim.token)
    await expect(direct.completeHandoff(directClaim.token, 'worker-a', { safeToStop: true }))
      .rejects.toMatchObject({ code: 'CLAIM_NOT_HELD' })
    expect(direct.events.filter(event => event.kind === 'release')).toHaveLength(1)

    const repeated = await makeStore('run-handoff-repeated')
    const repeatedAction = repeated.frontier()[0]!
    const repeatedClaim = await repeated.claim(repeatedAction.actionId, 'worker-a')
    await repeated.requestHandoff(repeatedAction.actionId, 'steward')
    await repeated.completeHandoff(repeatedClaim.token, 'worker-a', { safeToStop: true })
    await expect(repeated.completeHandoff(repeatedClaim.token, 'worker-a', { safeToStop: true }))
      .rejects.toMatchObject({ code: 'CLAIM_NOT_HELD' })
    expect(repeated.events.filter(event => event.kind === 'release')).toHaveLength(1)
  })

  it('reports a ten-minute claim without interrupting the worker', async () => {
    const store = await makeStore('run-claim-age')
    const action = store.frontier()[0]!
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(2_000_000)
      await store.claim(action.actionId, 'worker-a')
      clock.mockReturnValue(2_000_000 + 10 * 60_000 + 1)
      const result = await store.watchdog('steward')
      expect(result.claims).toEqual([expect.objectContaining({ actionId: action.actionId, ageSeconds: 600 })])
      expect(store.state.claims[action.actionId]?.status).toBe('active')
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
    expect(rebuilt.state.goal?.criteria).toHaveLength(1)
    expect(rebuilt.events.every(event => event.v === 2)).toBe(true)
    expect(rebuilt.frontier()[0]?.actionType).toBe('ingest')
    expect(JSON.parse(await readFile(join(base, 'run-rebuild', 'run.lock'), 'utf8')).pid).toBe(process.pid)
  })

  it('rebuilds legacy v1 goals and Finding-only evidence without losing data', () => {
    let state = emptyReverseState('legacy')
    const event = (seq: number, kind: ReverseEvent['kind'], payload: Record<string, unknown>): ReverseEvent => ({
      v: 1, seq, time: new Date(seq * 1000).toISOString(), runId: 'legacy', actor: 'steward', kind, payload, prev: '', hash: `hash:${seq}`,
    })
    state = foldReverseEvent(state, event(1, 'goal', { goal: { text: 'legacy goal', acceptance: 'legacy acceptance', engagement: 'reverse' } }))
    state = foldReverseEvent(state, event(2, 'node', { node: { id: 'finding:legacy', kind: 'Finding', key: 'legacy', label: 'legacy', status: 'proposed', attrs: { cell: 'root' }, evidenceIds: [], revision: 1 } }))
    state = foldReverseEvent(state, event(3, 'evidence', { evidence: { id: 'evidence:legacy', findingId: 'finding:legacy', tool: 'tool', command: 'run', inputHash: 'in', outputHash: 'out', sizeBytes: 0, reproduction: [], producer: 'worker', createdAt: '2024-01-01T00:00:00.000Z' } }))
    expect(state.goal?.criteria).toEqual([expect.objectContaining({ text: 'legacy acceptance', required: true })])
    expect(state.evidence['evidence:legacy']).toMatchObject({ targetId: 'finding:legacy', targetKind: 'Finding', findingId: 'finding:legacy' })
    expect(state.nodes['finding:legacy']?.status).toBe('observed')
  })

  it('maps a legacy claim without routeId onto its reconstructed route', () => {
    let state = emptyReverseState('legacy-claim')
    const event = (seq: number, kind: ReverseEvent['kind'], payload: Record<string, unknown>): ReverseEvent => ({
      v: 1, seq, time: new Date(seq * 1000).toISOString(), runId: 'legacy-claim', actor: 'steward', kind, payload, prev: '', hash: `hash:${seq}`,
    })
    state = foldReverseEvent(state, event(1, 'goal', { goal: { text: 'legacy goal', acceptance: 'legacy acceptance', engagement: 'reverse' } }))
    state = foldReverseEvent(state, event(2, 'node', { node: { id: 'cell:root', kind: 'Cell', key: 'root', label: 'root', status: 'open', attrs: { cell: 'root' }, evidenceIds: [], revision: 1 } }))
    state = foldReverseEvent(state, event(3, 'node', { node: { id: 'hypothesis:legacy', kind: 'Hypothesis', key: 'crypto', label: 'crypto', status: 'queued', attrs: { cell: 'root' }, evidenceIds: [], revision: 1 } }))
    const action = computeFrontier(state)[0]!
    state = foldReverseEvent(state, event(4, 'claim', {
      operation: 'acquire',
      claim: { actionId: action.actionId, actor: 'worker', cell: 'root', fencing: 1, expiresAt: Date.now() + 60_000, createdAt: Date.now(), status: 'active', token: 'legacy-token' },
    }))
    expect(state.routes[action.routeId]).toMatchObject({ attempts: 1 })
  })

  it('lets a fully verified legacy v1 Finding cover and settle the derived criterion', async () => {
    const runId = 'legacy-finish'
    const root = join(base, runId)
    await mkdir(root, { recursive: true })
    const events: ReverseEvent[] = []
    let previous = ''
    const push = (kind: ReverseEvent['kind'], payload: Record<string, unknown>, actor = 'steward') => {
      const baseEvent = { v: 1 as const, seq: events.length + 1, time: new Date((events.length + 1) * 1000).toISOString(), runId, actor, kind, payload, prev: previous }
      const hash = `sha256:${sha256Hex(JSON.stringify(baseEvent))}`
      events.push({ ...baseEvent, hash })
      previous = hash
    }
    push('goal', { goal: { text: 'legacy goal', acceptance: 'legacy acceptance', engagement: 'reverse' } })
    push('node', { node: { id: 'cell:root', kind: 'Cell', key: 'root', label: 'root', status: 'open', attrs: { cell: 'root' }, evidenceIds: [], revision: 1 } })
    push('node', { node: { id: 'finding:legacy', kind: 'Finding', key: 'legacy', label: 'legacy', status: 'proposed', attrs: { cell: 'root', producedBy: 'producer' }, evidenceIds: [], revision: 1 } }, 'producer')
    push('evidence', { evidence: { id: 'evidence:producer', findingId: 'finding:legacy', tool: 'tool', command: 'run', inputHash: 'in', outputHash: 'out', sizeBytes: 0, reproduction: [], producer: 'producer', createdAt: '2024-01-01T00:00:00.000Z' } }, 'producer')
    push('node', { node: { id: 'finding:legacy', kind: 'Finding', key: 'legacy', label: 'legacy', status: 'reproduced', attrs: { cell: 'root', producedBy: 'producer' }, evidenceIds: ['evidence:producer'], revision: 2 } }, 'producer')
    push('evidence', { evidence: { id: 'evidence:verifier', findingId: 'finding:legacy', tool: 'tool', command: 'verify', inputHash: 'in', outputHash: 'verified', sizeBytes: 0, reproduction: ['verify'], producer: 'verifier', verifier: 'verifier', createdAt: '2024-01-01T00:00:01.000Z' } }, 'verifier')
    push('node', { node: { id: 'finding:legacy', kind: 'Finding', key: 'legacy', label: 'legacy', status: 'verified', attrs: { cell: 'root', producedBy: 'producer' }, evidenceIds: ['evidence:producer', 'evidence:verifier'], revision: 3 } }, 'verifier')
    await writeFile(join(root, 'graph.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n')
    const store = await openReverseStore(runId, base)
    expect(store.state.nodes['finding:legacy']?.attrs.criteriaIds).toEqual([store.state.goal!.criteria[0]!.id])
    await expect(store.finish('propose', 'verifier', ['finding:legacy'])).resolves.toMatchObject({ status: 'proposed' })
    await expect(store.finish('settle', 'steward')).resolves.toMatchObject({ status: 'settled' })
  })

  it('continues a renewed in-flight legacy v1 verify claim after upgrade', async () => {
    const runId = 'legacy-verify-claim'
    const root = join(base, runId)
    await mkdir(root, { recursive: true })
    const prefix = [
      { kind: 'goal' as const, payload: { goal: { text: 'legacy goal', acceptance: 'legacy acceptance', engagement: 'reverse' } } },
      { kind: 'node' as const, payload: { node: { id: 'cell:root', kind: 'Cell', key: 'root', label: 'root', status: 'open', attrs: { cell: 'root' }, evidenceIds: [], revision: 1 } } },
      { kind: 'node' as const, actor: 'producer', payload: { node: { id: 'finding:legacy', kind: 'Finding', key: 'legacy', label: 'legacy', status: 'proposed', attrs: { cell: 'root', producedBy: 'producer' }, evidenceIds: [], revision: 1 } } },
      { kind: 'evidence' as const, actor: 'producer', payload: { evidence: { id: 'evidence:producer', findingId: 'finding:legacy', tool: 'tool', command: 'run', inputHash: 'in', outputHash: 'out', sizeBytes: 0, reproduction: [], producer: 'producer', createdAt: '2024-01-01T00:00:00.000Z' } } },
      { kind: 'node' as const, actor: 'producer', payload: { node: { id: 'finding:legacy', kind: 'Finding', key: 'legacy', label: 'legacy', status: 'reproduced', attrs: { cell: 'root', producedBy: 'producer' }, evidenceIds: ['evidence:producer'], revision: 2 } } },
    ]
    let state = emptyReverseState(runId)
    for (const event of signedEvents(runId, prefix)) state = foldReverseEvent(state, event)
    const verify = computeFrontier(state).find(action => action.actionType === 'verify')!
    const now = Date.now()
    const legacyClaim = { actionId: verify.actionId, actor: 'verifier', cell: 'root', fencing: 1, expiresAt: now + 300_000, createdAt: now, status: 'active', token: 'legacy-verify-token' }
    const events = signedEvents(runId, [...prefix,
      { kind: 'claim' as const, actor: 'verifier', payload: { operation: 'acquire', claim: legacyClaim } },
      { kind: 'claim' as const, actor: 'verifier', payload: { operation: 'renew', claim: { ...legacyClaim, expiresAt: now + 600_000 } } },
    ])
    await writeFile(join(root, 'graph.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n')
    const store = await openReverseStore(runId, base)
    expect(store.state.claims[verify.actionId]).toMatchObject({ actionType: 'verify', targetId: 'finding:legacy', routeId: verify.routeId })
    await store.evidence('legacy-verify-token', 'verifier', {
      targetId: 'finding:legacy', tool: 'tool', command: 'verify', inputHash: 'in', content: 'verified', reproduction: ['verify'],
    })
    await store.record('legacy-verify-token', 'verifier', { node: { id: 'finding:legacy', kind: 'Finding', status: 'verified' } })
    await expect(store.finish('propose', 'verifier', ['finding:legacy'])).resolves.toMatchObject({ status: 'proposed' })
  })

  it('preserves legacy v1 Jeopardy completion when no structured submission exists', async () => {
    const runId = 'legacy-jeopardy'
    const root = join(base, runId)
    await mkdir(root, { recursive: true })
    const events = signedEvents(runId, [
      { kind: 'goal', payload: { goal: { text: 'legacy challenge', acceptance: 'submit the flag', engagement: 'jeopardy', flagFormat: 'CTF{...}' } } },
      { kind: 'node', payload: { node: { id: 'cell:root', kind: 'Cell', key: 'root', label: 'root', status: 'open', attrs: { cell: 'root' }, evidenceIds: [], revision: 1 } } },
      { kind: 'node', actor: 'producer', payload: { node: { id: 'finding:flag', kind: 'Finding', key: 'flag', label: 'flag', status: 'verified', attrs: { cell: 'root', producedBy: 'producer' }, evidenceIds: ['evidence:producer', 'evidence:verifier'], revision: 3 } } },
    ])
    await writeFile(join(root, 'graph.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n')
    const store = await openReverseStore(runId, base)
    expect(store.state.goal).toMatchObject({ legacy: true, criteria: [{ id: 'flag', required: true }] })
    expect(store.state.nodes['finding:flag']?.attrs.criteriaIds).toEqual(['flag'])
    await expect(store.finish('propose', 'verifier', ['finding:flag'])).resolves.toMatchObject({ status: 'proposed' })
  })

  it('enforces Cell, agent and action budgets', async () => {
    const store = await openReverseStore('run-budget', base)
    await store.init({ goal: 'x', authorization: 'test', budget: { maxAgents: 1, maxActions: 1 } }, 'steward')
    await store.bindMember('cell-a', 'cell', undefined, 'root')
    await expect(store.bindMember('worker-a', 'worker', 'cell-a')).rejects.toMatchObject({ code: 'AGENT_BUDGET' })
    const action = store.frontier()[0]!
    const activeClaim = await store.claim(action.actionId, 'cell-a')
    expect((await store.watchdog('steward')).activeMembers).toEqual([
      expect.objectContaining({ actor: 'cell-a', cell: 'root', activeClaims: 1, activeLeases: 0 }),
    ])
    await expect(store.releaseMember('cell-a')).rejects.toMatchObject({ code: 'MEMBER_BUSY' })
    await expect(store.claim(action.actionId, 'cell-a')).rejects.toMatchObject({ code: 'BUDGET_EXHAUSTED' })
    await store.claim(action.actionId, 'cell-a', 900, 'release', activeClaim.token)
    const released = await store.releaseMember('cell-a')
    expect(released.releasedAt).toBeTruthy()
    expect((await store.watchdog('steward')).activeMembers).toEqual([])
    expect(store.report('json').budgetUse.agents).toBe(0)
    // Releasing an idle member frees its maxAgents slot without closing the Cell.
    await expect(store.bindMember('verifier-a', 'worker', 'cell-a')).resolves.toMatchObject({ actor: 'verifier-a', cell: 'root' })
    await expect(store.bindMember('cell-a', 'cell', undefined, 'root')).rejects.toMatchObject({ code: 'AGENT_BUDGET' })
    await expect(store.releaseMember('steward', 'steward')).rejects.toMatchObject({ code: 'PLANE_DENIED' })
    await expect(store.releaseMember('steward', 'verifier-a')).resolves.toMatchObject({ releasedAt: expect.any(String) })
    await expect(store.bindMember('cell-a', 'cell', undefined, 'root')).resolves.toMatchObject({ actor: 'cell-a', cell: 'root' })
    const cells = await makeStore('run-cell-limit')
    const routes = [javaRoute, nativeRoute, { ...javaRoute, surface: 'network', method: 'trace', toolFamily: 'wireshark' }, { ...javaRoute, surface: 'protocol', method: 'dynamic', toolFamily: 'burp' }]
    for (const [index, cell] of ['c1', 'c2', 'c3'].entries()) await cells.cell('open', cell, 'steward', undefined, undefined, normalizeRouteContract(routes[index]!))
    for (const cell of ['c1', 'c2', 'c3']) await cells.bindMember(`agent-${cell}`, 'cell', undefined, cell)
    await expect(cells.cell('open', 'c4', 'steward', undefined, undefined, normalizeRouteContract(routes[3]!))).rejects.toMatchObject({ code: 'CELL_LIMIT' })
    await cells.cell('close', 'c1', 'steward')
    await cells.cell('open', 'c4', 'steward', undefined, undefined, normalizeRouteContract(routes[3]!))
    await expect(cells.bindMember('agent-c4', 'cell', undefined, 'c4')).resolves.toMatchObject({ cell: 'c4' })
  })

  it('uses the Jeopardy goal template without weakening verification', async () => {
    const store = await openReverseStore('run-jeopardy', base)
    await store.init({ goal: 'solve challenge', authorization: 'ctf-scope', engagement: 'jeopardy', flagFormat: 'CTF{...}' }, 'steward')
    expect(store.state.goal?.acceptance).toContain('CTF{...}')
    expect(store.state.goal?.criteria).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'flag', required: true })]))
  })

  it('reports route yield, acceptance coverage and exploration metrics', async () => {
    const store = await makeStore('run-report')
    await verifiedFinding(store)
    const report = store.report('json')
    expect(report.acceptance).toEqual([expect.objectContaining({ covered: true, verifiedFindingIds: [expect.any(String)] })])
    expect(report.routeStats.some(item => item.stat.evidence > 0 && item.stat.successes > 0)).toBe(true)
    expect(report.metrics).toMatchObject({ verifiedFindings: 1, evidenceBearingExperiments: 0 })
    expect(report.metrics.nonProgressFactRate).toBeGreaterThanOrEqual(0)
    expect(report.budgetUse.actionsUsed).toBeGreaterThan(0)
  })

  it('includes expired claim time and reconstructed legacy routes in report accounting', async () => {
    const store = await makeStore('run-expired-accounting')
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(4_000_000)
      const claim = await claimPlan(store, 'worker-a')
      clock.mockReturnValue(4_000_000 + 901_000)
      await expect(store.claim(claim.actionId, 'worker-a', 900, 'release', claim.token)).resolves.toMatchObject({ status: 'released' })
      await expect(store.claim(claim.actionId, 'worker-a', 900, 'release', claim.token)).rejects.toMatchObject({ code: 'CLAIM_NOT_HELD' })
      const report = store.report('json')
      const route = report.routeStats.find(item => item.routeId === claim.routeId)!
      expect(route.stat.elapsedMs).toBeGreaterThanOrEqual(900_000)
      expect(route.stat.elapsedMs).toBeLessThanOrEqual(900_000)
      expect(report.metrics.routeSwitches).toBeGreaterThanOrEqual(0)
    } finally {
      clock.mockRestore()
    }
  })
})
