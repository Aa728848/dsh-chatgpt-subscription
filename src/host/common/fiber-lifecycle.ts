/**
 * 可选 Cordis Fiber 生命周期辅助（兼容 Cordis 4.0.x ~ 4.3.1-alpha.3）。
 * 旧版宿主缺失 `snapshot` / `settle()` / `signal` / `task()` 时自动回退至兼容路径。
 */

/** Cordis `FiberState` 单一事实源，跨版本保持数值一致，避免静态导入 const enum。 */
export const FIBER_STATE = {
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
} as const

export type FiberStateValue = (typeof FIBER_STATE)[keyof typeof FIBER_STATE]

export interface FiberSnapshotLike {
  readonly state: number
  readonly reason?: unknown
  readonly value?: unknown
  readonly inject?: readonly string[]
}

export interface FiberLike {
  readonly uid?: number | null
  readonly state?: number
  readonly snapshot?: FiberSnapshotLike
  readonly signal?: AbortSignal
  readonly isLive?: boolean
  readonly isReady?: boolean
  readonly isDisposed?: boolean
  task?<T>(callback: () => Promise<T> | T): Promise<T>
  settle?(): Promise<FiberSnapshotLike>
  await?(): Promise<unknown>
}

const FIBER_ERROR_BRAND = Symbol.for('FiberError')

function fiberOf(ctx: unknown): FiberLike | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const fiber = (ctx as { readonly fiber?: unknown }).fiber
  if (fiber === null || typeof fiber !== 'object') return undefined
  return fiber as FiberLike
}

/** 跨 Cordis 副本判定 `FiberError`（与 `FiberError.is()` 语义一致，零静态依赖）。 */
export function isFiberError(
  error: unknown,
): error is Error & { readonly code?: unknown; readonly inject?: readonly string[] } {
  if (error === null || typeof error !== 'object') return false
  return Boolean((error as Record<symbol, unknown>)[FIBER_ERROR_BRAND])
}

/**
 * 判定错误是否表示所属 fiber 已非存活或已销毁。
 * 对于 `FiberError`，绝不把 `PENDING` 视为非活跃效果，避免误吞启动待命错误。
 */
export function isInactiveEffectError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { readonly code?: unknown }).code
  if (isFiberError(error)) return code === 'NOT_LIVE' || code === 'DISPOSED'
  return code === 'INACTIVE_EFFECT' || code === 'NOT_LIVE' || code === 'DISPOSED'
}

/** 安全读取 Cordis 4.3.1+ 的 `fiber.snapshot`。 */
export function fiberSnapshotOf(fiber: unknown): FiberSnapshotLike | undefined {
  if (fiber === null || typeof fiber !== 'object') return undefined
  const snapshot = (fiber as { readonly snapshot?: unknown }).snapshot
  if (snapshot === null || typeof snapshot !== 'object') return undefined
  return typeof (snapshot as { readonly state?: unknown }).state === 'number'
    ? snapshot as FiberSnapshotLike
    : undefined
}

/** 优先从 `fiber.snapshot` 读取状态，否则回退 `fiber.state`。 */
export function fiberStateOf(fiber: unknown): number | undefined {
  const snapshot = fiberSnapshotOf(fiber)
  if (snapshot !== undefined) return snapshot.state
  if (fiber === null || typeof fiber !== 'object') return undefined
  const state = (fiber as { readonly state?: unknown }).state
  return typeof state === 'number' ? state : undefined
}

/** 判断 fiber 是否处于 ACTIVE 就绪态；缺失可判定字段时返回 `undefined`。 */
export function isFiberReady(fiber: unknown): boolean | undefined {
  if (fiber === null || typeof fiber !== 'object') return undefined
  const snapshot = fiberSnapshotOf(fiber)
  if (snapshot !== undefined) return snapshot.state === FIBER_STATE.ACTIVE
  const candidate = fiber as FiberLike
  if (typeof candidate.isReady === 'boolean') return candidate.isReady
  if (typeof candidate.state === 'number') return candidate.state === FIBER_STATE.ACTIVE
  if (candidate.isDisposed === true || candidate.uid === null) return false
  return undefined
}

/** 判断 fiber 是否处于存活态（LOADING 或 ACTIVE）；缺失可判定字段时返回 `undefined`。 */
export function isFiberLive(fiber: unknown): boolean | undefined {
  if (fiber === null || typeof fiber !== 'object') return undefined
  const snapshot = fiberSnapshotOf(fiber)
  if (snapshot !== undefined) {
    return snapshot.state === FIBER_STATE.LOADING || snapshot.state === FIBER_STATE.ACTIVE
  }
  const candidate = fiber as FiberLike
  if (typeof candidate.isLive === 'boolean') return candidate.isLive
  if (typeof candidate.state === 'number') {
    return candidate.state === FIBER_STATE.LOADING || candidate.state === FIBER_STATE.ACTIVE
  }
  if (candidate.isDisposed === true || candidate.uid === null) return false
  return undefined
}

/** 优先通过 `fiber.settle()` 获取终态快照，否则回退 `fiber.await()`。 */
export async function settleFiberSnapshot(fiber: unknown): Promise<FiberSnapshotLike | undefined> {
  if (fiber === null || typeof fiber !== 'object') return undefined
  const candidate = fiber as FiberLike
  if (typeof candidate.settle === 'function') return await candidate.settle()
  await candidate.await?.()
  return fiberSnapshotOf(candidate)
}

/** 等待 fiber 结算；仅在终态为 `FAILED` 时抛出 `reason`。 */
export async function settleFiber(fiber: unknown): Promise<void> {
  const settled = await settleFiberSnapshot(fiber)
  if (settled?.state === FIBER_STATE.FAILED) throw settled.reason
}

/** 读取宿主插件 fiber 的中止信号；缺失或形态不符时返回 `undefined`。 */
export function fiberSignalOf(ctx: unknown): AbortSignal | undefined {
  const signal = fiberOf(ctx)?.signal
  if (signal === null || typeof signal !== 'object') return undefined
  if (typeof signal.aborted !== 'boolean') return undefined
  return signal
}

/** 合并多个可选中止信号；全缺席返回 `undefined`，单个原样返回。 */
export function combineAbortSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (active.length === 0) return undefined
  if (active.length === 1) return active[0]
  return AbortSignal.any(active)
}

/** 在支持 `fiber.task()` 的宿主上追踪异步任务，否则直接执行。 */
export function runFiberTask<T>(ctx: unknown, work: () => Promise<T>): Promise<T> {
  const fiber = fiberOf(ctx)
  if (typeof fiber?.task !== 'function') return work()
  return fiber.task(work)
}

/**
 * 尝试把后台任务挂到 `fiber.task()`；仅在 fiber 已中止、非存活或抛出
 * `INACTIVE_EFFECT` / `NOT_LIVE` / `DISPOSED` 时静默返回 `undefined`，其余业务异常（含 `PENDING`）原样抛出。
 */
export async function tryRunFiberTask<T>(ctx: unknown, work: () => Promise<T>): Promise<T | undefined> {
  if (fiberSignalOf(ctx)?.aborted === true) return undefined
  const fiber = fiberOf(ctx)
  if (isFiberLive(fiber) === false || fiber?.isDisposed === true) return undefined
  if (typeof fiber?.task !== 'function') return await work()
  try {
    return await fiber.task(work)
  } catch (error) {
    if (isInactiveEffectError(error)) return undefined
    throw error
  }
}
