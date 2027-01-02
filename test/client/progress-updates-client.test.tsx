// @vitest-environment jsdom
/** Progress Updates browser half: transcript view registration and rendering across phases, the independent settings section and open-panel button, and the host polling source. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  PANEL_TAB_ID,
  PANEL_TAB_KIND,
  SETTINGS_SECTION_ID,
  SETTINGS_SECTION_ORDER,
  installProgressUpdatesClient,
} from '../../src/client/features/progress-updates/index.ts'
import { ProgressRow, progressOfBlock } from '../../src/client/features/progress-updates/progress-row.tsx'
import { ProgressUpdatesSettingsSection } from '../../src/client/features/progress-updates/settings-section.tsx'
import { PLUGIN_ID } from '../../src/client/common/plugin-style.ts'
import { STYLE_NAME as PROGRESS_STYLE_NAME, installProgressUpdatesStyles } from '../../src/client/features/progress-updates/styles.ts'
import { ProgressUpdatesPanel, ProgressUpdatesTab } from '../../src/client/features/progress-updates/updates-panel.tsx'
import { SeedProviderIcon } from '../../src/client/features/progress-updates/seed-provider-icon.tsx'
import type { ProgressSnapshotSource } from '../../src/client/features/progress-updates/updates-panel.tsx'
import type { ProgressSettingsForm, ProgressUpdatesSettingsValues } from '../../src/client/features/progress-updates/settings-binding.ts'
import type { ReasoningSeedProviderInfo, ReasoningSeedRouteOption } from '../../src/shared/reasoning-seed-models.ts'
import { REASONING_SEED_NAME_MEMORY_KEY } from '../../src/client/features/progress-updates/reasoning-seed-catalog.ts'
import { PROGRESS_UPDATES_PATH, createHostProgressSource } from '../../src/client/features/progress-updates/host-source.ts'
import { PROGRESS_UPDATE_TOOL_NAME } from '../../src/client/features/progress-updates/tool-name.ts'
import { NS_PROGRESS_UPDATES, en, zh } from '../../src/client/features/progress-updates/locales.ts'
import { NOTIFY_USER_TOOL } from '../../src/host/runtime/progress-updates/tool.ts'
import { NUDGE_THRESHOLD, type ProgressUpdate as HostProgressUpdate } from '../../src/host/runtime/progress-updates/store.ts'
import type { ProgressActivity as HostProgressActivity } from '../../src/host/runtime/progress-updates/projection.ts'
import type { ProgressActivity, ProgressUpdate } from '../../src/client/features/progress-updates/contracts.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

interface Registration {
  name: string
  key?: string
  id?: string
  order?: number
  locale?: string
  label?: () => string
  inject?: (...args: unknown[]) => Record<string, unknown>
  component: unknown
}

function makeCtx(services: Record<string, unknown> = {}) {
  const registrations: Registration[] = []
  const disposers: Array<() => void> = []
  /** Slot names requested by the entry: inject and register must point at the same slot. */
  const injects: string[] = []
  /** Recorded optional-service injection; a test can play the moment the service comes online. */
  const pendingInjects: Array<{ deps: readonly string[], callback: (scope: unknown) => void }> = []
  const ctx = {
    effect: (fn: () => unknown) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return () => {}
    },
    get: (name: string) => services[name],
    inject: (deps: readonly string[], callback: (scope: unknown) => void) => {
      pendingInjects.push({ deps, callback })
    },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => (zh as Record<string, string>)[key] ?? key,
    },
    slots: {
      inject: (key: string, callback: () => () => void) => {
        injects.push(key)
        return callback()
      },
      register: (options: Registration, component: unknown) => {
        registrations.push({ ...options, component })
        return () => {}
      },
    },
  }
  return { ctx: ctx as never, registrations, disposers, injects, pendingInjects, services }
}

function registrationOf(registrations: readonly Registration[], name: string): Registration {
  const found = registrations.find((entry) => entry.name === name)
  if (found === undefined) throw new Error(`入口没有注册 ${name}`)
  return found
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const SEED_ROUTE_CATALOG: readonly ReasoningSeedRouteOption[] = [
  { provider: 'deepseek-account', providerName: 'DeepSeek', model: 'deepseek-flash', modelName: 'DeepSeek Flash', family: 'deepseek-v41-flash', legacyDefault: true },
  { provider: 'qoder', providerName: 'Qoder', model: 'DeepSeek-Flash', modelName: 'DeepSeek Flash', family: 'deepseek-v41-flash', legacyDefault: true },
  { provider: 'qoder', providerName: 'Qoder', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
  { provider: 'qoder', providerName: 'Qoder', model: 'GLM-5.4', modelName: 'GLM 5.4', family: 'glm-5.4', legacyDefault: false },
  { provider: 'minimax-code', providerName: 'MiniMax Code', model: 'MiniMax-M4', modelName: 'MiniMax M4', family: 'minimax-m4', legacyDefault: true },
  { provider: 'codearts', providerName: '华为云 CodeArts（码道）', model: 'deepseek-v4.1-flash', modelName: 'DeepSeek V4.1 Flash', family: 'deepseek-v41-flash', legacyDefault: false },
]

/** Provider groups start collapsed; expand one synchronously so its rows can be queried. */
function expandSeedGroup(provider: string): void {
  const expand = container.querySelector<HTMLButtonElement>(
    `[data-dsh-part="settings-reasoning-seed-provider-expand"][data-provider="${provider}"]`,
  )
  if (expand === null || expand.getAttribute('aria-expanded') === 'true') return
  act(() => { expand.click() })
}

function seedRouteButton(provider: string, model: string): HTMLButtonElement {
  expandSeedGroup(provider)
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-route"]'))
    .find((candidate) => candidate.dataset.provider === provider && candidate.dataset.model === model)
  if (button === undefined) throw new Error(`missing seed route ${provider}/${model}`)
  return button
}

function argsOf(fields: Record<string, string>): { text: (key: string) => string | undefined } {
  return { text: (key) => fields[key] }
}

function fakeForm(value: Partial<ProgressUpdatesSettingsValues>): ProgressSettingsForm & { writes: Array<[string, unknown]> } {
  const writes: Array<[string, unknown]> = []
  let snapshot = {
    status: 'ready' as const,
    value,
    base: undefined,
    user: undefined,
    revision: 1,
    writable: true,
  }
  const listeners = new Set<() => void>()
  return {
    writes,
    getSnapshot: () => snapshot as never,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async (field, next) => {
      writes.push([field, next])
      snapshot = { ...snapshot, value: { ...snapshot.value, [field]: next } }
      for (const listener of Array.from(listeners)) listener()
      return true
    },
    dispose: () => { listeners.clear() },
  }
}

describe('A. 对话流里的进展行', () => {
  /** Inject key and register name must be the SAME slot; the fake inject ignores its key, so both must be asserted. */
  it('申请与注册落在同一个 tool.call.toolview 槽位上', async () => {
    const harness = makeCtx()
    await act(async () => { installProgressUpdatesClient(harness.ctx) })

    const row = registrationOf(harness.registrations, 'tool.call.toolview')
    expect(harness.injects).toContain('tool.call.toolview')
    expect(row.name).toBe('tool.call.toolview')
    expect(row.key).toBe(PROGRESS_UPDATE_TOOL_NAME)
  })

  it('注册在 tool.call.toolview 上，key 是工具名 progress_update', () => {
    const { ctx, registrations } = makeCtx()
    installProgressUpdatesClient(ctx)
    const row = registrationOf(registrations, 'tool.call.toolview')
    expect(row.name).toBe('tool.call.toolview')
    expect(row.key).toBe('progress_update')
    expect(row.key).toBe(PROGRESS_UPDATE_TOOL_NAME)
    expect(row.component).toBe(ProgressRow)
    expect(row.locale).toBe(NS_PROGRESS_UPDATES)
  })

  it('工具名常量与宿主侧逐字相同（冻结契约）', () => {
    expect(PROGRESS_UPDATE_TOOL_NAME).toBe(NOTIFY_USER_TOOL)
  })

  it('已结算的进展行渲染出这次调用的标题与状态词', async () => {
    const block = {
      kind: 'tool-result',
      callId: 'call-1',
      name: PROGRESS_UPDATE_TOOL_NAME,
      args: argsOf({ title: '读取仓库结构', message: '已读完 packages 目录。' }),
      isError: false,
    }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    expect(container.querySelector('[data-dsh-part="progress-row-title"]')?.textContent).toBe('读取仓库结构')
    expect(container.querySelector('[data-dsh-part="progress-row-state"]')?.textContent).toBe(zh.rowDone)
    expect(container.querySelector('[data-dsh-part="progress-row"]')?.getAttribute('data-state')).toBe('done')
  })

  it('参数还在流式生成（preparing）时用已到达的前缀显示标题，状态是进行中', async () => {
    const block = { phase: 'preparing', callId: 'call-2', name: PROGRESS_UPDATE_TOOL_NAME, args: argsOf({ title: '正在读仓库' }) }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    expect(container.querySelector('[data-dsh-part="progress-row-title"]')?.textContent).toBe('正在读仓库')
    expect(container.querySelector('[data-dsh-part="progress-row-state"]')?.textContent).toBe(zh.rowRunning)
  })

  it('参数已完整但结果未到时从 argsRaw 里读标题', async () => {
    const block = {
      phase: 'start',
      callId: 'call-3',
      name: PROGRESS_UPDATE_TOOL_NAME,
      args: argsOf({}),
      argsRaw: JSON.stringify({ title: '准备跑测试', message: '先跑 typecheck。' }),
    }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    expect(container.querySelector('[data-dsh-part="progress-row-title"]')?.textContent).toBe('准备跑测试')
  })

  it('点标题展开正文，再点收起', async () => {
    const block = {
      kind: 'tool-result',
      callId: 'call-4',
      name: PROGRESS_UPDATE_TOOL_NAME,
      args: argsOf({ title: '运行测试', message: '第一行\n第二行' }),
      isError: false,
    }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    const header = container.querySelector('[data-dsh-part="progress-row-header"]')!
    await act(async () => { (header as HTMLElement).click() })
    expect(container.querySelector('[data-dsh-part="progress-row-message"]')?.textContent).toBe('第一行\n第二行')
    await act(async () => { (header as HTMLElement).click() })
    expect(container.querySelector('[data-dsh-part="progress-row-message"]')).toBeNull()
  })

  it('失败的调用把状态词换成「未发出」，英文座位全程英文', async () => {
    const block = { kind: 'tool-result', callId: 'call-5', name: PROGRESS_UPDATE_TOOL_NAME, args: argsOf({ title: 'Run tests' }), isError: true }
    const t = (key: string): string => (en as Record<string, string>)[key] ?? key
    await act(async () => root.render(createElement(ProgressRow, { block, t } as never)))
    expect(container.querySelector('[data-dsh-part="progress-row-state"]')?.textContent).toBe(en.rowError)
    expect(container.querySelector('[data-dsh-part="progress-row-header"]')?.getAttribute('aria-label')).toBe(en.rowExpand)
  })

  /** The transcript's main form uses the same Markdown renderer as the panel, so both views look alike. */
  it('对话流展开的正文按 Markdown 渲染，不再原样显示星号与管道符', async () => {
    const block = {
      kind: 'tool-result',
      callId: 'call-6',
      name: PROGRESS_UPDATE_TOOL_NAME,
      args: argsOf({
        title: '带表格的进展',
        message: '这一段是**粗体**。\n\n| 列 | 值 |\n| --- | --- |\n| a | 1 |',
      }),
      isError: false,
    }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    const header = container.querySelector('[data-dsh-part="progress-row-header"]')!
    await act(async () => { (header as HTMLElement).click() })
    const body = container.querySelector('[data-dsh-part="progress-row-message"]')!
    expect(body.querySelector('[data-dsh-part="md-strong"]')?.textContent).toBe('粗体')
    expect(body.querySelector('table[data-dsh-part="md-table"]')).not.toBeNull()
    expect(body.textContent).not.toContain('**粗体**')
    expect(body.textContent).not.toContain('| 列 | 值 |')
  })

  it('标题缺省时退回正文首行，两个参数都缺时只有空正文', () => {
    expect(progressOfBlock({ args: argsOf({ message: '只有正文\n第二行' }) })).toEqual({ message: '只有正文\n第二行' })
    expect(progressOfBlock({ args: argsOf({}) })).toEqual({ message: '' })
  })

  /** The progress row matches the official tool row's 36px min-height and 6px padding, so it does not look cramped on one timeline. */
  it('标题行与官方工具行等高：最小高 36px、上下 6px 内边距', async () => {
    const block = { kind: 'tool-result', callId: 'c-h', name: PROGRESS_UPDATE_TOOL_NAME, args: argsOf({ title: '标题', message: '正文' }) }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    const header = container.querySelector<HTMLElement>('[data-dsh-part="progress-row-header"]')!
    expect(header.style.minHeight).toBe('36px')
    expect(header.style.paddingTop).toBe('6px')
    expect(header.style.paddingBottom).toBe('6px')
    expect(header.style.paddingLeft).toBe('0px')
    expect(header.style.paddingRight).toBe('0px')
    expect(container.querySelector<HTMLElement>('[data-dsh-part="progress-row-title"]')!.style.fontSize).toBe('13px')
  })
})

async function openSettingsGroup(part: 'cache' | 'execution' | 'tools'): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(`[data-dsh-part="settings-${part}-configure"]`)
  expect(button).not.toBeNull()
  await act(async () => { button!.click() })
}

async function openProgressSettings(): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-progress-configure"]')
  expect(button).not.toBeNull()
  await act(async () => { button!.click() })
}

