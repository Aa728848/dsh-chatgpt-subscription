import { describe, expect, it } from 'vitest'
import {
  PROGRESS_UPDATES_PROJECTION_KEY,
  PROGRESS_UPDATES_STATE_VERSION,
  mergeProjectedUpdates,
  progressActivityOf,
  progressUpdatesProjection,
  progressUpdatesStateSchema,
  readProjectedProgress,
  readProjectedUpdates,
  type ProgressUpdatesProjectionState,
} from '../../src/host/runtime/progress-updates/projection.ts'
import { MAX_UPDATES, type ProgressUpdate } from '../../src/host/runtime/progress-updates/store.ts'
import { NOTIFY_USER_TOOL } from '../../src/host/runtime/progress-updates/tool.ts'
import { CONSULT_ADVISOR_TOOL_NAME } from '../../src/shared/advisor-contracts.ts'


function toolCall(seq: number, name: string, args: unknown, time = 1_000 + seq) {
  return {
    type: 'tool/call',
    seq,
    time,
    data: {
      turn: 1,
      step: 1,
      callId: 'call-' + seq,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  }
}

function progressCall(seq: number, payload: unknown, time?: number) {
  return toolCall(seq, NOTIFY_USER_TOOL, payload, time)
}

function fold(
  events: readonly unknown[],
  header: { id?: string } = { id: 'root' },
): ProgressUpdatesProjectionState {
  const unit = progressUpdatesProjection()
  let state = unit.init(header, 0)
  for (const event of events) state = unit.apply(state, event as never)
  return state
}

describe('投影单元：折叠 tool/call 事件', () => {
  it('一条 progress_update 折出一条进展，字段来自事件本身', () => {
    const state = fold([progressCall(7, { title: '  定位到根因  ', message: '正文一' }, 1_700_000_000_000)])
    expect(state.updates).toHaveLength(1)
    const update = state.updates[0]!
    expect(update.title).toBe('定位到根因')
    expect(update.message).toBe('正文一')
    expect(update.at).toBe(1_700_000_000_000)
    // id 来自 seq，不是时间戳：重放必须得到完全相同的 id。
    expect(update.id).toBe('pu-7-root')
    expect(update.source).toBe('root')
  })

  it('没有标题（或标题全是空白）时进展不带 title 字段', () => {
    const state = fold([progressCall(1, { message: '只有正文' }), progressCall(2, { title: '   ', message: '空白标题' })])
    expect(state.updates).toHaveLength(2)
    expect('title' in state.updates[0]!).toBe(false)
    expect('title' in state.updates[1]!).toBe(false)
  })

  it('多条进展按事件顺序累积', () => {
    const state = fold([
      progressCall(1, { message: '第一条' }, 10),
      toolCall(2, 'read', { file_path: 'x' }),
      progressCall(3, { message: '第二条' }, 30),
    ])
    expect(state.updates.map(update => update.message)).toEqual(['第一条', '第二条'])
  })

  it('PTC 形态：run_code 里发出的 progress_update（tool/ptc-dispatch）也折得出来', () => {
    const unit = progressUpdatesProjection()
    const event = {
      type: 'tool/ptc-dispatch',
      seq: 42,
      time: 1_700_000_000_000,
      data: {
        rootCallId: 'root',
        parentCallId: 'root',
        subCallId: 'root:ptc:1',
        name: NOTIFY_USER_TOOL,
        arguments: { title: '  阶段结论  ', message: '正文' },
        isError: false,
        content: [],
      },
    }
    const state = unit.apply(unit.init({ id: 'root' }, 0), event as never)
    expect(state.updates).toHaveLength(1)
    expect(state.updates[0]).toMatchObject({
      id: 'pu-42-root',
      title: '阶段结论',
      message: '正文',
      at: 1_700_000_000_000,
      source: 'root',
    })
  })

  it('PTC 形态：arguments 不是对象 / message 不是字符串时返回同一引用且不抛错', () => {
    const unit = progressUpdatesProjection()
    const base = unit.init({ id: 'root' }, 0)
    const bad = [
      { type: 'tool/ptc-dispatch', seq: 1, time: 1, data: { name: NOTIFY_USER_TOOL, arguments: '{"message":"x"}' } },
      { type: 'tool/ptc-dispatch', seq: 2, time: 1, data: { name: NOTIFY_USER_TOOL, arguments: null } },
      { type: 'tool/ptc-dispatch', seq: 3, time: 1, data: { name: NOTIFY_USER_TOOL, arguments: { message: 42 } } },
      { type: 'tool/ptc-dispatch', seq: 4, time: 1, data: { name: NOTIFY_USER_TOOL, arguments: [{ message: 'x' }] } },
      { type: 'tool/ptc-dispatch', seq: 5, time: 1, data: { name: 'run_code', arguments: { message: 'x' } } },
    ]
    for (const event of bad) {
      expect(() => unit.apply(base, event as never)).not.toThrow()
      expect(unit.apply(base, event as never)).toBe(base)
    }
  })

  it('PTC 形态：顾问反馈折成一条带 advisor 类别的进展', () => {
    const unit = progressUpdatesProjection()
    const state = unit.apply(unit.init({ id: 'root' }, 0), {
      type: 'tool/ptc-dispatch',
      seq: 9,
      time: 1_700_000_000_000,
      data: {
        name: CONSULT_ADVISOR_TOOL_NAME,
        isError: false,
        content: [{ type: 'text', text: '检查完成标准并补一条回归测试。' }],
      },
    } as never)
    expect(state.updates).toHaveLength(1)
    expect(state.updates[0]).toMatchObject({
      id: 'pu-9-root',
      kind: 'advisor',
      message: '检查完成标准并补一条回归测试。',
      at: 1_700_000_000_000,
      source: 'root',
    })
  })

  it('原生形态：先记顾问调用 id，再把 tool/result 折成反馈', () => {
    const state = fold([
      toolCall(1, CONSULT_ADVISOR_TOOL_NAME, { question: '复核' }),
      {
        type: 'tool/result',
        seq: 2,
        time: 2_000,
        data: {
          message: {
            toolCallId: 'call-1',
            source: { kind: 'tool', callId: 'call-1' },
            content: [{ type: 'text', text: '建议补充边界测试。' }],
            isError: false,
          },
        },
      },
    ])
    expect(state.updates).toHaveLength(1)
    expect(state.updates[0]).toMatchObject({
      id: 'pu-2-root', kind: 'advisor', message: '建议补充边界测试。', source: 'root',
    })
  })

  it('顾问调用失败或结果没有文本时不产生进展', () => {
    const state = fold([
      toolCall(1, CONSULT_ADVISOR_TOOL_NAME, { question: '复核' }),
      {
        type: 'tool/result', seq: 2, time: 2_000,
        data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'boom' }], isError: true } },
      },
      toolCall(3, CONSULT_ADVISOR_TOOL_NAME, { question: '再复核' }),
      {
        type: 'tool/result', seq: 4, time: 4_000,
        data: { message: { toolCallId: 'call-3', content: [], isError: false } },
      },
    ])
    expect(state.updates).toEqual([])
  })

  it('投影键与状态版本是冻结契约（缓存按这两个值寻址）', () => {
    const unit = progressUpdatesProjection()
    expect(unit.key).toBe(PROGRESS_UPDATES_PROJECTION_KEY)
    expect(unit.key).toBe('progressUpdates')
    expect(unit.stateVersion).toBe(PROGRESS_UPDATES_STATE_VERSION)
    expect(unit.stateVersion).toBe(4)
  })

  it('init 从会话头取 source；没有会话头时也能折（只是没有 source）', () => {
    const unit = progressUpdatesProjection()
    expect(unit.init({ id: 'child' }, 0).source).toBe('child')
    expect(unit.init({}, 0).source).toBeUndefined()
    expect(unit.init({}, 0).updates).toEqual([])
  })

  it('wire 交出的是现有的 ProgressUpdate[] 形状（客户端渲染组件不改）', () => {
    const unit = progressUpdatesProjection()
    const state = fold([progressCall(1, { title: 't', message: 'm' })])
    expect(unit.wire.view(state)).toBe(state.updates)
    expect(unit.wire.viewSchema.parse(state.updates)).toEqual(state.updates)
  })
})

