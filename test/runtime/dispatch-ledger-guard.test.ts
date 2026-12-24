import { describe, expect, it } from 'vitest'
import {
  MANDATE_FENCE_CLOSE,
  MANDATE_FENCE_OPEN,
} from '../../src/host/runtime/dispatch-ledger/header.ts'
import {
  createDispatchLedgerCache,
  createDispatchLedgerGuard,
  installDispatchLedgerGuard,
  type DispatchGuardExecution,
  type DispatchLedgerSessionLike,
  type DispatchLedgerSessions,
} from '../../src/host/runtime/dispatch-ledger/guard.ts'
import { dispatchPolicyDescriptor } from '../../src/host/runtime/dispatch-ledger/policy.ts'
import type { DispatchLedgerEventLike } from '../../src/host/runtime/dispatch-ledger/ledger.ts'

const POLICY = dispatchPolicyDescriptor({ tools: ['subagent', 'subagent_fork'], routes: [] })

function dispatchFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    kind: 'dispatch',
    brief_id: 'b-7f',
    run_id: 'r-1',
    idem: 'i-1',
    mandate_version: 1,
    prompt_ref: 'plan-v3',
    policy: { id: POLICY.id, version: POLICY.version, sha256: POLICY.sha256 },
    task: ['task://req-42'],
    boundary: ['src/host/dispatch-ledger/**'],
    followup: ['ctx://plan-v3'],
    parent_mandate: null,
    ...overrides,
  }
}

function reportFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    kind: 'report',
    brief_id: 'b-7f',
    run_id: 'r-1',
    idem: 'i-1',
    mandate_version: 1,
    prompt_ref: 'plan-v3',
    policy: { id: POLICY.id, version: POLICY.version, sha256: POLICY.sha256 },
    status: 'ready',
    ...overrides,
  }
}

function steerFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 2,
    kind: 'steer',
    brief_id: 'b-7f',
    run_id: 'r-1',
    idem: 'i-1',
    mandate_version: 1,
    prompt_ref: 'plan-v3',
    policy: { id: POLICY.id, version: POLICY.version, sha256: POLICY.sha256 },
    grant: { context: ['ctx://plan-v3'] },
    ...overrides,
  }
}

function withHeader(fields: Record<string, unknown>, body?: string): string {
  const role = fields['role']
  const text = body ?? (typeof role === 'string' ? 'Role: ' + role + '\ndo the work' : 'do the work')
  return MANDATE_FENCE_OPEN + '\n' + JSON.stringify(fields) + '\n' + MANDATE_FENCE_CLOSE + '\n' + text
}

function nsOf(brief_id: string, run_id: string, idem: string): string {
  return brief_id + '\u0000' + run_id + '\u0000' + idem
}

function nativeCall(
  seq: number,
  callId: string,
  prompt: string,
  name = 'subagent',
): DispatchLedgerEventLike {
  return {
    type: 'tool/call',
    seq,
    time: 1000 + seq,
    data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify({ description: 'd', prompt }) },
  }
}

function nativeResult(
  seq: number,
  callId: string,
  isError: boolean,
  text: string,
): DispatchLedgerEventLike {
  return {
    type: 'tool/result',
    seq,
    time: 1000 + seq,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'm' + seq,
        role: 'tool',
        source: { kind: 'tool' },
        toolCallId: callId,
        isError,
        content: [{ type: 'text', text }],
      },
    },
  }
}

function childPromptEvent(seq: number, prompt: string): DispatchLedgerEventLike {
  return {
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: {
      content: [
        { type: 'text', text: prompt },
        { type: 'text', text: 'Your parent agent id is "dispatcher-1".' },
      ],
    },
  }
}

function makeSession(
  id: string,
  events: DispatchLedgerEventLike[],
  parentSession?: string,
): DispatchLedgerSessionLike {
  return {
    id,
    header: parentSession === undefined ? {} : { parentSession },
    events,
    snapshotEvents: () => events,
  }
}

function harness(sessions: Record<string, DispatchLedgerSessionLike> = {}) {
  const registry: DispatchLedgerSessions = {
    get: (id: string) => sessions[id],
    list: () => Object.values(sessions),
  }
  const cache = createDispatchLedgerCache()
  const guard = createDispatchLedgerGuard({
    cache,
    sessions: () => registry,
    policyFor: () => POLICY,
  })
  return { registry, cache, guard }
}

function dispatch(prompt: string, session: DispatchLedgerSessionLike, callId: string): DispatchGuardExecution {
  return { name: 'subagent', arguments: { description: 'd', prompt }, agent: { session }, callId }
}

