/**
 * 可选 Cordis Fiber 生命周期辅助（Cordis 4.2.2+ 提供 `fiber.signal` 与 `fiber.task()`）。
 * 旧版宿主缺失这些成员时自动回退至直接执行。
 */

interface FiberLike {
  readonly signal?: AbortSignal
  readonly isLive?: boolean
  readonly isReady?: boolean
  readonly isDisposed?: boolean
  task?<T>(callback: () => Promise<T> | T): Promise<T>
}

function fiberOf(ctx: unknown): FiberLike | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const fiber = (ctx as { readonly fiber?: unknown }).fiber
  if (fiber === null || typeof fiber !== 'object') return undefined
  return fiber as FiberLike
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

function isInactiveEffectError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { readonly code?: unknown }).code
  return code === 'INACTIVE_EFFECT' || code === 'NOT_LIVE' || code === 'DISPOSED'
}

/** 在支持 `fiber.task()` 的宿主上追踪异步任务，否则直接执行。 */
export function runFiberTask<T>(ctx: unknown, work: () => Promise<T>): Promise<T> {
  const fiber = fiberOf(ctx)
  if (typeof fiber?.task !== 'function') return work()
  return fiber.task(work)
}

/**
 * 尝试把后台任务挂到 `fiber.task()`；仅在 fiber 已中止、非存活或抛出
 * `INACTIVE_EFFECT` / `NOT_LIVE` / `DISPOSED` 时静默返回 `undefined`，其余业务异常原样抛出。
 */
export async function tryRunFiberTask<T>(ctx: unknown, work: () => Promise<T>): Promise<T | undefined> {
  if (fiberSignalOf(ctx)?.aborted === true) return undefined
  const fiber = fiberOf(ctx)
  if (fiber?.isLive === false || fiber?.isDisposed === true) return undefined
  if (typeof fiber?.task !== 'function') return await work()
  try {
    return await fiber.task(work)
  } catch (error) {
    if (isInactiveEffectError(error)) return undefined
    throw error
  }
}