describe('B. 设置页：独立一格，全部设置卡片与按钮交互', () => {
  it('注册成独立的一格：id 是 progress-updates，order 与订阅服务那格不冲突', () => {
    const { ctx, registrations } = makeCtx({ sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab: vi.fn() } })
    installProgressUpdatesClient(ctx)
    const sections = registrations.filter((entry) => entry.name === 'settings.section')
    expect(sections).toHaveLength(1)
    expect(sections[0]!.id).toBe(SETTINGS_SECTION_ID)
    expect(sections[0]!.id).not.toBe('subscription-hub')
    expect(sections[0]!.order).toBe(SETTINGS_SECTION_ORDER)
    expect(SETTINGS_SECTION_ORDER).toBe(150)
    expect(sections[0]!.label?.()).toBe(zh.navTitle)
    expect(sections[0]!.locale).toBe(NS_PROGRESS_UPDATES)
  })

  it('主列表只保留分组入口，进展更新相关控件全部进入二级页', async () => {
    const form = fakeForm({ progressUpdates: false, progressUpdatesNudgeThreshold: 8 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    expect(container.querySelector('[data-dsh-part="settings-row-progress-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-scaffolding-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-context-inspector-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-cache-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-execution-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-tools-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-reasoning-seed"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-advisor"]')).not.toBeNull()
    for (const moved of [
      'settings-row-enabled', 'settings-row-threshold', 'settings-row-language', 'settings-row-panel',
      'settings-switch', 'settings-threshold', 'settings-language', 'settings-open',
      'settings-row-cache-warmup', 'settings-row-cache-warmup-all-providers', 'settings-row-retrieval', 'settings-row-cache-wait-warmup',
      'settings-row-idle-cache-warmup',
      'settings-row-compact-threshold', 'settings-row-cache-affinity', 'settings-row-kimi-speed-affinity',
      'settings-row-deepseek-v41-flash-optimization', 'settings-row-open-models-optimization',
      'settings-row-open-models-state-anchor', 'settings-row-scaffolding-mode',
      'settings-row-runtime-meter', 'settings-row-polling-loop-guard', 'settings-row-plan-mode-pipeline',
      'settings-row-dispatch-execution-guard', 'settings-row-tool-runaway-guard',
      'settings-row-team-policy-cache-guard', 'settings-row-media-tools',
    ]) expect(container.querySelector(`[data-dsh-part="${moved}"]`)).toBeNull()
    expect(container.textContent).toContain(zh.settingsProgressGroupNote)
    expect(container.textContent).toContain(zh.settingsCacheGroupName)
    expect(container.textContent).toContain(zh.settingsExecutionGroupName)
    expect(container.textContent).toContain(zh.settingsToolsGroupName)
    expect(container.textContent).toContain(zh.settingsReasoningSeedName)
    expect(container.textContent).toContain(zh.settingsAdvisorEnabledName)
    expect(container.textContent).toContain(zh.settingsHint)
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(10)
    expect(container.querySelectorAll('.dsh-progress-card [role="switch"]')).toHaveLength(0)

    await openProgressSettings()
    expect(container.querySelector('[data-dsh-part="settings-progress-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(4)
    expect(container.querySelector('[data-dsh-part="settings-row-enabled"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-threshold"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-language"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-panel"]')).not.toBeNull()
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-switch"]')?.getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector<HTMLInputElement>('[data-dsh-part="settings-threshold"]')?.value).toBe('8')
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-progress-back"]')!.click() })
    expect(container.querySelector('[data-dsh-part="settings-row-progress-group"]')).not.toBeNull()
  })

  it('三个分类入口分别打开对应二级页并可返回', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))

    await openSettingsGroup('cache')
    expect(container.querySelector('[data-dsh-part="settings-cache-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(18)
    expect(container.querySelector('[data-dsh-part="settings-row-rolling-compaction"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-compact-decision-mode"]')).not.toBeNull()
    expect(container.textContent).toContain(zh.settingsCacheGroupNote)
    expect(container.querySelector('[data-dsh-part="settings-row-cache-warmup"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-deepseek-v41-flash-optimization"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-open-models-optimization"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-open-models-state-anchor"]')).not.toBeNull()
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-back"]')!.click() })
    expect(container.querySelector('[data-dsh-part="settings-row-cache-group"]')).not.toBeNull()

    await openSettingsGroup('execution')
    expect(container.querySelector('[data-dsh-part="settings-execution-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(7)
    expect(container.querySelector('[data-dsh-part="settings-row-plan-mode-pipeline"]')).not.toBeNull()
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-execution-back"]')!.click() })

    await openSettingsGroup('tools')
    expect(container.querySelector('[data-dsh-part="settings-tools-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(2)
    expect(container.querySelector('[data-dsh-part="settings-row-team-policy-cache-guard"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-media-tools"]')).not.toBeNull()
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-tools-back"]')!.click() })
    expect(container.querySelector('[data-dsh-part="settings-row-tools-group"]')).not.toBeNull()
  })

  it('点击一级设置行的文字或空白区域也能进入二级页', async () => {
    const form = fakeForm({ progressUpdates: true, cacheWarmup: false, scaffoldingMode: 'minimal' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))

    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.dsh-progress-card[data-nav]'))
    expect(rows).toHaveLength(10)
    expect(rows.every((row) => row.tagName === 'BUTTON' && row.type === 'button')).toBe(true)
    expect(rows.every((row) => row.querySelectorAll('button').length === 0)).toBe(true)

    const cacheRow = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-row-cache-group"]')!
    await act(async () => { cacheRow.querySelector<HTMLElement>('.dsh-progress-card-copy')!.click() })
    expect(container.querySelector('[data-dsh-part="settings-cache-detail"]')).not.toBeNull()
  })

  it('二级页沿用一级页的紧凑行距和图标但不加外框', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))

    const pages = [
      ['progress', 'settings-row-progress-group'],
      ['advisor', 'settings-row-advisor'],
      ['prompt-injection', 'settings-row-prompt-injection'],
      ['cache', 'settings-row-cache-group'],
      ['execution', 'settings-row-execution-group'],
      ['scaffolding', 'settings-row-scaffolding-group'],
      ['tools', 'settings-row-tools-group'],
    ] as const

    for (const [page, rowPart] of pages) {
      const row = container.querySelector<HTMLButtonElement>(`[data-dsh-part="${rowPart}"]`)!
      await act(async () => { row.click() })
      const detail = container.querySelector(`[data-dsh-part="settings-${page}-detail"]`)!
      expect(detail, page).not.toBeNull()

      const lists = detail.querySelectorAll('.dsh-progress-cards-detail')
      expect(lists, page).toHaveLength(1)
      expect(detail.querySelector('.dsh-progress-cards-grouped'), page).toBeNull()
      const rows = Array.from(lists[0]!.children).filter((child) => child.classList.contains('dsh-progress-card'))
      expect(rows.length, page).toBeGreaterThan(0)
      for (const card of rows) {
        const tile = card.querySelector<HTMLElement>('.dsh-progress-brand-tile')!
        expect(tile.style.width, page).toBe('32px')
        expect(tile.style.height, page).toBe('32px')
      }

      await act(async () => {
        container.querySelector<HTMLButtonElement>(`[data-dsh-part="settings-${page}-back"]`)!.click()
      })
      expect(container.querySelector(`[data-dsh-part="${rowPart}"]`)).not.toBeNull()
    }
  })

  it('主列表按分组展示状态标签，搜索能命中二级页里的设置名', async () => {
    const form = fakeForm({ progressUpdates: false, cacheWarmup: false, scaffoldingMode: 'minimal' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    const chipsOf = (part: string): string[] => Array.from(
      container.querySelectorAll(`[data-dsh-part="${part}"] .dsh-progress-chip`),
      (node) => node.textContent ?? '',
    )
    expect(chipsOf('settings-row-progress-group')).toEqual([zh.settingsStatusOff])
    expect(chipsOf('settings-row-scaffolding-group')).toEqual([zh.settingsScaffoldingChipMinimal])
    // This config turns off warmup, and idle warmup and batch pruning default off.
    expect(chipsOf('settings-row-cache-group')).toEqual([zh.settingsStatusCount.replace('{on}', '11').replace('{total}', '14')])
    expect(chipsOf('settings-row-reasoning-seed')).toContain(zh.settingsStatusExperimental)
    expect(container.querySelector('[data-dsh-part="settings-section-interaction"] [data-dsh-part="settings-row-advisor"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-section-runtime"] [data-dsh-part="settings-row-execution-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-section-models"] [data-dsh-part="settings-row-tools-group"]')).not.toBeNull()
    expect(container.querySelector('.dsh-progress-card-feature')?.getAttribute('data-dsh-part')).toBe('settings-row-context-inspector-group')

    const search = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-search"]')!
    const type = async (text: string): Promise<void> => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, text)
        search.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await type(zh.settingsCompactThresholdName)
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(1)
    expect(container.querySelector('[data-dsh-part="settings-row-cache-group"] .dsh-progress-card-match')?.textContent)
      .toContain(zh.settingsCompactThresholdName)
    await type(zh.settingsCompactOnModelRequestName)
    expect(container.querySelector('[data-dsh-part="settings-row-cache-group"] .dsh-progress-card-match')?.textContent)
      .toContain(zh.settingsCompactOnModelRequestName)
    await type('zz-no-such-setting')
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(0)
    expect(container.querySelector('[data-dsh-part="settings-search-empty"]')?.textContent).toBe(zh.settingsSearchEmpty)
    await type('')
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(10)
  })

  it('顾问配置通过二级页进入，全局开关在二级页内，返回后主列表恢复', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    expect(container.querySelector('[data-dsh-part="settings-advisor-detail"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-switch"]')).toBeNull()

    const row = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-row-advisor"]')!
    expect(row.tagName).toBe('BUTTON')
    expect(row.getAttribute('aria-label')).toBe(`${zh.settingsAdvisorEnabledName} · ${zh.settingsAdvisorConfigure}`)
    expect(row.querySelector('[data-dsh-part="settings-advisor-configure"]')).not.toBeNull()
    await act(async () => { row.click() })

    expect(container.querySelector('[data-dsh-part="settings-advisor-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(7)
    expect(container.textContent).toContain(zh.settingsAdvisorDetailHint)
    expect(container.querySelector('[data-dsh-part="settings-advisor-feature-switch"]')!.getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[data-dsh-part="settings-advisor-switch"]')!.getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[data-dsh-part="settings-advisor-budget"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-output"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-context"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-timeout"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-retry"]')).not.toBeNull()

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-back"]')!.click()
    })

    expect(container.querySelector('[data-dsh-part="settings-advisor-detail"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-advisor"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-switch"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-configure"]')).not.toBeNull()
  })

  it('缺省配置默认启用 CodeArts 的 DeepSeek V4.1 Flash 示范，并可显式关闭', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    const row = container.querySelector('[data-dsh-part="settings-row-reasoning-seed"]')
    expect(row?.getAttribute('data-enabled')).toBe('true')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    const codearts = seedRouteButton('codearts', 'deepseek-v4.1-flash')
    const deepseek = seedRouteButton('deepseek-account', 'deepseek-flash')
    expect(codearts.getAttribute('aria-checked')).toBe('true')
    expect(deepseek.getAttribute('aria-checked')).toBe('false')

    await act(async () => { codearts.click() })
    expect(form.writes).toContainEqual(['reasoningSeedTargets', []])
    expect(codearts.getAttribute('aria-checked')).toBe('false')
  })

  it('精简思考示范通过二级页按供应商模型勾选具体路线', async () => {
    const form = fakeForm({ progressUpdates: true, reasoningSeedTargets: [] })
    const load = vi.fn(async () => SEED_ROUTE_CATALOG)
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: load,
    } as never)))
    expect(container.querySelector('[data-dsh-part="settings-reasoning-seed-route"]')).toBeNull()

    const configure = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!
    await act(async () => { configure.click() })
    expect(load).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-dsh-part="settings-reasoning-seed-detail"]')).not.toBeNull()
    expect(container.textContent).toContain('Qoder')
    expect(container.textContent).toContain('MiniMax Code')

    const deepseek = seedRouteButton('deepseek-account', 'deepseek-flash')
    const qoderDeepseek = seedRouteButton('qoder', 'DeepSeek-Flash')
    const qoderM4 = seedRouteButton('qoder', 'MiniMax-M4')
    const qoderGlm = seedRouteButton('qoder', 'GLM-5.4')
    expect(deepseek.getAttribute('aria-checked')).toBe('false')
    expect(qoderGlm.getAttribute('aria-checked')).toBe('false')

    await act(async () => { deepseek.click() })
    expect(form.writes).toContainEqual(['reasoningSeedTargets', [
      { provider: 'deepseek-account', model: 'deepseek-flash' },
    ]])
    expect(deepseek.getAttribute('aria-checked')).toBe('true')

    await act(async () => { qoderM4.click() })
    expect(form.writes).toContainEqual(['reasoningSeedTargets', [
      { provider: 'deepseek-account', model: 'deepseek-flash' },
      { provider: 'qoder', model: 'MiniMax-M4' },
    ]])

    await act(async () => { deepseek.click() })
    expect(form.writes).toContainEqual(['reasoningSeedTargets', [
      { provider: 'qoder', model: 'MiniMax-M4' },
    ]])
    expect(deepseek.getAttribute('aria-checked')).toBe('false')
    expect(qoderDeepseek.getAttribute('aria-checked')).toBe('false')
    expect(qoderM4.getAttribute('aria-checked')).toBe('true')

    await act(async () => { qoderGlm.click() })
    expect(form.writes).toContainEqual(['reasoningSeedTargets', [
      { provider: 'qoder', model: 'MiniMax-M4' },
      { provider: 'qoder', model: 'GLM-5.4' },
    ]])
    expect(qoderGlm.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-back"]')!.click()
    })
    expect(container.querySelector('[data-dsh-part="settings-reasoning-seed-detail"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-reasoning-seed"]')).not.toBeNull()
  })

  it('先展示已返回路线，慢目录完成后补齐', async () => {
    const form = fakeForm({ progressUpdates: true, reasoningSeedTargets: [] })
    let finish!: (routes: readonly ReasoningSeedRouteOption[]) => void
    const loading = new Promise<readonly ReasoningSeedRouteOption[]>((resolve) => { finish = resolve })
    const load = vi.fn(async (options?: {
      readonly onRoutes?: (routes: readonly ReasoningSeedRouteOption[]) => void
    }) => {
      options?.onRoutes?.(SEED_ROUTE_CATALOG.filter((route) => route.provider === 'qoder'))
      return loading
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: load,
    } as never)))

    const configure = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!
    await act(async () => {
      configure.click()
      await Promise.resolve()
    })
    expect(seedRouteButton('qoder', 'MiniMax-M4').getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[data-provider="deepseek-account"]')).toBeNull()
    expect(container.textContent).toContain(zh.settingsReasoningSeedCatalogLoading)

    await act(async () => {
      finish(SEED_ROUTE_CATALOG)
      await loading
    })
    expect(seedRouteButton('deepseek-account', 'deepseek-flash').getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).not.toContain(zh.settingsReasoningSeedCatalogLoading)
  })

  it('慢目录尚未返回时切换快路线仍保留已选的慢路线', async () => {
    const form = fakeForm({
      progressUpdates: true,
      reasoningSeedTargets: [
        { provider: 'qoder', model: 'MiniMax-M4' },
        { provider: 'deepseek-account', model: 'deepseek-flash' },
      ],
    })
    let finish!: (routes: readonly ReasoningSeedRouteOption[]) => void
    const loading = new Promise<readonly ReasoningSeedRouteOption[]>((resolve) => { finish = resolve })
    const load = vi.fn(async (options?: {
      readonly onRoutes?: (routes: readonly ReasoningSeedRouteOption[]) => void
    }) => {
      options?.onRoutes?.(SEED_ROUTE_CATALOG.filter((route) => route.provider === 'qoder'))
      return loading
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: load,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
      await Promise.resolve()
    })

    const fast = seedRouteButton('qoder', 'MiniMax-M4')
    expandSeedGroup('deepseek-account')
    const slow = container.querySelector<HTMLButtonElement>(
      '[data-dsh-part="settings-reasoning-seed-route-extra"][data-provider="deepseek-account"]',
    )!
    expect(fast.getAttribute('aria-checked')).toBe('true')
    expect(slow.getAttribute('aria-checked')).toBe('true')
    await act(async () => { fast.click() })
    expect(form.writes.at(-1)).toEqual([
      'reasoningSeedTargets',
      [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    ])

    await act(async () => {
      finish(SEED_ROUTE_CATALOG)
      await loading
    })
    expect(seedRouteButton('qoder', 'MiniMax-M4').getAttribute('aria-checked')).toBe('false')
    expect(seedRouteButton('deepseek-account', 'deepseek-flash').getAttribute('aria-checked')).toBe('true')
    expect(form.writes.at(-1)).toEqual([
      'reasoningSeedTargets',
      [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    ])
  })

  it('已关闭供应商的已保存路线按真实名称归组、标注未启用，并可直接移除', async () => {
    localStorage.removeItem(REASONING_SEED_NAME_MEMORY_KEY)
    const form = fakeForm({
      progressUpdates: true,
      reasoningSeedTargets: [
        { provider: 'workbuddy-subscription', model: 'deepseek-v4.1-flash' },
        { provider: 'qoder', model: 'MiniMax-M4' },
      ],
    })
    const providers: readonly ReasoningSeedProviderInfo[] = [
      { id: 'qoder', name: 'Qoder', state: 'ready' },
      { id: 'workbuddy-subscription', name: 'WorkBuddy（CodeBuddy 订阅）', state: 'disabled' },
    ]
    const load = vi.fn(async (options?: {
      readonly onProviders?: (providers: readonly ReasoningSeedProviderInfo[]) => void
    }) => {
      options?.onProviders?.(providers)
      return SEED_ROUTE_CATALOG.filter((route) => route.provider === 'qoder')
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: load,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })

    const group = container.querySelector('[data-dsh-part="settings-reasoning-seed-provider-workbuddy-subscription"]')!
    expect(group.getAttribute('data-state')).toBe('disabled')
    expect(group.querySelector('.dsh-hub-brand-tile svg, .dsh-hub-brand-tile img')).not.toBeNull()
    expect(group.textContent).toContain('WorkBuddy（CodeBuddy 订阅）')
    expect(group.querySelector('[data-dsh-part="settings-reasoning-seed-provider-state"]')?.textContent)
      .toBe(zh.settingsReasoningSeedStateDisabled)
    expect(container.textContent).not.toContain('?')
    expandSeedGroup('workbuddy-subscription')
    const saved = group.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-route-extra"]')!
    expect(saved.getAttribute('aria-checked')).toBe('true')
    expect(saved.dataset.model).toBe('deepseek-v4.1-flash')

    await act(async () => { saved.click() })
    expect(form.writes.at(-1)).toEqual(['reasoningSeedTargets', [{ provider: 'qoder', model: 'MiniMax-M4' }]])
  })

  it('供应商关闭后仍按浏览器记住的名称显示已保存路线', async () => {
    localStorage.removeItem(REASONING_SEED_NAME_MEMORY_KEY)
    const form = fakeForm({
      progressUpdates: true,
      reasoningSeedTargets: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      key: 'after-disable',
      openPanel: vi.fn(),
      close: vi.fn(),
      settings: form,
      loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG.filter((route) => route.provider !== 'deepseek-account'),
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    const group = container.querySelector('[data-dsh-part="settings-reasoning-seed-provider-deepseek-account"]')!
    expect(group.getAttribute('data-state')).toBe('unlisted')
    expect(group.querySelector('.dsh-progress-card-name')?.textContent).toBe('DeepSeek')
    expect(group.querySelector('.dsh-progress-brand-tile svg')).not.toBeNull()
    expect(group.querySelector('.dsh-progress-seed-provider-mark')).toBeNull()
    expandSeedGroup('deepseek-account')
    const saved = group.querySelector('[data-dsh-part="settings-reasoning-seed-route-extra"]')!
    expect(saved.textContent).toContain('DeepSeek Flash')
    expect(saved.textContent).toContain('deepseek-flash')
    localStorage.removeItem(REASONING_SEED_NAME_MEMORY_KEY)
  })

  it('供应商分组默认收起，点击标题展开或收起模型列表', async () => {
    const form = fakeForm({ progressUpdates: true, reasoningSeedTargets: [{ provider: 'qoder', model: 'MiniMax-M4' }] })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    expect(container.querySelector('[data-dsh-part="settings-reasoning-seed-route"]')).toBeNull()
    const group = container.querySelector('[data-dsh-part="settings-reasoning-seed-provider-qoder"]')!
    // The collapsed header still tells how many routes are on.
    expect(group.textContent).toContain(zh.settingsReasoningSeedGroupCount.replace('{on}', '1').replace('{total}', '3'))
    const expand = group.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-provider-expand"]')!
    expect(expand.getAttribute('aria-expanded')).toBe('false')

    await act(async () => { expand.click() })
    expect(expand.getAttribute('aria-expanded')).toBe('true')
    const routes = group.querySelectorAll('[data-dsh-part="settings-reasoning-seed-route"]')
    expect(routes).toHaveLength(3)
    expect(document.getElementById(expand.getAttribute('aria-controls')!)).not.toBeNull()
    // Other providers stay collapsed.
    expect(container.querySelector('[data-dsh-part="settings-reasoning-seed-route"][data-provider="minimax-code"]')).toBeNull()

    await act(async () => { expand.click() })
    expect(expand.getAttribute('aria-expanded')).toBe('false')
    expect(group.querySelector('[data-dsh-part="settings-reasoning-seed-route"]')).toBeNull()
  })

  it('按供应商批量开关，并可一键全部关闭', async () => {
    const form = fakeForm({
      progressUpdates: true,
      reasoningSeedTargets: [{ provider: 'qoder', model: 'MiniMax-M4' }],
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    const qoderToggle = container.querySelector<HTMLButtonElement>(
      '[data-dsh-part="settings-reasoning-seed-provider-toggle"][data-provider="qoder"]',
    )!
    expect(qoderToggle.textContent).toBe(zh.settingsReasoningSeedGroupEnableAll)
    await act(async () => { qoderToggle.click() })
    expect(form.writes.at(-1)).toEqual(['reasoningSeedTargets', [
      { provider: 'qoder', model: 'DeepSeek-Flash' },
      { provider: 'qoder', model: 'MiniMax-M4' },
      { provider: 'qoder', model: 'GLM-5.4' },
    ]])
    expect(qoderToggle.textContent).toBe(zh.settingsReasoningSeedGroupDisableAll)
    // Single-route providers get no group toggle; the row switch is enough.
    expect(container.querySelector('[data-dsh-part="settings-reasoning-seed-provider-toggle"][data-provider="codearts"]')).toBeNull()

    const summary = container.querySelector('[data-dsh-part="settings-reasoning-seed-summary"]')!
    expect(summary.textContent).toContain(zh.settingsReasoningSeedSummary.replace('{n}', '3'))
    const clear = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-clear"]')!
    await act(async () => { clear.click() })
    expect(form.writes.at(-1)).toEqual(['reasoningSeedTargets', []])
    expect(summary.textContent).toContain(zh.settingsReasoningSeedSummaryNone)
    expect(clear.disabled).toBe(true)
  })

  it('新字段缺键时按旧开关回显，首次勾选即由具体路线接管', async () => {
    const form = fakeForm({
      progressUpdates: true,
      deepseekV41FlashReasoningSeed: true,
      minimaxM4ReasoningSeed: true,
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    const deepseek = seedRouteButton('deepseek-account', 'deepseek-flash')
    const qoderDeepseek = seedRouteButton('qoder', 'DeepSeek-Flash')
    const qoderM4 = seedRouteButton('qoder', 'MiniMax-M4')
    const qoderGlm = seedRouteButton('qoder', 'GLM-5.4')
    const minimaxM4 = seedRouteButton('minimax-code', 'MiniMax-M4')
    expect(deepseek.getAttribute('aria-checked')).toBe('true')
    expect(qoderDeepseek.getAttribute('aria-checked')).toBe('true')
    expect(qoderM4.getAttribute('aria-checked')).toBe('true')
    expect(qoderGlm.getAttribute('aria-checked')).toBe('false')
    expect(seedRouteButton('codearts', 'deepseek-v4.1-flash').getAttribute('aria-checked')).toBe('false')
    expect(minimaxM4.getAttribute('aria-checked')).toBe('true')

    await act(async () => { deepseek.click() })
    expect(form.writes).toContainEqual(['reasoningSeedTargets', [
      { provider: 'qoder', model: 'DeepSeek-Flash' },
      { provider: 'qoder', model: 'MiniMax-M4' },
      { provider: 'minimax-code', model: 'MiniMax-M4' },
    ]])
  })

  it('精简思考示范路线开关与返回按钮不把填充底色 token 当文字色，避免暗色皮肤点不亮', () => {
    installProgressUpdatesStyles()
    const style = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${PLUGIN_ID}/${PROGRESS_STYLE_NAME}"]`)
    const css = style?.textContent ?? ''
    const selectedRule = css.match(/\.dsh-progress-seed-route\[aria-checked=true\] \.dsh-progress-seed-toggle\{[^}]+\}/)?.[0] ?? ''
    expect(selectedRule).toContain('background:var(--dsw-alias-button-info-fill')
    expect(selectedRule).not.toMatch(/(^|[{;])color:/)
    const nameRule = css.match(/\.dsh-progress-seed-route\{[^}]+\}/)?.[0] ?? ''
    expect(nameRule).toContain('color:var(--dsw-alias-label-primary')
    const backRule = css.match(/\.dsh-progress-detail-back\{[^}]+\}/)?.[0] ?? ''
    expect(backRule).not.toContain('color:var(--dsw-alias-button-info-fill')
    expect(backRule).toContain('color:var(--dsw-alias-label-secondary')
  })

  it('精简思考示范二级页在保存被拒或配置不可写时直接展示错误提示', async () => {
    const writableSnapshot = {
      status: 'ready' as const,
      writable: true,
      base: {},
      user: { progressUpdates: true },
      value: { progressUpdates: true },
      revision: 1,
    }
    const rejectingForm: ProgressSettingsForm = {
      subscribe: () => () => undefined,
      getSnapshot: () => writableSnapshot,
      set: async () => false,
      dispose: () => undefined,
    }
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: rejectingForm, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    const route = seedRouteButton('deepseek-account', 'deepseek-flash')
    await act(async () => {
      route.click()
      await Promise.resolve()
    })
    const alert = container.querySelector('[data-dsh-part="settings-reasoning-seed-error"]')
    expect(alert?.getAttribute('role')).toBe('alert')
    expect(alert?.textContent).toContain(zh.settingsSaveFailed)

    const readonlySnapshot = {
      status: 'ready' as const,
      writable: false,
      base: {},
      user: { progressUpdates: true },
      value: { progressUpdates: true },
      revision: 2,
    }
    const readonlyForm: ProgressSettingsForm = {
      subscribe: () => () => undefined,
      getSnapshot: () => readonlySnapshot,
      set: async () => false,
      dispose: () => undefined,
    }
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      key: 'readonly', openPanel: vi.fn(), close: vi.fn(), settings: readonlyForm, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    const readonlyAlert = container.querySelector('[data-dsh-part="settings-reasoning-seed-error"]')
    expect(readonlyAlert?.getAttribute('role')).toBe('alert')
    expect(readonlyAlert?.textContent).toContain(zh.settingsUnavailable)
  })

  it('顾问设置行写入的是本插件 Config 的 advisor 字段', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-configure"]')!.click()
    })
    const featureToggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-feature-switch"]')!
    expect(featureToggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { featureToggle.click() })
    expect(form.writes).toContainEqual(['advisorFeatureEnabled', false])
    expect(featureToggle.getAttribute('aria-checked')).toBe('false')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => { toggle.click() })
    expect(form.writes).toContainEqual(['advisorEnabled', true])
    const budget = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-advisor-budget"]')!
    expect(budget.value).toBe('1000000')
    const retries = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-advisor-retry"]')!
    expect(retries.value).toBe('1')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(budget, '500000')
      budget.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(form.writes).toContainEqual(['advisorSessionTokenBudget', 500000])
  })

  it('顾问数字字段超出范围时不写入宿主', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-configure"]')!.click()
    })
    const output = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-advisor-output"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(output, '12')
      output.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // 256 is the host schema's lower bound; 12 must stay in the input without committing.
    expect(form.writes.some(([field]) => field === 'advisorMaxTokens')).toBe(false)
    expect(output.value).toBe('12')
  })

  it('点「打开进展面板」真的调用了 openTab（vi.fn + 真实 click）', async () => {
    const openTab = vi.fn()
    const close = vi.fn()
    const { ctx, registrations } = makeCtx({ sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab } })
    installProgressUpdatesClient(ctx)
    const section = registrationOf(registrations, 'settings.section')
    const face = section.inject?.() as { openPanel: () => void }
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: face.openPanel, close, settings: fakeForm({ progressUpdates: true }),
    } as never)))
    await openProgressSettings()
    const button = container.querySelector<HTMLElement>('[data-dsh-part="settings-open"]')!
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(openTab).toHaveBeenCalledTimes(1)
    expect(openTab).toHaveBeenCalledWith(PANEL_TAB_KIND)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('开关写的是本插件 Config 的 progressUpdates，阈值写 progressUpdatesNudgeThreshold', async () => {
    const form = fakeForm({ progressUpdates: false, progressUpdatesNudgeThreshold: 8 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openProgressSettings()
    await act(async () => { container.querySelector<HTMLElement>('[data-dsh-part="settings-switch"]')!.click() })
    expect(form.writes).toEqual([['progressUpdates', true]])
    const input = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-threshold"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '12')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(form.writes).toEqual([['progressUpdates', true], ['progressUpdatesNudgeThreshold', 12]])
  })

  it('阈值缺键时的回退值与宿主 schema 的默认值同一个数（防再次漂移）', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openProgressSettings()
    const input = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-threshold"]')!
    expect(input.value).toBe(String(NUDGE_THRESHOLD))
  })

  it('压缩阈值逐字输入期间不回写，失焦时才提交一次', async () => {
    const form = fakeForm({ compactAfterTasksThreshold: 1 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')
    const input = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-compact-threshold"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!

    for (const raw of ['10', '100', '1000']) {
      await act(async () => {
        setter.call(input, raw)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(input.value).toBe(raw)
      expect(form.writes).toHaveLength(0)
    }

    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    expect(form.writes).toEqual([['compactAfterTasksThreshold', 1000]])
    expect(input.value).toBe('1K')
  })

  it('压缩阈值按 Enter 提交一次，不需要等失焦', async () => {
    const form = fakeForm({ compactAfterTasksThreshold: 1 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')
    const input = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-compact-threshold"]')!

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '2000000')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(form.writes).toHaveLength(0)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(form.writes).toEqual([['compactAfterTasksThreshold', 2_000_000]])
    expect(input.value).toBe('2M')
  })

  it('Kimi 高速亲和默认开启，可独立关闭和恢复，不改账号缓存亲和', async () => {
    const form = fakeForm({ cacheAffinity: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-kimi-speed-affinity-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['kimiSpeedAffinity', false]])
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['kimiSpeedAffinity', false], ['kimiSpeedAffinity', true]])
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('空闲续热默认关闭，与等待开关独立，并能设置上限', async () => {
    const form = fakeForm({ cacheWaitWarmup: false })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')
    const idle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-idle-cache-warmup-switch"]')!
    expect(idle.getAttribute('aria-checked')).toBe('false')
    await act(async () => { idle.click() })
    expect(form.writes).toEqual([['idleCacheWarmup', true]])
  })

  it('空闲续热回显限额，修改次数只写对应项', async () => {
    const form = fakeForm({ idleCacheWarmup: true, idleCacheWarmupMaxCount: 2 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')
    const count = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-idleCacheWarmupMaxCount"]')!
    expect(count.value).toBe('2')
    await act(async () => { count.value = '3'; count.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(form.writes).toEqual([['idleCacheWarmupMaxCount', 3]])
  })

  it('缓存开关分别写 cacheWarmup、cacheWarmupRetrieval 与 cacheWaitWarmup，显式关闭时回显关闭', async () => {
    const form = fakeForm({ cacheWarmup: true, cacheWarmupRetrieval: false, cacheWaitWarmup: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')
    const cache = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-warmup-switch"]')!
    const retrieval = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-retrieval-switch"]')!
    const waitWarmup = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-wait-warmup-switch"]')!
    expect(cache.getAttribute('aria-checked')).toBe('true')
    expect(retrieval.getAttribute('aria-checked')).toBe('false')
    expect(waitWarmup.getAttribute('aria-checked')).toBe('true')
    await act(async () => { cache.click() })
    await act(async () => { retrieval.click() })
    await act(async () => { waitWarmup.click() })
    expect(form.writes).toEqual([['cacheWarmup', false], ['cacheWarmupRetrieval', true], ['cacheWaitWarmup', false]])
  })

  it('计划模式管线开关缺键时读成开，显式关闭时回显关闭', async () => {
    // Missing key = on, matching the host schema default; otherwise the UI would show off while plan mode still runs.
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')?.getAttribute('aria-checked')).toBe('true')

    // Only an explicit false is off: this reads "not false", not "true".
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({ planModePipeline: false }),
    } as never)))
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('计划模式管线开关写回的是本插件 Config 的 planModePipeline', async () => {
    const form = fakeForm({ planModePipeline: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('execution')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['planModePipeline', false]])
  })

  it('调度执行守卫开关缺键时读成开，显式关闭时回显关闭', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')?.getAttribute('aria-checked')).toBe('true')

    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({ dispatchExecutionGuard: false }),
    } as never)))
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('调度执行守卫开关写回的是本插件 Config 的 dispatchExecutionGuard', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('execution')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['dispatchExecutionGuard', false]])
  })

  it('工具失控治理开关写回 toolRunawayGuard，且缺键读成开', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('execution')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-tool-runaway-guard-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['toolRunawayGuard', false]])
  })

  it('没有设置服务时调度执行守卫开关是禁用的', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(),
    } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')?.disabled).toBe(true)
  })

  it('Agent Teams 策略段开关缺键时读成开，显式 false 才回显关闭', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.getAttribute('aria-checked')).toBe('true')

    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({ teamPolicyCacheGuard: false }),
    } as never)))
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('Agent Teams 策略段开关写回的是本插件 Config 的 teamPolicyCacheGuard', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('tools')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['teamPolicyCacheGuard', false]])
  })

  it('没有设置服务时 Agent Teams 策略段开关是禁用的', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(),
    } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.disabled).toBe(true)
  })

  it('媒体工具开关缺键读成开，点击写回 mediaTools 并显示重载与缓存提示', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('tools')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-media-tools-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    const row = container.querySelector<HTMLElement>('[data-dsh-part="settings-row-media-tools"]')!
    expect(row.textContent).toContain('重载插件或重启后生效')
    expect(row.textContent).toContain('重建一次前缀缓存')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['mediaTools', false]])
    expect(toggle.getAttribute('aria-checked')).toBe('false')
  })

  it('媒体工具开关只有显式 false 才回显关闭', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({ mediaTools: false }),
    } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-media-tools-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('没有设置服务时媒体工具开关禁用并说明原因', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(),
    } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-media-tools-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLElement>('[data-dsh-part="settings-row-media-tools"]')?.textContent).toContain(zh.settingsUnavailable)
  })

  it('未声明检索字段时设置页默认开启', async () => {
    const form = fakeForm({ cacheWarmup: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-retrieval-switch"]')?.getAttribute('aria-checked')).toBe('true')
  })

  it('输出语言下拉写的是 progressUpdatesLanguage，选项就是 schema 的四个取值', async () => {
    // Four language options, matching the host enum; `ru` is the language pack.
    const form = fakeForm({ progressUpdates: true, progressUpdatesLanguage: 'auto' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openProgressSettings()
    const select = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-language"]')!
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['auto', 'zh', 'en', 'ru'])
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'en')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(form.writes).toEqual([['progressUpdatesLanguage', 'en']])
  })

  it('模型状态锚复用原配置键，任一专项开启即可独立选择档位', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    await openSettingsGroup('cache')

    const v41Switch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-deepseek-v41-flash-optimization-switch"]')!
    const openSwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-open-models-optimization-switch"]')!
    const anchorRow = container.querySelector('[data-dsh-part="settings-row-open-models-state-anchor"]')!
    const anchorSelect = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-open-models-state-anchor"]')!

    expect(v41Switch.getAttribute('aria-checked')).toBe('true')
    expect(openSwitch.getAttribute('aria-checked')).toBe('true')
    expect(anchorSelect.value).toBe('auto')
    expect(anchorSelect.getAttribute('aria-label')).toBe('模型状态锚')
    expect(Array.from(anchorSelect.options).map((option) => option.value)).toEqual(['auto', 'recovery', 'full', 'off'])
    expect(anchorRow.getAttribute('data-enabled')).toBe('true')

    await act(async () => { v41Switch.click() })
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(anchorSelect, 'recovery')
      anchorSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(form.writes).toEqual([
      ['deepseekV41FlashOptimization', false],
      ['openModelsStateAnchor', 'recovery'],
    ])
    expect(anchorRow.getAttribute('data-enabled')).toBe('true')

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(anchorSelect, 'off')
      anchorSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(anchorRow.getAttribute('data-enabled')).toBe('false')

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(anchorSelect, 'full')
      anchorSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(anchorRow.getAttribute('data-enabled')).toBe('true')

    await act(async () => { openSwitch.click() })
    expect(form.writes.at(-1)).toEqual(['openModelsOptimization', false])
    expect(anchorRow.getAttribute('data-enabled')).toBe('false')
    await act(async () => { v41Switch.click() })
    expect(openSwitch.getAttribute('aria-checked')).toBe('false')
    expect(v41Switch.getAttribute('aria-checked')).toBe('true')
    expect(anchorRow.getAttribute('data-enabled')).toBe('true')
    expect(anchorSelect.value).toBe('full')
  })

  it('没有设置服务时控件只读，说明行写明原因', async () => {
    // A deployment without configForms renders the switches and inputs disabled.
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(),
    } as never)))
    await openProgressSettings()
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLInputElement>('[data-dsh-part="settings-threshold"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-language"]')?.disabled).toBe(true)
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-progress-back"]')!.click() })

    await openSettingsGroup('cache')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-warmup-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-retrieval-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-wait-warmup-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-deepseek-v41-flash-optimization-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-open-models-optimization-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-open-models-state-anchor"]')?.disabled).toBe(true)
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-back"]')!.click() })

    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')?.disabled).toBe(true)
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-execution-back"]')!.click() })

    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-media-tools-switch"]')?.disabled).toBe(true)
    // The explanation says why the controls are disabled.
    expect(container.textContent).toContain(zh.settingsUnavailable)
  })

  it('没有侧栏服务时按钮退化成空操作，不把设置页带下水', async () => {
    const { ctx, registrations } = makeCtx()
    installProgressUpdatesClient(ctx)
    const section = registrationOf(registrations, 'settings.section')
    const face = section.inject?.() as { openPanel: () => void }
    expect(() => face.openPanel()).not.toThrow()
  })
})