describe('调度账本守卫：派发', () => {
  it('没有头部 → 放行（旧消息降级审计）', () => {
    const { guard } = harness()
    const session = makeSession('dispatcher-1', [])
    expect(guard(dispatch('just a task', session, 'call-a'))).toBeUndefined()
  })

  it('头部显式损坏 → 拒 MANDATE_MALFORMED', () => {
    const { guard } = harness()
    const session = makeSession('dispatcher-1', [])
    const denial = guard(dispatch(MANDATE_FENCE_OPEN + '\n{bad}\n' + MANDATE_FENCE_CLOSE, session, 'call-a'))
    expect(denial).toContain('MANDATE_MALFORMED')
    expect(denial?.startsWith('DISPATCH_LEDGER_V2:MANDATE_MALFORMED:')).toBe(true)
  })

  it('还原审查请求：数字策略版本和完整范围一次派发，大小写变化不能重复审查', () => {
    const { guard, cache } = harness()
    const target = 'a'.repeat(40) + '..' + 'b'.repeat(40)
    const reviewer = { role: 'reviewer', review_chain: 'ui', review_target: target, policy: { ...POLICY, version: 1 } }
    const first = withHeader(dispatchFields(reviewer))
    const events = [nativeCall(1, 'call-a', first)]
    const session = makeSession('root', events)
    expect(guard(dispatch(first, session, 'call-a'))).toBeUndefined()
    events.push(nativeResult(2, 'call-a', false, 'started'))
    expect(cache.fold(session).runs[nsOf('b-7f', 'r-1', 'i-1')]).toMatchObject({ policy: POLICY, review_target: target })
    const duplicate = withHeader(dispatchFields({
      ...reviewer, brief_id: 'b-2', run_id: 'r-2', idem: 'i-2', review_target: target.toUpperCase(),
    }))
    expect(guard(dispatch(duplicate, session, 'call-b'))).toContain('MANDATE_REVIEW_LIMIT')
  })

  it('修正错误保留编号，不替换过期策略或修订号，也不消耗审查名额', () => {
    const guard = createDispatchLedgerGuard({ policyFor: () => POLICY, promptRef: 'plan-v3' })
    const session = makeSession('root', [])
    const reviewer = { role: 'reviewer', review_chain: 'audit', review_target: 'tip' }
    const call = (id: string, fields: Record<string, unknown>) =>
      guard(dispatch(withHeader(dispatchFields({ ...reviewer, ...fields })), session, id))
    const denial = call('bad', { policy: { ...POLICY, version: null }, review_target: 'z'.repeat(82) })
    for (const hint of ['MANDATE_MALFORMED', 'policy.version', 'review_target', 'Next:', 'same valid IDs']) {
      expect(denial).toContain(hint)
    }
    expect(call('stale', { policy: { ...POLICY, version: 2 } })).toContain('MANDATE_POLICY_STALE')
    expect(call('hash', { policy: { ...POLICY, version: 1, sha256: '0'.repeat(64) } })).toContain('MANDATE_POLICY_STALE')
    expect(call('revision', { prompt_ref: 'old-prompt' })).toContain('MANDATE_VERSION')
    expect(call('good', {})).toBeUndefined()
    expect(call('again', {})).toContain('MANDATE_DUPLICATE')
  })

  it('第一次派发 → 放行', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    expect(guard(dispatch(prompt, session, 'call-a'))).toBeUndefined()
  })

  it('dispatch 头把可选字段写成 null → 放行（null 与缺失同义）', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields({ grant: null }))
    const session = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    expect(guard(dispatch(prompt, session, 'call-a'))).toBeUndefined()
  })

  it('并行同命名空间：第二次被拒，原运行仍 booked', () => {
    const { guard, cache } = harness()
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', prompt),
      nativeCall(2, 'call-b', prompt),
    ])
    const denial = guard(dispatch(prompt, session, 'call-b'))
    expect(denial).toContain('MANDATE_DUPLICATE')
    expect(denial?.startsWith('DISPATCH_LEDGER_V2:MANDATE_DUPLICATE:')).toBe(true)
    const state = cache.fold(session)
    expect(state.runs[nsOf('b-7f', 'r-1', 'i-1')]?.state).toBe('booked')
  })

  it('released 之后同命名空间仍然被拒', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', prompt),
      nativeResult(2, 'call-a', true, 'Error: boom'),
    ])
    const denial = guard(dispatch(prompt, session, 'call-b'))
    expect(denial).toContain('MANDATE_DUPLICATE')
  })

  it('released 之后同 brief 可以开新的一次运行（换新 run_id 与 idem，并声明血缘）', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields())
    const second = withHeader(dispatchFields({
      run_id: 'r-2',
      idem: 'i-2',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-1', idem: 'i-1' },
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
    ])
    expect(guard(dispatch(second, session, 'call-b'))).toBeUndefined()
  })

  it('单向审查允许两个不同目标，第三个目标被硬拒绝', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields({ role: 'reviewer', review_chain: 'review-1', review_target: 'diff-1' }))
    const second = withHeader(dispatchFields({
      run_id: 'r-2', idem: 'i-2', role: 'reviewer', review_chain: 'review-1', review_target: 'diff-2',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-1', idem: 'i-1' },
    }))
    const third = withHeader(dispatchFields({
      run_id: 'r-3', idem: 'i-3', role: 'reviewer', review_chain: 'review-1', review_target: 'diff-3',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-2', idem: 'i-2' },
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
      nativeResult(4, 'call-b', true, 'Error: boom'),
      nativeCall(5, 'call-c', third),
    ])
    const denial = guard(dispatch(third, session, 'call-c'))
    expect(denial).toContain('MANDATE_REVIEW_QUOTA_EXHAUSTED')
    expect(denial).toContain('already used 2 unidirectional review targets')
    expect(denial).toContain('do not open a new review_chain')
  })

  it('双向审查只允许同一目标上的 Standards 与 Spec 各一次', () => {
    const { guard } = harness()
    const standards = withHeader(dispatchFields({
      brief_id: 'b-standards', role: 'reviewer', review_chain: 'review-2',
      review_target: 'diff-1', review_axis: 'standards',
    }))
    const spec = withHeader(dispatchFields({
      brief_id: 'b-spec', role: 'reviewer', review_chain: 'review-2',
      review_target: 'diff-1', review_axis: 'spec',
    }))
    const extra = withHeader(dispatchFields({
      brief_id: 'b-extra', role: 'reviewer', review_chain: 'review-2',
      review_target: 'diff-2', review_axis: 'standards',
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', standards),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', spec),
      nativeResult(4, 'call-b', true, 'Error: boom'),
      nativeCall(5, 'call-c', extra),
    ])
    const denial = guard(dispatch(extra, session, 'call-c'))
    expect(denial).toContain('MANDATE_REVIEW_QUOTA_EXHAUSTED')
    expect(denial).toContain('already started its one bidirectional review round')
  })

  it('reviewer 缺少审查链或目标时给出可执行纠偏', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields({ role: 'reviewer' }))
    const session = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    const denial = guard(dispatch(prompt, session, 'call-a'))
    expect(denial).toContain('MANDATE_REVIEW_TARGET_REQUIRED')
    expect(denial).toContain('review_chain and review_target')
  })

  it('单向第二轮合法完成后，换新 review_chain 的首个 reviewer 也被拒绝', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields({
      role: 'reviewer', review_chain: 'review-old', review_target: 'diff-1',
    }))
    const second = withHeader(dispatchFields({
      run_id: 'r-2', idem: 'i-2', role: 'reviewer', review_chain: 'review-old', review_target: 'diff-2',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-1', idem: 'i-1' },
    }))
    const deniedRetry = withHeader(dispatchFields({
      run_id: 'r-3', idem: 'i-3', role: 'reviewer', review_chain: 'review-old', review_target: 'diff-3',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-2', idem: 'i-2' },
    }))
    const fix = withHeader(dispatchFields({ brief_id: 'b-fix', role: 'executor' }))
    const bypass = withHeader(dispatchFields({
      brief_id: 'b-new', role: 'reviewer', review_chain: 'review-new', review_target: 'diff-1',
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
      nativeResult(4, 'call-b', true, 'Error: boom'),
      nativeCall(5, 'call-c', deniedRetry),
      nativeResult(6, 'call-c', true,
        'DISPATCH_LEDGER_V2:MANDATE_REVIEW_QUOTA_EXHAUSTED: quota spent'),
      nativeCall(7, 'call-fix', fix),
      nativeCall(8, 'call-d', bypass),
    ])
    expect(guard(dispatch(fix, session, 'call-fix'))).toBeUndefined()
    const denial = guard(dispatch(bypass, session, 'call-d'))
    expect(denial).toContain('MANDATE_REVIEW_QUOTA_EXHAUSTED')
    expect(denial).toContain('do not open a new review_chain')
  })

  it('双向两轴合法完成后，换新 review_chain 的首个 reviewer 也被拒绝', () => {
    const { guard } = harness()
    const standards = withHeader(dispatchFields({
      brief_id: 'b-standards', role: 'reviewer', review_chain: 'review-old',
      review_target: 'diff-1', review_axis: 'standards',
    }))
    const spec = withHeader(dispatchFields({
      brief_id: 'b-spec', role: 'reviewer', review_chain: 'review-old',
      review_target: 'diff-1', review_axis: 'spec',
    }))
    const bypass = withHeader(dispatchFields({
      brief_id: 'b-new', role: 'reviewer', review_chain: 'review-new', review_target: 'diff-1',
      review_axis: 'standards',
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', standards),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', spec),
      nativeResult(4, 'call-b', true, 'Error: boom'),
      nativeCall(5, 'call-c', bypass),
    ])
    expect(guard(dispatch(bypass, session, 'call-c'))).toContain('MANDATE_REVIEW_QUOTA_EXHAUSTED')
  })

  it('每轮都换 review_chain 也不能累计超过两个单向目标', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields({
      brief_id: 'b-a', role: 'reviewer', review_chain: 'review-a', review_target: 'diff-1',
    }))
    const second = withHeader(dispatchFields({
      brief_id: 'b-b', role: 'reviewer', review_chain: 'review-b', review_target: 'diff-2',
    }))
    const third = withHeader(dispatchFields({
      brief_id: 'b-c', role: 'reviewer', review_chain: 'review-c', review_target: 'diff-3',
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
      nativeResult(4, 'call-b', true, 'Error: boom'),
      nativeCall(5, 'call-c', third),
    ])
    expect(guard(dispatch(third, session, 'call-c'))).toContain('MANDATE_REVIEW_QUOTA_EXHAUSTED')
  })

  it('同一不可变目标不能重复消耗单向审查额度', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields({
      role: 'reviewer', review_chain: 'review-same', review_target: 'diff-1',
    }))
    const repeated = withHeader(dispatchFields({
      run_id: 'r-2', idem: 'i-2', role: 'reviewer', review_chain: 'review-same', review_target: 'diff-1',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-1', idem: 'i-1' },
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', repeated),
    ])
    expect(guard(dispatch(repeated, session, 'call-b'))).toContain('MANDATE_REVIEW_LIMIT')
  })

  it('子代理回报不会解除审查锁，真实用户消息才会解除', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields({
      role: 'reviewer', review_chain: 'review-old', review_target: 'diff-1',
    }))
    const second = withHeader(dispatchFields({
      run_id: 'r-2', idem: 'i-2', role: 'reviewer', review_chain: 'review-old', review_target: 'diff-2',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-1', idem: 'i-1' },
    }))
    const bypass = withHeader(dispatchFields({
      brief_id: 'b-new', role: 'reviewer', review_chain: 'review-new', review_target: 'diff-1',
    }))
    const agentMessage: DispatchLedgerEventLike = {
      type: 'user/message',
      seq: 5,
      time: 1005,
      data: { content: [{ type: 'text', text: 'reviewer report' }], source: { kind: 'agent-message' } },
    }
    const checkpoint: DispatchLedgerEventLike = {
      type: 'user/message',
      seq: 6,
      time: 1006,
      data: { content: [{ type: 'text', text: 'checkpoint' }], source: { kind: 'compact-checkpoint' } },
    }
    const locked = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
      nativeResult(4, 'call-b', true, 'Error: boom'),
      agentMessage,
      checkpoint,
      nativeCall(7, 'call-c', bypass),
    ])
    expect(guard(dispatch(bypass, locked, 'call-c'))).toContain('MANDATE_REVIEW_QUOTA_EXHAUSTED')

    const userMessage: DispatchLedgerEventLike = {
      type: 'user/message',
      seq: 5,
      time: 1005,
      data: { content: [{ type: 'text', text: 'new task' }], source: { kind: 'user' } },
    }
    const unlocked = makeSession('dispatcher-2', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
      nativeResult(4, 'call-b', true, 'Error: boom'),
      userMessage,
      nativeCall(6, 'call-c', bypass),
    ])
    expect(guard(dispatch(bypass, unlocked, 'call-c'))).toBeUndefined()
  })

  it('派发前被拒的 reviewer 不消耗审查轮次', () => {
    const { guard } = harness()
    const denied = withHeader(dispatchFields({
      role: 'reviewer', review_chain: 'review-3', review_target: 'diff-1',
    }))
    const allowed = withHeader(dispatchFields({
      run_id: 'r-2', idem: 'i-2', role: 'reviewer', review_chain: 'review-3', review_target: 'diff-2',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-1', idem: 'i-1' },
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', denied),
      nativeResult(2, 'call-a', true,
        'DISPATCH_LEDGER_V2:MANDATE_POLICY_STALE: rejected before dispatch'),
      nativeCall(3, 'call-b', allowed),
    ])
    expect(guard(dispatch(allowed, session, 'call-b'))).toBeUndefined()
  })

  it('同 brief 已有历史运行却没写 parent_mandate → MANDATE_LINEAGE_REQUIRED', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields())
    const second = withHeader(dispatchFields({ run_id: 'r-2', idem: 'i-2' }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
    ])
    const denial = guard(dispatch(second, session, 'call-b'))
    expect(denial).toContain('MANDATE_LINEAGE_REQUIRED')
  })

  it('parent_mandate 指错了运行 → MANDATE_LINEAGE', () => {
    const { guard } = harness()
    const first = withHeader(dispatchFields())
    const second = withHeader(dispatchFields({
      run_id: 'r-2',
      idem: 'i-2',
      parent_mandate: { brief_id: 'b-7f', run_id: 'r-9', idem: 'i-9' },
    }))
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', first),
      nativeResult(2, 'call-a', true, 'Error: boom'),
      nativeCall(3, 'call-b', second),
    ])
    const denial = guard(dispatch(second, session, 'call-b'))
    expect(denial).toContain('MANDATE_LINEAGE')
  })

  it('策略快照过期 → MANDATE_POLICY_STALE', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields({
      policy: { id: POLICY.id, version: POLICY.version, sha256: 'f'.repeat(64) },
    }))
    const session = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    const denial = guard(dispatch(prompt, session, 'call-a'))
    expect(denial).toContain('MANDATE_POLICY_STALE')
  })

  it('账本满了 → MANDATE_LEDGER_FULL', () => {
    const { guard } = harness()
    const events: DispatchLedgerEventLike[] = []
    for (let index = 0; index < 256; index += 1) {
      const prompt = withHeader(dispatchFields({ brief_id: 'b-' + index, run_id: 'r-1', idem: 'i-1' }))
      events.push(nativeCall(index * 2 + 1, 'call-' + index, prompt))
      events.push(nativeResult(index * 2 + 2, 'call-' + index, true, 'Error: boom'))
    }
    const prompt = withHeader(dispatchFields({ brief_id: 'b-new', run_id: 'r-1', idem: 'i-1' }))
    events.push(nativeCall(1000, 'call-new', prompt))
    const session = makeSession('dispatcher-1', events)
    const denial = guard(dispatch(prompt, session, 'call-new'))
    expect(denial).toContain('MANDATE_LEDGER_FULL')
  })
})

