import { beforeEach, describe, expect, it } from 'vitest'
import {
  readQoderCacheObservations,
  recordQoderCacheObservation,
  resetQoderCacheObservationsForTests,
} from '../../../src/host/providers/qoder/cache-diagnostics.ts'

describe('Qoder 逐请求缓存诊断', () => {
  beforeEach(() => resetQoderCacheObservationsForTests())

  it('记录用量、模型和账号/会话哈希，不暴露原始标识', () => {
    recordQoderCacheObservation({
      model: 'Step-5',
      accountId: 'account-1',
      uid: 'uid-1',
      sessionId: 'session-1',
      system: 'system prompt',
      tools: [{ name: 'read' }, { name: 'code_run' }],
      messages: 3,
      bodyChars: 1024,
      inputTokens: 100,
      cacheReadTokens: 80,
      cacheWriteTokens: 20,
    })
    const [row] = readQoderCacheObservations()
    expect(row?.model).toBe('Step-5')
    expect(row?.account).not.toBe('account-1')
    expect(row?.account).toHaveLength(8)
    expect(row?.session).toHaveLength(8)
    expect(row?.system).toHaveLength(8)
    expect(row?.tools).toHaveLength(8)
    expect(row?.messages).toBe(3)
    expect(row?.inputTokens).toBe(200)
    expect(row?.cacheReadTokens).toBe(80)
  })

  it('快照是副本，调用方改不到内部记录', () => {
    recordQoderCacheObservation({
      model: 'Step-5', accountId: null, uid: 'uid-1', messages: 1, bodyChars: 1,
      inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
    })
    const first = readQoderCacheObservations()
    first[0]!.model = 'changed'
    expect(readQoderCacheObservations()[0]!.model).toBe('Step-5')
  })
})

