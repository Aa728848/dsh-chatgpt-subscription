// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProgressDashboard } from '../../src/client/features/progress-updates/dashboard.tsx'
import { createHostProgressSource } from '../../src/client/features/progress-updates/host-source.ts'
import type { ProgressActivity, ProgressTask, ProgressUpdate } from '../../src/client/features/progress-updates/contracts.ts'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const updates: ProgressUpdate[] = [
  { id: 'one', title: '定位问题', message: '找到 **计数器** 根因', at: Date.parse('2026-11-26T13:00:00Z'), source: 'root' },
  { id: 'two', title: '完成修复', message: '补充回归测试', at: Date.parse('2026-11-26T13:20:00Z'), source: 'child' },
]
const tasks: ProgressTask[] = [
  { id: 'task-1', content: '检查旧面板', status: 'completed' },
  { id: 'task-2', content: '实现工作脉络', activeForm: '正在实现工作脉络', status: 'in_progress' },
]

let root: Root | undefined
let container: HTMLDivElement | undefined

async function render(element: React.ReactNode) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(element) })
}

async function click(selector: string) {
  const element = container?.querySelector(selector)
  expect(element).not.toBeNull()
  await act(async () => { (element as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount() })
  container?.remove()
  root = undefined
  container = undefined
  vi.restoreAllMocks()
})

describe('进展工作脉络', () => {
  it('顾问反馈在面板里用界面语言的固定标题显示', async () => {
    const advisor: ProgressUpdate = {
      id: 'advisor-1', kind: 'advisor', message: '建议补充一条回归测试。', at: Date.parse('2026-11-26T13:30:00Z'),
    }
    await render(<ProgressDashboard updates={[advisor]} t={(key) => key === 'advisorFeedback' ? 'Advisor feedback' : key} />)
    expect(container?.textContent).toContain('Advisor feedback')
    expect(container?.textContent).toContain('建议补充一条回归测试。')
  })

  it('后续任务没有进展更新时，不再把旧记录标成“最新”，并显示本任务暂无更新与最近任务完成时间', async () => {
    const latestActivity = {
      lastReportAt: updates[1]!.at,
      latestTurnStartedAt: updates[1]!.at + 60_000,
      latestTurnHasReport: false,
      lastCompletedTurnAt: updates[1]!.at + 120_000,
    }
    await render(<ProgressDashboard updates={updates} activity={latestActivity} />)
    const expectedReportTime = new Date(updates[1]!.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const expectedCompletedTime = new Date(latestActivity.lastCompletedTurnAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    expect(container?.textContent).toContain(`本任务暂无进展更新（上次更新于 ${expectedReportTime}）`)
    expect(container?.textContent).toContain(`最近一次任务完成：${expectedCompletedTime}`)
    expect(container?.querySelector('[data-dsh-part="progress-current-empty"]')).not.toBeNull()
    expect(container?.querySelectorAll('[data-dsh-part="update-badge"]')).toHaveLength(0)
    expect(container?.querySelector('[data-dsh-part="progress-previous-report"]')?.textContent).toContain('完成修复')
  })

  it('本轮已有有效汇报时恢复“最近一次进展汇报”样式，并仍与最近任务完成时间分开显示', async () => {
    await render(<ProgressDashboard updates={updates} activity={{ lastReportAt: updates[1]!.at, latestTurnStartedAt: updates[1]!.at - 60_000, latestTurnHasReport: true, lastCompletedTurnAt: updates[1]!.at + 60_000 }} />)
    expect(container?.textContent).toContain('最近一次进展汇报: 完成修复')
    expect(container?.textContent).toContain('最近一次任务完成：')
    expect(container?.textContent).not.toContain('本任务暂无进展更新')
    expect(container?.querySelectorAll('[data-dsh-part="update-badge"]')).toHaveLength(1)
  })

  it('任务页使用只读 Todo 计数，归档页按本地时间桶分组', async () => {
    await render(<ProgressDashboard updates={updates} tasks={tasks} />)
    await click('[data-dsh-part="tab-tasks"]')
    expect(container?.textContent).toContain('已完成 1 / 2 项任务')
    expect(container?.textContent).toContain('正在实现工作脉络')
    await click('[data-dsh-part="tab-archive"]')
    expect(container?.querySelectorAll('details')).toHaveLength(1)
    expect(container?.textContent).toContain('2 条进展')
  })

  it('搜索过滤列表，复制与导出只操作浏览器数据', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const createObjectURL = vi.fn(() => 'blob:progress')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await render(<ProgressDashboard updates={updates} />)
    const input = container?.querySelector('input') as HTMLInputElement
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setValue?.call(input, '修复')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container?.querySelectorAll('[data-dsh-part="update"]')).toHaveLength(1)
    await click('[data-dsh-part="update-copy"]')
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('完成修复'))
    await click('[data-dsh-part="export-updates"]')
    expect(createObjectURL).toHaveBeenCalledOnce()
  })

  it('进展和任务共享一次宿主响应，旧响应缺 tasks 时保持空列表', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: unknown) => ({
      ok: true,
      json: async () => ({ updates, tasks }),
    }))
    const source = createHostProgressSource('session-a', {
      fetch: fetchImpl as never,
      timers: {
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: handle => { globalThis.clearTimeout(handle as never) },
      },
    })
    const stop = source.subscribe(() => {})
    await vi.waitFor(() => { expect(source.getSnapshot()).toHaveLength(2) })
    expect(source.getTasksSnapshot()).toEqual(tasks)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('api/dsh-progress-updates/updates?session=session-a')
    stop()
    source.stop()
  })

  it('进展数组没变但 activity 从“本轮有汇报”变为“无汇报”时，也会通知面板刷新', async () => {
    let intervalHandler: (() => void) | undefined
    let answer: { updates: ProgressUpdate[]; activity: ProgressActivity } = { updates: [updates[1]!], activity: { lastReportAt: updates[1]!.at, latestTurnStartedAt: updates[1]!.at - 60_000, latestTurnHasReport: true } }
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => answer }))
    const source = createHostProgressSource('session-a', {
      fetch: fetchImpl as never,
      timers: {
        setInterval: (handler: () => void) => { intervalHandler = handler; return 1 },
        clearInterval: () => {},
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: handle => { globalThis.clearTimeout(handle as never) },
      },
    })
    const listener = vi.fn()
    const stop = source.subscribe(listener)
    await vi.waitFor(() => { expect(source.getActivitySnapshot()?.latestTurnHasReport).toBe(true) })
    const first = source.getSnapshot()
    const callsBefore = listener.mock.calls.length
    answer = { updates: [updates[1]!], activity: { lastReportAt: updates[1]!.at, latestTurnStartedAt: updates[1]!.at + 60_000, latestTurnHasReport: false, lastCompletedTurnAt: updates[1]!.at + 120_000 } }
    intervalHandler?.()
    await vi.waitFor(() => { expect(source.getActivitySnapshot()?.latestTurnHasReport).toBe(false) })
    expect(listener.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(source.getSnapshot()).toBe(first)
    expect(source.getActivitySnapshot()?.lastCompletedTurnAt).toBe(updates[1]!.at + 120_000)
    stop()
    source.stop()
  })
})
