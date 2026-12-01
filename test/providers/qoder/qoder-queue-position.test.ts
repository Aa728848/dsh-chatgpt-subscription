/**
 * 「排在第 N 位」的观察缓存。
 *
 * 钉的是：只记上游真给的队列位置（0 与缺失都不是位置）、会过期、成功即清。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  QODER_QUEUE_SNAPSHOT_TTL_MS,
  clearQoderQueuePosition,
  currentQoderQueuePosition,
  recordQoderQueuePosition,
  resetQoderQueuePositionForTests,
} from '../../../src/host/providers/qoder/queue-state.ts'

beforeEach(() => {
  resetQoderQueuePositionForTests()
})

describe('Qoder 排队位置观察', () => {
  it('记下上游给的位置与建议秒数', () => {
    const snapshot = recordQoderQueuePosition({ queueCount: 3, retryAfterSeconds: 30, serviceAvailable: false }, 1_000)
    expect(snapshot).toMatchObject({ position: 3, retryAfterSeconds: 30, observedAt: 1_000 })
    expect(currentQoderQueuePosition(1_500)).toMatchObject({ position: 3 })
  })

  it('队列 0 人与缺失都不是「排在第 0 位」：一个都不记', () => {
    expect(recordQoderQueuePosition({ queueCount: 0, serviceAvailable: false }, 1_000)).toBeUndefined()
    expect(recordQoderQueuePosition({ serviceAvailable: false }, 1_000)).toBeUndefined()
    expect(currentQoderQueuePosition(1_000)).toBeUndefined()
  })

  it('过期后不再报告（避免拥塞过后胶囊上还挂着旧位置）', () => {
    recordQoderQueuePosition({ queueCount: 2 }, 1_000)
    expect(currentQoderQueuePosition(1_000 + QODER_QUEUE_SNAPSHOT_TTL_MS - 1)).toBeDefined()
    expect(currentQoderQueuePosition(1_000 + QODER_QUEUE_SNAPSHOT_TTL_MS)).toBeUndefined()
  })

  it('请求真的拿到内容后清掉', () => {
    recordQoderQueuePosition({ queueCount: 5 }, 1_000)
    clearQoderQueuePosition()
    expect(currentQoderQueuePosition(1_001)).toBeUndefined()
  })
})