/** Count only session polls: the mount probe uses the same URL without a session and comes first. */
function dataCalls(fakeFetch: { mock: { calls: unknown[][] } }): unknown[][] {
  const calls = fakeFetch.mock.calls
  const first = calls[0]
  const isProbe = first !== undefined && String(first[0]) === PROGRESS_UPDATES_PATH
  return isProbe ? calls.slice(1) : calls
}

describe('C. 取数：真的请求宿主路由', () => {
  const FIXTURE: ProgressUpdate = { id: 'pu-1', title: '读仓库结构', message: '已读完 packages 目录。', at: 1_700_000_000_000 }

  function makeTimers() {
    const intervals: Array<{ handler: () => void }> = []
    const timeouts: Array<{ handler: () => void }> = []
    return {
      intervals,
      timers: {
        setInterval: (handler: () => void) => { const h = { handler }; intervals.push(h); return h },
        clearInterval: (handle: unknown) => { const i = intervals.indexOf(handle as (typeof intervals)[number]); if (i >= 0) intervals.splice(i, 1) },
        setTimeout: (handler: () => void) => { const h = { handler }; timeouts.push(h); return h },
        clearTimeout: (handle: unknown) => { const i = timeouts.indexOf(handle as (typeof timeouts)[number]); if (i >= 0) timeouts.splice(i, 1) },
      },
    }
  }

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('面板订阅后确实发出指向 api/dsh-progress-updates/updates 的请求', async () => {
    const fakeFetch = vi.fn(async () => Response.json({ updates: [] }))
    vi.stubGlobal('fetch', fakeFetch)
    const { ctx, registrations } = makeCtx()
    installProgressUpdatesClient(ctx)
    const inject = registrationOf(registrations, 'sidebar.right.pane.tab').inject as (sessionId: string) => { source: ProgressSnapshotSource }
    const unsubscribe = inject('session-abc').source.subscribe(() => {})
    await flush()
    expect(dataCalls(fakeFetch)).not.toHaveLength(0)
    const [url] = dataCalls(fakeFetch)[0] as unknown as [string]
    expect(String(url)).toContain(PROGRESS_UPDATES_PATH)
    expect(String(url)).toBe(`${PROGRESS_UPDATES_PATH}?session=session-abc`)
    expect(String(url).startsWith('/')).toBe(false)
    unsubscribe()
  })

  it('路由返回的进展真的进到面板快照里，并渲染出来', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ updates: [FIXTURE] })))
    const { ctx, registrations } = makeCtx()
    installProgressUpdatesClient(ctx)
    const inject = registrationOf(registrations, 'sidebar.right.pane.tab').inject as (sessionId: string) => { source: ProgressSnapshotSource }
    const source = inject('session-abc').source
    await act(async () => root.render(createElement(ProgressUpdatesTab, { source } as never)))
    await flush()
    expect(source.getSnapshot()).toEqual([FIXTURE])
    expect(container.textContent).toContain('读仓库结构')
    expect(container.textContent).toContain('共 1 条')
  })

  it('宿主 403 时保留上一份快照，不抛异常', async () => {
    // The first answer succeeds, the second is refused (403), and the previous snapshot survives without an exception.
    const fakeFetch = vi.fn()
      .mockImplementationOnce(async () => Response.json({ updates: [FIXTURE] }))
      .mockImplementationOnce(async () => Response.json({ ok: false }, { status: 403 }))
    vi.stubGlobal('fetch', fakeFetch)
    const clock = makeTimers()
    const source = createHostProgressSource('s', { timers: clock.timers, isVisible: () => true })
    const unsubscribe = source.subscribe(() => {})
    await flush()
    const first = source.getSnapshot()
    expect(first).toHaveLength(1)
    clock.intervals[0]?.handler()
    await flush()
    expect(source.getSnapshot()).toBe(first)
    unsubscribe()
  })

  it('没有订阅者时不发任何请求（页签关着 = 零流量）', async () => {
    const fakeFetch = vi.fn(async () => Response.json({ updates: [] }))
    vi.stubGlobal('fetch', fakeFetch)
    const clock = makeTimers()
    createHostProgressSource('s', { timers: clock.timers, isVisible: () => true })
    await flush()
    expect(fakeFetch).not.toHaveBeenCalled()
  })

  it('拿不到会话 id 时退化成不带 session 的请求', async () => {
    // With no session id the URL omits `session`; the host then uses its current/merged bucket.
    const fakeFetch = vi.fn(async () => Response.json({ updates: [FIXTURE] }))
    vi.stubGlobal('fetch', fakeFetch)
    const clock = makeTimers()
    const source = createHostProgressSource(undefined, { timers: clock.timers, isVisible: () => true })
    const unsubscribe = source.subscribe(() => {})
    await flush()
    const [url] = fakeFetch.mock.calls[0] as unknown as [string]
    expect(String(url)).toBe(PROGRESS_UPDATES_PATH)
    unsubscribe()
  })

  it('插件卸载时停掉所有轮询', async () => {
    // The source is terminal on unload: later subscribers only register listeners and never restart the timer.
    const fakeFetch = vi.fn(async () => Response.json({ updates: [] }))
    vi.stubGlobal('fetch', fakeFetch)
    const { ctx, registrations, disposers } = makeCtx()
    installProgressUpdatesClient(ctx)
    const inject = registrationOf(registrations, 'sidebar.right.pane.tab').inject as (sessionId: string) => { source: ProgressSnapshotSource }
    const source = inject('session-abc').source
    const unsubscribe = source.subscribe(() => {})
    await flush()
    expect(dataCalls(fakeFetch)).toHaveLength(1)
    for (const dispose of disposers) dispose()
    expect(() => source.subscribe(() => {})).not.toThrow()
    expect(dataCalls(fakeFetch)).toHaveLength(1)
    unsubscribe()
  })
})

