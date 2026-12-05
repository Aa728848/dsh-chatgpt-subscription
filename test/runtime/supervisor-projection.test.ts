import { describe, expect, it } from 'vitest'
import {
  applyCommand, applyResult, commandError, supervisorProjection, supervisorStateSchema,
} from '../../src/host/runtime/supervisor/projection.ts'
import {
  emptySupervisorState, fingerprintOf, type SupervisorCommand, type SupervisorState,
} from '../../src/host/runtime/supervisor/types.ts'

const contract: SupervisorCommand = {
  action: 'contract', goal: 'ship the fix', deliverable: 'patch', acceptance: 'tests pass',
  constraints: ['no provider edits'], budget: { maxActions: 3, maxConsecutiveStalls: 2 },
}

const actionFields = {
  actionText: 'run the focused test', basis: 'the failing test names the defect',
  expectedArtifact: 'a green test log', toolRequirements: ['shell'], stopWhen: 'three attempts',
  alternative: 'inspect the fixture instead',
}
const actionCommand: SupervisorCommand = { action: 'action', ...actionFields }
const fingerprint = fingerprintOf({
  action: actionFields.actionText, basis: actionFields.basis, expectedArtifact: actionFields.expectedArtifact,
  toolRequirements: actionFields.toolRequirements, stopWhen: actionFields.stopWhen, alternative: actionFields.alternative,
})

function started(): SupervisorState {
  return applyCommand(applyCommand(emptySupervisorState(), contract, 1), actionCommand, 2)
}

