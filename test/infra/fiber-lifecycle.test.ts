import { describe, expect, it } from 'vitest'
import {
  combineAbortSignals,
  fiberSignalOf,
  runFiberTask,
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
})
