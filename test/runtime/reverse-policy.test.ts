import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { artifactIdFromSha, cellId, findingId, functionId, sha256Hex } from '../../src/host/runtime/reverse/ids.ts'
import { assertPathScope, assertResourceScope } from '../../src/host/runtime/reverse/policy.ts'
import { scoreRoute } from '../../src/host/runtime/reverse/route-policy.ts'
import { computeFrontier } from '../../src/host/runtime/reverse/frontier.ts'
import { emptyReverseState, type ReverseClaim, type ReverseNode } from '../../src/host/runtime/reverse/types.ts'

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

  it('gives unexplored routes a larger exploration bonus', () => {
    const node: ReverseNode = { id: 'h', kind: 'Hypothesis', key: 'crypto', label: 'crypto', status: 'queued', attrs: { island: 'crypto' }, evidenceIds: [], revision: 1 }
    const fresh = scoreRoute(node, undefined, 10)
    const tried = scoreRoute(node, { attempts: 8, successes: 0 }, 10)
    expect(fresh.exploration).toBeGreaterThan(tried.exploration)
    expect(fresh.score).toBeGreaterThan(tried.score)
  })

  it('caps each route island elite pool deterministically', () => {
    const state = emptyReverseState('routes')
    const nodes: ReverseNode[] = ['c1', 'c2', 'c3', 'n1'].map((key, index) => ({
      id: key, kind: 'Hypothesis', key, label: key, status: 'queued',
      attrs: { cell: 'root', island: index < 3 ? 'crypto' : 'native', goalProximity: index * 0.1 }, evidenceIds: [], revision: 1,
    }))
    const withGraph = { ...state, goal: { text: 'x', acceptance: 'y', engagement: 'reverse' as const }, nodes: Object.fromEntries(nodes.map(node => [node.id, node])) }
    const actions = computeFrontier(withGraph, { eliteCap: 1, limit: 10 })
    expect(actions).toHaveLength(2)
    expect(new Set(actions.map(action => action.island))).toEqual(new Set(['crypto', 'native']))
    expect(computeFrontier(withGraph, { eliteCap: 1, limit: 10 }).map(action => action.actionId)).toEqual(actions.map(action => action.actionId))
  })

  it('hides live claims without inventing a replacement plan and restores the action after release or expiry', () => {
    const cell: ReverseNode = {
      id: 'cell:root', kind: 'Cell', key: 'root', label: 'root cell', status: 'open',
      attrs: { cell: 'root' }, evidenceIds: [], revision: 1,
    }
    const state = {
      ...emptyReverseState('claims'),
      goal: { text: 'x', acceptance: 'y', engagement: 'reverse' as const },
      nodes: { [cell.id]: cell },
    }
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
})
