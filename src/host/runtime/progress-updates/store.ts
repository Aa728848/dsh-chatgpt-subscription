/**
 * 进展更新的纯状态逻辑：不依赖 `node:` 或 `@deepseek-ai` 运行时，宿主与浏览器半边
 * 可以复用同一份实现。
 */

/** 环形缓冲上限。 */
export const MAX_UPDATES = 50

/** 连续带工具调用却没有进展更新的催促阈值。 */
export const NUDGE_THRESHOLD = 24

export interface ProgressUpdate {
  id: string
  kind?: 'advisor'
  title?: string
  message: string
  at: number
  source?: string
}

/** 从宿主 Todo 投影复制的只读任务；不进入模型请求。 */
export interface ProgressTask {
  id: string
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
}

export interface ProgressUpdateState {
  updates: ProgressUpdate[]
  roundsSinceUpdate: number
  nudges: number
}

export function shouldNudge(rounds: number): boolean {
  return rounds >= NUDGE_THRESHOLD
}

export function capUpdates(list: readonly ProgressUpdate[]): ProgressUpdate[] {
  return list.length <= MAX_UPDATES ? [...list] : list.slice(list.length - MAX_UPDATES)
}

let sequence = 0

export function nextUpdateId(at: number): string {
  sequence += 1
  return `pu-${at}-${sequence}`
}

export interface ProgressUpdateStore {
  state(): ProgressUpdateState
  push(update: ProgressUpdate): ProgressUpdateState
  bumpRound(): number
  markUpdated(): ProgressUpdateState
  markNudged(): ProgressUpdateState
  reset(): ProgressUpdateState
}

export function createProgressUpdateStore(): ProgressUpdateStore {
  let current: ProgressUpdateState = { updates: [], roundsSinceUpdate: 0, nudges: 0 }

  return {
    state: () => current,
    push: (update) => {
      current = { ...current, updates: capUpdates([...current.updates, update]) }
      return current
    },
    bumpRound: () => {
      current = { ...current, roundsSinceUpdate: current.roundsSinceUpdate + 1 }
      return current.roundsSinceUpdate
    },
    markUpdated: () => {
      current = { ...current, roundsSinceUpdate: 0 }
      return current
    },
    markNudged: () => {
      current = { ...current, roundsSinceUpdate: 0, nudges: current.nudges + 1 }
      return current
    },
    reset: () => {
      current = { updates: [], roundsSinceUpdate: 0, nudges: 0 }
      return current
    },
  }
}
