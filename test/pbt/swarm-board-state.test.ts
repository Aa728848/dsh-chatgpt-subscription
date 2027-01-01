import { expect, it } from 'vitest'
import {
  openSwarm, countSwarm, touchSwarm, readySwarmTasks, blockedSwarmPrerequisites, compactSwarmState,
  markSwarmInterruptedByRestart, matchesSwarmWriteScope, normalizeSwarmPath, swarmWriteScopeOverlap,
  SwarmError, type SwarmState,
} from '../../src/host/runtime/swarm/model.ts'
import { assertProperty, arb, type Arbitrary } from './fast-pbt.ts'

const STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const
const STAGES = ['planned', 'running', 'blocked', 'review', 'accepted', 'stopped'] as const

it('PBT: touchSwarm conserves task statuses, keeps counts balanced, and derives a consistent stage', () => {
  const stateArb: Arbitrary<SwarmState> = {
    generate(rng) {
      const n = rng.int(1, 24)
      const stage = rng.pick(STAGES)
      const tasks = Array.from({ length: n }, (_, i) => ({
        id: 't' + i, title: 'T' + i, brief: 'b', role: 'builder' as const, dependsOn: [], writeScope: [],
        status: rng.pick(STATUSES), attempts: rng.int(0, 4),
      }))
      return {
        version: 1, id: 'swarm-pbt', sessionId: 'pbt', goal: 'g', stage,
        limits: { maxActiveMembers: 6, maxDepth: 2 }, criteria: [{ id: 'c', text: 'c', verified: false }],
        tasks, revision: rng.int(1, 100), createdAt: 1, updatedAt: 1,
      }
    },
  }
  assertProperty(stateArb, state => {
    const statusesBefore = state.tasks.map(t => t.status)
    const revBefore = state.revision
    const stageBefore = state.stage
    touchSwarm(state, 1234)
    expect(state.revision).toBe(revBefore + 1)
    expect(state.updatedAt).toBe(1234)
    expect(state.tasks.map(t => t.status)).toEqual(statusesBefore)
    const c = countSwarm(state)
    expect(c.queued + c.running + c.done + c.failed + c.cancelled).toBe(c.total)
    expect(c.total).toBe(state.tasks.length)
    if (stageBefore === 'stopped' || stageBefore === 'accepted') {
      expect(state.stage).toBe(stageBefore)
      return
    }
    if (c.running > 0) expect(state.stage).toBe('running')
    else if (c.done === c.total && c.total > 0) expect(state.stage).toBe('review')
    else if (c.failed > 0 || c.cancelled > 0) expect(state.stage).toBe('blocked')
    else expect(state.stage).toBe('planned')
    const stageAfter = state.stage
    touchSwarm(state, 1234)
    expect(state.stage).toBe(stageAfter)
  }, { seed: 0x54a771, numRuns: 300 })
})

it('PBT: openSwarm only builds acyclic plans, assigns unique instanceIds, and rejects any injected cycle edge', () => {
  const graphArb: Arbitrary<number[][]> = {
    generate(rng) {
      const n = rng.int(1, 12)
      return Array.from({ length: n }, (_, i) => {
        const deps: number[] = []
        for (let j = 0; j < i; j++) if (rng.bool(0.3)) deps.push(j)
        return [...new Set(deps)]
      })
    },
  }
  assertProperty(graphArb, edges => {
    const tasks = edges.map((deps, i) => ({ id: 'n' + i, title: 'N' + i, brief: 'b' + i, dependsOn: deps.map(d => 'n' + d) }))
    const s1 = openSwarm(undefined, { goal: 'g', criteria: [{ id: 'c', text: 'c' }], tasks, limits: { maxActiveMembers: 4, maxDepth: 2 }, now: 10, sessionId: 'pbt' })
    const s2 = openSwarm(s1, { goal: 'g2', criteria: [{ id: 'c', text: 'c' }], tasks, limits: { maxActiveMembers: 4, maxDepth: 2 }, now: 11, sessionId: 'pbt' })
    expect(s1.instanceId).toBeDefined()
    expect(s1.instanceId).not.toBe(s2.instanceId)
    expect(readySwarmTasks(s1).every(t => t.dependsOn.every(d => s1.tasks.find(x => x.id === d)?.status === 'done'))).toBe(true)

    if (tasks.length >= 2) {
      const cyclic = tasks.map(t => ({ ...t, dependsOn: [...t.dependsOn] }))
      cyclic[0]!.dependsOn.push(cyclic[cyclic.length - 1]!.id)
      cyclic[cyclic.length - 1]!.dependsOn.push(cyclic[0]!.id)
      let threw = false
      try { openSwarm(undefined, { goal: 'g', criteria: [{ id: 'c', text: 'c' }], tasks: cyclic, limits: { maxActiveMembers: 4, maxDepth: 2 }, now: 10, sessionId: 'pbt' }) }
      catch (e) { threw = e instanceof SwarmError && e.code === 'INVALID_PLAN' }
      expect(threw).toBe(true)
    }
  }, { seed: 0xda671, numRuns: 200 })
})