describe('投影单元：无关事件返回同一个引用', () => {
  it('非 tool/call 的事件原样返回', () => {
    const unit = progressUpdatesProjection()
    const state = unit.init({ id: 'root' }, 0)
    const events = [
      { type: 'user/message', seq: 1, time: 1, data: { text: 'hi' } },
      { type: 'tool/result', seq: 2, time: 2, data: { message: {} } },
      { type: 'turn/end', seq: 3, time: 3, data: {} },
      undefined,
      null,
      {},
    ]
    for (const event of events) expect(Object.is(unit.apply(state, event as never), state)).toBe(true)
  })

  it('别的工具的 tool/call 原样返回（同一个 name 才算进展）', () => {
    const unit = progressUpdatesProjection()
    const state = unit.init({ id: 'root' }, 0)
    const other = toolCall(1, 'read', { file_path: 'x' })
    expect(Object.is(unit.apply(state, other as never), state)).toBe(true)
    expect(Object.is(unit.apply(state, toolCall(2, 'progress_update_v2', { message: 'm' }) as never), state)).toBe(true)
  })

  it('arguments 是坏 JSON、或不是对象、或 message 缺失时都不抛错且返回同一引用', () => {
    const unit = progressUpdatesProjection()
    const state = unit.init({ id: 'root' }, 0)
    const broken = [
      toolCall(1, NOTIFY_USER_TOOL, '{ not json'),
      toolCall(2, NOTIFY_USER_TOOL, '"just a string"'),
      toolCall(3, NOTIFY_USER_TOOL, '[1,2,3]'),
      toolCall(4, NOTIFY_USER_TOOL, 'null'),
      toolCall(5, NOTIFY_USER_TOOL, { title: '没有正文' }),
      toolCall(6, NOTIFY_USER_TOOL, { message: 42 }),
      { type: 'tool/call', seq: 7, time: 7, data: null },
      { type: 'tool/call', seq: 8, time: 8 },
    ]
    for (const event of broken) {
      expect(() => unit.apply(state, event as never)).not.toThrow()
      expect(Object.is(unit.apply(state, event as never), state)).toBe(true)
    }
  })

  it('缺 seq 或 time 的事件不折：没有稳定 id、也排不进委派树', () => {
    const unit = progressUpdatesProjection()
    const state = unit.init({ id: 'root' }, 0)
    const noSeq = { type: 'tool/call', time: 5, data: { name: NOTIFY_USER_TOOL, arguments: '{"message":"m"}' } }
    const noTime = { type: 'tool/call', seq: 5, data: { name: NOTIFY_USER_TOOL, arguments: '{"message":"m"}' } }
    expect(Object.is(unit.apply(state, noSeq as never), state)).toBe(true)
    expect(Object.is(unit.apply(state, noTime as never), state)).toBe(true)
  })
})

