import { describe, expect, it } from 'vitest'
import {
  extractDirectSubCallNames,
  extractRunningToolActivities,
  readSessionDirectSubCallNames,
  readSessionRunningToolActivities,
  type ClientEventEntryLike,
  type SessionEventChangeLike,
  type SessionEventSourceLike,
  type SessionEventWindowLike,
} from '../../src/client/features/codemode/sub-call-activity.ts'

function event(type: string, data: unknown): ClientEventEntryLike {
  return { type: 'event', event: { type, data } }
}

class FakeEventSource implements SessionEventSourceLike {
  private entries: readonly ClientEventEntryLike[] = []
  private revision = -1
  private current!: SessionEventWindowLike
  materializations = 0

  constructor(initial: readonly ClientEventEntryLike[] = []) {
    this.replace(initial)
  }

  getSnapshot(): SessionEventWindowLike {
    return this.current
  }

  subscribe(_listener: () => void): () => void {
    return () => undefined
  }

  append(...added: readonly ClientEventEntryLike[]): void {
    this.publish([...this.entries, ...added], { kind: 'append', entries: added })
  }

  replace(entries: readonly ClientEventEntryLike[]): void {
    this.publish(entries, { kind: 'replace', entries })
  }

  prepend(older: readonly ClientEventEntryLike[]): void {
    this.publish([...older, ...this.entries], { kind: 'prepend', entries: older })
  }

  settle(entries: readonly ClientEventEntryLike[]): void {
    this.publish(entries, { kind: 'settle-assistant' })
  }

  private publish(entries: readonly ClientEventEntryLike[], change: SessionEventChangeLike): void {
    this.entries = entries
    this.revision += 1
    const owner = this
    let materialized: readonly ClientEventEntryLike[] | undefined
    this.current = {
      revision: this.revision,
      change,
      get entries() {
        owner.materializations += 1
        materialized ??= owner.entries
        return materialized
      },
    }
  }
}

class LegacyEventSource implements SessionEventSourceLike {
  materializations = 0
  private entries: readonly ClientEventEntryLike[] = []
  private current!: SessionEventWindowLike

  constructor(initial: readonly ClientEventEntryLike[] = []) {
    this.replace(initial)
  }

  getSnapshot(): SessionEventWindowLike {
    return this.current
  }

  subscribe(_listener: () => void): () => void {
    return () => undefined
  }

  replace(entries: readonly ClientEventEntryLike[]): void {
    this.entries = entries
    const owner = this
    this.current = {
      get entries() {
        owner.materializations += 1
        return owner.entries
      },
    }
  }
}

const dispatchStart = (parentCallId: string, subCallId: string, name: string): ClientEventEntryLike =>
  event('tool/ptc-dispatch-start', { parentCallId, subCallId, name })
const dispatchEnd = (parentCallId: string, subCallId: string, name: string): ClientEventEntryLike =>
  event('tool/ptc-dispatch', { parentCallId, subCallId, name })

describe('子调用活动共享索引', () => {
  it('增量追加只读取新增事件，多个调用方共享结果且未变化的父调用保持同一数组', () => {
    const source = new FakeEventSource([dispatchStart('p1', 's1', 'grep')])
    const first = readSessionDirectSubCallNames(source, 'p1')
    expect(first).toEqual(['grep'])
    expect(source.materializations).toBe(1)
    for (let i = 0; i < 50; i += 1) expect(readSessionDirectSubCallNames(source, 'p1')).toBe(first)
    expect(source.materializations).toBe(1)

    source.append(dispatchEnd('p1', 's1', 'grep'), dispatchStart('p1', 's2', 'read'), dispatchStart('p2', 's3', 'bash'))
    const grown = readSessionDirectSubCallNames(source, 'p1')
    expect(grown).toEqual(['grep', 'read'])
    expect(grown).not.toBe(first)
    expect(source.materializations).toBe(1)
    expect(readSessionDirectSubCallNames(source, 'p2')).toEqual(['bash'])
    expect(readSessionDirectSubCallNames(source, 'p1')).toBe(grown)
    expect(readSessionDirectSubCallNames(source, 'missing')).toEqual([])
    expect(source.materializations).toBe(1)
  })

  it('重复子调用标识仍保留首次名称，无标识的调用逐次保留', () => {
    const source = new FakeEventSource([dispatchStart('p', 's1', 'read')])
    readSessionDirectSubCallNames(source, 'p')
    source.append(
      dispatchEnd('p', 's1', 'bash'),
      dispatchStart('p', '', 'grep'),
      dispatchStart('p', '', 'grep'),
    )
    expect(readSessionDirectSubCallNames(source, 'p')).toEqual(['read', 'grep', 'grep'])
    expect(source.materializations).toBe(1)
  })

  it('跳号追加、前插、替换、结算与旧宿主快照都完整重算并保持正确结果', () => {
    const source = new FakeEventSource([dispatchStart('p', 's1', 'grep')])
    readSessionDirectSubCallNames(source, 'p')
    source.append(dispatchStart('p', 's2', 'read'))
    source.append(dispatchStart('p', 's3', 'edit'))
    expect(readSessionDirectSubCallNames(source, 'p')).toEqual(['grep', 'read', 'edit'])
    expect(source.materializations).toBe(2)

    source.prepend([dispatchStart('p', 's0', 'search')])
    expect(readSessionDirectSubCallNames(source, 'p')).toEqual(['search', 'grep', 'read', 'edit'])
    expect(source.materializations).toBe(3)

    source.append(dispatchStart('p', 's4', 'write'))
    expect(readSessionDirectSubCallNames(source, 'p')).toEqual(['search', 'grep', 'read', 'edit', 'write'])
    expect(source.materializations).toBe(3)

    source.settle([dispatchStart('p', 's4', 'write')])
    expect(readSessionDirectSubCallNames(source, 'p')).toEqual(['write'])
    expect(source.materializations).toBe(4)

    source.replace([dispatchStart('p', 's5', 'web_search')])
    expect(readSessionDirectSubCallNames(source, 'p')).toEqual(['web_search'])
    expect(source.materializations).toBe(5)
    expect(readSessionDirectSubCallNames(source, 'p')).toEqual(extractDirectSubCallNames(source.getSnapshot().entries, 'p'))
    expect(source.materializations).toBe(6)
  })

  it('旧宿主没有修订号与增量类型时按条目数组共享扫描结果', () => {
    const initial = [dispatchStart('p1', 's1', 'grep'), dispatchStart('p2', 's2', 'read')]
    const source = new LegacyEventSource(initial)
    const first = readSessionDirectSubCallNames(source, 'p1')
    expect(first).toEqual(['grep'])
    expect(readSessionDirectSubCallNames(source, 'p2')).toEqual(['read'])
    expect(source.materializations).toBe(1)
    for (let i = 0; i < 30; i += 1) expect(readSessionDirectSubCallNames(source, 'p1')).toBe(first)
    expect(source.materializations).toBe(1)

    source.replace([...initial, dispatchStart('p1', 's3', 'edit')])
    expect(readSessionDirectSubCallNames(source, 'p1')).toEqual(['grep', 'edit'])
    expect(readSessionDirectSubCallNames(source, 'p2')).toEqual(['read'])
    expect(source.materializations).toBe(2)
  })
})