describe('D. 侧栏页签：身份一致', () => {
  it('阶段一声明的 kind 与阶段二两处槽位注册的 key 对得上', () => {
    const definitions: Array<{ id: string; kind: string; patterns?: readonly string[] }> = []
    const { ctx, registrations } = makeCtx({
      sidebarRightTabs: { register: (definition: { id: string, kind: string }) => { definitions.push(definition); return () => {} } },
      sidebarRight: { openTab: vi.fn() },
    })
    installProgressUpdatesClient(ctx)
    expect(definitions).toHaveLength(1)
    expect(definitions[0]!.kind).toBe(PANEL_TAB_KIND)
    expect(definitions[0]!.id).toBe(PANEL_TAB_ID)
    expect(definitions[0]!.patterns).toBeUndefined()
    // Both phase-two keys equal the phase-one id; a mismatch would render no body.
    expect(registrationOf(registrations, 'sidebar.right.pane.tab').key).toBe(definitions[0]!.id)
    expect(registrationOf(registrations, 'sidebar.right.pane.tab.title').key).toBe(definitions[0]!.id)
  })

  /** The guide entry is the visible, clickable entrance; a type registration alone leaves the sidebar empty. */
  it('右侧栏 guide 里有一格进展更新，且带彩色图标', () => {
    const definitions: Array<{
      id: string
      kind: string
      guide?: ReadonlyArray<{ id: string, order: number, title: () => string, description?: () => string, icon?: unknown }>
    }> = []
    const { ctx } = makeCtx({
      sidebarRightTabs: { register: (definition: never) => { definitions.push(definition); return () => {} } },
      sidebarRight: { openTab: vi.fn() },
    })
    installProgressUpdatesClient(ctx)
    const guide = definitions[0]?.guide
    expect(guide).toBeDefined()
    expect(guide).toHaveLength(1)
    expect(guide![0]!.title()).toBe(zh.progressTitle)
    expect(guide![0]!.order).toBeTypeOf('number')
    expect(typeof guide![0]!.icon === 'function' || typeof guide![0]!.icon === 'object').toBe(true)
    expect(guide![0]!.description?.()).toBe(zh.progressGuideNote)
  })

  it('guide 图标能渲染出彩色 SVG（不依赖 currentColor）', async () => {
    const { ProgressUpdatesArtwork } = await import('../../src/client/features/progress-updates/guide-artwork.tsx')
    await act(async () => root.render(createElement(ProgressUpdatesArtwork, { size: 36 })))
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg!.getAttribute('viewBox')).toBe('0 0 36 36')
    // The icon carries its own fill (gradient or hex), not only currentColor.
    expect(container.innerHTML).toContain('linearGradient')
    expect(container.innerHTML).toMatch(/#[0-9A-Fa-f]{6}/)
  })
})

