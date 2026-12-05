import { describe, expect, it, vi } from 'vitest'
import { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { installTurnSettlement, isLowRiskQuestion, TURN_SETTLEMENT_RECORD, type TurnSettlementOptions } from '../../src/host/runtime/turn-settlement/index.ts'

type Listener = (...args: unknown[]) => unknown

function setup(
  options: TurnSettlementOptions = {},
  route: { provider: string; model: string } = { provider: 'deepseek-official', model: 'deepseek-flash' },
) {
  const listeners = new Map<string, Listener[]>()
  const session = Session.create('s1' as never)
  const agent = {
    id: 's1', session,
    model: { current: () => route },
    steer: vi.fn(), whenIdle: vi.fn(async () => undefined),
  }
  const ctx = {
    on(event: string, listener: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => undefined
    },
    get(name: string) {
      if (name === 'agents') return { get: () => agent }
      return undefined
    },
  }
  const dispose = installTurnSettlement(ctx, options)
  const emit = (type: string, data: unknown) => {
    const append = session.append.bind(session) as unknown as (eventType: string, payload: unknown, opts?: unknown) => unknown
    const event = append(type, data, type === 'user/message' || type === 'assistant/message' ? { surfaceOp: 'append' } : undefined)
    for (const listener of listeners.get('session/event') ?? []) listener(session, event)
    return event
  }
  const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const final = (turn: number, text = 'done') => {
    emit('step/start', { turn, step: turn })
    emit('assistant/message', { turn, step: turn, message: createAssistantMessage({ content: [{ type: 'text', text }], source: route }), stream: [] })
    emit('step/end', { turn, step: turn })
    emit('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const records = () => session.snapshotEvents().filter(event => (event.type as string) === TURN_SETTLEMENT_RECORD)
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  return { session, agent, emit, final, records, flush, dispose, listeners }
}

describe('#164 结构化收尾观测', () => {
  it('记录 done/open-todos/asked/waiting，插件记录 ignorable 且不进入 surface', async () => {
    const h = setup()
    h.emit('turn/start', { turn: 1 })
    h.final(1)
    expect(h.records()[0]?.data).toMatchObject({ category: 'done', version: 1 })
    expect(h.records()[0]?.ignorable).toBe(true)
    expect(h.records()[0]?.surfaceOp).toBeUndefined()

    h.emit('todo/write', { todos: [{ content: 'finish tests', status: 'pending' }] })
    h.final(2)
    expect(h.records()[1]?.data).toMatchObject({ category: 'open-todos', taskLine: '0/1 done | NEXT: finish tests' })
    expect(h.agent.steer).not.toHaveBeenCalled()

    h.emit('todo/write', { todos: [{ content: 'finish tests', status: 'completed' }] })
    h.emit('tool/call', { turn: 3, step: 3, callId: 'q1', name: 'ask_user_question', arguments: '{}' })
    h.final(3)
    expect(h.records()[2]?.data).toMatchObject({ category: 'asked', asked: true })

    h.emit('job/registered', { jobId: 'j1', owner: 's1', kind: 'bash', label: 'tests', startedAt: 1 })
    h.final(4)
    expect(h.records()[3]?.data).toMatchObject({ category: 'waiting' })
    h.emit('job/settled', { jobId: 'j1', owner: 's1', kind: 'bash', label: 'tests', startedAt: 1, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true })
    h.final(5)
    expect(h.records()[4]?.data).toMatchObject({ category: 'done' })
    h.final(5)
    expect(h.records()).toHaveLength(5)
    await h.flush()
    h.dispose()
  })

  it('默认关闭检查；开启后同 GOAL 最多三次并统计后续工具调用', async () => {
    const h = setup({ completionCheck: () => true })
    h.emit('user/message', createUserMessage({ content: [{ type: 'text', text: '完成全部测试' }], source: { kind: 'user' } }))
    h.emit('todo/write', { todos: [{ content: 'finish tests', status: 'pending' }] })
    h.emit('tool/call', { turn: 0, step: 0, callId: 'early-tool', name: 'read', arguments: '{}' })
    for (let turn = 1; turn <= 4; turn += 1) h.final(turn)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(3)
    h.emit('tool/call', { turn: 5, step: 5, callId: 'read-1', name: 'read', arguments: '{}' })
    h.final(5)
    expect(h.records().at(-1)?.data).toMatchObject({ reminders: 3, remindersWithTools: 1 })
    h.dispose()
  })

  it('完成待办后仍按任务契约软门禁，契约变化会重置三次上限', async () => {
    const disabled = setup()
    disabled.emit('user/message', createUserMessage({
      content: [{ type: 'text', text: '修复登录；必须跑通且完善才能交付。' }],
      source: { kind: 'user' },
    }))
    disabled.final(1)
    await disabled.flush()
    expect(disabled.agent.steer).not.toHaveBeenCalled()
    disabled.dispose()

    const h = setup({ completionCheck: () => true })
    h.emit('user/message', createUserMessage({
      content: [{ type: 'text', text: '修复登录；必须跑通且完善才能交付。' }],
      source: { kind: 'user' },
    }))
    h.emit('todo/write', { todos: [{ content: 'fix login', status: 'completed' }] })
    h.emit('tool/call', { turn: 1, step: 1, callId: 'verify-1', name: 'bash', arguments: '{}' })
    h.final(1)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(1)
    const notice = h.agent.steer.mock.calls[0]![0] as { content: Array<{ text: string }> }
    expect(notice.content[0]!.text).toContain('[Turn Delivery Gate]')
    expect(notice.content[0]!.text).toContain('DONE-WHEN (task-stated):')
    expect(notice.content[0]!.text).toContain('必须跑通且完善才能交付。')

    for (let turn = 2; turn <= 4; turn += 1) h.final(turn)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(3)

    h.emit('user/message', createUserMessage({
      content: [{ type: 'text', text: '继续；未完成不得中途停下交付。' }],
      source: { kind: 'user' },
    }))
    h.final(5)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(4)
    const updated = h.agent.steer.mock.calls[3]![0] as { content: Array<{ text: string }> }
    expect(updated.content[0]!.text).toContain('未完成不得中途停下交付。')
    h.dispose()
  })

  it('软门禁覆盖启用状态锚的开源模型，Kimi 与闭源模型保持旁路', async () => {
    const settle = async (route: { provider: string; model: string }) => {
      const h = setup({ completionCheck: () => true }, route)
      h.emit('user/message', createUserMessage({
        content: [{ type: 'text', text: '修复登录；必须跑通且完善才能交付。' }],
        source: { kind: 'user' },
      }))
      h.final(1)
      await h.flush()
      return h
    }

    const open = await settle({ provider: 'opendesign', model: 'glm-5' })
    expect(open.agent.steer).toHaveBeenCalledTimes(1)
    expect((open.agent.steer.mock.calls[0]![0] as { content: Array<{ text: string }> }).content[0]!.text).toContain('[Turn Delivery Gate]')
    open.dispose()

    const kimi = await settle({ provider: 'kimi-code', model: 'k3.1-pro' })
    expect(kimi.agent.steer).not.toHaveBeenCalled()
    kimi.dispose()

    const closed = await settle({ provider: 'claude', model: 'claude-opus-5-5' })
    expect(closed.agent.steer).not.toHaveBeenCalled()
    closed.dispose()
  })

  it('跨 delta 移除阻塞行并阻止干预，围栏与普通文本不受影响', async () => {
    const { readScopeRoute, isDeepSeekV41Flash } = await import('../../src/host/runtime/deepseek-v41-flash/match.ts')
    const h = setup({ completionCheck: () => true, markersEnabled: () => true })
    expect(isDeepSeekV41Flash(readScopeRoute(h.agent).model, readScopeRoute(h.agent).provider)).toBe(true)
    const stream = h.listeners.get('llm/stream')![0]!
    const chunks = [] as Array<{ type: string; text?: string }>
    const output = stream({ sessionId: 's1' }, async function* () {
      yield { type: 'text-delta', text: 'Before\n[DSH-BLOCK: cred' }
      yield { type: 'text-delta', text: 'ential]\nAfter' }
    })
    for await (const chunk of output as AsyncIterable<{ type: string; text?: string }>) chunks.push(chunk)
    expect(chunks.map(chunk => chunk.text).join('')).toBe('Before\nAfter')
    h.emit('todo/write', { todos: [{ content: 'blocked by credentials', status: 'pending' }] })
    h.final(1)
    await h.flush()
    expect(h.agent.steer).not.toHaveBeenCalled()
    expect(h.records()[0]?.data).toMatchObject({ category: 'open-todos', blocker: 'credential' })
    h.dispose()
  })

  it('询问式结尾只接受低风险问题', () => {
    expect(isLowRiskQuestion('要我把结果整理成补丁清单吗？')).toBe(true)
    expect(isLowRiskQuestion('Would you like me to update the notes?')).toBe(true)
    expect(isLowRiskQuestion('要我重启服务吗？')).toBe(false)
    expect(isLowRiskQuestion('Should I push to production?')).toBe(false)
    expect(isLowRiskQuestion('普通陈述')).toBe(false)
  })
})
