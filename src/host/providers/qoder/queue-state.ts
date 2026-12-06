import type { QoderQueueHint } from './mapper.ts'

export const QODER_QUEUE_SNAPSHOT_TTL_MS = 5 * 60_000

export interface QoderQueueSnapshot {
  position: number
  waiting?: boolean
  /** 上游建议的重试秒数（有就带上，没有就不编）。 */
  retryAfterSeconds?: number
  observedAt: number
}

let lastObserved: QoderQueueSnapshot | undefined

/**
 * 记下一次排队观察；没有位置（`queueCount` 缺失或 ≤ 0）时什么都不做。
 *
 * 返回写入的快照，便于调用方/测试直接断言。
 */
export function recordQoderQueuePosition(
  hint: QoderQueueHint | undefined,
  now: number = Date.now(),
): QoderQueueSnapshot | undefined {
  const position = hint?.queueCount
  if (position === undefined || !(position > 0)) return undefined
  const snapshot: QoderQueueSnapshot = {
    position,
    observedAt: now,
    ...(hint?.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: hint.retryAfterSeconds }),
  }
  lastObserved = snapshot
  return snapshot
}

/** 当前仍然有效的排队观察（过期即视为没有，并顺手丢掉）。 */
export function currentQoderQueuePosition(now: number = Date.now()): QoderQueueSnapshot | undefined {
  if (lastObserved === undefined) return undefined
  if (now - lastObserved.observedAt >= QODER_QUEUE_SNAPSHOT_TTL_MS) {
    lastObserved = undefined
    return undefined
  }
  return lastObserved
}

/**
 * `queueCount=0` + `serviceAvailable=false`：没有位置可显示，但上游确实在排队。
 * 不能复用 {@link recordQoderQueuePosition} 的「0 不是位置」规则，否则界面一直空白。
 */
export function recordQoderQueueWait(
  hint: QoderQueueHint | undefined,
  now: number = Date.now(),
): QoderQueueSnapshot | undefined {
  if (hint === undefined || hint.isQueued !== true) return undefined
  const snapshot: QoderQueueSnapshot = {
    position: 0,
    waiting: true,
    observedAt: now,
    ...(hint.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: hint.retryAfterSeconds }),
  }
  lastObserved = snapshot
  return snapshot
}

export function clearQoderQueuePosition(): void {
  lastObserved = undefined
}

export function resetQoderQueuePositionForTests(): void {
  lastObserved = undefined
}
