/**
 * 最近一次观察到的「上游排队位置」，只用于让用户看见自己排在第几。
 *
 * 为什么需要它：排队是上游的**瞬时**事实，只在失败报文里出现一次。卡片与输入框胶囊读的
 * 是 `/status`，那条路径根本不经过一次对话请求，所以没有这层记录，用户就只能在报错文案里
 * 看到一次「队列 0 人」，之后再无痕迹。
 *
 * 三条纪律：
 *
 *   - **只记真的排进队列的情形**（`queueCount > 0`）。上游在「整台服务没容量」时给的是
 *     `queueCount: 0`，那没有位置可显示，编一个 0 出来只会让人以为排在第一位；
 *   - **会过期**：排队信息超过 {@link QODER_QUEUE_SNAPSHOT_TTL_MS} 就不再报告，避免一次拥塞
 *     过后胶囊上还挂着几分钟前的队列位置；
 *   - **成功即清**：任何一次请求真的拿到内容，就说明队列已经过去（adapter 在 `response.ok`
 *     后调用 {@link clearQoderQueuePosition}）。
 */
import type { QoderQueueHint } from './mapper.ts'

/** 排队位置的有效期：一次拥塞窗口的观察值，放久了就是误导。 */
export const QODER_QUEUE_SNAPSHOT_TTL_MS = 5 * 60_000

/** 一次排队观察。 */
export interface QoderQueueSnapshot {
  /** 上游说的队列位置（1 起）；`waiting` 为真但无位置时是 0。 */
  position: number
  /** `queueCount=0` 但上游明确把请求放进队列：没有名次，只能显示「排队中」。 */
  waiting?: boolean
  /** 上游建议的重试秒数（有就带上，没有就不编）。 */
  retryAfterSeconds?: number
  /** 观察时刻（Unix 毫秒）。 */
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

/** 请求真的拿到内容时清掉：队列已经过去，胶囊不该继续显示旧位置。 */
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

/** 测试用：清空模块状态。 */
export function resetQoderQueuePositionForTests(): void {
  lastObserved = undefined
}
