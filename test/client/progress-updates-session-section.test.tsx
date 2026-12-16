// @vitest-environment jsdom
/** Session-panel Progress Updates section: empty state, title fallback, expand/collapse, drag-selection protection and Markdown body. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProgressSessionSection } from '../../src/client/features/progress-updates/session-section.tsx'
import type { ProgressActivity, ProgressUpdate } from '../../src/client/features/progress-updates/contracts.ts'
import type { ProgressSnapshotSource } from '../../src/client/features/progress-updates/updates-panel.tsx'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let container: HTMLDivElement | undefined

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount() })
  container?.remove()
  root = undefined
  container = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function sourceOf(updates: readonly ProgressUpdate[], activity?: ProgressActivity): ProgressSnapshotSource {
  return { getSnapshot: () => updates, getActivitySnapshot: activity === undefined ? undefined : () => activity, subscribe: () => () => {} }
}

async function render(updates: readonly ProgressUpdate[], t?: (key: string) => string, activity?: ProgressActivity): Promise<void> {
  const props = t === undefined ? { source: sourceOf(updates, activity) } : { source: sourceOf(updates, activity), t }
  await act(async () => { root!.render(createElement(ProgressSessionSection, props)) })
}

function header(): HTMLButtonElement | null {
  return container?.querySelector<HTMLButtonElement>('[data-dsh-part="session-update-header"]') ?? null
}

function body(): HTMLElement | null {
  return container?.querySelector<HTMLElement>('[data-dsh-part="session-update-body"]') ?? null
}

async function click(element: Element | null): Promise<void> {
  expect(element).not.toBeNull()
  await act(async () => { element!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

describe('会话面板进展分栏', () => {
  it('空快照不渲染分栏', async () => {
    await render([])
    expect(container?.querySelector('[data-dsh-part="session-updates"]')).toBeNull()
    expect(container?.textContent).toBe('')
  })

  it('标题按显式标题、正文首行与顾问反馈回退，并本地化计数', async () => {
    const t = (key: string): string => {
      if (key === 'advisorFeedback') return 'Advisor feedback'
      if (key === 'progressCount') return '{n} total'
      if (key === 'progressCollapse') return 'Collapse'
      return key
    }
    await render([
      { id: 'fallback', message: '正文第一行\n第二行', at: 1 },
      { id: 'explicit', title: '显式标题', message: '正文', at: 2 },
      { id: 'advisor', kind: 'advisor', message: '顾问正文', at: 3 },
    ], t)
    expect(container?.querySelector('[data-dsh-part="session-updates-count"]')?.textContent).toBe('3 total')
    expect(container?.textContent).toContain('Advisor feedback')
    expect(container?.textContent).toContain('显式标题')
    expect(container?.textContent).toContain('正文第一行')
  })

  it('点击标题展开 Markdown 正文，点击正文收起', async () => {
    await render([{ id: 'md', title: 'Markdown 正文', message: '正文有**粗体**与 `代码`。\n\n- 一\n- 二', at: 1 }])
    expect(header()?.getAttribute('aria-expanded')).toBe('false')
    await click(header())
    expect(header()?.getAttribute('aria-expanded')).toBe('true')
    const expandedBody = body()
    expect(expandedBody).not.toBeNull()
    expect(expandedBody!.querySelectorAll('li')).toHaveLength(2)
    expect(expandedBody!.querySelector('[data-dsh-part="md-strong"]')?.textContent).toBe('粗体')
    expect(expandedBody!.querySelector('[data-dsh-part="md-code"]')?.textContent).toBe('代码')
    expect(expandedBody!.textContent).not.toContain('**粗体**')
    await click(expandedBody)
    expect(body()).toBeNull()
  })

  it('后续轮次没有进展汇报时，会话内列表也显示暂无更新而不是只留旧记录', async () => {
    const at = Date.parse('2026-11-26T13:20:00Z')
    await render([{ id: 'one', title: '旧进展', message: '旧任务', at }], undefined, {
      lastReportAt: at, latestTurnStartedAt: at + 60_000, latestTurnHasReport: false, lastCompletedTurnAt: at + 120_000,
    })
    expect(container?.querySelector('[data-dsh-part="session-updates-current-empty"]')?.textContent).toContain('本任务暂无进展更新')
    expect(container?.querySelector('[data-dsh-part="session-updates-last-completed"]')?.textContent).toContain('最近一次任务完成')
  })

  it('拖选正文文字时点击不会收起', async () => {
    await render([{ id: 'select', title: '可复制', message: '选中这段文字', at: 1 }])
    await click(header())
    vi.stubGlobal('getSelection', () => ({ toString: () => '选中这段文字' }))
    await click(body())
    expect(body()).not.toBeNull()
    vi.stubGlobal('getSelection', () => ({ toString: () => '' }))
    await click(body())
    expect(body()).toBeNull()
  })
})