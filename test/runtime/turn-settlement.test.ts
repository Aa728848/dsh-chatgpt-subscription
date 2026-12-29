import { describe, expect, it, vi } from 'vitest'
import { createTestSession } from './_helpers/create-test-session.ts'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { classifyTrailingQuestion, installTurnSettlement, isLowRiskQuestion, TURN_REMINDER_RECORD, TURN_SETTLEMENT_RECORD, TURN_WAIT_LINK_RECORD, type TurnSettlementOptions } from '../../src/host/runtime/turn-settlement/index.ts'
import { appendAcceptanceEvidence } from '../../src/host/runtime/turn-settlement/acceptance-evidence.ts'
import { absorbGoalMessages, createGoalLedger, currentDoneWhenEntries } from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'
import { accumulateUsage } from '../../src/host/runtime/turn-settlement/delivery.ts'
import { observeShortFlashPrompts } from '../../src/host/runtime/deepseek-v41-flash/auxiliary-prompt.ts'
import { resolveDeepSeekFlashGeneration } from '../../src/host/runtime/deepseek-v41-flash/match.ts'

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
    await h.flush()
    expect(h.records()[0]?.data).toMatchObject({ category: 'done', version: 2, acceptanceStatus: 'not-applicable', diagnostics: { pluginVersion: expect.any(String) } })
    expect(h.records()[0]?.ignorable).toBe(true)
    expect(h.records()[0]?.surfaceOp).toBeUndefined()

    h.emit('todo/write', { todos: [{ content: 'finish tests', status: 'pending' }] })
    h.final(2)
    await h.flush()
    expect(h.records()[1]?.data).toMatchObject({ category: 'open-todos', taskLine: '0/1 done | NEXT: finish tests' })
    expect(h.agent.steer).not.toHaveBeenCalled()

    h.emit('todo/write', { todos: [{ content: 'finish tests', status: 'completed' }] })
    h.emit('tool/call', { turn: 3, step: 3, callId: 'q1', name: 'ask_user_question', arguments: '{}' })
    h.final(3)
    await h.flush()
    expect(h.records()[2]?.data).toMatchObject({ category: 'asked', asked: true })

    h.emit('job/registered', { jobId: 'j1', owner: 's1', kind: 'bash', label: 'tests', startedAt: 1 })
    h.final(4)
    await h.flush()
    expect(h.records()[3]?.data).toMatchObject({ category: 'waiting' })
    h.emit('job/settled', { jobId: 'j1', owner: 's1', kind: 'bash', label: 'tests', startedAt: 1, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true })
    h.final(5)
    await h.flush()
    expect(h.records()[4]?.data).toMatchObject({ category: 'done' })
    h.final(5)
    await h.flush()
    expect(h.records()).toHaveLength(5)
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
    await h.flush()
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

  it('显式开启完成度检查后覆盖所有模型，默认关闭时保持旁路', async () => {
    const settle = async (route: { provider: string; model: string }, enabled: boolean) => {
      const h = setup({ completionCheck: () => enabled }, route)
      h.emit('user/message', createUserMessage({
        content: [{ type: 'text', text: '修复登录；必须跑通且完善才能交付。' }],
        source: { kind: 'user' },
      }))
      h.final(1)
      await h.flush()
      return h
    }

    for (const route of [
      { provider: 'workbuddy-subscription', model: 'minimax-m4' },
      { provider: 'opendesign', model: 'glm-5' },
      { provider: 'kimi-code', model: 'k3.1-pro' },
      { provider: 'claude', model: 'claude-opus-5-5' },
    ]) {
      const active = await settle(route, true)
      expect(active.agent.steer, `${route.provider}/${route.model} enabled`).toHaveBeenCalledTimes(1)
      active.dispose()

      const off = await settle(route, false)
      expect(off.agent.steer, `${route.provider}/${route.model} disabled`).not.toHaveBeenCalled()
      off.dispose()
    }
  })

  it('真实 SessionStore 派发 session/event 期间延后写入，不再因重入静默丢记录', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { createRequire } = await import('node:module')
    const dshSession = await import('@deepseek-ai/dsh-session')
    const req = createRequire(import.meta.url)
    const storeMod = req('@deepseek-ai/dsh-session-store') as {
      default: new (ctx: unknown) => {
        prepare(data: unknown, options: { mode: 'create' }): {
          id: string
          append(type: string, data: unknown, opts?: unknown): unknown
          snapshotEvents(): Array<{ type: string; data: unknown; ignorable?: boolean }>
        }
        enter(session: unknown): () => void
        announce(session: unknown): void
      }
    }
    const dataMod = req('@deepseek-ai/dsh-session-data') as {
      ArraySessionData: new (log: { header: unknown; inheritedEventCount: number; events: unknown[] }) => unknown
    }
    const ctx = new Context()
    const store = new storeMod.default(ctx)
    const warnings: string[] = []
    const dispose = installTurnSettlement(ctx, { logger: { warn: (msg) => warnings.push(msg) } })
    const buildHeader = (dshSession as unknown as { buildSessionHeader(id: string): unknown }).buildSessionHeader
    const session = store.prepare(new dataMod.ArraySessionData({
      header: buildHeader('store-reentry-s1'),
      inheritedEventCount: 0,
      events: [],
    }), { mode: 'create' })
    const detach = store.enter(session)
    store.announce(session)
    try {
      session.append('turn/start', { turn: 1 })
      session.append('job/registered', { jobId: 'job-reentry', owner: 'store-reentry-s1', kind: 'bash', label: 'smoke', startedAt: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      session.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text: 'waiting on smoke job' }], source: { provider: 'workbuddy-subscription', model: 'minimax-m4' } }),
        stream: [],
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.append('job/settled', { jobId: 'job-reentry', owner: 'store-reentry-s1', kind: 'bash', label: 'smoke', startedAt: 1, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true })
      session.append('turn/start', { turn: 2 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'smoke done' }],
        source: { kind: 'tool-jobs', form: 'notice', summary: 'done' } as never,
      }), { surfaceOp: 'append' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const events = session.snapshotEvents()
      const settlements = events.filter((event) => event.type === TURN_SETTLEMENT_RECORD)
      const waitLinks = events.filter((event) => event.type === TURN_WAIT_LINK_RECORD)
      expect(warnings).toEqual([])
      expect(settlements).toHaveLength(1)
      expect(settlements[0]?.data).toMatchObject({ turn: 1, category: 'waiting', waitingOn: [{ kind: 'job', jobId: 'job-reentry' }] })
      expect(waitLinks).toHaveLength(1)
      expect(waitLinks[0]?.data).toMatchObject({ waitTurn: 1, resumeTurn: 2, status: 'resumed' })
    } finally {
      dispose()
      detach()
    }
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

  it('唯一已结算作业可关联 resumed，重复通知只记 duplicate-candidate', async () => {
    const h = setup()
    h.emit('job/registered', { jobId: 'job-1', owner: 's1' })
    h.final(1)
    h.emit('job/settled', { jobId: 'job-1', owner: 's1' })
    for (const turn of [2, 3]) {
      h.emit('turn/start', { turn })
      const notice = createUserMessage({ content: [{ type: 'text', text: 'job done' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'done' } as never })
      h.emit('user/message', { ...notice, turn })
    }
    await h.flush()
    expect(h.records()[0]?.data).toMatchObject({ waitingOn: [{ kind: 'job', jobId: 'job-1' }] })
    expect(h.waitLinks().map(event => event.data)).toMatchObject([
      { waitTurn: 1, resumeTurn: 2, status: 'resumed', references: [{ kind: 'job', jobId: 'job-1' }] },
      { waitTurn: 1, resumeTurn: 3, status: 'duplicate-candidate' },
    ])
    h.dispose()
  })

  it('并发作业的通知只保留歧义候选，不硬猜 jobId', async () => {
    const h = setup()
    h.emit('job/registered', { jobId: 'job-1', owner: 's1' })
    h.emit('job/registered', { jobId: 'job-2', owner: 's1' })
    h.final(1)
    h.emit('job/settled', { jobId: 'job-1', owner: 's1' })
    h.emit('job/settled', { jobId: 'job-2', owner: 's1' })
    const notice = createUserMessage({ content: [{ type: 'text', text: 'jobs done' }], source: { kind: 'tool-jobs' } as never })
    h.emit('user/message', { ...notice, turn: 2 })
    await h.flush()
    expect(h.waitLinks()[0]?.data).toMatchObject({ status: 'ambiguous', references: [{ jobId: 'job-1' }, { jobId: 'job-2' }] })
    h.dispose()
  })

  it('子代理按 senderSessionId 关联 runId，用户催促单独记 user-resumed', async () => {
    const h = setup()
    h.listeners.get('subagent/start')![0]!({ parentSessionId: 's1', runId: 'run-1', id: 'child-1' })
    h.final(1)
    const settled = createUserMessage({ content: [{ type: 'text', text: 'child done' }], source: { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: 'child-1' } as never })
    h.emit('user/message', { ...settled, turn: 2 })
    await h.flush()
    expect(h.waitLinks()[0]?.data).toMatchObject({ status: 'resumed', references: [{ kind: 'subagent', runId: 'run-1', childSessionId: 'child-1' }] })
    // 结算通知先于 subagent/end 到达：父回合不能再把已交回的子代理算作等待。
    h.final(2)
    await h.flush()
    expect(h.records()[1]?.data).toMatchObject({ category: 'done', waitingOn: [] })
    const other = setup()
    other.emit('job/registered', { jobId: 'job-user', owner: 's1' })
    other.final(1)
    other.emit('user/message', { ...createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }), turn: 2 })
    await other.flush()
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

  it('非 DeepSeek 模型开启阻塞标记时同样注入指引、剥离标记且不泄露原文', async () => {
    const h = setup(
      { completionCheck: () => true, markersEnabled: () => true },
      { provider: 'workbuddy-subscription', model: 'minimax-m4' },
    )
    const assemble = h.listeners.get('system-prompt/assemble')![0]!
    const assembled = await assemble({}, { agent: h.agent }, async () => ({ sections: [] })) as { sections: Array<{ name: string }> }
    expect(assembled.sections.some(section => section.name === 'plugin:turn-blocker-guidance')).toBe(true)

    const stream = h.listeners.get('llm/stream')![0]!
    const chunks: StreamChunk[] = []
    const output = stream({ sessionId: 's1' }, async function* () {
      yield { type: 'text-delta' as const, index: 0, text: '等待授权\n[DSH-BLOCK: destructive-confirm]\n' }
      yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: '等待授权\n[DSH-BLOCK: destructive-confirm]\n' } }
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    })
    for await (const chunk of output as AsyncIterable<StreamChunk>) chunks.push(chunk)
    const visible = chunks
      .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
      .map(chunk => chunk.text)
      .join('')
    expect(visible).toBe('等待授权\n')
    const blockEnd = chunks.find((chunk): chunk is Extract<StreamChunk, { type: 'block-end' }> => chunk.type === 'block-end')
    expect(blockEnd?.block).toEqual({ type: 'text', text: '等待授权\n' })

    h.emit('todo/write', { todos: [{ content: 'remove image', status: 'pending' }] })
    h.final(1, '等待授权')
    await h.flush()
    expect(h.agent.steer).not.toHaveBeenCalled()
    expect(h.records()[0]?.data).toMatchObject({ category: 'open-todos', blocker: 'destructive-confirm' })
    h.dispose()
  })

  it('询问式结尾按全篇风险分流：高风险或长汇报不催促直接执行，仅提醒走 ask_user_question', async () => {
    expect(isLowRiskQuestion('要我把结果整理成补丁清单吗？')).toBe(true)
    expect(isLowRiskQuestion('Would you like me to update the notes?')).toBe(true)
    expect(isLowRiskQuestion('要我重启服务吗？')).toBe(false)
    expect(isLowRiskQuestion('Should I push to production?')).toBe(false)
    expect(isLowRiskQuestion('普通陈述')).toBe(false)

    expect(classifyTrailingQuestion('要我重启服务吗？')).toBe('high-risk')
    expect(classifyTrailingQuestion('Should I push to production?')).toBe('high-risk')
    expect(classifyTrailingQuestion('为什么会这样？因为配置缺少默认值。')).toBeUndefined()
    expect(classifyTrailingQuestion('要我继续吗？\n\n我已经直接完成了所有步骤。')).toBeUndefined()
    expect(classifyTrailingQuestion('示例：\n```\n要我继续吗？\n```')).toBeUndefined()

    const longSummary = `${'已完成离线回归与构建检查，详情见下表。'.repeat(30)}\n\n`
    const turn6Like = `${longSummary}残留镜像需要手工删除。\n\n你希望我按哪种方式继续？`
    const turn8Like = `${longSummary}1. 登记离线证据\n2. 清理镜像\n3. 重跑冒烟\n\n要我按这个顺序继续吗？其中第 2 步的镜像删除需要你明确授权。`
    expect(classifyTrailingQuestion(turn6Like)).toBe('high-risk')
    expect(classifyTrailingQuestion(turn8Like)).toBe('high-risk')
    expect(isLowRiskQuestion(turn6Like)).toBe(false)
    expect(isLowRiskQuestion(turn8Like)).toBe(false)

    const high = setup(
      { questionCheck: () => true },
      { provider: 'workbuddy-subscription', model: 'minimax-m4' },
    )
    high.final(1, turn8Like)
    await high.flush()
    expect(high.agent.steer).toHaveBeenCalledTimes(1)
    const highNotice = (high.agent.steer.mock.calls[0]![0] as { content: Array<{ text: string }> }).content[0]!.text
    expect(highNotice).toContain('ask_user_question')
    expect(highNotice).toContain('Do NOT bypass authorization')
    expect(highNotice).not.toContain('do it now')
    high.dispose()

    const low = setup(
      { questionCheck: () => true },
      { provider: 'workbuddy-subscription', model: 'minimax-m4' },
    )
    low.final(1, '要我把结果整理成补丁清单吗？')
    await low.flush()
    expect(low.agent.steer).toHaveBeenCalledTimes(1)
    const lowNotice = (low.agent.steer.mock.calls[0]![0] as { content: Array<{ text: string }> }).content[0]!.text
    expect(lowNotice).toContain('do it now')
    low.dispose()
  })

  it('session-auto-resume 唤醒解除全部未决 waits、清空 activeSubagents 并记录 host-restarted', async () => {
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
    await h.flush()
    const links = h.waitLinks().map(entry => entry.data)
    expect(links.length).toBeGreaterThanOrEqual(2)
    for (const link of links) {
      expect(link).toMatchObject({
        sourceKind: 'session-auto-resume',
        status: 'host-restarted',
        resumeTurn: 3,
      })
    }
    h.final(3)
    await h.flush()
    const lastSettle = h.records().at(-1)?.data as { category?: string; waitingOn?: unknown[] } | undefined
    expect(lastSettle?.waitingOn?.filter(item => (item as { kind?: string }).kind === 'subagent')).toEqual([])
    h.dispose()
  })
})

