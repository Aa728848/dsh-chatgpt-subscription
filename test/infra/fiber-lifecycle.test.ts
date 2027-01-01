import { describe, expect, it } from 'vitest'
import {
  FIBER_STATE,
  combineAbortSignals,
  fiberSignalOf,
  fiberSnapshotOf,
  fiberStateOf,
  isFiberError,
  isFiberLive,
  isFiberReady,
  isInactiveEffectError,
  runFiberTask,
  settleFiber,
  settleFiberSnapshot,
  tryRunFiberTask,
} from '../../src/host/common/fiber-lifecycle.ts'

describe('fiber lifecycle helpers', () => {
  it('仅在存在合法 AbortSignal 时返回 fiber.signal', () => {
    const controller = new AbortController()
    expect(fiberSignalOf({ fiber: { signal: controller.signal } })).toBe(controller.signal)
    expect(fiberSignalOf({ fiber: { signal: {} } })).toBeUndefined()
    expect(fiberSignalOf({})).toBeUndefined()
  })

  it('正确合并可选中止信号并在任一中止时传播', () => {
    const first = new AbortController()
    const second = new AbortController()
    expect(combineAbortSignals(undefined, undefined)).toBeUndefined()
    expect(combineAbortSignals(first.signal, undefined)).toBe(first.signal)
    const combined = combineAbortSignals(first.signal, second.signal)
    expect(combined?.aborted).toBe(false)
    second.abort(new Error('unload'))
    expect(combined?.aborted).toBe(true)
  })

  it('支持通过 fiber.task 追踪异步任务，缺席时直接执行', async () => {
    let tracked = 0
    const ctx = {
      fiber: {
        task: <T>(callback: () => Promise<T> | T) => {
          tracked += 1
          return Promise.resolve(callback())
        },
      },
    }
    expect(await runFiberTask(ctx, async () => 'ok')).toBe('ok')
    expect(tracked).toBe(1)
    expect(await runFiberTask({}, async () => 'plain')).toBe('plain')
  })

  it('在已中止、非存活或生命周期错误码时返回 undefined，业务错误原样抛出', async () => {
    const controller = new AbortController()
    controller.abort()
    let ran = false
    expect(
      await tryRunFiberTask(
        { fiber: { signal: controller.signal, task: <T>(cb: () => Promise<T> | T) => Promise.resolve(cb()) } },
        async () => { ran = true; return 1 },
      ),
    ).toBeUndefined()
    expect(ran).toBe(false)

    expect(
      await tryRunFiberTask(
        { fiber: { isLive: false, task: <T>(cb: () => Promise<T> | T) => Promise.resolve(cb()) } },
        async () => { ran = true; return 1 },
      ),
    ).toBeUndefined()
    expect(ran).toBe(false)

    expect(
      await tryRunFiberTask(
        { fiber: { isDisposed: true, task: <T>(cb: () => Promise<T> | T) => Promise.resolve(cb()) } },
        async () => { ran = true; return 1 },
      ),
    ).toBeUndefined()
    expect(ran).toBe(false)

    for (const code of ['INACTIVE_EFFECT', 'NOT_LIVE', 'DISPOSED']) {
      expect(
        await tryRunFiberTask(
          { fiber: { task: () => Promise.reject(Object.assign(new Error(code), { code })) } },
          async () => 1,
        ),
      ).toBeUndefined()
    }

    await expect(
      tryRunFiberTask(
        { fiber: { task: <T>(cb: () => Promise<T> | T) => Promise.resolve(cb()) } },
        async () => { throw new Error('boom') },
      ),
    ).rejects.toThrow('boom')
  })

  it('通过 Symbol.for("FiberError") 识别跨副本 FiberError，并保留 PENDING 不吞', async () => {
    const brand = Symbol.for('FiberError')
    const makeFiberError = (code: string) => Object.assign(new Error(code), { code, [brand]: true })

    expect(isFiberError(makeFiberError('NOT_LIVE'))).toBe(true)
    expect(isFiberError(makeFiberError('PENDING'))).toBe(true)
    expect(isFiberError(new Error('plain'))).toBe(false)

    expect(isInactiveEffectError(makeFiberError('NOT_LIVE'))).toBe(true)
    expect(isInactiveEffectError(makeFiberError('DISPOSED'))).toBe(true)
    expect(isInactiveEffectError(makeFiberError('PENDING'))).toBe(false)

    expect(
      await tryRunFiberTask(
        { fiber: { task: () => Promise.reject(makeFiberError('NOT_LIVE')) } },
        async () => 1,
      ),
    ).toBeUndefined()
    await expect(
      tryRunFiberTask(
        { fiber: { task: () => Promise.reject(makeFiberError('PENDING')) } },
        async () => 1,
      ),
    ).rejects.toThrow('PENDING')
  })

  it('读取 fiber.snapshot 六态并在 settleFiber 中优先使用 settle() 后回退 await()', async () => {
    expect(FIBER_STATE).toEqual({
      PENDING: 0,
      LOADING: 1,
      ACTIVE: 2,
      FAILED: 3,
      DISPOSED: 4,
      UNLOADING: 5,
    })

    for (const [state, ready, live] of [
      [FIBER_STATE.PENDING, false, false],
      [FIBER_STATE.LOADING, false, true],
      [FIBER_STATE.ACTIVE, true, true],
      [FIBER_STATE.FAILED, false, false],
      [FIBER_STATE.DISPOSED, false, false],
      [FIBER_STATE.UNLOADING, false, false],
    ] as const) {
      const fiber = { snapshot: { state } }
      expect(fiberSnapshotOf(fiber)).toEqual({ state })
      expect(fiberStateOf(fiber)).toBe(state)
      expect(isFiberReady(fiber)).toBe(ready)
      expect(isFiberLive(fiber)).toBe(live)
    }

    expect(isFiberReady({ uid: null })).toBe(false)
    expect(isFiberReady({})).toBeUndefined()

    const failure = new Error('mount failed')
    await expect(settleFiberSnapshot({ settle: async () => ({ state: FIBER_STATE.PENDING, inject: ['web'] }) }))
      .resolves.toEqual({ state: FIBER_STATE.PENDING, inject: ['web'] })
    await expect(settleFiber({ settle: async () => ({ state: FIBER_STATE.ACTIVE }) })).resolves.toBeUndefined()
    await expect(settleFiber({ settle: async () => ({ state: FIBER_STATE.PENDING }) })).resolves.toBeUndefined()
    await expect(settleFiber({ settle: async () => ({ state: FIBER_STATE.DISPOSED }) })).resolves.toBeUndefined()
    await expect(settleFiber({ settle: async () => ({ state: FIBER_STATE.FAILED, reason: failure }) }))
      .rejects.toBe(failure)

    let awaited = 0
    await settleFiber({ await: async () => { awaited += 1 } })
    expect(awaited).toBe(1)
  })
})
