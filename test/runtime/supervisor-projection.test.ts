import { describe, expect, it } from 'vitest'
import {
  applyCommand, applyResult, commandError, supervisorProjection, supervisorStateSchema,
} from '../../src/host/runtime/supervisor/projection.ts'
import {
  emptySupervisorState, fingerprintOf, type SupervisorCommand, type SupervisorState,
} from '../../src/host/runtime/supervisor/types.ts'

const contract: SupervisorCommand = {
  action: 'contract', goal: 'ship the fix', deliverable: 'patch', acceptance: 'tests pass',
  constraints: ['no provider edits'], budget: { maxActions: 4, maxConsecutiveStalls: 2 },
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

function contracted(budget: Record<string, number> = contract.budget as Record<string, number>): SupervisorState {
  return applyCommand(emptySupervisorState(), { ...contract, budget }, 1)
}

function started(budget?: Record<string, number>): SupervisorState {
  return applyCommand(contracted(budget), actionCommand, 2)
}

function report(state: SupervisorState, artifacts: readonly { path: string; hash?: string }[] = [], extra: Record<string, unknown> = {}): SupervisorState {
  return applyCommand(state, { action: 'report', fingerprint, summary: 'outcome', artifacts, ...extra }, 3)
}

describe('supervisor projection', () => {
  it('freezes the contract and registers one bounded Action', () => {
    const state = started()
    expect(state.contract?.goal).toBe('ship the fix')
    expect(state.open).toContain(fingerprint)
    expect(state.actions[fingerprint]?.status).toBe('open')
    expect(state.actionCount).toBe(1)
    expect(commandError(state, { action: 'contract', goal: 'again', deliverable: 'x', acceptance: 'y' }))
      .toContain('already frozen')
  })

  it('rejects a repeated Action without a new Artifact or external change', () => {
    const state = report(started())
    expect(state.stalls).toBe(1)
    expect(state.open).toEqual([])
    expect(commandError(state, actionCommand)).toContain('same Action')
    expect(commandError(state, { ...actionCommand, alternative: 'another route' })).toBeUndefined()
  })

  it('does not count re-reporting the same Artifact as progress', () => {
    const first = report(started(), [{ path: 'x' }])
    const reopened = applyCommand(first, actionCommand, 4)
    const second = applyCommand(reopened, { action: 'report', fingerprint, summary: 'same file', artifacts: [{ path: 'x' }] }, 5)
    expect(second.artifacts).toHaveLength(1)
    expect(second.stalls).toBe(1)
    expect(second.actions[fingerprint]?.status).toBe('dead-end')
    expect(commandError(second, actionCommand)).toContain('same Action')
  })

  it('enriching a reported path with a hash is not progress, while a changed hash is', () => {
    const first = report(started(), [{ path: 'x' }])
    const reopened = applyCommand(first, actionCommand, 4)
    const enriched = applyCommand(reopened, {
      action: 'report', fingerprint, summary: 'hash added', artifacts: [{ path: 'x', hash: 'abc' }],
    }, 5)
    expect(enriched.artifacts).toHaveLength(1)
    expect(enriched.artifacts[0]?.hash).toBe('abc')
    expect(enriched.stalls).toBe(1)
    expect(commandError(enriched, actionCommand)).toContain('same Action')

    const followUp = { action: 'action', ...actionFields, actionText: 'verify changed content' }
    const followUpFingerprint = fingerprintOf({
      action: 'verify changed content', basis: actionFields.basis, expectedArtifact: actionFields.expectedArtifact,
      toolRequirements: actionFields.toolRequirements, stopWhen: actionFields.stopWhen, alternative: actionFields.alternative,
    })
    const changed = applyCommand(applyCommand(enriched, followUp, 6), {
      action: 'report', fingerprint: followUpFingerprint, summary: 'content changed', artifacts: [{ path: 'x', hash: 'def' }],
    }, 7)
    expect(changed.artifacts).toHaveLength(2)
    expect(changed.stalls).toBe(0)
  })

  it('keeps consecutive stalls across new Actions until real progress', () => {
    const first = report(started())
    const secondAction = { action: 'action', ...actionFields, actionText: 'second route' }
    const secondFingerprint = fingerprintOf({
      action: 'second route', basis: actionFields.basis, expectedArtifact: actionFields.expectedArtifact,
      toolRequirements: actionFields.toolRequirements, stopWhen: actionFields.stopWhen, alternative: actionFields.alternative,
    })
    const second = applyCommand(applyCommand(first, secondAction, 4), {
      action: 'report', fingerprint: secondFingerprint, summary: 'still nothing', artifacts: [],
    }, 5)
    expect(second.stalls).toBe(2)
    expect(commandError(second, { action: 'action', ...actionFields, actionText: 'third route', alternative: '' }))
      .toContain('route is stalled')
    expect(commandError(second, { action: 'action', ...actionFields, actionText: 'third route', alternative: 'new evidence source' }))
      .toBeUndefined()
    const thirdAction = { action: 'action', ...actionFields, actionText: 'third route', alternative: 'new evidence source' }
    const thirdFingerprint = fingerprintOf({
      action: 'third route', basis: actionFields.basis, expectedArtifact: actionFields.expectedArtifact,
      toolRequirements: actionFields.toolRequirements, stopWhen: actionFields.stopWhen, alternative: 'new evidence source',
    })
    const progressed = applyCommand(applyCommand(second, thirdAction, 6), {
      action: 'report', fingerprint: thirdFingerprint, summary: 'new log', artifacts: [{ path: 'new.log' }],
    }, 7)
    expect(progressed.stalls).toBe(0)
  })

  it('rejects a second open copy of the same Action even after another Action progresses', () => {
    const state = contracted({ maxActions: 4, maxParallel: 2 })
    const first = applyCommand(state, actionCommand, 2)
    const secondFingerprint = fingerprintOf({
      action: 'second route', basis: actionFields.basis, expectedArtifact: actionFields.expectedArtifact,
      toolRequirements: actionFields.toolRequirements, stopWhen: actionFields.stopWhen, alternative: 'third route',
    })
    const second = applyCommand(first, { action: 'action', ...actionFields, actionText: 'second route', alternative: 'third route' }, 3)
    const progressed = applyCommand(second, { action: 'report', fingerprint: secondFingerprint, summary: 'done', artifacts: [{ path: 'x' }] }, 4)
    expect(progressed.open).toEqual([fingerprint])
    expect(commandError(progressed, actionCommand)).toContain('already open')
    expect(applyCommand(progressed, actionCommand, 5)).toBe(progressed)
  })

  it('counts repeated Action registrations against maxActions', () => {
    const state = started({ maxActions: 1 })
    const progressed = report(state, [{ path: 'x' }])
    expect(progressed.actionCount).toBe(1)
    expect(commandError(progressed, actionCommand)).toContain('Action budget')
    const pending = applyCommand(progressed, { action: 'accept', kind: 'artifact', path: 'x' }, 4)
    const passed = applyResult(pending, { ok: true, data: { acceptance: { kind: 'artifact', status: 'pass', evidence: 'exists' } } })
    expect(applyCommand(passed, { action: 'complete' }, 5).complete).toBe(true)
  })

  it('requires new evidence for external progress', () => {
    const state = started()
    expect(commandError(state, { action: 'report', fingerprint, summary: 'changed', artifacts: [], externalChange: true }))
      .toContain('externalEvidence')
    const progressed = applyCommand(state, {
      action: 'report', fingerprint, summary: 'changed', artifacts: [], externalChange: true, externalEvidence: 'CI run 42 passed',
    }, 3)
    expect(progressed.externalChanges).toBe(1)
    const reopened = applyCommand(progressed, actionCommand, 4)
    expect(commandError(reopened, {
      action: 'report', fingerprint, summary: 'again', artifacts: [], externalChange: true, externalEvidence: 'CI run 42 passed',
    })).toContain('already reported')
  })

  it('requires reported progress and no open Action before acceptance', () => {
    expect(commandError(contracted(), { action: 'accept', kind: 'command', command: 'echo ok' }))
      .toContain('reported progress')
    expect(commandError(started(), { action: 'accept', kind: 'command', command: 'echo ok' }))
      .toContain('report every open Action')
    const reported = report(started(), [{ path: 'x' }])
    expect(commandError(reported, { action: 'accept', kind: 'artifact', path: 'other' }))
      .toContain('reported by an Action')
    const pending = applyCommand(reported, { action: 'accept', kind: 'artifact', path: 'x' }, 4)
    const passed = applyResult(pending, { ok: true, data: { acceptance: { kind: 'artifact', status: 'pass', evidence: 'exists' } } })
    expect(commandError(passed, { action: 'complete' })).toBeUndefined()
    expect(applyCommand(passed, { action: 'complete' }, 5).complete).toBe(true)
    expect(commandError(applyCommand(passed, { action: 'complete' }, 5), { action: 'complete' })).toContain('already complete')
  })

  it('invalidates a passing Acceptance when new work starts', () => {
    const passed = applyResult(
      applyCommand(report(started(), [{ path: 'x' }]), { action: 'accept', kind: 'command', command: 'npm test' }, 4),
      { ok: true, data: { acceptance: { kind: 'command', status: 'pass', evidence: 'exit 0' } } },
    )
    const reopened = applyCommand(passed, { action: 'action', ...actionFields, actionText: 'follow-up' }, 5)
    expect(reopened.acceptance).toBeUndefined()
    expect(commandError(reopened, { action: 'complete' })).toContain('passing Acceptance')
  })

  it('rejects fractional or non-positive budgets', () => {
    expect(commandError(emptySupervisorState(), { ...contract, budget: { maxParallel: 1.5 } }))
      .toContain('positive integers')
    expect(commandError(emptySupervisorState(), { ...contract, budget: { maxActions: 0 } }))
      .toContain('positive integers')
  })

  it('accepts a manual verdict only from a real user message', () => {
    const pending = applyCommand(report(started(), [{ path: 'x' }]), { action: 'accept', kind: 'manual' }, 4)
    const state = applyResult(pending, {
      ok: true, data: { acceptance: { kind: 'manual', status: 'pending', evidence: 'waiting' }, manualConfirmationCode: 'code-1' },
    })
    expect(state.manualConfirmationCode).toBe('code-1')
    expect(commandError(state, { action: 'confirm', pass: true })).toContain('human sending')
    expect(applyResult(state, { ok: true, data: { acceptance: { kind: 'manual', status: 'pass', evidence: 'forged' } } }))
      .toBe(state)
    const projection = supervisorProjection()
    const text = 'supervisor confirm code-1 pass'
    expect(projection.apply(state, { type: 'user/message', data: { source: { kind: 'plugin' }, content: [{ type: 'text', text }] } }))
      .toBe(state)
    expect(projection.apply(state, { type: 'turn/end', data: {} })).toBe(state)
    expect(projection.apply(state, {
      type: 'user/message', data: { form: 'snapshot', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })).toBe(state)
    const confirmed = projection.apply(state, {
      type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })
    expect(confirmed.acceptance?.status).toBe('pass')
    expect(confirmed.manualConfirmationCode).toBeUndefined()
    expect(projection.apply(confirmed, {
      type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })).toBe(confirmed)
    const reopened = applyCommand(confirmed, { action: 'action', ...actionFields, actionText: 'follow-up' }, 5)
    expect(projection.apply(reopened, {
      type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })).toBe(reopened)
  })

  it('recovers a manual verdict from a dispatch log truncated after the code', () => {
    const projection = supervisorProjection()
    let state = applyCommand(report(started(), [{ path: 'x' }]), { action: 'accept', kind: 'manual' }, 4)
    const payload = JSON.stringify({
      ok: true,
      data: {
        acceptance: { kind: 'manual', status: 'pending', evidence: 'waiting' },
        manualConfirmationCode: 'code-1',
        state: { padding: 'x'.repeat(9000) },
      },
    })
    const truncated = payload.slice(0, 700)
    expect(() => JSON.parse(truncated)).toThrow()
    state = projection.apply(state, {
      type: 'tool/ptc-dispatch', seq: 5, data: {
        name: 'supervisor', arguments: JSON.stringify({ action: 'accept', kind: 'manual' }),
        isError: false, content: [{ type: 'text', text: truncated }],
      },
    })
    expect(state.manualConfirmationCode).toBe('code-1')
    state = projection.apply(state, {
      type: 'user/message', seq: 6,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'supervisor confirm code-1 pass' }] },
    })
    expect(state.acceptance?.status).toBe('pass')
  })

  it('ignores a failed PTC dispatch even after a passing Acceptance', () => {
    const projection = supervisorProjection()
    const passed = applyResult(
      applyCommand(report(started(), [{ path: 'x' }]), { action: 'accept', kind: 'command', command: 'npm test' }, 4),
      { ok: true, data: { acceptance: { kind: 'command', status: 'pass', evidence: 'exit 0' } } },
    )
    const after = projection.apply(passed, {
      type: 'tool/ptc-dispatch', seq: 5, data: {
        name: 'supervisor', arguments: JSON.stringify({ action: 'complete' }), isError: true,
        content: [{ type: 'text', text: 'Error: SUPERVISOR_REJECTED: completion requires a passing Acceptance' }],
      },
    })
    expect(after).toBe(passed)
    expect(after.complete).toBe(false)
  })

  it('folds PTC calls with JSON-string arguments and rendered verdicts', () => {
    const projection = supervisorProjection()
    let state = emptySupervisorState()
    const event = (seq: number, command: SupervisorCommand, data: Record<string, unknown>) => ({
      type: 'tool/ptc-dispatch', seq, data: {
        name: 'supervisor', arguments: JSON.stringify(command), isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }],
      },
    })
    state = projection.apply(state, event(1, contract, { state: {} }))
    state = projection.apply(state, event(2, actionCommand, { state: {} }))
    state = projection.apply(state, event(3, { action: 'report', fingerprint, summary: 'done', artifacts: [{ path: 'x' }] }, { state: {} }))
    state = projection.apply(state, event(4, { action: 'accept', kind: 'artifact', path: 'x' }, {
      acceptance: { kind: 'artifact', status: 'pass', evidence: 'x' },
    }))
    expect(state.open).toEqual([])
    expect(state.acceptance?.status).toBe('pass')
    expect(supervisorStateSchema.safeParse(state).success).toBe(true)
  })

  it('folds native results once and clears failed or abandoned calls', () => {
    const projection = supervisorProjection()
    let state = contracted()
    const call = { type: 'tool/call', seq: 3, data: { name: 'supervisor', callId: 'c1', arguments: JSON.stringify(actionCommand) } }
    state = projection.apply(state, call)
    expect(state.open).toEqual([])
    expect(state.pendingCalls?.c1).toBeTruthy()
    const result = { type: 'tool/result', seq: 4, data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '{"ok":true,"data":{}}' }] } } }
    state = projection.apply(state, result)
    expect(state.open).toContain(fingerprint)
    expect(state.pendingCalls).toBeUndefined()
    const once = state
    state = projection.apply(state, result)
    expect(state).toEqual(once)

    const failedCall = { type: 'tool/call', seq: 5, data: { name: 'supervisor', callId: 'c2', arguments: JSON.stringify(actionCommand) } }
    state = projection.apply(state, failedCall)
    state = projection.apply(state, { type: 'tool/result', seq: 6, data: { message: { toolCallId: 'c2', isError: true, content: [] } } })
    expect(state.pendingCalls).toBeUndefined()
    expect(state.actionCount).toBe(1)

    state = projection.apply(state, { ...failedCall, seq: 7, data: { ...failedCall.data, callId: 'c3' } })
    expect(state.pendingCalls?.c3).toBeTruthy()
    state = projection.apply(state, { type: 'turn/end', seq: 8, data: {} })
    expect(state.pendingCalls).toBeUndefined()
  })

  it('uses the trimmed report fingerprint for lookup', () => {
    const state = report(started(), [], { fingerprint: `  ${fingerprint}  ` })
    expect(state.open).toEqual([])
    expect(state.actions[fingerprint]?.status).toBe('dead-end')
  })

  it('resolves an omitted report fingerprint only when a single Action is open', () => {
    const projection = supervisorProjection()
    const ptcOpen = [
      { type: 'tool/ptc-dispatch', seq: 1, data: { name: 'supervisor', arguments: JSON.stringify(contract), isError: false, content: [{ type: 'text', text: '{"ok":true,"data":{}}' }] } },
      { type: 'tool/ptc-dispatch', seq: 2, data: { name: 'supervisor', arguments: JSON.stringify(actionCommand), isError: false, content: [{ type: 'text', text: '{"ok":true,"data":{}}' }] } },
    ].reduce((state, event) => projection.apply(state, event), emptySupervisorState())
    const ptcReported = projection.apply(ptcOpen, {
      type: 'tool/ptc-dispatch', seq: 3, data: {
        name: 'supervisor',
        arguments: JSON.stringify({ action: 'report', summary: 'done', artifacts: [{ path: 'audit.md' }] }),
        isError: false,
        content: [{ type: 'text', text: '{"ok":true,"data":{}}' }],
      },
    })
    expect(ptcReported.open).toEqual([])
    expect(ptcReported.actions[fingerprint]?.status).toBe('reported')
    expect(ptcReported.artifacts.map(item => item.path)).toEqual(['audit.md'])

    let nativeState = started()
    nativeState = projection.apply(nativeState, {
      type: 'tool/call', seq: 3, data: {
        name: 'supervisor', callId: 'r1',
        arguments: JSON.stringify({ action: 'report', summary: 'done', artifacts: [{ path: 'audit.md' }] }),
      },
    })
    nativeState = projection.apply(nativeState, {
      type: 'tool/result', seq: 4, data: {
        message: { toolCallId: 'r1', isError: false, content: [{ type: 'text', text: '{"ok":true,"data":{}}' }] },
      },
    })
    expect(nativeState.open).toEqual([])
    expect(nativeState.actions[fingerprint]?.status).toBe('reported')

    expect(commandError(contracted(), { action: 'report', summary: 'none open', artifacts: [] }))
      .toContain('fingerprint')
    expect(commandError(started(), { action: 'report', fingerprint: '   ', summary: 'blank', artifacts: [] }))
      .toContain('fingerprint')
    const twoOpen = applyCommand(
      applyCommand(contracted({ maxActions: 4, maxParallel: 2 }), actionCommand, 2),
      { action: 'action', ...actionFields, actionText: 'second route' },
      3,
    )
    expect(commandError(twoOpen, { action: 'report', summary: 'ambiguous', artifacts: [{ path: 'x' }] }))
      .toContain('fingerprint')
  })

  it('closes a read-only verification verdict without adding or clearing stalls', () => {
    expect(commandError(started(), { action: 'report', fingerprint, summary: 'early', artifacts: [], verdict: 'pass' }))
      .toContain('prior reported progress')
    const progressed = report(started(), [{ path: 'deliverable.ts' }])
    const stalledAction = { action: 'action', ...actionFields, actionText: 'stalled attempt' }
    const stalledFp = fingerprintOf({
      action: 'stalled attempt', basis: actionFields.basis, expectedArtifact: actionFields.expectedArtifact,
      toolRequirements: actionFields.toolRequirements, stopWhen: actionFields.stopWhen, alternative: actionFields.alternative,
    })
    const stalled = applyCommand(
      applyCommand(progressed, stalledAction, 4),
      { action: 'report', fingerprint: stalledFp, summary: 'nothing new', artifacts: [] },
      5,
    )
    expect(stalled.stalls).toBe(1)
    const verifyAction = { action: 'action', ...actionFields, actionText: 'final verify' }
    const verifyFp = fingerprintOf({
      action: 'final verify', basis: actionFields.basis, expectedArtifact: actionFields.expectedArtifact,
      toolRequirements: actionFields.toolRequirements, stopWhen: actionFields.stopWhen, alternative: actionFields.alternative,
    })
    const verifyOpen = applyCommand(stalled, verifyAction, 6)
    expect(commandError(verifyOpen, { action: 'report', fingerprint: verifyFp, summary: ' ', artifacts: [], verdict: 'pass' }))
      .toContain('summary')
    expect(commandError(verifyOpen, { action: 'report', fingerprint: verifyFp, summary: 'bad', artifacts: [], verdict: 'maybe' }))
      .toContain('pass, fail, or undecidable')
    const verified = applyCommand(verifyOpen, {
      action: 'report', fingerprint: verifyFp, summary: 'reproduced cleanly', artifacts: [], verdict: 'pass',
    }, 7)
    expect(verified.open).toEqual([])
    expect(verified.actions[verifyFp]?.status).toBe('reported')
    expect(verified.stalls).toBe(1)
    expect(verified.deadEnds).not.toContain(verifyFp)
    // A read-only verdict does not unlock repeating the same verification Action without new evidence.
    expect(commandError(verified, verifyAction)).toContain('same Action')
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
