import { describe, expect, it } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { createTestSession } from './_helpers/create-test-session.ts'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { absorbGoalMessages, createGoalLedger, currentDoneWhenEntries, recoverGoalFromEvents } from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'
import { appendAcceptanceEvidence, businessAcceptanceStatus, observeAcceptanceConditions } from '../../src/host/runtime/turn-settlement/acceptance-evidence.ts'

const TASK = '实现功能。必须运行测试并通过才能交付。'

function request(id = 'message-1') {
  return { ...createUserMessage({ content: [{ type: 'text', text: TASK }], source: { kind: 'user' } }), id }
}

function makeLedger(turn = 1) {
  const ledger = createGoalLedger()
  absorbGoalMessages(ledger, [request()], turn)
  return ledger
}

function addToolResult(session: Session, turn: number, callId: string, isError = false) {
  session.append('step/start', { turn, step: 1 })
  session.append('tool/call', { turn, step: 1, callId: callId as never, name: 'test', arguments: '{}' })
  session.append('tool/result', {
    turn, step: 1,
    message: createToolResultMessage({ callId: callId as never, content: [{ type: 'text', text: isError ? 'failed' : 'passed' }], isError }),
  }, { surfaceOp: 'append' })
}

describe('验收项级证据记录', () => {
  it('条件 ID 与来源在历史恢复后保持稳定', () => {
    const ledger = makeLedger()
    const original = currentDoneWhenEntries(ledger)
    expect(original).toHaveLength(1)
    expect(original[0]?.id).toMatch(/^dw-[0-9a-f]{8}$/)
    expect(original[0]?.sourceMessageIds).toEqual(['message-1'])
    const recovered = createGoalLedger()
    recoverGoalFromEvents(recovered, [{ type: 'user/message', data: request() }], 1)
    expect(currentDoneWhenEntries(recovered)).toEqual(original)
  })

  it('普通成功工具结果不会自动验收任何条件', () => {
    const session = createTestSession('acceptance-plain')
    const ledger = makeLedger()
    addToolResult(session, 1, 'call-plain')
    const items = observeAcceptanceConditions(ledger, session.snapshotEvents())
    expect(items[0]?.status).toBe('unverified')
    expect(items[0]?.evidenceRefs).toEqual([])
    expect(businessAcceptanceStatus(items)).toBe('unverified')
  })

  it('受信记录显式绑定本回合成功结果后才 verified', () => {
    const session = createTestSession('acceptance-verified')
    const ledger = makeLedger()
    addToolResult(session, 1, 'call-verified')
    const entry = currentDoneWhenEntries(ledger)[0]!
    expect(appendAcceptanceEvidence(session, ledger, {
      conditionId: entry.id, turn: 1, status: 'verified',
      evidenceRefs: [{ kind: 'tool-result', callId: 'call-verified', turn: 1, step: 1 }],
    })).toBe(true)
    const items = observeAcceptanceConditions(ledger, session.snapshotEvents())
    expect(items[0]).toMatchObject({ id: entry.id, status: 'verified', evidenceRefs: [{ callId: 'call-verified' }] })
    expect(businessAcceptanceStatus(items)).toBe('verified')
  })

  it('失败、伪造或早于条件来源回合的结果都不能成为证据', () => {
    const session = createTestSession('acceptance-invalid')
    const ledger = makeLedger(2)
    addToolResult(session, 1, 'call-old')
    addToolResult(session, 2, 'call-failed', true)
    const entry = currentDoneWhenEntries(ledger)[0]!
    for (const ref of [
      { kind: 'tool-result' as const, callId: 'call-old', turn: 1, step: 1 },
      { kind: 'tool-result' as const, callId: 'call-failed', turn: 2, step: 1 },
      { kind: 'tool-result' as const, callId: 'missing', turn: 2, step: 1 },
    ]) {
      expect(appendAcceptanceEvidence(session, ledger, { conditionId: entry.id, turn: 2, status: 'verified', evidenceRefs: [ref] })).toBe(false)
    }
    expect(observeAcceptanceConditions(ledger, session.snapshotEvents())[0]?.status).toBe('unverified')
  })

  it('多项条件只有一项 verified 时整体仍保持 unverified', () => {
    const session = createTestSession('acceptance-partial')
    const ledger = createGoalLedger()
    const second = { ...createUserMessage({ content: [{ type: 'text', text: '另外，必须检查文档才能交付。' }], source: { kind: 'user' } }), id: 'message-2' }
    absorbGoalMessages(ledger, [request(), second], 1)
    const entries = currentDoneWhenEntries(ledger)
    expect(entries).toHaveLength(2)
    addToolResult(session, 1, 'call-partial')
    expect(appendAcceptanceEvidence(session, ledger, {
      conditionId: entries[0]!.id, turn: 1, status: 'verified',
      evidenceRefs: [{ kind: 'tool-result', callId: 'call-partial', turn: 1, step: 1 }],
    })).toBe(true)
    const items = observeAcceptanceConditions(ledger, session.snapshotEvents())
    expect(items.map(item => item.status)).toEqual(['verified', 'unverified'])
    expect(businessAcceptanceStatus(items)).toBe('unverified')
  })

  it('条件级阻塞与下一步只来自受信记录，无条件为 not-applicable', () => {
    const session = createTestSession('acceptance-blocked')
    const ledger = makeLedger()
    const entry = currentDoneWhenEntries(ledger)[0]!
    expect(appendAcceptanceEvidence(session, ledger, {
      conditionId: entry.id, turn: 1, status: 'blocked', blocker: 'external-env', nextAction: '在目标环境重跑验收',
    })).toBe(true)
    const items = observeAcceptanceConditions(ledger, session.snapshotEvents())
    expect(items[0]).toMatchObject({ status: 'blocked', blocker: 'external-env', nextAction: '在目标环境重跑验收' })
    expect(businessAcceptanceStatus(items)).toBe('unverified')
    expect(businessAcceptanceStatus(observeAcceptanceConditions(createGoalLedger(), []))).toBe('not-applicable')
  })
})