describe('调度账本守卫：报告与续派', () => {
  it('兄弟会话之间互报 → MANDATE_NOT_PARENT', () => {
    const { guard } = harness()
    const child = makeSession('child-1', [childPromptEvent(1, withHeader(dispatchFields()))], 'parent-1')
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'sibling-1', message: withHeader(reportFields()) },
      agent: { session: child },
      callId: 'call-a',
    })
    expect(denial).toContain('MANDATE_NOT_PARENT')
  })

  it('向 durable 父会话报告 → 放行', () => {
    const { guard } = harness()
    const child = makeSession('child-1', [childPromptEvent(1, withHeader(dispatchFields()))], 'parent-1')
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'parent-1', message: withHeader(reportFields()) },
      agent: { session: child },
      callId: 'call-a',
    })
    expect(denial).toBeUndefined()
  })

  it('报告的提示词引用与账本不符 → MANDATE_VERSION', () => {
    const prompt = withHeader(dispatchFields())
    const parent = makeSession('parent-1', [nativeCall(1, 'call-a', prompt)])
    const child = makeSession('child-1', [childPromptEvent(1, prompt)], 'parent-1')
    const { guard } = harness({ 'parent-1': parent, 'child-1': child })
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'parent-1', message: withHeader(reportFields({ prompt_ref: 'plan-v9' })) },
      agent: { session: child },
      callId: 'call-a',
    })
    expect(denial).toContain('MANDATE_VERSION')
  })

  it('持有的是别的 Mandate → MANDATE_NOT_HELD', () => {
    const { guard } = harness()
    const other = withHeader(dispatchFields({ brief_id: 'b-other', run_id: 'r-9', idem: 'i-9' }))
    const child = makeSession('child-1', [childPromptEvent(1, other)], 'parent-1')
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'parent-1', message: withHeader(reportFields()) },
      agent: { session: child },
      callId: 'call-a',
    })
    expect(denial).toContain('MANDATE_NOT_HELD')
  })

  it('续派不是自己的孩子 → MANDATE_NOT_CHILD', () => {
    const prompt = withHeader(dispatchFields())
    const dispatcher = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    const stranger = makeSession('other-1', [], 'someone-else')
    const { guard } = harness({ 'dispatcher-1': dispatcher, 'other-1': stranger })
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'other-1', message: withHeader(steerFields()) },
      agent: { session: dispatcher },
      callId: 'call-a',
    })
    expect(denial).toContain('MANDATE_NOT_CHILD')
    expect(stranger.id).toBe('other-1')
  })

  it('扩权超出 followup → MANDATE_GRANT_EXCEEDS', () => {
    const prompt = withHeader(dispatchFields({ followup: ['ctx://plan-v3'] }))
    const dispatcher = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    const child = makeSession('child-1', [childPromptEvent(1, prompt)], 'dispatcher-1')
    const { guard } = harness({ 'dispatcher-1': dispatcher, 'child-1': child })
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'child-1', message: withHeader(steerFields({ grant: { context: ['ctx://other'] } })) },
      agent: { session: dispatcher },
      callId: 'call-a',
    })
    expect(denial).toContain('MANDATE_GRANT_EXCEEDS')
  })

  it('扩权在 followup 之内 → 放行', () => {
    const prompt = withHeader(dispatchFields({ followup: ['ctx://plan-v3'] }))
    const dispatcher = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    const child = makeSession('child-1', [childPromptEvent(1, prompt)], 'dispatcher-1')
    const { guard } = harness({ 'dispatcher-1': dispatcher, 'child-1': child })
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'child-1', message: withHeader(steerFields({ grant: { context: ['ctx://plan-v3'] } })) },
      agent: { session: dispatcher },
      callId: 'call-a',
    })
    expect(denial).toBeUndefined()
  })

  it('派发头出现在 send_message → MANDATE_KIND', () => {
    const { guard } = harness()
    const child = makeSession('child-1', [], 'parent-1')
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'parent-1', message: withHeader(dispatchFields()) },
      agent: { session: child },
      callId: 'call-a',
    })
    expect(denial).toContain('MANDATE_KIND')
  })

  it('派发头出现在 send_message → 文案点名两个方向各自的字段集', () => {
    const { guard } = harness()
    const child = makeSession('child-1', [], 'parent-1')
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'parent-1', message: withHeader(dispatchFields()) },
      agent: { session: child },
      callId: 'call-a',
    })
    expect(denial).toContain('carries exactly')
    expect(denial).toContain('status')
    expect(denial).toContain('grant')
  })

  it('报告头带了 dispatch 的字段 → 拒绝文案直接说出该带哪些字段', () => {
    // 子代理最容易犯的错：把父代理那条派发头原样搬进报告。拒绝串必须当场
    // 告诉它 report 头到底带什么，否则它只能逐个字段试错。
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const child = makeSession('child-1', [childPromptEvent(1, prompt)], 'parent-1')
    const denial = guard({
      name: 'send_message',
      arguments: { agent_id: 'parent-1', message: withHeader(reportFields({ task: ['task://req-42'] })) },
      agent: { session: child },
      callId: 'call-a',
    })
    expect(denial).toContain('MANDATE_MALFORMED')
    expect(denial).toContain('a report header must not carry task')
    expect(denial).toContain('carries exactly')
  })
})