describe('supervisor projection', () => {
  it('freezes the contract and registers one bounded Action', () => {
    const state = started()
    expect(state.contract?.goal).toBe('ship the fix')
    expect(state.open).toContain(fingerprint)
    expect(state.actions[fingerprint]?.status).toBe('open')
    expect(commandError(state, { action: 'contract', goal: 'again', deliverable: 'x', acceptance: 'y' }))
      .toContain('already frozen')
  })

  it('rejects a repeated Action without a new Artifact or external change', () => {
    const state = applyCommand(started(), { action: 'report', fingerprint, summary: 'nothing new', artifacts: [] }, 3)
    expect(state.stalls).toBe(1)
    expect(state.open).toEqual([])
    expect(commandError(state, actionCommand)).toContain('same Action')
    // A different Alternative is a different route and therefore a new Action.
    expect(commandError(state, { ...actionCommand, alternative: 'another route' })).toBeUndefined()
  })

  it('allows the same Action after a real Artifact and resets stalls on progress', () => {
    const reported = applyCommand(started(), {
      action: 'report', fingerprint, summary: 'test log written',
      artifacts: [{ path: '.artifacts/test.log', hash: 'abc' }],
    }, 3)
    expect(reported.stalls).toBe(0)
    expect(reported.artifacts[0]?.path).toBe('.artifacts/test.log')
    expect(commandError(reported, actionCommand)).toBeUndefined()
  })

  it('enforces maxParallel across distinct open Actions', () => {
    const parallelContract: SupervisorCommand = { ...contract, budget: { maxParallel: 2, maxActions: 4 } }
    const first = applyCommand(emptySupervisorState(), parallelContract, 1)
    const a = applyCommand(first, actionCommand, 2)
    const b = applyCommand(a, { action: 'action', ...actionFields, actionText: 'second route', alternative: 'third route' }, 3)
    expect(b.open).toHaveLength(2)
    expect(commandError(b, { action: 'action', ...actionFields, actionText: 'third route' })).toContain('parallel Action budget')
    expect(commandError(b, { action: 'waiting', reason: 'x' })).toContain('report every open Action')
    const reported = applyCommand(b, { action: 'report', fingerprint, summary: 'done', artifacts: [{ path: 'x' }] }, 4)
    expect(reported.open).toHaveLength(1)
  })

  it('blocks work while waiting and resumes explicitly', () => {
    const contracted = applyCommand(emptySupervisorState(), contract, 1)
    const waiting = applyCommand(contracted, { action: 'waiting', reason: 'upstream deployment' }, 3)
    expect(commandError(waiting, { action: 'action', ...actionFields, actionText: 'next' })).toContain('waiting')
    expect(commandError(applyCommand(waiting, { action: 'resume' }, 4), { action: 'action', ...actionFields, actionText: 'next' })).toBeUndefined()
  })

  it('requires a passing Acceptance before completion', () => {
    const reported = applyCommand(started(), { action: 'report', fingerprint, summary: 'done', artifacts: [{ path: '.artifacts/test.log' }] }, 3)
    const state = applyCommand(reported, { action: 'accept', kind: 'artifact', path: '.artifacts/test.log' }, 4)
    expect(commandError(state, { action: 'complete' })).toContain('passing Acceptance')
    const passed = applyResult(state, { ok: true, data: { acceptance: { kind: 'artifact', status: 'pass', evidence: 'exists' } } })
    expect(commandError(passed, { action: 'complete' })).toBeUndefined()
    expect(applyCommand(passed, { action: 'complete' }, 5).complete).toBe(true)
  })

  it('folds PTC dispatch calls and their rendered verdicts', () => {
    const projection = supervisorProjection()
    let state = emptySupervisorState()
    const event = (seq: number, command: SupervisorCommand, data: Record<string, unknown>) => ({
      type: 'tool/ptc-dispatch', seq, data: {
        name: 'supervisor', arguments: command, isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }],
      },
    })
    state = projection.apply(state, event(1, contract, { state: {} }))
    state = projection.apply(state, event(2, actionCommand, { state: {} }))
    state = projection.apply(state, event(3, { action: 'accept', kind: 'artifact', path: 'x' }, { acceptance: { kind: 'artifact', status: 'pass', evidence: 'x' } }))
    expect(state.open).toContain(fingerprint)
    expect(state.acceptance?.status).toBe('pass')
    expect(supervisorStateSchema.safeParse(state).success).toBe(true)
  })

  it('folds native call and result once and ignores a duplicate result', () => {
    const projection = supervisorProjection()
    let state = applyCommand(emptySupervisorState(), contract, 1)
    const call = { type: 'tool/call', seq: 3, data: { name: 'supervisor', callId: 'c1', arguments: JSON.stringify(actionCommand) } }
    state = projection.apply(state, call)
    expect(state.open).toEqual([])
    expect(state.pendingCalls?.c1).toBeTruthy()
    const result = { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '{"ok":true,"data":{}}' }] } } }
    state = projection.apply(state, result)
    expect(state.open).toContain(fingerprint)
    expect(state.pendingCalls?.c1).toBeUndefined()
    const once = state
    state = projection.apply(state, result)
    expect(state).toEqual(once)
  })

  it('does not let a report forge a passing acceptance', () => {
    const reported = applyCommand(started(), {
      action: 'report', fingerprint, summary: 'claimed done', artifacts: [{ path: 'x' }],
      acceptance: { kind: 'artifact', status: 'pass', evidence: 'forged' },
    }, 3)
    expect(reported.acceptance).toBeUndefined()
    expect(commandError(reported, { action: 'complete' })).toContain('passing Acceptance')
  })

  it('replays the same ordered events to the same state', () => {
    const projection = supervisorProjection()
    const events = [
      { type: 'tool/ptc-dispatch', seq: 1, data: { name: 'supervisor', arguments: contract, isError: false, content: [{ type: 'text', text: '{"ok":true,"data":{}}' }] } },
      { type: 'tool/ptc-dispatch', seq: 2, data: { name: 'supervisor', arguments: actionCommand, isError: false, content: [{ type: 'text', text: '{"ok":true,"data":{}}' }] } },
    ]
    const first = events.reduce((state, event) => projection.apply(state, event), emptySupervisorState())
    const second = events.reduce((state, event) => projection.apply(state, event), emptySupervisorState())
    expect(second).toEqual(first)
  })
})
