import { mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { flagPattern, matchesFlagFormat } from '../../src/host/runtime/reverse/acceptance.ts'
import { artifactIdFromSha, cellId, findingId, functionId, sha256Hex } from '../../src/host/runtime/reverse/ids.ts'
import { assertPathScope, assertResourceScope, assertRouteAuthorization } from '../../src/host/runtime/reverse/policy.ts'
import { emptyRouteStat, normalizeRouteContract, requiredRoutePermissions, routeForNode, scoreRoute } from '../../src/host/runtime/reverse/route-policy.ts'
import { reverseProviderFamily } from '../../src/host/runtime/reverse/tool-contract.ts'
import { goalFromTemplate } from '../../src/host/runtime/reverse/templates.ts'
import { computeFrontier } from '../../src/host/runtime/reverse/frontier.ts'
import { foldReverseEvent } from '../../src/host/runtime/reverse/store.ts'
import { emptyReverseState, type ReverseClaim, type ReverseEvent, type ReverseGoal, type ReverseNode } from '../../src/host/runtime/reverse/types.ts'

const goal: ReverseGoal = {
  text: 'x',
  acceptance: 'y',
  engagement: 'reverse',
  criteria: [{ id: 'criterion:goal', text: 'y', required: true }],
}

const route = {
  surface: 'Java',
  method: 'Static',
  toolFamily: 'jadx',
  expectedArtifact: 'call graph',
  stopWhen: 'entry point identified',
  timeboxSeconds: 600,
  maxAttempts: 3,
}

describe('reverse policy and routing', () => {
  const scope = { authorization: 'test', roots: [resolve('/work')], resources: ['device:*'], deny: [resolve('/work/private')] }

  it('contains paths and applies deny rules before allow rules', () => {
    expect(() => assertPathScope(scope, join('/work', 'sample.apk'))).not.toThrow()
    expect(() => assertPathScope(scope, join('/work', 'private', 'key'))).toThrowError(expect.objectContaining({ code: 'SCOPE_PATH_DENIED' }))
    expect(() => assertPathScope(scope, '/elsewhere/sample')).toThrowError(expect.objectContaining({ code: 'SCOPE_PATH_DENIED' }))
    expect(() => assertPathScope({ ...scope, roots: [] }, '/work/sample')).toThrowError(expect.objectContaining({ code: 'SCOPE_PATH_DENIED' }))
  })

  it('allows only declared resource keys or prefixes', () => {
    expect(() => assertResourceScope(scope, 'device:phone')).not.toThrow()
    expect(() => assertResourceScope(scope, 'network:80')).toThrowError(expect.objectContaining({ code: 'SCOPE_RESOURCE_DENIED' }))
  })

  it('uses deterministic ids for content, functions and findings', () => {
    const sha = sha256Hex('artifact')
    expect(artifactIdFromSha(sha)).toBe(`artifact:sha256:${sha}`)
    expect(cellId(' APK 1 ')).toBe('cell:apk-1')
    expect(functionId('apk', '0x1000')).toBe('fn:apk:0x1000')
    expect(findingId('apk', 'key-check')).toBe(findingId('apk', 'key-check'))
  })

  it('canonicalizes explicit route contracts and rejects incomplete or unbounded values', () => {
    const normalized = normalizeRouteContract(route)
    expect(normalized).toMatchObject({ surface: 'java', method: 'static', toolFamily: 'jadx', timeboxSeconds: 600, maxAttempts: 3 })
    expect(normalized.id).toMatch(/^route:[a-f0-9]{16}$/)
    expect(normalizeRouteContract({ ...route, surface: 'java', method: 'static', toolFamily: 'jadx' }).id).toBe(normalized.id)
    expect(() => normalizeRouteContract({ ...route, expectedArtifact: '' })).toThrowError(expect.objectContaining({ code: 'INVALID_ROUTE' }))
    expect(() => normalizeRouteContract({ ...route, timeboxSeconds: 1 })).toThrowError(expect.objectContaining({ code: 'INVALID_ROUTE' }))
    expect(() => normalizeRouteContract({ ...route, maxAttempts: -1 })).toThrowError(expect.objectContaining({ code: 'INVALID_ROUTE' }))
  })

  it('validates sensitive route contracts, required permissions and canonical engine families', () => {
    const dynamic = normalizeRouteContract({ ...route, method: 'dynamic', permissions: ['debugger-write', 'debugger-write'], resources: ['device:phone'] })
    expect(dynamic.permissions).toEqual(['debugger-write'])
    expect(dynamic.resources).toEqual(['device:phone'])
    expect(requiredRoutePermissions(dynamic)).toEqual(expect.arrayContaining(['target-execute', 'debugger-write']))
    expect(() => assertRouteAuthorization({ ...scope, permissions: ['target-execute'] }, dynamic)).toThrowError(expect.objectContaining({ code: 'SCOPE_PERMISSION_DENIED' }))
    expect(() => assertRouteAuthorization({ ...scope, permissions: ['target-execute', 'debugger-write'] }, dynamic)).not.toThrow()
    expect(() => normalizeRouteContract({ ...route, permissions: ['unknown'] })).toThrowError(expect.objectContaining({ code: 'INVALID_ROUTE' }))
    expect(() => normalizeRouteContract({ ...route, resources: ['device:*'] })).toThrowError(expect.objectContaining({ code: 'INVALID_ROUTE' }))
    expect(reverseProviderFamily('pyghidra')).toBe('ghidra')
    expect(reverseProviderFamily('ghidra-mcp')).toBe(reverseProviderFamily('reva'))
    expect(reverseProviderFamily('idalib')).toBe('ida')
    expect(() => goalFromTemplate({ goal: 'x', criteria: [{ text: 'x', proof: 'invalid' as never }] })).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
  })

  it('prefers a node route, then its Cell route, before the legacy keyword fallback', () => {
    const cell: ReverseNode = { id: 'cell:apk', kind: 'Cell', key: 'apk', label: 'apk', status: 'open', attrs: { cell: 'apk', route: normalizeRouteContract(route) }, evidenceIds: [], revision: 1 }
    const inherited: ReverseNode = { id: 'h', kind: 'Hypothesis', key: 'crypto', label: 'crypto', status: 'queued', attrs: { cell: 'apk' }, evidenceIds: [], revision: 1 }
    const direct: ReverseNode = { ...inherited, attrs: { cell: 'apk', route: normalizeRouteContract({ ...route, surface: 'native', method: 'dynamic', toolFamily: 'frida' }) } }
    const state = { ...emptyReverseState('routes'), goal, nodes: { [cell.id]: cell, [inherited.id]: inherited, [direct.id]: direct } }
    expect(routeForNode(inherited, state).surface).toBe('java')
    expect(routeForNode(direct, state).surface).toBe('native')
    expect(routeForNode({ ...inherited, attrs: { cell: 'root', island: 'crypto' } }, state).id).toBe('legacy:crypto')
  })

  it('gives unexplored routes a larger exploration bonus and values evidence-bearing outcomes', () => {
    const node: ReverseNode = { id: 'h', kind: 'Hypothesis', key: 'crypto', label: 'crypto', status: 'queued', attrs: { island: 'crypto' }, evidenceIds: [], revision: 1 }
    const fresh = scoreRoute(node, emptyRouteStat(), 10)
    const tried = scoreRoute(node, { ...emptyRouteStat(), attempts: 8, evidence: 2, refuted: 1 }, 10)
    expect(fresh.exploration).toBeGreaterThan(tried.exploration)
    expect(fresh.score).toBeGreaterThan(tried.score)
    expect(scoreRoute(node, { ...emptyRouteStat(), attempts: 8, evidence: 2, refuted: 1 }, 10).score)
      .toBeGreaterThan(scoreRoute(node, { ...emptyRouteStat(), attempts: 8 }, 10).score)
  })

  it('caps each explicit route elite pool deterministically', () => {
    const state = emptyReverseState('routes')
    const java = normalizeRouteContract(route)
    const native = normalizeRouteContract({ ...route, surface: 'native', method: 'dynamic', toolFamily: 'frida' })
    const nodes: ReverseNode[] = ['j1', 'j2', 'j3', 'n1'].map((key, index) => ({
      id: key, kind: 'Hypothesis', key, label: key, status: 'queued',
      attrs: { cell: 'root', route: index < 3 ? java : native, goalProximity: index * 0.1 }, evidenceIds: [], revision: 1,
    }))
    const withGraph = { ...state, goal, nodes: Object.fromEntries(nodes.map(node => [node.id, node])) }
    const actions = computeFrontier(withGraph, { eliteCap: 1, limit: 10 })
    expect(actions).toHaveLength(2)
    expect(new Set(actions.map(action => action.routeId))).toEqual(new Set([java.id, native.id]))
    expect(computeFrontier(withGraph, { eliteCap: 1, limit: 10 }).map(action => action.actionId)).toEqual(actions.map(action => action.actionId))
  })

  it('hides a route after its explicit attempt budget is exhausted', () => {
    const contract = normalizeRouteContract({ ...route, maxAttempts: 1 })
    const node: ReverseNode = { id: 'h', kind: 'Hypothesis', key: 'h', label: 'h', status: 'queued', attrs: { cell: 'root', route: contract }, evidenceIds: [], revision: 1 }
    const state = { ...emptyReverseState('exhausted'), goal, nodes: { h: node }, routes: { [contract.id]: { ...emptyRouteStat(), attempts: 1 } } }
    expect(computeFrontier(state)).toEqual([])
  })

  it('hides live claims without inventing a replacement plan and restores the action after release or expiry', () => {
    const cell: ReverseNode = {
      id: 'cell:root', kind: 'Cell', key: 'root', label: 'root cell', status: 'open',
      attrs: { cell: 'root' }, evidenceIds: [], revision: 1,
    }
    const state = { ...emptyReverseState('claims'), goal, nodes: { [cell.id]: cell } }
    const now = Date.now()
    const action = computeFrontier(state)[0]!
    const claim: ReverseClaim = {
      actionId: action.actionId, actor: 'worker-a', cell: 'root', fencing: 1,
      expiresAt: now + 60_000, createdAt: now, status: 'active', token: 'claim-token',
    }
    const claimed = { ...state, claims: { [action.actionId]: claim } }

    expect(computeFrontier(claimed, { excludeClaimed: true, now })).toEqual([])
    expect(computeFrontier(claimed, { excludeClaimed: false, now })).toHaveLength(1)
    expect(computeFrontier(claimed, { excludeClaimed: true, now: claim.expiresAt })).toHaveLength(1)
    expect(computeFrontier({
      ...claimed,
      claims: { [action.actionId]: { ...claim, status: 'released' as const } },
    }, { excludeClaimed: true, now })).toHaveLength(1)
  })

  it('does not replay an old artifact fingerprint as new progress', () => {
    let state = emptyReverseState('progress-replay')
    let lastSeq = 0
    const artifact = (hash: string): ReverseEvent => ({
      v: 2,
      seq: ++lastSeq,
      time: new Date(lastSeq * 1000).toISOString(),
      runId: state.runId,
      actor: 'worker',
      cell: 'root',
      kind: 'node',
      payload: { node: { id: 'artifact:target', kind: 'Artifact', key: 'target', label: 'target', status: 'observed', attrs: { cell: 'root', sha256: hash }, evidenceIds: [], revision: lastSeq } },
      prev: '',
      hash: `sha256:${hash}`,
    })
    for (let index = 0; index < 1100; index += 1) state = foldReverseEvent(state, artifact(index === 0 ? 'first' : `hash-${index}`))
    const beforeReplay = state.progress.lastSeq
    state = foldReverseEvent(state, artifact('first'))
    expect(state.progress.lastSeq).toBe(beforeReplay)
    expect(Object.keys(state.progress.seen).some(fingerprint => fingerprint.includes('first'))).toBe(true)
  })

  it('blocks symlinks/junctions inside allowed roots that escape to external or denied directories', () => {
    const allowed = mkdtempSync(join(tmpdir(), 'dsh-reverse-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-reverse-out-'))
    const denied = mkdtempSync(join(allowed, 'secret-'))
    const outLink = join(allowed, 'out-link')
    const denyLink = join(allowed, 'deny-link')
    writeFileSync(join(outside, 'leak.bin'), 'x')
    writeFileSync(join(denied, 'key.txt'), 'secret')
    symlinkSync(outside, outLink, process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(denied, denyLink, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      const localScope = { authorization: 'test', roots: [allowed], resources: [], deny: [denied] }
      expect(() => assertPathScope(localScope, join(outLink, 'leak.bin'))).toThrowError(expect.objectContaining({ code: 'SCOPE_PATH_DENIED' }))
      expect(() => assertPathScope(localScope, join(outLink, 'future.bin'))).toThrowError(expect.objectContaining({ code: 'SCOPE_PATH_DENIED' }))
      expect(() => assertPathScope(localScope, join(denyLink, 'key.txt'))).toThrowError(expect.objectContaining({ code: 'SCOPE_PATH_DENIED' }))
      expect(() => assertPathScope(localScope, join(allowed, 'safe.bin'))).not.toThrow()
    } finally {
      rmSync(outLink)
      rmSync(denyLink)
      rmSync(join(outside, 'leak.bin'))
      rmSync(join(denied, 'key.txt'))
      rmdirSync(denied)
      rmdirSync(outside)
      rmdirSync(allowed)
    }
  })

  it('emits reproduce for observed Findings and verify only for reproduced Findings', () => {
    const observed: ReverseNode = {
      id: 'finding:obs', kind: 'Finding', key: 'obs', label: 'obs', status: 'observed',
      attrs: { cell: 'root', criteriaIds: ['criterion:goal'] }, evidenceIds: ['e1'], revision: 1,
    }
    const reproduced: ReverseNode = { ...observed, id: 'finding:rep', key: 'rep', status: 'reproduced' }
    const state = { ...emptyReverseState('finding-actions'), goal, nodes: { [observed.id]: observed, [reproduced.id]: reproduced } }
    const actions = computeFrontier(state)
    expect(actions.find(item => item.targetId === observed.id)?.actionType).toBe('reproduce')
    expect(actions.find(item => item.targetId === reproduced.id)?.actionType).toBe('verify')
  })

  it('matches flag formats in linear time without backtracking on multi-wildcard inputs', () => {
    expect(matchesFlagFormat('CTF{...}', 'CTF{abc-123}')).toBe(true)
    expect(matchesFlagFormat('CTF{a?c}', 'CTF{axc}')).toBe(true)
    expect(matchesFlagFormat('CTF{...}', 'CTF{line1\nline2}')).toBe(false)
    expect(flagPattern('CTF{...***...}').source).toBe('^CTF\\{.*\\}$')
    const pathologicalFormat = 'a' + '...a'.repeat(30) + 'b'
    const pathologicalValue = 'a'.repeat(5000)
    expect(matchesFlagFormat(pathologicalFormat, pathologicalValue)).toBe(false)
  })
})