describe('调度账本守卫：装配与缓存', () => {
  it('开关关闭时守卫不拦', () => {
    const guard = createDispatchLedgerGuard({ enabled: () => false, policyFor: () => POLICY })
    const session = makeSession('dispatcher-1', [])
    expect(guard(dispatch(MANDATE_FENCE_OPEN + '\n{bad}\n' + MANDATE_FENCE_CLOSE, session, 'call-a'))).toBeUndefined()
  })

  it('装到 ctx.tools.guard 上，返回注销器', () => {
    const registered: ((execution: DispatchGuardExecution) => string | undefined)[] = []
    const ctx = {
      tools: {
        guard: (guard: (execution: DispatchGuardExecution) => string | undefined) => {
          registered.push(guard)
          return () => undefined
        },
      },
    }
    const dispose = installDispatchLedgerGuard(ctx, { policyFor: () => POLICY })
    expect(registered).toHaveLength(1)
    expect(typeof dispose).toBe('function')
  })

  it('缓存按会话分键，增量折叠后状态一致', () => {
    const cache = createDispatchLedgerCache()
    const prompt = withHeader(dispatchFields())
    const events = [nativeCall(1, 'call-a', prompt)]
    const session = makeSession('dispatcher-1', events)
    const first = cache.fold(session)
    expect(Object.keys(first.runs)).toHaveLength(1)
    events.push(nativeResult(2, 'call-a', false, 'started'))
    const second = cache.fold(session)
    expect(second.runs[nsOf('b-7f', 'r-1', 'i-1')]?.attemptTotals.succeeded).toBe(1)
    expect(cache.size()).toBe(1)
  })

  it('缓存有容量上限', () => {
    const cache = createDispatchLedgerCache(2)
    for (let index = 0; index < 5; index += 1) {
      cache.fold(makeSession('s-' + index, []))
    }
    expect(cache.size()).toBe(2)
  })
})