describe('运行中工具活动共享索引', () => {
  const advisorTools: ReadonlySet<string> = new Set(['consult_advisor'])
  const mediaTools: ReadonlySet<string> = new Set(['codex_images'])
  const advisorStart = (id: string): ClientEventEntryLike => event('tool/call', { callId: id, name: 'consult_advisor' })
  const advisorResult = (id: string): ClientEventEntryLike => event('tool/result', { callId: id })
  const mediaStart = (id: string): ClientEventEntryLike => event('tool/call', { callId: id, name: 'codex_images' })

  it('工具开始、结束与回合清空随增量更新，不同工具集共享同一窗口', () => {
    const source = new FakeEventSource([advisorStart('a1'), mediaStart('m1')])
    const a1 = readSessionRunningToolActivities(source, advisorTools, true)
    expect(a1).toEqual([{ id: 'a1', status: 'running' }])
    expect(readSessionRunningToolActivities(source, mediaTools, true)).toEqual([{ id: 'm1', status: 'running' }])
    expect(readSessionRunningToolActivities(source, advisorTools, false)).toEqual([])

    source.append(event('tool/call', { callId: 'noise', name: 'read' }))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toBe(a1)
    source.append(advisorResult('a1'))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([])
    expect(readSessionRunningToolActivities(source, mediaTools, true)).toEqual([{ id: 'm1', status: 'running' }])

    source.append(event('tool/ptc-dispatch-start', { subCallId: 'a2', name: 'consult_advisor' }))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([{ id: 'a2', status: 'running' }])
    source.append(event('tool/ptc-dispatch', { subCallId: 'a2', name: 'consult_advisor' }))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([])
    expect(source.materializations).toBe(1)

    source.append(advisorStart('a3'), mediaStart('m2'), event('turn/end', {}))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([])
    expect(readSessionRunningToolActivities(source, mediaTools, true)).toEqual([])
    source.append(advisorResult('a3'), advisorStart('a4'))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([{ id: 'a4', status: 'running' }])
    expect(source.materializations).toBe(1)
  })

  it('结果可由 message.toolCallId 关联，缺少绑定与旧宿主输入均保持兼容', () => {
    const source = new FakeEventSource([
      event('tool/call', { callId: 'c1', name: 'consult_advisor' }),
      event('tool/result', { message: { toolCallId: 'c1' } }),
      advisorStart('c2'),
    ])
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([{ id: 'c2', status: 'running' }])
    expect(readSessionRunningToolActivities(undefined, advisorTools, true)).toEqual([])
    expect(extractRunningToolActivities(undefined, advisorTools, true)).toEqual([])

    const legacy = new LegacyEventSource([advisorStart('c3')])
    const first = readSessionRunningToolActivities(legacy, advisorTools, true)
    expect(first).toEqual([{ id: 'c3', status: 'running' }])
    expect(readSessionRunningToolActivities(legacy, advisorTools, true)).toBe(first)
    legacy.replace([advisorStart('c3'), advisorResult('c3'), advisorStart('c4')])
    expect(readSessionRunningToolActivities(legacy, advisorTools, true)).toEqual([{ id: 'c4', status: 'running' }])
  })

  it('跳号追加、前插、替换、结算与回合结束都重建运行活动', () => {
    const source = new FakeEventSource([advisorStart('a1')])
    readSessionRunningToolActivities(source, advisorTools, true)
    source.append(advisorResult('a1'))
    source.append(advisorStart('a2'))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([{ id: 'a2', status: 'running' }])
    expect(source.materializations).toBe(2)

    source.prepend([advisorStart('a0')])
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([
      { id: 'a0', status: 'running' },
      { id: 'a2', status: 'running' },
    ])
    expect(source.materializations).toBe(3)

    source.append(event('turn/end', {}))
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([])
    expect(source.materializations).toBe(3)

    source.settle([advisorStart('a3')])
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([{ id: 'a3', status: 'running' }])
    expect(source.materializations).toBe(4)

    source.replace([advisorStart('a4')])
    expect(readSessionRunningToolActivities(source, advisorTools, true)).toEqual([{ id: 'a4', status: 'running' }])
    expect(source.materializations).toBe(5)
  })
})