function fakeConfigFormsService(value: ProgressUpdatesSettingsValues): unknown {
  const listeners = new Set<() => void>()
  const snapshot = {
    status: 'ready' as const,
    value,
    base: undefined,
    user: undefined,
    revision: 1,
    writable: true,
  }
  const form = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async () => true,
  }
  return {
    get: () => form,
    describe: () => ({
      getSnapshot: () => ({ view: { namespaces: [{ ns: 'dsh-chatgpt-subscription', value }] } }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }),
  }
}

describe('G. 可选服务晚于本插件上线（入口缺失的真实原因）', () => {
  /** Register through `ctx.inject` when `sidebarRightTabs` arrives after this plugin, or the whole entry disappears. */
  it('侧栏服务晚于本插件上线时，等它上线就补注册页签类型与 guide 入口', () => {
    const { ctx, pendingInjects, services } = makeCtx()

    installProgressUpdatesClient(ctx)

    expect(pendingInjects).toHaveLength(1)
    expect(pendingInjects[0]!.deps).toEqual(['sidebarRightTabs'])

    const definitions: Array<{ id: string, kind: string, guide?: ReadonlyArray<{ id: string }> }> = []
    services.sidebarRightTabs = {
      register: (definition: { id: string, kind: string, guide?: ReadonlyArray<{ id: string }> }) => {
        definitions.push(definition)
        return () => {}
      },
    }
    const scope = {
      get: (name: string) => services[name],
      effect: (fn: () => unknown) => {
        fn()
        return () => {}
      },
    }
    pendingInjects[0]!.callback(scope)

    expect(definitions).toHaveLength(1)
    expect(definitions[0]!.id).toBe(PANEL_TAB_ID)
    expect(definitions[0]!.kind).toBe(PANEL_TAB_KIND)
    expect(definitions[0]!.guide).toHaveLength(1)
  })

  /** A late `configForms` service must not leave the settings page permanently read-only. */
  it('设置服务晚于本插件上线时，设置页重新取一次就拿到可写表单', () => {
    const { ctx, registrations, services } = makeCtx()
    installProgressUpdatesClient(ctx)
    const section = registrationOf(registrations, 'settings.section')

    const before = section.inject?.() as { openPanel: () => void, settings?: unknown }
    expect(before.settings).toBeUndefined()

    services.configForms = fakeConfigFormsService({ progressUpdates: true, progressUpdatesNudgeThreshold: 8 })
    const after = section.inject?.() as { openPanel: () => void, settings?: unknown }

    expect(after.settings).toBeDefined()
  })

  /** A missing field must read as on, not off, because the host default is on. */
  it('表单没有给出这个字段时，开关显示为开启（默认开箱即用）', async () => {
    const form = fakeForm({})

    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))

    await openProgressSettings()
    expect(container.querySelector<HTMLElement>('[data-dsh-part="settings-switch"]')?.getAttribute('aria-checked')).toBe('true')
  })
})