describe('调度账本守卫：容量边界（排除本次调用自己）', () => {
  function releasedRuns(count: number, briefs: number): DispatchLedgerEventLike[] {
    const events: DispatchLedgerEventLike[] = []
    for (let index = 0; index < count; index += 1) {
      const prompt = withHeader(dispatchFields({
        brief_id: 'b-' + (index % briefs),
        run_id: 'r-' + index,
        idem: 'i-' + index,
      }))
      events.push(nativeCall(index * 2 + 1, 'call-' + index, prompt))
      events.push(nativeResult(index * 2 + 2, 'call-' + index, true, 'Error: boom'))
    }
    return events
  }

  it('原先 255 run：第 256 条放行', () => {
    const { guard } = harness()
    const events = releasedRuns(255, 1)
    const prompt = withHeader(dispatchFields({ brief_id: 'b-new', run_id: 'r-new', idem: 'i-new' }))
    events.push(nativeCall(1000, 'call-new', prompt))
    const session = makeSession('dispatcher-1', events)
    expect(guard(dispatch(prompt, session, 'call-new'))).toBeUndefined()
  })

  it('原先 256 run：真正 MANDATE_LEDGER_FULL', () => {
    const { guard } = harness()
    const events = releasedRuns(256, 1)
    const prompt = withHeader(dispatchFields({ brief_id: 'b-new', run_id: 'r-new', idem: 'i-new' }))
    events.push(nativeCall(1000, 'call-new', prompt))
    const session = makeSession('dispatcher-1', events)
    const denial = guard(dispatch(prompt, session, 'call-new'))
    expect(denial).toContain('MANDATE_LEDGER_FULL')
  })

  it('原先 63 brief：第 64 个工作项放行', () => {
    const { guard } = harness()
    const events = releasedRuns(63, 63)
    const prompt = withHeader(dispatchFields({ brief_id: 'b-new', run_id: 'r-new', idem: 'i-new' }))
    events.push(nativeCall(1000, 'call-new', prompt))
    const session = makeSession('dispatcher-1', events)
    expect(guard(dispatch(prompt, session, 'call-new'))).toBeUndefined()
  })

  it('原先 64 brief：真正 MANDATE_LEDGER_FULL', () => {
    const { guard } = harness()
    const events = releasedRuns(64, 64)
    const prompt = withHeader(dispatchFields({ brief_id: 'b-new', run_id: 'r-new', idem: 'i-new' }))
    events.push(nativeCall(1000, 'call-new', prompt))
    const session = makeSession('dispatcher-1', events)
    const denial = guard(dispatch(prompt, session, 'call-new'))
    expect(denial).toContain('MANDATE_LEDGER_FULL')
  })
})