describe('evidence-based output recovery', () => {
  const enable = { completionCheck: () => true }
  const user = (h: ReturnType<typeof setup>) => h.emit('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Implement the requested view.' }], source: { kind: 'user' },
  }))
  const issue = (h: ReturnType<typeof setup>, turn: number, finish = 'max-tokens', text = '', end = finish === 'max-tokens' ? finish : 'completed') => {
    h.emit('step/start', { turn, step: turn })
    h.emit('assistant/message', { turn, step: turn, usage: { totalTokens: 17, outputTokens: 11, reasoningTokens: 9 },
      message: createAssistantMessage({ content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text }], source: h.agent.model.current() }),
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: finish } } }] })
    h.emit('step/end', { turn, step: turn })
    h.emit('turn/end', { turn, reason: { kind: end } })
  }

  it('records the actual cap and disjoint usage without logging content or retrying by default', async () => {
    const h = setup()
    user(h)
    issue(h, 1)
    issue(h, 2, 'max-tokens', 'partial output')
    await h.flush()
    expect(h.records()[0]?.data).toMatchObject({ category: 'output-limit', diagnostics: { finishReason: 'max-tokens', deliveryIssue: 'empty-limit',
      reportedUsage: { totalTokens: 17, outputTokens: 11, reasoningTokens: 9 } } })
    expect(h.records()[1]?.data).toMatchObject({ diagnostics: { deliveryIssue: 'partial-limit' } })
    expect(JSON.stringify(h.records())).not.toMatch(/private reasoning|partial output/)
    expect(h.agent.steer).not.toHaveBeenCalled()
    h.dispose()
  })

  it('uses one shared recovery budget per real request and never repeats the model output', async () => {
    const h = setup(enable)
    user(h)
    issue(h, 1)
    h.emit('turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
    await h.flush()
    expect(h.reminders()[0]?.data).toMatchObject({ kind: 'empty-limit', status: 'steered' })
    h.emit('user/message', h.agent.steer.mock.calls[0]![0])
    issue(h, 2, 'stop')
    h.emit('todo/write', { todos: [{ content: 'unfinished', status: 'pending' }] })
    h.final(3, 'some result', 'stop')
    await h.flush()
    expect(h.agent.steer).toHaveBeenCalledTimes(1)
    user(h)
    issue(h, 4, 'stop')
    await h.flush()
    expect(h.reminders()[1]?.data).toMatchObject({ kind: 'empty-stop' })
    expect(JSON.stringify(h.agent.steer.mock.calls)).not.toContain('private reasoning')
    h.dispose()
  })

  it('requires a stop plus an unfinished artifact, not a TODO, a quoted example or a partial limit', async () => {
    const h = setup(enable, { provider: 'kimi-code', model: 'k3.2-flash' })
    user(h)
    const broken = '```ts\nfunction build() {\n// [Code truncated by system due to length]'
    h.final(1, 'The model said its output was truncated by the system.', 'stop')
    h.final(2, broken + '\n```', 'stop')
    h.final(3, '```ts\n// TODO', 'stop')
    h.final(4, broken)
    issue(h, 5, 'max-tokens', broken)
    issue(h, 6, 'stop', broken, 'max-tokens')
    await h.flush()
    expect(h.agent.steer).not.toHaveBeenCalled()
    h.final(7, broken, 'stop')
    await h.flush()
    expect(h.reminders()[0]?.data).toMatchObject({ kind: 'truncated-claim', status: 'steered' })
    expect(h.agent.steer).toHaveBeenCalledTimes(1)
    user(h)
    h.final(8, '<!doctype html>\n<script>\n// [Code truncated by system due to length. Remaining code omitted.]', 'stop')
    await h.flush()
    expect(h.reminders()[1]?.data).toMatchObject({ kind: 'truncated-claim' })
    h.dispose()
  })

  it('refuses stale, suppressed, cancelled, ambiguous or delegated follow-ups', async () => {
    for (const reason of ['late job', 'new input', 'pending', 'new turn', 'disabled', 'route', 'job', 'cancelled', 'disposed', 'subagent', 'asked', 'tool error', 'blocked', 'tool block', 'idle error']) {
      let active = true
      const h = setup({ ...enable, allowSteering: () => active }, undefined, reason === 'subagent' ? { origin: 'subagent' } : undefined)
      user(h)
      if (reason === 'job') h.emit('job/registered', { jobId: 'job' })
      if (reason === 'asked') h.emit('tool/call', { turn: 1, step: 1, name: 'ask_user_question' })
      if (reason === 'tool error') h.emit('tool/result', { turn: 1, step: 0, message: { isError: true } })
      if (reason === 'pending') Object.assign(h.agent, { inbox: { hasPending: true } })
      if (reason === 'blocked') active = false
      if (reason === 'idle error') h.agent.whenIdle.mockRejectedValueOnce(new Error('closed'))
      if (reason === 'tool block') {
        h.emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'tool-call' }] }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] })
        h.emit('turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
      } else issue(h, 1, 'max-tokens', '', reason === 'cancelled' ? 'aborted' : 'max-tokens')
      if (reason === 'late job') h.emit('job/registered', { jobId: 'late' })
      if (reason === 'new input') user(h)
      if (reason === 'disabled') active = false
      if (reason === 'disposed') h.dispose()
      if (reason === 'new turn') h.emit('turn/start', { turn: 2 })
      if (reason === 'route') h.agent.model.current().model = 'changed'
      await h.flush()
      expect(h.agent.steer, reason).not.toHaveBeenCalled()
      h.dispose()
    }
  })

  it('observes only near-empty 1214 auxiliary prompts, without changing or disclosing their contents', async () => {
    const report = vi.fn()
    const observeAuxiliary = observeShortFlashPrompts(resolveDeepSeekFlashGeneration, report)
    const h = setup({ observeAuxiliary })
    const listener = h.listeners.get('llm/stream')![0]!
    const run = async (overrides: Record<string, unknown>) => {
      const request = Object.freeze({ provider: 'deepseek-official', model: 'deepseek-flash', messages: [], ...overrides })
      const chunk = { type: 'text-delta', text: 'preserved' }
      const result = listener(request, async function * () { yield chunk }) as AsyncIterable<unknown>
      const received: unknown[] = []
      for await (const item of result) received.push(item)
      expect(received).toEqual([chunk])
    }
    await run({})
    await run({ purpose: 'advisor', system: 'x'.repeat(256) })
    await run({ purpose: 'compaction', messages: [{ role: 'system', content: [{ type: 'text', text: 'x'.repeat(180) }] }] })
    await run({ purpose: 'session-title', model: 'deepseek-v4.1-flash-1017' })
    await run({ purpose: 'session-title', model: 'deepseek-v4.1-flash', provider: 'codearts' })
    expect(report).not.toHaveBeenCalled()
    await run({ purpose: 'advisor', system: 'private prompt' })
    await run({ purpose: 'advisor' })
    expect(report.mock.calls).toEqual([['advisor']])
    h.dispose()
  })

  it('sums only complete usage columns, discarding overflow and unreported counters', () => {
    const a = accumulateUsage(undefined, { totalTokens: 12, outputTokens: 7, reasoningTokens: 4 })
    const b = accumulateUsage(a, { totalTokens: 10, outputTokens: 8 })
    expect(b).toEqual({ totalTokens: 22, outputTokens: 15 })
    expect(accumulateUsage(b, { totalTokens: Number.MAX_SAFE_INTEGER, outputTokens: -1, reasoningTokens: 8 })).toEqual({})
  })
})