describe('投影单元：环形缓冲与 id 稳定性', () => {
  it('超过 MAX_UPDATES 时截断，保留最新的那一批', () => {
    const events = Array.from({ length: MAX_UPDATES + 7 }, (_, index) =>
      progressCall(index + 1, { message: '第 ' + (index + 1) + ' 条' }))
    const state = fold(events)
    expect(state.updates).toHaveLength(MAX_UPDATES)
    expect(state.updates[MAX_UPDATES - 1]!.message).toBe('第 ' + (MAX_UPDATES + 7) + ' 条')
    expect(state.updates[0]!.message).toBe('第 8 条')
    expect(state.updates.map(update => update.id)).not.toContain('pu-1-root')
  })

  it('同一段事件重放两次得到完全相同的 updates（id 用 seq，不用时钟）', () => {
    const events = [
      progressCall(3, { title: 'A', message: 'a' }, 111),
      progressCall(9, { message: 'b' }, 222),
      progressCall(12, { title: 'C', message: 'c' }, 333),
    ]
    expect(fold(events)).toEqual(fold(events))
    expect(fold(events).updates.map(update => update.id)).toEqual(['pu-3-root', 'pu-9-root', 'pu-12-root'])
  })

  it('不同会话里同一个 seq 折出来的 id 不同（合并委派树时不会撞 key）', () => {
    const event = progressCall(3, { message: 'm' })
    expect(fold([event], { id: 'root' }).updates[0]!.id).toBe('pu-3-root')
    expect(fold([event], { id: 'child' }).updates[0]!.id).toBe('pu-3-child')
  })
})