describe('调度账本守卫：预约兜底（老代没有 ptc-start）', () => {
  it('本次调用还没入账时，并行同命名空间的第二次被拒', () => {
    const { guard } = harness()
    const session = makeSession('dispatcher-1', [])
    const prompt = withHeader(dispatchFields())
    expect(guard(dispatch(prompt, session, 'call-a'))).toBeUndefined()
    const denial = guard(dispatch(prompt, session, 'call-b'))
    expect(denial).toContain('MANDATE_DUPLICATE')
  })

  it('预约 30 分钟后过期：只剩持久账本说话', () => {
    let clock = 1_000_000
    const guard = createDispatchLedgerGuard({ policyFor: () => POLICY, now: () => clock })
    const session = makeSession('dispatcher-1', [])
    const prompt = withHeader(dispatchFields())
    expect(guard(dispatch(prompt, session, 'call-a'))).toBeUndefined()
    expect(guard(dispatch(prompt, session, 'call-b'))).toContain('MANDATE_DUPLICATE')
    clock += 30 * 60 * 1000 + 1
    expect(guard(dispatch(prompt, session, 'call-b'))).toBeUndefined()
  })

  it('被拒的调用不占预约', () => {
    const guard = createDispatchLedgerGuard({ policyFor: () => POLICY })
    const session = makeSession('dispatcher-1', [])
    const stale = withHeader(dispatchFields({
      policy: { id: POLICY.id, version: POLICY.version, sha256: 'f'.repeat(64) },
    }))
    expect(guard(dispatch(stale, session, 'call-a'))).toContain('MANDATE_POLICY_STALE')
    expect(guard(dispatch(withHeader(dispatchFields()), session, 'call-b'))).toBeUndefined()
  })
})