describe('E. 进展更新的 ProgressUpdate 与宿主同形（双向赋值）', () => {
  it('客户端类型可以喂给宿主类型，反之亦然', () => {
    // The client and host ProgressUpdate shapes are assigned both ways; drift fails to compile.
    const client: ProgressUpdate = { id: 'a', title: 't', message: 'm', at: 1, source: 's' }
    const host: HostProgressUpdate = client
    expect(host).toEqual(client)
    const back: ProgressUpdate = host
    expect(back).toEqual(client)

    const clientActivity: ProgressActivity = { lastReportAt: 1, latestTurnStartedAt: 2, latestTurnHasReport: false, lastCompletedTurnAt: 3 }
    const hostActivity: HostProgressActivity = clientActivity
    expect(hostActivity).toEqual(clientActivity)
    const backActivity: ProgressActivity = hostActivity
    expect(backActivity).toEqual(clientActivity)
  })
})

describe('F. 面板的三个已修问题（回归守卫）', () => {
  /** Multiple items stay expanded at once; a single expanded id would close the previous one. */
  it('展开两条时两条都保持展开，互不排挤', async () => {
    const updates = [
      { id: 'a', title: '第一条', message: '正文 A', at: 1 },
      { id: 'b', title: '第二条', message: '正文 B', at: 2 },
    ]
    await act(async () => root.render(createElement(ProgressUpdatesPanel, { updates } as never)))
    const headers = () => Array.from(container.querySelectorAll('[data-dsh-part="update-header"]'))
    expect(headers()[0]!.getAttribute('aria-expanded')).toBe('false')
    expect(headers()[1]!.getAttribute('aria-expanded')).toBe('true')
    await act(async () => headers()[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(headers()[0]!.getAttribute('aria-expanded')).toBe('true')
    expect(headers()[1]!.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelectorAll('[data-dsh-part="update-message"]')).toHaveLength(2)
  })

  /** The body renders Markdown rather than raw text. */
  it('正文里的列表与行内标记渲染成元素，而不是原样显示星号', async () => {
    const updates = [{
      id: 'a',
      title: '带格式的进展',
      message: '这一段是**粗体**与 `代码`。\n\n- 第一条\n- 第二条',
      at: 1,
    }]
    await act(async () => root.render(createElement(ProgressUpdatesPanel, { updates } as never)))
    const body = container.querySelector('[data-dsh-part="update-message"]')!
    expect(body.querySelectorAll('li')).toHaveLength(2)
    expect(body.querySelector('[data-dsh-part="md-strong"]')?.textContent).toBe('粗体')
    expect(body.querySelector('[data-dsh-part="md-code"]')?.textContent).toBe('代码')
    expect(body.textContent).not.toContain('**粗体**')
  })

  /** GFM tables: header in thead, rows in tbody, alignment on cells, and no raw pipe row left behind. */
  it('正文里的 GFM 表格渲染成真正的 table 元素', async () => {
    const updates = [{
      id: 'a',
      title: '带表格的进展',
      message: [
        '| 题 | 难度 | 断言 |',
        '| :--- | :---: | ---: |',
        '| CONC-04 | extreme | RangeError |',
        '| ARCH-01 | easy | TypeError |',
      ].join('\n'),
      at: 1,
    }]
    await act(async () => root.render(createElement(ProgressUpdatesPanel, { updates } as never)))
    const body = container.querySelector('[data-dsh-part="update-message"]')!
    const table = body.querySelector('table[data-dsh-part="md-table"]')
    expect(table).not.toBeNull()
    expect(table!.querySelectorAll('thead th')).toHaveLength(3)
    expect(table!.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(table!.querySelectorAll('tbody td')).toHaveLength(6)
    expect(table!.querySelector('thead th')?.textContent).toBe('题')
    expect(table!.querySelectorAll('tbody tr')[0]!.querySelectorAll('td')[2]!.textContent).toBe('RangeError')
    const headerCells = Array.from(table!.querySelectorAll('thead th')) as HTMLElement[]
    expect(headerCells[0]!.style.textAlign).toBe('left')
    expect(headerCells[1]!.style.textAlign).toBe('center')
    expect(headerCells[2]!.style.textAlign).toBe('right')
    expect(body.textContent).not.toContain(':---')
    expect(body.textContent).not.toContain('| CONC-04')
  })

  // A table needs both a header and a separator; a lone pipe is not a table.
  it('正文里孤立的竖线不会被误判成表格', async () => {
    const updates = [{
      id: 'a',
      title: '带竖线的正文',
      message: '管道符 | 在这里只是个符号，不是表格。\n\n第二段。',
      at: 1,
    }]
    await act(async () => root.render(createElement(ProgressUpdatesPanel, { updates } as never)))
    const body = container.querySelector('[data-dsh-part="update-message"]')!
    expect(body.querySelector('table')).toBeNull()
    expect(body.textContent).toContain('管道符 | 在这里只是个符号')
  })

  // The count placeholder must be replaced; a raw `{n}` must never reach the UI.
  it('计数文案的占位符被替换成真实条数', async () => {
    const updates = [
      { id: 'a', title: '一', message: 'x', at: 1 },
      { id: 'b', title: '二', message: 'y', at: 2 },
    ]
    await act(async () => root.render(createElement(ProgressUpdatesPanel, { updates } as never)))
    const count = container.querySelector('[data-dsh-part="updates-count"]')!.textContent ?? ''
    expect(count).not.toContain('{n}')
    expect(count).toContain('2')
  })
})

/** With separately toggled components, the browser half must detect the absent host and withdraw its panel, tab and settings section. */
describe('E. 宿主那一行被单独关掉', () => {
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  function trackingCtx(): { ctx: never; live: Set<string> } {
    const live = new Set<string>()
    const noop = (): void => {}
    const ctx = {
      effect: (fn: () => unknown) => { fn(); return noop },
      get: () => undefined,
      inject: () => noop,
      locale: { register: () => noop, bind: () => (key: string) => key },
      slots: {
        inject: (_key: string, callback: () => () => void) => callback(),
        register: (options: { name: string, key?: string, id?: string }) => {
          const id = options.key ?? options.id ?? options.name
          live.add(id)
          return () => { live.delete(id) }
        },
      },
    }
    return { ctx: ctx as never, live }
  }

  it('探针说宿主不在时，注册过的槽位全部撤掉', async () => {
    // Only the route's own JSON 404 means absent; a gateway text 404 does not.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { ok: false, error: 'not found' },
      { status: 404, headers: { 'content-type': 'application/json' } },
    )))
    const { ctx, live } = trackingCtx()
    installProgressUpdatesClient(ctx)
    // The probe is async: register optimistically, then withdraw if the probe says absent.
    expect(live.size).toBeGreaterThan(0)
    await flush()
    expect(live.size).toBe(0)
  })

  it('探针说宿主在时，槽位一个不动', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ updates: [] })))
    const { ctx, live } = trackingCtx()
    installProgressUpdatesClient(ctx)
    const before = new Set(live)
    await flush()
    expect(live).toEqual(before)
    expect(live.size).toBeGreaterThan(0)
  })

  it('探测失败（网络错误）按「装着」处理，不把功能误判成没装', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const { ctx, live } = trackingCtx()
    installProgressUpdatesClient(ctx)
    const before = new Set(live)
    await flush()
    expect(live).toEqual(before)
  })
})

