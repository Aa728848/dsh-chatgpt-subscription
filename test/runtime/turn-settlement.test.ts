import { describe, expect, it, vi } from 'vitest'
import { createTestSession } from './_helpers/create-test-session.ts'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { installTurnSettlement, isLowRiskQuestion, TURN_REMINDER_RECORD, TURN_SETTLEMENT_RECORD, TURN_WAIT_LINK_RECORD, type TurnSettlementOptions } from '../../src/host/runtime/turn-settlement/index.ts'
import { appendAcceptanceEvidence } from '../../src/host/runtime/turn-settlement/acceptance-evidence.ts'
import { absorbGoalMessages, createGoalLedger, currentDoneWhenEntries } from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'

type Listener = (...args: unknown[]) => unknown

function setup(
  options: TurnSettlementOptions = {},
  route: { provider: string; model: string; reasoningEffort?: string } = { provider: 'deepseek-official', model: 'deepseek-flash' },
  header?: { origin?: 'subagent'; delegationDepth?: number; parentSession?: string },
) {
  const listeners = new Map<string, Listener[]>()
  const session = header === undefined
    ? createTestSession('s1')
    : createTestSession('s1', { createdAt: 1, isSeeded: false, ...header })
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
    const event = append(type, data, type === 'user/message' || type === 'assistant/message' || type === 'tool/result' ? { surfaceOp: 'append' } : undefined)
    for (const listener of listeners.get('session/event') ?? []) listener(session, event)
    return event
  }
  const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const final = (turn: number, text = 'done', finishReason?: string) => {
    emit('step/start', { turn, step: turn })
    emit('assistant/message', { turn, step: turn, message: createAssistantMessage({ content: [{ type: 'text', text }], source: route }), stream: finishReason === undefined ? [] : [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: finishReason } } }] })
    emit('step/end', { turn, step: turn })
    emit('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const records = () => session.snapshotEvents().filter(event => (event.type as string) === TURN_SETTLEMENT_RECORD)
  const waitLinks = () => session.snapshotEvents().filter(event => (event.type as string) === TURN_WAIT_LINK_RECORD)
  const reminders = () => session.snapshotEvents().filter(event => (event.type as string) === TURN_REMINDER_RECORD)
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  return { session, agent, emit, final, records, waitLinks, reminders, flush, dispose, listeners }
}