describe('调度账本守卫：prompt_ref 快照校验', () => {
  it('prompt_ref 与当前环境一致 → 放行', () => {
    const guard = createDispatchLedgerGuard({ policyFor: () => POLICY, promptRef: 'plan-v3' })
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    expect(guard(dispatch(prompt, session, 'call-a'))).toBeUndefined()
  })

  it('prompt_ref 不一致 → MANDATE_VERSION（带期望值）', () => {
    const guard = createDispatchLedgerGuard({ policyFor: () => POLICY, promptRef: 'plan-v3' })
    const prompt = withHeader(dispatchFields({ prompt_ref: 'plan-v9' }))
    const session = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    const denial = guard(dispatch(prompt, session, 'call-a'))
    expect(denial).toContain('MANDATE_VERSION')
    expect(denial).toContain('plan-v3')
    expect(denial?.startsWith('DISPATCH_LEDGER_V2:MANDATE_VERSION:')).toBe(true)
  })

  it('未注入 prompt_ref 时降级：不校验这一条', () => {
    const guard = createDispatchLedgerGuard({ policyFor: () => POLICY })
    const prompt = withHeader(dispatchFields({ prompt_ref: 'plan-v9' }))
    const session = makeSession('dispatcher-1', [nativeCall(1, 'call-a', prompt)])
    expect(guard(dispatch(prompt, session, 'call-a'))).toBeUndefined()
  })
})