describe('H. 精简思考示范供应商图标', () => {
  it('Sub2API 使用线路图标而不是首字母', () => {
    const html = renderToStaticMarkup(createElement(SeedProviderIcon, { provider: 'sub2api', name: 'Sub2API' }))
    expect(html).toContain('data:image/svg+xml;base64')
    expect(html).not.toContain('dsh-progress-seed-provider-mark')
  })

  it('MiniMax Code 使用线路图标而不是首字母', () => {
    const html = renderToStaticMarkup(createElement(SeedProviderIcon, { provider: 'minimax-code', name: 'MiniMax Code（编程订阅）' }))
    expect(html).toContain('<svg')
    expect(html).not.toContain('dsh-progress-seed-provider-mark')
  })
})

describe('I. 提示词注入设置', () => {
  it('无需扩展即可启用和编辑提示词，预设排除通过实时目录勾选', async () => {
    const form = fakeForm({ progressUpdates: true, promptInjectionEnabled: false, promptInjectionText: '', promptInjectionExcludePresets: 'dispatch' })
    const loadPresets = vi.fn(async () => [
      { id: 'direct', name: '直通模式', description: '极简直通' },
      { id: 'dispatch', name: '调度模式' },
      { id: 'reverse', name: '逆向模式' },
    ])
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadPromptInjectionPresets: loadPresets,
    } as never)))
    const mainRow = container.querySelector<HTMLElement>('[data-dsh-part="settings-row-prompt-injection"]')!
    expect(mainRow).not.toBeNull()
    expect(mainRow.querySelector<HTMLElement>('.dsh-progress-brand-tile')?.style.getPropertyValue('--dsh-progress-brand')).toBe('#b35c7a')
    expect(mainRow.textContent).toContain(zh.settingsPromptInjectionCardNote)
    expect(container.querySelector('[data-dsh-part="settings-prompt-injection-switch"]')).toBeNull()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-configure"]')!.click()
      await Promise.resolve()
    })
    expect(loadPresets).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-dsh-part="settings-prompt-injection-detail"]')).not.toBeNull()
    for (const legacyPart of ['download', 'update', 'uninstall', 'uninstall-row', 'status']) {
      expect(container.querySelector(`[data-dsh-part="settings-prompt-injection-${legacyPart}"]`)).toBeNull()
    }
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-switch"]')!
    expect(toggle.disabled).toBe(false)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => { toggle.click() })
    expect(form.writes).toContainEqual(['promptInjectionEnabled', true])
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-dsh-part="settings-prompt-injection-text"]')!
    expect(textarea.disabled).toBe(false)
    expect(container.querySelector('[data-dsh-part="settings-prompt-injection-load-default"]')).toBeNull()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '我的提示词')
    await act(async () => { textarea.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-save"]')!.click() })
    expect(form.writes).toContainEqual(['promptInjectionText', '我的提示词'])
    const presets = container.querySelector<HTMLElement>('[data-dsh-part="settings-prompt-injection-exclude-presets"]')!
    expect(presets.tagName).toBe('DIV')
    expect(presets.querySelector('textarea')).toBeNull()
    expect(presets.querySelectorAll('input[type="checkbox"]')).toHaveLength(3)
    expect(container.querySelector<HTMLInputElement>('input[data-preset-id="dispatch"]')!.checked).toBe(true)
    expect(container.querySelector<HTMLInputElement>('input[data-preset-id="direct"]')!.checked).toBe(false)
    expect(container.querySelector('[data-dsh-part="settings-prompt-injection-presets-clear"]')).not.toBeNull()
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[data-preset-id="direct"]')!.click()
      await Promise.resolve()
    })
    expect(form.writes).toContainEqual(['promptInjectionExcludePresets', 'dispatch, direct'])
    expect(container.querySelector<HTMLInputElement>('input[data-preset-id="direct"]')!.checked).toBe(true)
    expect(container.querySelector('.dsh-progress-prompt-preset-summary')?.textContent).toContain('2')
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[data-preset-id="dispatch"]')!.click()
      await Promise.resolve()
    })
    expect(form.writes).toContainEqual(['promptInjectionExcludePresets', 'direct'])
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-presets-clear"]')!.click()
      await Promise.resolve()
    })
    expect(form.writes).toContainEqual(['promptInjectionExcludePresets', ''])
    expect(container.querySelector('.dsh-progress-prompt-preset-summary')?.textContent).toBe(zh.settingsPromptInjectionPresetSummaryNone)
    const exSessions = container.querySelector<HTMLTextAreaElement>('[data-dsh-part="settings-prompt-injection-exclude-sessions"]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(exSessions, 'session-1')
    await act(async () => { exSessions.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => { exSessions.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    expect(form.writes).toContainEqual(['promptInjectionExcludeSessions', 'session-1'])
  })

  it('保留旧配置中已不存在的预设，并允许直接取消勾选', async () => {
    const form = fakeForm({ progressUpdates: true, promptInjectionEnabled: true, promptInjectionExcludePresets: 'direct, old-custom' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
      loadPromptInjectionPresets: async () => [{ id: 'direct', name: '直通模式' }, { id: 'dispatch', name: '调度模式' }],
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-configure"]')!.click()
      await Promise.resolve()
    })
    const legacy = container.querySelector<HTMLInputElement>('input[data-preset-id="old-custom"]')!
    expect(legacy).not.toBeNull()
    expect(legacy.checked).toBe(true)
    expect(legacy.closest('label')?.getAttribute('data-legacy')).toBe('true')
    expect(legacy.closest('label')?.textContent).toContain(zh.settingsPromptInjectionPresetLegacy)
    expect(container.querySelector<HTMLInputElement>('input[data-preset-id="direct"]')!.checked).toBe(true)
    await act(async () => {
      legacy.click()
      await Promise.resolve()
    })
    expect(form.writes).toContainEqual(['promptInjectionExcludePresets', 'direct'])
    expect(container.querySelector('input[data-preset-id="old-custom"]')).toBeNull()
  })

  it('预设目录读取失败时保留旧排除项并可重试', async () => {
    const form = fakeForm({ progressUpdates: true, promptInjectionEnabled: true, promptInjectionExcludePresets: 'old-custom' })
    const loadPresets = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 'dispatch', name: '调度模式' }])
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadPromptInjectionPresets: loadPresets,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-configure"]')!.click()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-dsh-part="settings-prompt-injection-status"]')).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(zh.settingsPromptInjectionPresetsError)
    expect(container.querySelector<HTMLInputElement>('input[data-preset-id="old-custom"]')?.checked).toBe(true)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-presets-retry"]')!.click()
      await Promise.resolve()
    })
    expect(loadPresets).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector<HTMLInputElement>('input[data-preset-id="dispatch"]')).not.toBeNull()
    expect(container.querySelector<HTMLInputElement>('input[data-preset-id="old-custom"]')).not.toBeNull()
  })

  it('目录为空时给出明确空状态而不是退回文本输入', async () => {
    const form = fakeForm({ progressUpdates: true, promptInjectionEnabled: false, promptInjectionExcludePresets: '' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form, loadPromptInjectionPresets: async () => [],
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-prompt-injection-configure"]')!.click()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-dsh-part="settings-prompt-injection-exclude-presets"]')).toBeNull()
    expect(container.textContent).toContain(zh.settingsPromptInjectionPresetsEmpty)
    expect(container.querySelector('[data-dsh-part="settings-prompt-injection-exclusions"] textarea[aria-label="' + zh.settingsPromptInjectionExcludePresetsName + '"]')).toBeNull()
  })
})