it('PBT: compactSwarmState never mutates board state and full clones are detached', () => {
  const arbState = arb.array(arb.record({ summaryLen: arb.integer({ min: 0, max: 3000 }), briefLen: arb.integer({ min: 1, max: 300 }) }), { minLength: 1, maxLength: 20 })
  assertProperty(arbState, rows => {
    const tasks = rows.map((r, i) => ({
      id: 't' + i, title: 'T' + i, brief: 'b'.repeat(r.briefLen), role: 'builder' as const, dependsOn: [], writeScope: [],
      status: 'done' as const, attempts: 1, summary: 's'.repeat(r.summaryLen), route: { provider: 'p', model: 'm' },
    }))
    const state: SwarmState = {
      version: 1, id: 's', sessionId: 's', goal: 'g', stage: 'review', limits: { maxActiveMembers: 4, maxDepth: 2 },
      criteria: [{ id: 'c', text: 'c', verified: true, evidence: 'evidence' }], tasks, revision: 1, createdAt: 1, updatedAt: 1,
    }
    const before = JSON.stringify(state)
    const compact = compactSwarmState(state, {}) as {
      tasks: Array<{ brief?: string; summary?: string; dependsOn: string[]; route?: { provider: string; model: string } }>; limits: { maxActiveMembers: number }
    }
    const full = compactSwarmState(state, { full: true }) as SwarmState
    expect(JSON.stringify(state)).toBe(before)
    expect(compact.tasks.every(t => t.brief === undefined && (t.summary?.length ?? 0) <= 2500)).toBe(true)
    compact.tasks[0]!.dependsOn.push('poison')
    compact.tasks[0]!.route!.model = 'poison'
    compact.limits.maxActiveMembers = 99
    full.tasks[0]!.summary = 'mutated copy'
    expect(JSON.stringify(state)).toBe(before)
    expect(state.tasks[0]!.dependsOn).toEqual([])
    expect(state.tasks[0]!.route).toEqual({ provider: 'p', model: 'm' })
    expect(state.limits.maxActiveMembers).toBe(4)
    expect(blockedSwarmPrerequisites(state)).toEqual([])
  }, { seed: 0xc0a7ec, numRuns: 200 })
})

it('PBT: path normalization makes writeScope overlap symmetric and catches separator/dot variants', () => {
  const segArb = arb.constantFrom('a', 'b', 'c', 'src', 'Docs', 'SubDir', 'file.ts')
  const pairArb = arb.record({ a: arb.array(segArb, { minLength: 1, maxLength: 3 }), b: arb.array(segArb, { minLength: 1, maxLength: 3 }) })
  assertProperty(pairArb, ({ a, b }) => {
    const posix = a.join('/')
    const win = './' + a.join('\\').toUpperCase() + '/'
    expect(normalizeSwarmPath(posix, true)).toBe(normalizeSwarmPath(win, true))
    expect(matchesSwarmWriteScope(win, [posix], undefined, true)).toBe(true)
    const other = b.join('/')
    expect(swarmWriteScopeOverlap([posix], [other], true).length > 0).toBe(swarmWriteScopeOverlap([other], [posix], true).length > 0)
  }, { seed: 0x5c09e1, numRuns: 200 })
})

it('PBT: markSwarmInterruptedByRestart is idempotent and clears all running tasks', () => {
  const countArb = arb.integer({ min: 1, max: 12 })
  assertProperty(countArb, n => {
    const state: SwarmState = {
      version: 1, id: 'swarm-r', sessionId: 'r', goal: 'g', stage: 'running', stopping: true,
      limits: { maxActiveMembers: 4, maxDepth: 2 }, criteria: [{ id: 'c', text: 'c', verified: false }],
      tasks: Array.from({ length: n }, (_, i) => ({
        id: 't' + i, title: 'T' + i, brief: 'b', role: 'builder' as const, dependsOn: [], writeScope: [],
        status: i % 2 === 0 ? 'running' as const : 'done' as const, attempts: 1,
      })),
      revision: 1, createdAt: 1, updatedAt: 1,
    }
    expect(markSwarmInterruptedByRestart(state, 50)).toBe(true)
    expect(state.stopping).toBeUndefined()
    expect(state.interruptedByRestart).toBe(true)
    expect(state.tasks.some(t => t.status === 'running')).toBe(false)
    expect(state.stage).toBe('blocked')
    expect(markSwarmInterruptedByRestart(state, 60)).toBe(false)
  }, { seed: 0x1a7e22, numRuns: 100 })
})