describe('调度账本守卫：派发前被拒的命名空间允许重试', () => {
  const selectionDenial = 'Error: subagent model selection: "subagent_fork" always runs on the calling agent\'s own route and accepts no provider/model.'

  it('fork 带路由被拒之后，同一命名空间的 subagent 重试放行', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-fork', prompt, 'subagent_fork'),
      nativeResult(2, 'call-fork', true, selectionDenial),
    ])
    expect(guard(dispatch(prompt, session, 'call-sub'))).toBeUndefined()
  })

  it('真实写入顺序下也放行：本次调用自己的 tool/call 已经在日志里', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-fork', prompt, 'subagent_fork'),
      nativeResult(2, 'call-fork', true, selectionDenial),
      nativeCall(3, 'call-sub', prompt),
    ])
    expect(guard(dispatch(prompt, session, 'call-sub'))).toBeUndefined()
  })

  it('那次被拒调用留下的预约同样不能挡住重试', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const forkOnly = makeSession('dispatcher-1', [nativeCall(1, 'call-fork', prompt, 'subagent_fork')])
    expect(guard({
      name: 'subagent_fork', arguments: { description: 'd', prompt }, agent: { session: forkOnly }, callId: 'call-fork',
    })).toBeUndefined()
    const afterDenial = makeSession('dispatcher-1', [
      nativeCall(1, 'call-fork', prompt, 'subagent_fork'),
      nativeResult(2, 'call-fork', true, selectionDenial),
      nativeCall(3, 'call-sub', prompt),
    ])
    expect(guard(dispatch(prompt, afterDenial, 'call-sub'))).toBeUndefined()
  })

  it('真正的并行同名空间调用仍然被拒（各自都有自己的 tool/call）', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', prompt),
      nativeCall(2, 'call-b', prompt),
    ])
    expect(guard(dispatch(prompt, session, 'call-b'))).toContain('MANDATE_DUPLICATE')
  })

  it('修正后的调用真的派发出去之后，命名空间重新被占住', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const deniedThenBooked = makeSession('dispatcher-1', [
      nativeCall(1, 'call-fork', prompt, 'subagent_fork'),
      nativeResult(2, 'call-fork', true, selectionDenial),
      nativeCall(3, 'call-sub', prompt),
      nativeResult(4, 'call-sub', false, 'done'),
    ])
    const denial = guard(dispatch(prompt, deniedThenBooked, 'call-third'))
    expect(denial).toContain('MANDATE_DUPLICATE')
    expect(denial?.startsWith('DISPATCH_LEDGER_V2:MANDATE_DUPLICATE:')).toBe(true)
  })

  it('派发本身失败（released）仍然永不可复用', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const session = makeSession('dispatcher-1', [
      nativeCall(1, 'call-a', prompt),
      nativeResult(2, 'call-a', true, 'Error: boom'),
    ])
    expect(guard(dispatch(prompt, session, 'call-b'))).toContain('MANDATE_DUPLICATE')
  })
})

describe('调度账本守卫：subagent 的必填 description', () => {
  it('缺 description 时先给可执行纠偏，补上后同一命名空间可重试', () => {
    const { guard } = harness()
    const prompt = withHeader(dispatchFields())
    const missing = guard({ name: 'subagent', arguments: { prompt }, agent: { session: makeSession('dispatcher-1', []) }, callId: 'call-1' })
    expect(missing?.startsWith('DISPATCH_LEDGER_V2:MANDATE_TOOL_ARGS_REQUIRED:')).toBe(true)
    expect(missing).toContain('description')
    expect(missing).toContain('same header and ids')
    expect(missing).toContain('was not dispatched')

    const missingCall: DispatchLedgerEventLike = {
      type: 'tool/call', seq: 1, time: 1001,
      data: { turn: 1, step: 1, callId: 'call-1', name: 'subagent', arguments: JSON.stringify({ prompt }) },
    }
    const afterMissing = makeSession('dispatcher-1', [
      missingCall,
      nativeResult(2, 'call-1', true, 'Error: ' + String(missing)),
      nativeCall(3, 'call-2', prompt),
    ])
    expect(guard(dispatch(prompt, afterMissing, 'call-2'))).toBeUndefined()
  })
})