describe('投影读取与合并', () => {
  it('stateOf 优先；值过一遍 schema，形状不对就当投影不可用', () => {
    const state = fold([progressCall(1, { message: 'm' })])
    const service = { stateOf: () => state }
    expect(readProjectedUpdates(service, {})).toEqual(state.updates)

    const bad = { stateOf: () => ({ updates: [{ id: 1 }] }) }
    expect(readProjectedUpdates(bad, {})).toBeUndefined()
  })

  it('没有 stateOf 时退回 snapshot 的 wire 切面', () => {
    const state = fold([progressCall(1, { message: 'm' })])
    const service = { snapshot: (_session: unknown, keys?: readonly string[]) => {
      expect(keys).toEqual([PROGRESS_UPDATES_PROJECTION_KEY])
      return { values: { [PROGRESS_UPDATES_PROJECTION_KEY]: state.updates } }
    } }
    expect(readProjectedUpdates(service, {})).toEqual(state.updates)
  })

  it('服务抛错或没有登记本单元时返回 undefined（调用方据此回退内存）', () => {
    const throwing = { stateOf: () => { throw new Error('session not attached') } }
    expect(() => readProjectedUpdates(throwing, {})).not.toThrow()
    expect(readProjectedUpdates(throwing, {})).toBeUndefined()
    expect(readProjectedUpdates({}, {})).toBeUndefined()
    expect(readProjectedUpdates({ stateOf: () => undefined }, {})).toBeUndefined()
  })

  it('合并按 at 升序，同一毫秒保持传入顺序（被查询的会话自己排在最前）', () => {
    const own: ProgressUpdate[] = [{ id: 'pu-1-own', message: 'own', at: 200, source: 'own' }]
    const child: ProgressUpdate[] = [
      { id: 'pu-1-child', message: 'child-early', at: 100, source: 'child' },
      { id: 'pu-2-child', message: 'child-late', at: 300, source: 'child' },
    ]
    const sameMs: ProgressUpdate[] = [{ id: 'pu-3-own', message: 'own-same-ms', at: 200, source: 'own' }]
    expect(mergeProjectedUpdates([own, child]).map(update => update.message))
      .toEqual(['child-early', 'own', 'child-late'])
    expect(mergeProjectedUpdates([own, sameMs]).map(update => update.message))
      .toEqual(['own', 'own-same-ms'])
  })

  it('合并后仍然受 MAX_UPDATES 限制（整棵树共用一份进展）', () => {
    const many = (prefix: string, at: number): ProgressUpdate[] =>
      Array.from({ length: MAX_UPDATES }, (_, index) => ({ id: prefix + index, message: prefix + index, at: at + index }))
    const merged = mergeProjectedUpdates([many('a', 0), many('b', 0)])
    expect(merged).toHaveLength(MAX_UPDATES)
    expect(merged[merged.length - 1]!.at).toBe(MAX_UPDATES - 1)
  })

  it('状态 schema 认得折叠出来的状态，也拒绝形状不对的缓存', () => {
    const state = fold([progressCall(1, { message: 'm' })])
    expect(progressUpdatesStateSchema.parse(state)).toEqual(state)
    expect(progressUpdatesStateSchema.safeParse({ updates: 'nope' }).success).toBe(false)
    expect(progressUpdatesStateSchema.safeParse({ updates: [{ message: 'm' }] }).success).toBe(false)
  })
})

describe('投影单元：轮次活动', () => {
  const turnStart = (seq: number, time: number) => ({ type: 'turn/start', seq, time, data: { turn: 1 } })
  const turnEnd = (seq: number, time: number, kind = 'completed') => ({ type: 'turn/end', seq, time, data: { turn: 1, reason: { kind } } })

  it('新 turn 重置本轮汇报状态，旧 turn 的 completed 时间保留', () => {
    const state = fold([
      turnStart(1, 100),
      progressCall(2, { title: '旧进展', message: '旧任务' }, 110),
      turnEnd(3, 120),
      turnStart(4, 200),
    ])
    expect(state.latestTurnStartedAt).toBe(200)
    expect(state.latestTurnHasReport).toBe(false)
    expect(state.lastCompletedTurnAt).toBe(120)
    expect(progressActivityOf([state])).toEqual({
      lastReportAt: 110,
      latestTurnStartedAt: 200,
      latestTurnHasReport: false,
      lastCompletedTurnAt: 120,
    })
  })

  it('同一毫秒的事件也按事件顺序判断：新 turn 后的首次汇报会让本轮重新变成有汇报', () => {
    expect(fold([turnStart(1, 1000), progressCall(2, { message: 'm' }, 1000)]).latestTurnHasReport).toBe(true)
    const afterNewTurn = fold([turnStart(1, 1000), progressCall(2, { message: 'm' }, 1000), turnStart(3, 1000)])
    expect(afterNewTurn.latestTurnHasReport).toBe(false)
    const resumed = fold([turnStart(1, 1000), progressCall(2, { message: 'm' }, 1000), turnStart(3, 1000), progressCall(4, { message: 'n' }, 1000)])
    expect(resumed.latestTurnHasReport).toBe(true)
  })

  it('从未汇报的新 turn 只有开始时间，不带虚假的 lastReportAt', () => {
    const activity = progressActivityOf([fold([turnStart(1, 50)])])
    expect(activity).toEqual({ latestTurnStartedAt: 50, latestTurnHasReport: false })
    expect(activity).not.toHaveProperty('lastReportAt')
  })

  it('只有失败或取消的 turn/end 不覆盖最近一次成功完成时间', () => {
    const state = fold([
      turnStart(1, 100),
      turnEnd(2, 120, 'completed'),
      turnStart(3, 200),
      turnEnd(4, 220, 'error'),
      turnStart(5, 300),
      turnEnd(6, 320, 'aborted'),
    ])
    expect(state.lastCompletedTurnAt).toBe(120)
  })

  it('readProjectedProgress 保留完整投影状态供 activity 派生', () => {
    const state = fold([turnStart(1, 10), progressCall(2, { message: 'm' }, 20)])
    const read = readProjectedProgress({ stateOf: () => state }, {})
    expect(read?.updates).toEqual(state.updates)
    expect(read?.state).toEqual(state)
    expect(progressActivityOf([])).toBeUndefined()
  })
})