describe('#164 结构化收尾观测', () => {
  it('记录 done/open-todos/asked/waiting，插件记录 ignorable 且不进入 surface', async () => {
    const h = setup()
    h.emit('turn/start', { turn: 1 })
    h.final(1)
    expect(h.records()[0]?.data).toMatchObject({ category: 'done', version: 2, acceptanceStatus: 'not-applicable', diagnostics: { pluginVersion: expect.any(String) } })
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
    expect(h.reminders()).toHaveLength(3)
    for (const event of h.reminders()) expect(event.data).toMatchObject({ sender: 'turn-settlement', status: 'steered' })
    h.emit('tool/call', { turn: 5, step: 5, callId: 'read-1', name: 'read', arguments: '{}' })
    h.final(5)
    expect(h.records().at(-1)?.data).toMatchObject({ reminders: 3, remindersWithTools: 1 })
    h.dispose()
  })

  it('完成待办后每个任务契约只软门禁一次，契约变化后重新提醒', async () => {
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
    expect(notice.content[0]!.text).toContain('explain the concrete blocker')
    expect(notice.content[0]!.text).not.toContain('[DSH-BLOCK')

    for (let turn = 2; turn <= 4; turn += 1) h.final(turn)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(1)

    h.emit('user/message', createUserMessage({
      content: [{ type: 'text', text: '继续；未完成不得中途停下交付。' }],
      source: { kind: 'user' },
    }))
    h.final(5)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(2)
    const updated = h.agent.steer.mock.calls[1]![0] as { content: Array<{ text: string }> }
    expect(updated.content[0]!.text).toContain('未完成不得中途停下交付。')
    h.dispose()
  })

  it('hand_back 报告与子代理会话都不再触发完成度提醒', async () => {
    const handback = setup({ completionCheck: () => true })
    handback.emit('user/message', createUserMessage({
      content: [{ type: 'text', text: '修复登录；必须跑通且完善才能交付。' }],
      source: { kind: 'user' },
    }))
    handback.final(1, 'status: hand_back\nhand_back_reason: 需要主代理决定越界项')
    await handback.flush()
    expect(handback.agent.steer).not.toHaveBeenCalled()
    handback.dispose()

    const child = setup({ completionCheck: () => true }, { provider: 'deepseek-official', model: 'deepseek-flash' }, { origin: 'subagent', delegationDepth: 1, parentSession: 'root' })
    child.emit('user/message', createUserMessage({
      content: [{ type: 'text', text: '子任务；必须核验结果才能交付。' }],
      source: { kind: 'user' },
    }))
    child.final(1)
    await child.flush()
    expect(child.agent.steer).not.toHaveBeenCalled()
    child.dispose()
  })

  it('软门禁仅覆盖 DeepSeek V4.1 Flash，开源模型与闭源模型保持旁路', async () => {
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
    expect(open.agent.steer).not.toHaveBeenCalled()
    open.dispose()

    const kimi = await settle({ provider: 'kimi-code', model: 'k3.1-pro' })
    expect(kimi.agent.steer).not.toHaveBeenCalled()
    kimi.dispose()

    const closed = await settle({ provider: 'claude', model: 'claude-opus-5-5' })
    expect(closed.agent.steer).not.toHaveBeenCalled()
    closed.dispose()
  })

  it('v2 保存验收证据和请求诊断，verified 契约不再触发软门禁', async () => {
    const h = setup({ completionCheck: () => true })
    h.emit('model/selection', { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
    const message = { ...createUserMessage({ content: [{ type: 'text', text: '实现功能；必须跑通测试才能交付。' }], source: { kind: 'user' } }), id: 'acceptance-request' }
    h.emit('user/message', { ...message, turn: 1 })
    const ledger = createGoalLedger()
    absorbGoalMessages(ledger, [message], 1)
    h.emit('tool/call', { turn: 2, step: 2, callId: 'acceptance-test', name: 'bash', arguments: '{}' })
    h.emit('tool/result', { turn: 2, step: 2, message: createToolResultMessage({ callId: 'acceptance-test' as never, content: [{ type: 'text', text: 'passed' }], isError: false }) })
    const condition = currentDoneWhenEntries(ledger)[0]!
    expect(appendAcceptanceEvidence(h.session, ledger, {
      conditionId: condition.id, turn: 2, status: 'verified',
      evidenceRefs: [{ kind: 'tool-result', callId: 'acceptance-test', turn: 2, step: 2 }],
    })).toBe(true)
    h.final(2, 'done', 'stop')
    await h.flush()
    expect(h.agent.steer).not.toHaveBeenCalled()
    expect(h.records()[0]?.data).toMatchObject({
      version: 2, acceptanceStatus: 'verified',
      acceptanceItems: [{ id: condition.id, sourceMessageIds: ['acceptance-request'], status: 'verified' }],
      diagnostics: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max', finishReason: 'stop' },
    })
    expect(h.records()[0]?.data).not.toHaveProperty('diagnostics.adapterOwner')
    h.dispose()
  })

  it('唯一已结算作业可关联 resumed，重复通知只记 duplicate-candidate', () => {
    const h = setup()
    h.emit('job/registered', { jobId: 'job-1', owner: 's1' })
    h.final(1)
    h.emit('job/settled', { jobId: 'job-1', owner: 's1' })
    for (const turn of [2, 3]) {
      h.emit('turn/start', { turn })
      const notice = createUserMessage({ content: [{ type: 'text', text: 'job done' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'done' } as never })
      h.emit('user/message', { ...notice, turn })
    }
    expect(h.records()[0]?.data).toMatchObject({ waitingOn: [{ kind: 'job', jobId: 'job-1' }] })
    expect(h.waitLinks().map(event => event.data)).toMatchObject([
      { waitTurn: 1, resumeTurn: 2, status: 'resumed', references: [{ kind: 'job', jobId: 'job-1' }] },
      { waitTurn: 1, resumeTurn: 3, status: 'duplicate-candidate' },
    ])
    h.dispose()
  })

  it('并发作业的通知只保留歧义候选，不硬猜 jobId', () => {
    const h = setup()
    h.emit('job/registered', { jobId: 'job-1', owner: 's1' })
    h.emit('job/registered', { jobId: 'job-2', owner: 's1' })
    h.final(1)
    h.emit('job/settled', { jobId: 'job-1', owner: 's1' })
    h.emit('job/settled', { jobId: 'job-2', owner: 's1' })
    const notice = createUserMessage({ content: [{ type: 'text', text: 'jobs done' }], source: { kind: 'tool-jobs' } as never })
    h.emit('user/message', { ...notice, turn: 2 })
    expect(h.waitLinks()[0]?.data).toMatchObject({ status: 'ambiguous', references: [{ jobId: 'job-1' }, { jobId: 'job-2' }] })
    h.dispose()
  })

  it('子代理按 senderSessionId 关联 runId，用户催促单独记 user-resumed', () => {
    const h = setup()
    h.listeners.get('subagent/start')![0]!({ parentSessionId: 's1', runId: 'run-1', id: 'child-1' })
    h.final(1)
    const settled = createUserMessage({ content: [{ type: 'text', text: 'child done' }], source: { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: 'child-1' } as never })
    h.emit('user/message', { ...settled, turn: 2 })
    expect(h.waitLinks()[0]?.data).toMatchObject({ status: 'resumed', references: [{ kind: 'subagent', runId: 'run-1', childSessionId: 'child-1' }] })
    // 结算通知先于 subagent/end 到达：父回合不能再把已交回的子代理算作等待。
    h.final(2)
    expect(h.records()[1]?.data).toMatchObject({ category: 'done', waitingOn: [] })
    const other = setup()
    other.emit('job/registered', { jobId: 'job-user', owner: 's1' })
    other.final(1)
    other.emit('user/message', { ...createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }), turn: 2 })
    expect(other.waitLinks()[0]?.data).toMatchObject({ status: 'user-resumed', sourceKind: 'user' })
    h.dispose()
    other.dispose()
  })

  it('steer 失败也会记录实际发送结果', async () => {
    const h = setup({ completionCheck: () => true })
    h.agent.steer.mockImplementationOnce(() => { throw new Error('stopped') })
    h.emit('user/message', createUserMessage({ content: [{ type: 'text', text: '实现功能；必须测试通过才能交付。' }], source: { kind: 'user' } }))
    h.final(1)
    await h.flush()
    expect(h.reminders()[0]?.data).toMatchObject({ sender: 'turn-settlement', kind: 'delivery-gate', status: 'failed' })
    h.dispose()
  })

  it('跨 delta 移除阻塞行并阻止干预，尾行保留原索引且在块结束前输出', async () => {
    const { readScopeRoute, isDeepSeekV41Flash } = await import('../../src/host/runtime/deepseek-v41-flash/match.ts')
    const h = setup({ completionCheck: () => true, markersEnabled: () => true })
    expect(isDeepSeekV41Flash(readScopeRoute(h.agent).model, readScopeRoute(h.agent).provider)).toBe(true)
    const stream = h.listeners.get('llm/stream')![0]!
    const chunks: StreamChunk[] = []
    const output = stream({ sessionId: 's1' }, async function* () {
      yield { type: 'block-start' as const, index: 2, blockType: 'text' as const }
      yield { type: 'text-delta' as const, index: 2, text: 'Before\n[DSH-BLOCK: cred' }
      yield { type: 'text-delta' as const, index: 2, text: 'ential]\nAfter' }
      yield { type: 'block-end' as const, index: 2, block: { type: 'text' as const, text: 'Before\n[DSH-BLOCK: credential]\nAfter' } }
      yield { type: 'usage' as const, usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    })
    for await (const chunk of output as AsyncIterable<StreamChunk>) chunks.push(chunk)
    const textChunks = chunks.filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
    expect(textChunks.map(chunk => chunk.index)).toEqual([2, 2])
    expect(textChunks.map(chunk => chunk.text).join('')).toBe('Before\nAfter')
    const finishAt = chunks.findIndex(chunk => chunk.type === 'finish')
    const blockEndAt = chunks.findIndex(chunk => chunk.type === 'block-end')
    expect(finishAt).toBeGreaterThan(blockEndAt)
    expect(chunks.slice(finishAt + 1).some(chunk => chunk.type === 'text-delta')).toBe(false)
    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'Before\nAfter' }])
    h.emit('todo/write', { todos: [{ content: 'blocked by credentials', status: 'pending' }] })
    h.final(1)
    await h.flush()
    expect(h.agent.steer).not.toHaveBeenCalled()
    expect(h.records()[0]?.data).toMatchObject({ category: 'open-todos', blocker: 'credential' })
    h.dispose()
  })

  it('相邻文本块 index 变化时分别冲刷尾行，不把旧块内容算到新索引', async () => {
    const h = setup({ markersEnabled: () => true })
    const stream = h.listeners.get('llm/stream')![0]!
    const chunks: StreamChunk[] = []
    const output = stream({ sessionId: 's1' }, async function* () {
      yield { type: 'text-delta' as const, index: 0, text: 'tail' }
      yield { type: 'text-delta' as const, index: 1, text: 'next' }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    })
    for await (const chunk of output as AsyncIterable<StreamChunk>) chunks.push(chunk)
    const textChunks = chunks.filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
    expect(textChunks.map(chunk => ({ index: chunk.index, text: chunk.text }))).toEqual([
      { index: 0, text: 'tail' },
      { index: 1, text: 'next' },
    ])
    h.dispose()
  })

  it('询问式结尾只接受低风险问题', () => {
    expect(isLowRiskQuestion('要我把结果整理成补丁清单吗？')).toBe(true)
    expect(isLowRiskQuestion('Would you like me to update the notes?')).toBe(true)
    expect(isLowRiskQuestion('要我重启服务吗？')).toBe(false)
    expect(isLowRiskQuestion('Should I push to production?')).toBe(false)
    expect(isLowRiskQuestion('普通陈述')).toBe(false)
  })

  it('工具失败后静默结束会提醒咨询顾问，且每个目标只提醒一次', async () => {
    const h = setup({ completionCheck: () => true })
    h.emit('user/message', createUserMessage({ content: [{ type: 'text', text: '修复登录' }], source: { kind: 'user' } }))
    h.emit('tool/call', { turn: 1, step: 1, callId: 'fail-1', name: 'bash', arguments: '{}' })
    h.emit('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'fail-1' as never, content: [{ type: 'text', text: 'failed' }], isError: true }),
    })
    h.final(1)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(1)
    const notice = h.agent.steer.mock.calls[0]![0] as { content: Array<{ text: string }> }
    expect(notice.content[0]!.text).toContain('[Turn Stall Check]')
    expect(notice.content[0]!.text).toContain('Consult the advisor once if available')
    expect(notice.content[0]!.text).toContain('ask the user one specific question')
    expect(notice.content[0]!.text).toContain('concrete blocker')
    expect(h.reminders()[0]?.data).toMatchObject({ kind: 'stalled', status: 'steered' })

    h.final(2)
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(1)
    h.dispose()
  })

  it('工具成功后正常结束不会触发失败停滞提醒', async () => {
    const h = setup({ completionCheck: () => true })
    h.emit('user/message', createUserMessage({ content: [{ type: 'text', text: '修复登录' }], source: { kind: 'user' } }))
    h.emit('tool/call', { turn: 1, step: 1, callId: 'ok-1', name: 'bash', arguments: '{}' })
    h.emit('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'ok-1' as never, content: [{ type: 'text', text: 'passed' }], isError: false }),
    })
    h.final(1)
    await h.flush()
    expect(h.agent.steer).not.toHaveBeenCalled()
    h.dispose()
  })

  it('session-auto-resume 唤醒解除全部未决 waits、清空 activeSubagents 并记录 host-restarted', () => {
    const h = setup()
    h.emit('job/registered', { jobId: 'job-r1', owner: 's1' })
    h.final(1)
    h.listeners.get('subagent/start')![0]!({ parentSessionId: 's1', runId: 'run-r1', id: 'child-r1' })
    h.final(2)
    h.emit('user/message', {
      ...createUserMessage({
        content: [{ type: 'text', text: 'The Harness was restarted while you were working in this session.' }],
        source: { kind: 'session-auto-resume' } as never,
      }),
      turn: 3,
    })
    const links = h.waitLinks().map(entry => entry.data)
    expect(links.length).toBeGreaterThanOrEqual(2)
    for (const link of links) {
      expect(link).toMatchObject({
        sourceKind: 'session-auto-resume',
        status: 'host-restarted',
        resumeTurn: 3,
      })
    }
    // 清空 activeSubagents 后，后续无新派发时的回合结算不再被旧子代理拖入 waiting
    h.final(3)
    const lastSettle = h.records().at(-1)?.data as { category?: string; waitingOn?: unknown[] } | undefined
    expect(lastSettle?.waitingOn?.filter(item => (item as { kind?: string }).kind === 'subagent')).toEqual([])
    h.dispose()
  })
})
