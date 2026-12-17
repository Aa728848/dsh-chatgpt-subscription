import { describe, expect, it } from 'vitest'
import { TaskEvidence } from '../../src/host/runtime/compaction/task-evidence.ts'
import { arb, assertProperty } from './fast-pbt.ts'

type CheckRun = { check: 'test' | 'typecheck' | 'build'; exitCode: 0 | 1 }

const runArb = arb.record({
  check: arb.constantFrom<'test' | 'typecheck' | 'build'>('test', 'typecheck', 'build'),
  exitCode: arb.constantFrom<0 | 1>(0, 1),
})

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]]
  const out: T[][] = []
  for (let i = 0; i < items.length; i++) {
    for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) out.push([items[i]!, ...rest])
  }
  return out
}

function snapshot(runs: readonly CheckRun[]) {
  const evidence = new TaskEvidence()
  const session = {}
  for (const run of runs) {
    evidence.record({ agent: { session }, rootCallId: 'batch', name: 'win_bash',
      arguments: { command: 'npm run ' + run.check, workdir: 'repo' } }, { value: { exitCode: run.exitCode } }, {})
  }
  const transcript = [
    { role: 'assistant', content: [{ id: 'batch', type: 'tool-call', name: 'code_run', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'batch', value: {} },
  ]
  return { active: evidence.inProgress(session), checks: evidence.collect(session, transcript).checks }
}

describe('task evidence state machine (PBT)', () => {
  it('gives the same verdict and attributed checks for every permutation of one unordered batch', () => {
    assertProperty(
      arb.array(runArb, { minLength: 1, maxLength: 4 }),
      (runs) => {
        const unique = [...new Set(permutations(runs).map(permutation => JSON.stringify(permutation)))]
        const snapshots = unique.map(value => snapshot(JSON.parse(value) as CheckRun[]))
        expect(snapshots.every(item => item.active === snapshots[0]!.active)).toBe(true)
        expect(snapshots.every(item => JSON.stringify(item.checks) === JSON.stringify(snapshots[0]!.checks))).toBe(true)
        expect(snapshots[0]!.active).toBe(runs.some(run => run.exitCode !== 0))
      },
      { numRuns: 120, seed: 1214 },
    )
  })

  it('clears only the matching check when a later batch retries it', () => {
    assertProperty(
      arb.array(runArb, { minLength: 0, maxLength: 14 }),
      (runs) => {
        const evidence = new TaskEvidence()
        const session = {}
        const failed = new Set<string>()
        for (let index = 0; index < runs.length; index++) {
          const run = runs[index]!
          evidence.record({ agent: { session }, rootCallId: 'batch-' + index, name: 'win_bash',
            arguments: { command: 'npm run ' + run.check, workdir: 'repo' } }, { value: { exitCode: run.exitCode } }, {})
          if (run.exitCode === 0) failed.delete(run.check)
          else failed.add(run.check)
          expect(evidence.inProgress(session)).toBe(failed.size > 0)
        }
        expect(evidence.inProgress(session)).toBe(failed.size > 0)
      },
      { numRuns: 180, seed: 1215 },
    )
  })
})
