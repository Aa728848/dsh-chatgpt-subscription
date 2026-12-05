// @vitest-environment jsdom
/**
 * 「进展更新」浏览器半边的验收：**注册在哪、渲染成什么、数据真的从宿主来**。
 *
 * 这一组测试钉住三条用户可见的链路：
 *
 * A. 对话流 —— 视图注册在 `tool.call.toolview` 上、key 是 `progress_update`，
 *    注册的那个组件渲染出来就是这次调用的进展（三个工具阶段都读得对）；
 * B. 设置页 —— 独立一格 `settings.section`，全部设置卡片都渲染，点「打开进展面板」
 *    **确实调用了 openTab**（`vi.fn` + 真实 click），并且开关/阈值写的是本插件
 *    Config 的那两个字段；
 * C. 取数 —— 面板真的发请求到 `/api/dsh-progress-updates/updates`，路由返回的
 *    进展真的进了快照。
 *
 * ## 为什么不用 @testing-library
 *
 * 本仓库没有装 @testing-library（兄弟仓库 dsh-web 装了）。既有 UI 测试
 * （`hub-overview-ui.test.tsx`、`codex-image-tool-view.test.tsx` 等）一律用
 * `createRoot` + `act` 手搓，这里与它们保持一致，免得为一个测试新增依赖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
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
import type { ProgressSnapshotSource } from '../../src/client/features/progress-updates/updates-panel.tsx'
import type { ProgressSettingsForm, ProgressUpdatesSettingsValues } from '../../src/client/features/progress-updates/settings-binding.ts'
import type { ReasoningSeedRouteOption } from '../../src/shared/reasoning-seed-models.ts'
import { PROGRESS_UPDATES_PATH, createHostProgressSource } from '../../src/client/features/progress-updates/host-source.ts'
import { PROGRESS_UPDATE_TOOL_NAME } from '../../src/client/features/progress-updates/tool-name.ts'
import { NS_PROGRESS_UPDATES, en, zh } from '../../src/client/features/progress-updates/locales.ts'
import { NOTIFY_USER_TOOL } from '../../src/host/runtime/progress-updates/tool.ts'
import { NUDGE_THRESHOLD, type ProgressUpdate as HostProgressUpdate } from '../../src/host/runtime/progress-updates/store.ts'
import type { ProgressUpdate } from '../../src/client/features/progress-updates/contracts.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

/** 一次槽位注册记录。 */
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

/**
 * 假的浏览器上下文：只实现入口真正用到的几个面（effect / get / locale / slots）。
 * @param services - `ctx.get()` 能读到的可选服务（侧栏、设置表单）。
 * @returns 上下文与记录下来的注册表。
 */
function makeCtx(services: Record<string, unknown> = {}) {
  const registrations: Registration[] = []
  const disposers: Array<() => void> = []
  /** 入口申请过的槽位名：inject 与 register 必须指向同一个槽位。 */
  const injects: string[] = []
  /**
   * `ctx.inject([...], callback)` 登记的可选服务依赖。
   *
   * 真 Cordis 里这会新建一个 fiber，等服务上线才跑回调；这里把它记下来，让测试
   * 能自己扮演「服务上线」那一刻。
   */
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

/**
 * 按槽位名取一次注册。
 * @param registrations - 记录的注册表。
 * @param name - 槽位名。
 * @returns 该槽位的注册。
 */
function registrationOf(registrations: readonly Registration[], name: string): Registration {
  const found = registrations.find((entry) => entry.name === name)
  if (found === undefined) throw new Error(`入口没有注册 ${name}`)
  return found
}

/** 渲染宿主。 */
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

/**
 * 从当前渲染结果里找一条供应商模型路线。
 * @param provider - 供应商 id。
 * @param model - 模型 id。
 * @returns 该路线的复选按钮。
 */
function seedRouteButton(provider: string, model: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-route"]'))
    .find((candidate) => candidate.dataset.provider === provider && candidate.dataset.model === model)
  if (button === undefined) throw new Error(`missing seed route ${provider}/${model}`)
  return button
}

/** 造一个工具调用的参数视图（流式阶段的前缀读法）。 */
function argsOf(fields: Record<string, string>): { text: (key: string) => string | undefined } {
  return { text: (key) => fields[key] }
}

/**
 * 一份假的表单通道：记录 set 的字段与值。
 *
 * 模块级而非某个 describe 内部：设置页的多个测试组都要用它。
 *
 * @param value - 这一份表单快照里的配置值。
 * @returns 表单通道，外加记录写入的 `writes`。
 */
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
  /**
   * 回归守卫：`slots.inject(key, …)` 里的 key 与 `slots.register({ name: … })` 里的
   * name 必须是**同一个槽位**。假 ctx 的 inject 会无视 key 直接跑回调，所以只断言
   * register 的 name 抓不到「inject 写错槽位」这类回归——两处都要断言。
   */
  it('申请与注册落在同一个 tool.call.toolview 槽位上', async () => {
    const harness = makeCtx()
    await act(async () => { installProgressUpdatesClient(harness.ctx) })

    const row = registrationOf(harness.registrations, 'tool.call.toolview')
    expect(harness.injects).toContain('tool.call.toolview')
    expect(row.name).toBe('tool.call.toolview')
    expect(row.key).toBe(PROGRESS_UPDATE_TOOL_NAME)
  })

  it('注册在 tool.call.toolview 上，key 是工具名 progress_update', () => {
    // Given 一个空的浏览器上下文
    const { ctx, registrations } = makeCtx()
    // When 子模块挂载
    installProgressUpdatesClient(ctx)
    // Then —— 这一行就是「对话流视图注册在 tool.call.toolview、key = progress_update」
    //  的证据：三者必须同时对上，错一个这一行就渲染不出来。
    const row = registrationOf(registrations, 'tool.call.toolview')
    expect(row.name).toBe('tool.call.toolview')
    expect(row.key).toBe('progress_update')
    expect(row.key).toBe(PROGRESS_UPDATE_TOOL_NAME)
    expect(row.component).toBe(ProgressRow)
    // And 文案走本插件的进展更新命名空间
    expect(row.locale).toBe(NS_PROGRESS_UPDATES)
  })

  it('工具名常量与宿主侧逐字相同（冻结契约）', () => {
    expect(PROGRESS_UPDATE_TOOL_NAME).toBe(NOTIFY_USER_TOOL)
  })

  it('已结算的进展行渲染出这次调用的标题与状态词', async () => {
    // Given 一次已结算的 progress_update 调用
    const block = {
      kind: 'tool-result',
      callId: 'call-1',
      name: PROGRESS_UPDATE_TOOL_NAME,
      args: argsOf({ title: '读取仓库结构', message: '已读完 packages 目录。' }),
      isError: false,
    }
    // When 视图渲染
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    // Then 标题行显示的就是进展标题
    expect(container.querySelector('[data-dsh-part="progress-row-title"]')?.textContent).toBe('读取仓库结构')
    expect(container.querySelector('[data-dsh-part="progress-row-state"]')?.textContent).toBe(zh.rowDone)
    expect(container.querySelector('[data-dsh-part="progress-row"]')?.getAttribute('data-state')).toBe('done')
  })

  it('参数还在流式生成（preparing）时用已到达的前缀显示标题，状态是进行中', async () => {
    // Given 一次还在准备参数的调用（没有 argsRaw，只有前缀视图）
    const block = { phase: 'preparing', callId: 'call-2', name: PROGRESS_UPDATE_TOOL_NAME, args: argsOf({ title: '正在读仓库' }) }
    // When 视图渲染
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    // Then 标题已经是到达的那一段，状态词是「进行中」
    expect(container.querySelector('[data-dsh-part="progress-row-title"]')?.textContent).toBe('正在读仓库')
    expect(container.querySelector('[data-dsh-part="progress-row-state"]')?.textContent).toBe(zh.rowRunning)
  })

  it('参数已完整但结果未到时从 argsRaw 里读标题', async () => {
    // Given 一次 start 阶段的调用：参数视图给不出内容，完整 JSON 在 argsRaw 上
    const block = {
      phase: 'start',
      callId: 'call-3',
      name: PROGRESS_UPDATE_TOOL_NAME,
      args: argsOf({}),
      argsRaw: JSON.stringify({ title: '准备跑测试', message: '先跑 typecheck。' }),
    }
    // When 视图渲染
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    // Then 标题从 argsRaw 解析出来了
    expect(container.querySelector('[data-dsh-part="progress-row-title"]')?.textContent).toBe('准备跑测试')
  })

  it('点标题展开正文，再点收起', async () => {
    // Given 一条带正文的已结算进展
    const block = {
      kind: 'tool-result',
      callId: 'call-4',
      name: PROGRESS_UPDATE_TOOL_NAME,
      args: argsOf({ title: '运行测试', message: '第一行\n第二行' }),
      isError: false,
    }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    const header = container.querySelector('[data-dsh-part="progress-row-header"]')!
    // When 用户点标题
    await act(async () => { (header as HTMLElement).click() })
    // Then 正文展开，且保留换行
    expect(container.querySelector('[data-dsh-part="progress-row-message"]')?.textContent).toBe('第一行\n第二行')
    // When 再点一次
    await act(async () => { (header as HTMLElement).click() })
    // Then 正文收起
    expect(container.querySelector('[data-dsh-part="progress-row-message"]')).toBeNull()
  })

  it('失败的调用把状态词换成「未发出」，英文座位全程英文', async () => {
    // Given 一次 isError 的已结算调用 + 一个英文文案座位
    const block = { kind: 'tool-result', callId: 'call-5', name: PROGRESS_UPDATE_TOOL_NAME, args: argsOf({ title: 'Run tests' }), isError: true }
    const t = (key: string): string => (en as Record<string, string>)[key] ?? key
    // When 视图用英文座位渲染
    await act(async () => root.render(createElement(ProgressRow, { block, t } as never)))
    // Then 状态词与无障碍标签都是英文
    expect(container.querySelector('[data-dsh-part="progress-row-state"]')?.textContent).toBe(en.rowError)
    expect(container.querySelector('[data-dsh-part="progress-row-header"]')?.getAttribute('aria-label')).toBe(en.rowExpand)
  })

  /**
   * 守卫四：**对话流主形态也走同一个渲染器**。
   *
   * 早先这里正文是纯文本 `<p>{message}</p>`：同一份进展在侧栏面板里是渲染过的、
   * 在对话流里是原文（星号、管道符全露）。这条用例钉住两处观感一致。
   */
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

  /**
   * 守卫：**进展行要和官方工具行一样高**。
   *
   * 平台上真出现过：进展行只有 19px，夹在一排 37px 的工具行中间，明显更矮更挤
   * （用户报"间距有别于其他工具行"）。官方的行是 `height:36px; min-height:36px;
   * padding:6px 0`，所以这里钉住标题行的最小高度与上下内边距，防止被改回去。
   */
  it('标题行与官方工具行等高：最小高 36px、上下 6px 内边距', async () => {
    const block = { kind: 'tool-result', callId: 'c-h', name: PROGRESS_UPDATE_TOOL_NAME, args: argsOf({ title: '标题', message: '正文' }) }
    await act(async () => root.render(createElement(ProgressRow, { block } as never)))
    const header = container.querySelector<HTMLElement>('[data-dsh-part="progress-row-header"]')!
    expect(header.style.minHeight).toBe('36px')
    // 上下 6px、左右 0（jsdom 把简写归一化成 "6px 0px"，按归一化后的值断言）
    expect(header.style.paddingTop).toBe('6px')
    expect(header.style.paddingBottom).toBe('6px')
    expect(header.style.paddingLeft).toBe('0px')
    expect(header.style.paddingRight).toBe('0px')
    // 字号与官方工具行标题一致，不是更小的一档
    expect(container.querySelector<HTMLElement>('[data-dsh-part="progress-row-title"]')!.style.fontSize).toBe('13px')
  })
})

async function openSettingsGroup(part: 'cache' | 'execution' | 'tools'): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(`[data-dsh-part="settings-${part}-configure"]`)
  expect(button).not.toBeNull()
  await act(async () => { button!.click() })
}

describe('B. 设置页：独立一格，全部设置卡片与按钮交互', () => {
  it('注册成独立的一格：id 是 progress-updates，order 与订阅服务那格不冲突', () => {
    // Given 一个装着侧栏服务的上下文
    const { ctx, registrations } = makeCtx({ sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab: vi.fn() } })
    // When 子模块挂载
    installProgressUpdatesClient(ctx)
    // Then 设置页多了一格，**不是**订阅服务那一格
    const sections = registrations.filter((entry) => entry.name === 'settings.section')
    expect(sections).toHaveLength(1)
    expect(sections[0]!.id).toBe(SETTINGS_SECTION_ID)
    expect(sections[0]!.id).not.toBe('subscription-hub')
    // And 顺序取 150：既有的订阅服务是 45，平台侧是 -10/0/10/15/20，都不撞号
    expect(sections[0]!.order).toBe(SETTINGS_SECTION_ORDER)
    expect(SETTINGS_SECTION_ORDER).toBe(150)
    // And 导航标签就是「进展更新」
    expect(sections[0]!.label?.()).toBe(zh.navTitle)
    expect(sections[0]!.locale).toBe(NS_PROGRESS_UPDATES)
  })

  it('主列表只保留入口，详细设置进入二级页', async () => {
    // Given 一份就绪的表单与一个假侧栏
    const form = fakeForm({ progressUpdates: false, progressUpdatesNudgeThreshold: 8 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    // Then 主列表只保留总开关、三个分类入口、顾问、精简思考、阈值、语言与面板
    expect(container.querySelector('[data-dsh-part="settings-row-enabled"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-cache-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-execution-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-tools-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-reasoning-seed"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-advisor"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-threshold"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-language"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-panel"]')).not.toBeNull()
    // And 具体设置不直接铺在主列表上
    for (const moved of [
      'settings-row-cache-warmup', 'settings-row-retrieval', 'settings-row-cache-wait-warmup',
      'settings-row-compact-threshold', 'settings-row-cache-affinity', 'settings-row-plan-mode-pipeline',
      'settings-row-dispatch-execution-guard', 'settings-row-tool-runaway-guard',
      'settings-row-team-policy-cache-guard', 'settings-row-media-tools',
    ]) expect(container.querySelector(`[data-dsh-part="${moved}"]`)).toBeNull()
    // And 名称与说明用的是本插件的文案
    expect(container.textContent).toContain(zh.settingsCacheGroupName)
    expect(container.textContent).toContain(zh.settingsExecutionGroupName)
    expect(container.textContent).toContain(zh.settingsToolsGroupName)
    expect(container.textContent).toContain(zh.settingsReasoningSeedName)
    expect(container.textContent).toContain(zh.settingsAdvisorEnabledName)
    expect(container.textContent).toContain(zh.settingsThresholdName)
    expect(container.textContent).toContain(zh.settingsLanguageName)
    expect(container.textContent).toContain(zh.settingsPanelName)
    expect(container.textContent).toContain(zh.settingsHint)
    // And 主列表只剩九张卡片
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(9)
  })

  it('三个分类入口分别打开对应二级页并可返回', async () => {
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))

    await openSettingsGroup('cache')
    expect(container.querySelector('[data-dsh-part="settings-cache-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(5)
    expect(container.textContent).toContain(zh.settingsCacheGroupNote)
    expect(container.querySelector('[data-dsh-part="settings-row-cache-warmup"]')).not.toBeNull()
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-back"]')!.click() })
    expect(container.querySelector('[data-dsh-part="settings-row-cache-group"]')).not.toBeNull()

    await openSettingsGroup('execution')
    expect(container.querySelector('[data-dsh-part="settings-execution-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(8)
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

  it('顾问配置通过二级页进入，返回后主列表恢复', async () => {
    // Given 主列表里的顾问卡片只保留总开关和配置入口
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    expect(container.querySelector('[data-dsh-part="settings-advisor-detail"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-switch"]')!.getAttribute('aria-checked')).toBe('false')

    // When 点开配置（总开关关闭时也可先调整参数）
    const configure = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-configure"]')!
    expect(configure.getAttribute('aria-label')).toBe(`${zh.settingsAdvisorEnabledName} · ${zh.settingsAdvisorConfigure}`)
    await act(async () => { configure.click() })

    // Then 五个关联项进入二级页，主列表不再渲染它们
    expect(container.querySelector('[data-dsh-part="settings-advisor-detail"]')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(5)
    expect(container.textContent).toContain(zh.settingsAdvisorDetailHint)
    expect(container.querySelector('[data-dsh-part="settings-advisor-budget"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-output"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-context"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-timeout"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-advisor-retry"]')).not.toBeNull()

    // When 返回设置
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-back"]')!.click()
    })

    // Then 回到主列表，配置入口仍在
    expect(container.querySelector('[data-dsh-part="settings-advisor-detail"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-advisor"]')).not.toBeNull()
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

  it('精简思考示范选中胶囊与返回按钮不把填充底色 token 当文字色，避免暗色皮肤点不亮', () => {
    installProgressUpdatesStyles()
    const style = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${PLUGIN_ID}/${PROGRESS_STYLE_NAME}"]`)
    const css = style?.textContent ?? ''
    const selectedRule = css.match(/\.dsh-progress-seed-choice\[aria-checked=true\]\{[^}]+\}/)?.[0] ?? ''
    expect(selectedRule).toContain('color:var(--dsw-alias-label-primary')
    expect(selectedRule).not.toContain('color:var(--dsw-alias-button-info-fill')
    const dotRule = css.match(/\.dsh-progress-seed-choice\[aria-checked=true\]::before\{[^}]+\}/)?.[0] ?? ''
    expect(dotRule).toContain('--dsw-alias-state-success-primary')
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
    await act(async () => {
      seedRouteButton('deepseek-account', 'deepseek-flash').click()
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
    // Given 一份没写过顾问字段的表单
    const form = fakeForm({ progressUpdates: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    // When 打开开关
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => { toggle.click() })
    // Then 写的是根字段 advisorEnabled
    expect(form.writes).toContainEqual(['advisorEnabled', true])
    // When 打开顾问的二级配置页
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-advisor-configure"]')!.click()
    })
    // And 未写入过的数字字段回落到宿主 schema 的默认值
    const budget = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-advisor-budget"]')!
    expect(budget.value).toBe('200000')
    const retries = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-advisor-retry"]')!
    expect(retries.value).toBe('1')
    // When 把预算改成范围内整数（React 受控输入要走原生 value setter 才能触发 onChange）
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(budget, '500000')
      budget.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Then 写的是 advisorSessionTokenBudget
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
    // 256 是宿主 schema 的下限，12 必须留在输入框里而不提交。
    expect(form.writes.some(([field]) => field === 'advisorMaxTokens')).toBe(false)
    expect(output.value).toBe('12')
  })

  it('点「打开进展面板」真的调用了 openTab（vi.fn + 真实 click）', async () => {
    // Given 一个记录 openTab 参数的假侧栏，以及一个假设置壳
    const openTab = vi.fn()
    const close = vi.fn()
    const { ctx, registrations } = makeCtx({ sidebarRightTabs: { register: () => () => {} }, sidebarRight: { openTab } })
    installProgressUpdatesClient(ctx)
    const section = registrationOf(registrations, 'settings.section')
    const face = section.inject?.() as { openPanel: () => void }
    // And 用入口注入的 openPanel 渲染真正的设置组件
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: face.openPanel, close, settings: fakeForm({ progressUpdates: true }),
    } as never)))
    // When 用户真的点了那个按钮（派发一个真实的 DOM click 事件，而不是直接调
    //      注入函数——只断言"注入了函数"证明不了入口是通的）
    const button = container.querySelector<HTMLElement>('[data-dsh-part="settings-open"]')!
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    // Then —— 这一行就是「按钮调用了 openTab」的证据：
    //      参数正是阶段一声明的那个 kind，两段用的是同一套身份
    expect(openTab).toHaveBeenCalledTimes(1)
    expect(openTab).toHaveBeenCalledWith(PANEL_TAB_KIND)
    // And 打开之后设置弹层自行收起，用户才看得见侧栏
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('开关写的是本插件 Config 的 progressUpdates，阈值写 progressUpdatesNudgeThreshold', async () => {
    // Given 一份可写的表单
    const form = fakeForm({ progressUpdates: false, progressUpdatesNudgeThreshold: 8 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    // When 用户点开关
    await act(async () => { container.querySelector<HTMLElement>('[data-dsh-part="settings-switch"]')!.click() })
    // Then 写的是本插件 Config 的根字段名（不是源实现那套 enabled / nudgeThreshold）
    expect(form.writes).toEqual([['progressUpdates', true]])
    // When 用户改阈值
    const input = container.querySelector<HTMLInputElement>('[data-dsh-part="settings-threshold"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '12')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // Then 阈值同样落到本插件 Config 的字段上
    expect(form.writes).toEqual([['progressUpdates', true], ['progressUpdatesNudgeThreshold', 12]])
  })

  it('阈值缺键时的回退值与宿主 schema 的默认值同一个数（防再次漂移）', async () => {
    // Given 一份老配置：根本没有写过阈值这个字段
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    // Then 输入框显示的就是宿主真正会用的那个默认值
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
    // 缺键 = 开：宿主 schema 上是 `default(true)`，老配置没有这个键时界面必须
    // 同样读成开，否则用户看到的是关着、而调度模式其实照旧自动进计划模式。
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')?.getAttribute('aria-checked')).toBe('true')

    // 显式 false 才是关：这一行读的是「不等于 false」，不是「等于 true」。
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
    // 落到核心行 Config 的根字段上，与 schedule 里的 planModePipeline 是同一个键
    expect(form.writes).toEqual([['planModePipeline', false]])
  })

  it('调度执行守卫开关缺键时读成开，显式关闭时回显关闭', async () => {
    // 缺键 = 开：宿主 schema 上是 default(true)，老配置没有这个键时界面必须同样读成开。
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')?.getAttribute('aria-checked')).toBe('true')

    // 显式 false 才是关：这一行读的是「不等于 false」，不是「等于 true」。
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
    // 缺键读成开，所以点一下写的是 false。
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
    // 缺键 = 开：宿主 schema 上是 default(true)，老配置没有这个键时界面必须同样读成开。
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.getAttribute('aria-checked')).toBe('true')

    // 显式 false 才是关：这一行读的是「不等于 false」，不是「等于 true」。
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
    // 缺键读成开，所以点一下写的是 false。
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
    // Given 一份可写表单，语言停在默认 auto
    const form = fakeForm({ progressUpdates: true, progressUpdatesLanguage: 'auto' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))
    const select = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-language"]')!
    // Then 下拉里正好四项，取值与宿主 Config 的枚举逐字一致（ru 是后加的语言档位）
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['auto', 'zh', 'en', 'ru'])
    // When 用户选了 English
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, 'en')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    // Then 写的是本插件 Config 的根字段，不是别处的同名设置
    expect(form.writes).toEqual([['progressUpdatesLanguage', 'en']])
  })

  it('没有设置服务时控件只读，说明行写明原因', async () => {
    // Given 一个没有 configForms 的部署
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(),
    } as never)))
    // Then 主列表的开关与输入框都是禁用的
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLInputElement>('[data-dsh-part="settings-threshold"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-language"]')?.disabled).toBe(true)

    await openSettingsGroup('cache')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-warmup-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-retrieval-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-wait-warmup-switch"]')?.disabled).toBe(true)
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-back"]')!.click() })

    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')?.disabled).toBe(true)
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-execution-back"]')!.click() })

    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-media-tools-switch"]')?.disabled).toBe(true)
    // And 说明行说清了为什么
    expect(container.textContent).toContain(zh.settingsUnavailable)
  })

  it('没有侧栏服务时按钮退化成空操作，不把设置页带下水', async () => {
    // Given 一个没装 ui-sidebar-right 的上下文
    const { ctx, registrations } = makeCtx()
    installProgressUpdatesClient(ctx)
    const section = registrationOf(registrations, 'settings.section')
    const face = section.inject?.() as { openPanel: () => void }
    // When 点开面板
    // Then 不抛错（按钮永远不该把 GUI 带下水）
    expect(() => face.openPanel()).not.toThrow()
  })
})

/**
 * 只数**会话轮询**的那些请求。
 *
 * 客户端挂载时会先发一次宿主探针，URL 与数据请求相同（只是不带 session）：组件
 * 可以被单独关掉，面板与设置分区要跟着宿主一起消失。探针永远是第一次调用，所以
 * 取它的后面那几次。
 * @param fakeFetch - 用例里的假 fetch。
 * @returns 探针之后的调用。
 */
function dataCalls(fakeFetch: { mock: { calls: unknown[][] } }): unknown[][] {
  const calls = fakeFetch.mock.calls
  const first = calls[0]
  const isProbe = first !== undefined && String(first[0]) === PROGRESS_UPDATES_PATH
  return isProbe ? calls.slice(1) : calls
}

describe('C. 取数：真的请求宿主路由', () => {
  const FIXTURE: ProgressUpdate = { id: 'pu-1', title: '读仓库结构', message: '已读完 packages 目录。', at: 1_700_000_000_000 }

  /** 假时钟：setInterval / setTimeout 只记账，测试自己决定什么时候打一拍。 */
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

  /** 等到所有微任务与已 resolve 的 promise 都跑完。 */
  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('面板订阅后确实发出指向 api/dsh-progress-updates/updates 的请求', async () => {
    // Given 一个假 fetch 与一个浏览器上下文
    const fakeFetch = vi.fn(async () => Response.json({ updates: [] }))
    vi.stubGlobal('fetch', fakeFetch)
    const { ctx, registrations } = makeCtx()
    installProgressUpdatesClient(ctx)
    const inject = registrationOf(registrations, 'sidebar.right.pane.tab').inject as (sessionId: string) => { source: ProgressSnapshotSource }
    // When 面板拿到注入的数据源并订阅（框架渲染页签正文时就是这么做的）
    const unsubscribe = inject('session-abc').source.subscribe(() => {})
    await flush()
    // Then —— 这一行就是「取数客户端真的发请求到那条路由」的证据
    expect(dataCalls(fakeFetch)).not.toHaveLength(0)
    const [url] = dataCalls(fakeFetch)[0] as unknown as [string]
    expect(String(url)).toContain(PROGRESS_UPDATES_PATH)
    expect(String(url)).toBe(`${PROGRESS_UPDATES_PATH}?session=session-abc`)
    // And 路径是文档相对的（子路径部署时靠它解析到入口目录）
    expect(String(url).startsWith('/')).toBe(false)
    unsubscribe()
  })

  it('路由返回的进展真的进到面板快照里，并渲染出来', async () => {
    // Given 宿主路由会返回一条进展
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ updates: [FIXTURE] })))
    const { ctx, registrations } = makeCtx()
    installProgressUpdatesClient(ctx)
    const inject = registrationOf(registrations, 'sidebar.right.pane.tab').inject as (sessionId: string) => { source: ProgressSnapshotSource }
    const source = inject('session-abc').source
    // When 面板组件订阅并渲染
    await act(async () => root.render(createElement(ProgressUpdatesTab, { source } as never)))
    await flush()
    // Then 快照里是那条进展，页面上也显示了它的标题
    expect(source.getSnapshot()).toEqual([FIXTURE])
    expect(container.textContent).toContain('读仓库结构')
    expect(container.textContent).toContain('共 1 条')
  })

  it('宿主 403 时保留上一份快照，不抛异常', async () => {
    // Given 第一次成功、第二次被宿主拒绝（loopback 之外的来源就是 403）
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
    // When 下一拍轮询撞上 403
    clock.intervals[0]?.handler()
    await flush()
    // Then 快照还是上一份，没有任何异常冒出来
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
    // Given 槽位没有把 sessionId 传下来
    const fakeFetch = vi.fn(async () => Response.json({ updates: [FIXTURE] }))
    vi.stubGlobal('fetch', fakeFetch)
    const clock = makeTimers()
    const source = createHostProgressSource(undefined, { timers: clock.timers, isVisible: () => true })
    const unsubscribe = source.subscribe(() => {})
    await flush()
    // Then 请求地址上没有 session 参数（宿主对空 session 的语义是「当前/合并桶」）
    const [url] = fakeFetch.mock.calls[0] as unknown as [string]
    expect(String(url)).toBe(PROGRESS_UPDATES_PATH)
    unsubscribe()
  })

  it('插件卸载时停掉所有轮询', async () => {
    // Given 子模块挂载并订阅了一份按会话的源
    const fakeFetch = vi.fn(async () => Response.json({ updates: [] }))
    vi.stubGlobal('fetch', fakeFetch)
    const { ctx, registrations, disposers } = makeCtx()
    installProgressUpdatesClient(ctx)
    const inject = registrationOf(registrations, 'sidebar.right.pane.tab').inject as (sessionId: string) => { source: ProgressSnapshotSource }
    const source = inject('session-abc').source
    const unsubscribe = source.subscribe(() => {})
    await flush()
    expect(dataCalls(fakeFetch)).toHaveLength(1)
    // When 插件行被卸载（effect 的清理函数全部执行）
    for (const dispose of disposers) dispose()
    // Then 原来那份源已经停掉：它后续的订阅者只登记监听，不再发请求
    //      （stop() 是终态——卸载路径上的一次迟到重订阅不能给插件留下常驻定时器）
    expect(() => source.subscribe(() => {})).not.toThrow()
    expect(dataCalls(fakeFetch)).toHaveLength(1)
    unsubscribe()
  })
})

describe('D. 侧栏页签：身份一致', () => {
  it('阶段一声明的 kind 与阶段二两处槽位注册的 key 对得上', () => {
    // Given 一个装着侧栏类型注册表与导航面的上下文
    const definitions: Array<{ id: string; kind: string; patterns?: readonly string[] }> = []
    const { ctx, registrations } = makeCtx({
      sidebarRightTabs: { register: (definition: { id: string, kind: string }) => { definitions.push(definition); return () => {} } },
      sidebarRight: { openTab: vi.fn() },
    })
    // When 子模块挂载
    installProgressUpdatesClient(ctx)
    // Then 恰好声明了一个页面型页签类型
    expect(definitions).toHaveLength(1)
    expect(definitions[0]!.kind).toBe(PANEL_TAB_KIND)
    expect(definitions[0]!.id).toBe(PANEL_TAB_ID)
    expect(definitions[0]!.patterns).toBeUndefined()
    // And 阶段二的两处 key 都等于阶段一的 id —— 两阶段对不上就渲染不出正文
    expect(registrationOf(registrations, 'sidebar.right.pane.tab').key).toBe(definitions[0]!.id)
    expect(registrationOf(registrations, 'sidebar.right.pane.tab.title').key).toBe(definitions[0]!.id)
  })

  /**
   * 回归守卫：右侧栏 guide 页里必须有「进展更新」那一格。
   *
   * 页签类型只是声明，**guide 条目才是用户在右侧栏里看得见、点得到的入口**。
   * 线上真出现过这一格缺失：面板注册齐全但右侧栏空着，用户根本找不到它。
   * 所以这里钉住三件事：有一条 guide 项、它有标题与彩色图标、它是点得开的。
   */
  it('右侧栏 guide 里有一格进展更新，且带彩色图标', () => {
    // Given 装着侧栏类型注册表的上下文
    const definitions: Array<{
      id: string
      kind: string
      guide?: ReadonlyArray<{ id: string, order: number, title: () => string, description?: () => string, icon?: unknown }>
    }> = []
    const { ctx } = makeCtx({
      sidebarRightTabs: { register: (definition: never) => { definitions.push(definition); return () => {} } },
      sidebarRight: { openTab: vi.fn() },
    })
    // When 子模块挂载
    installProgressUpdatesClient(ctx)
    // Then 恰好一格 guide 入口，且它带着可渲染的标题与图标
    const guide = definitions[0]?.guide
    expect(guide).toBeDefined()
    expect(guide).toHaveLength(1)
    expect(guide![0]!.title()).toBe(zh.progressTitle)
    expect(guide![0]!.order).toBeTypeOf('number')
    // icon 必须是组件（平台会把它当 ComponentType 渲染），不是字符串也不是空
    expect(typeof guide![0]!.icon === 'function' || typeof guide![0]!.icon === 'object').toBe(true)
    // And 说明行也走本插件字典，不是硬编码
    expect(guide![0]!.description?.()).toBe(zh.progressGuideNote)
  })

  it('guide 图标能渲染出彩色 SVG（不依赖 currentColor）', async () => {
    const { ProgressUpdatesArtwork } = await import('../../src/client/features/progress-updates/guide-artwork.tsx')
    await act(async () => root.render(createElement(ProgressUpdatesArtwork, { size: 36 })))
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg!.getAttribute('viewBox')).toBe('0 0 36 36')
    // 带自己的填充色（渐变引用或十六进制），而不是完全交给 currentColor
    expect(container.innerHTML).toContain('linearGradient')
    expect(container.innerHTML).toMatch(/#[0-9A-Fa-f]{6}/)
  })
})

/**
 * 假的服务设置表单服务：`createProgressSettingsForm` 只要求它有 `get` 与
 * `describe` 两个成员。
 *
 * @param value - 这一份配置条目的解析值。
 * @returns 可以交给 `ctx.get('configForms')` 的服务。
 */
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
  /**
   * 回归守卫：右侧栏的「进展更新」那一格，是在宿主提供 `sidebarRightTabs`
   * **之后**才注册进去的。宿主服务比本插件晚上线时，入口就整格消失——用户看
   * 不到、也点不开面板，只剩设置页里一个打不开的按钮。
   *
   * 修法是 `ctx.inject(['sidebarRightTabs'], ...)`：服务上线时自动补注册。
   */
  it('侧栏服务晚于本插件上线时，等它上线就补注册页签类型与 guide 入口', () => {
    // Given 一个还没有侧栏服务的上下文
    const { ctx, pendingInjects, services } = makeCtx()

    // When 子模块挂载
    installProgressUpdatesClient(ctx)

    // Then 它没有就地注册（服务还不在），而是**等着**它上线
    expect(pendingInjects).toHaveLength(1)
    expect(pendingInjects[0]!.deps).toEqual(['sidebarRightTabs'])

    // When 宿主的服务上线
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

    // Then 那一格补上了：页签类型 + guide 入口都在
    expect(definitions).toHaveLength(1)
    expect(definitions[0]!.id).toBe(PANEL_TAB_ID)
    expect(definitions[0]!.kind).toBe(PANEL_TAB_KIND)
    expect(definitions[0]!.guide).toHaveLength(1)
  })

  /**
   * 回归守卫：设置服务（`configForms`）晚上线时，设置页不能永远停在只读态。
   */
  it('设置服务晚于本插件上线时，设置页重新取一次就拿到可写表单', () => {
    // Given 一个还没有设置服务的上下文
    const { ctx, registrations, services } = makeCtx()
    installProgressUpdatesClient(ctx)
    const section = registrationOf(registrations, 'settings.section')

    // Then 第一次取：没有设置服务，开关只能只读
    const before = section.inject?.() as { openPanel: () => void, settings?: unknown }
    expect(before.settings).toBeUndefined()

    // When 设置服务上线，用户再次打开设置页
    services.configForms = fakeConfigFormsService({ progressUpdates: true, progressUpdatesNudgeThreshold: 8 })
    const after = section.inject?.() as { openPanel: () => void, settings?: unknown }

    // Then 这一次拿到了表单，开关可写
    expect(after.settings).toBeDefined()
  })

  /**
   * 回归守卫：默认开启。表单里还没有这个字段（宿主还没答上来、或用的是默认值）
   * 时，开关必须显示为**开**，而不是因为「读到 undefined」显示成关。
   */
  it('表单没有给出这个字段时，开关显示为开启（默认开箱即用）', async () => {
    // Given 一份还没有 progressUpdates 字段的表单
    const form = fakeForm({})

    // When 渲染设置分区
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      openPanel: vi.fn(), close: vi.fn(), settings: form,
    } as never)))

    // Then 开关是开的
    expect(container.querySelector<HTMLElement>('[data-dsh-part="settings-switch"]')?.getAttribute('aria-checked')).toBe('true')
  })
})

describe('E. 进展更新的 ProgressUpdate 与宿主同形（双向赋值）', () => {
  it('客户端类型可以喂给宿主类型，反之亦然', () => {
    // Given 一条按客户端契约构造的进展
    const client: ProgressUpdate = { id: 'a', title: 't', message: 'm', at: 1, source: 's' }
    // When/Then 它可以原样当作宿主那一份用——形状漂移会在这里编译失败
    const host: HostProgressUpdate = client
    expect(host).toEqual(client)
    const back: ProgressUpdate = host
    expect(back).toEqual(client)
  })
})

describe('F. 面板的三个已修问题（回归守卫）', () => {
  /**
   * 守卫一：多条可以**同时**展开。
   * 线上真出现过：展开下面那条会把上面那条关掉，因为展开状态是单个 id。
   */
  it('展开两条时两条都保持展开，互不排挤', async () => {
    const updates = [
      { id: 'a', title: '第一条', message: '正文 A', at: 1 },
      { id: 'b', title: '第二条', message: '正文 B', at: 2 },
    ]
    await act(async () => root.render(createElement(ProgressUpdatesPanel, { updates } as never)))
    const headers = () => Array.from(container.querySelectorAll('[data-dsh-part="update-header"]'))
    // 默认最新一条（b）展开、a 收起
    expect(headers()[0]!.getAttribute('aria-expanded')).toBe('false')
    expect(headers()[1]!.getAttribute('aria-expanded')).toBe('true')
    // 展开 a 之后，b **仍然**展开 —— 这就是本条要钉住的行为
    await act(async () => headers()[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(headers()[0]!.getAttribute('aria-expanded')).toBe('true')
    expect(headers()[1]!.getAttribute('aria-expanded')).toBe('true')
    // 两条正文同时在场
    expect(container.querySelectorAll('[data-dsh-part="update-message"]')).toHaveLength(2)
  })

  /** 守卫二：正文真的按 Markdown 渲染，不是原文照搬。 */
  it('正文里的列表与行内标记渲染成元素，而不是原样显示星号', async () => {
    const updates = [{
      id: 'a',
      title: '带格式的进展',
      message: '这一段是**粗体**与 `代码`。\n\n- 第一条\n- 第二条',
      at: 1,
    }]
    await act(async () => root.render(createElement(ProgressUpdatesPanel, { updates } as never)))
    const body = container.querySelector('[data-dsh-part="update-message"]')!
    // 块级：列表被解析成 li
    expect(body.querySelectorAll('li')).toHaveLength(2)
    // 行内：粗体与代码成为元素
    expect(body.querySelector('[data-dsh-part="md-strong"]')?.textContent).toBe('粗体')
    expect(body.querySelector('[data-dsh-part="md-code"]')?.textContent).toBe('代码')
    // 原文的双星号与反引号不该以纯文本形式残留
    expect(body.textContent).not.toContain('**粗体**')
  })

  /**
   * 守卫二之补：**GFM 表格**。
   *
   * 早先版本把表格当「超出契约」排除了，于是一份带表格的进展在面板里整块显示成
   * 一堆竖线（用户看到的就是原样管道符）。这条用例钉住：表头进 thead、数据行进
   * tbody、对齐方式真的落到单元格上，且原文的 `|` 分隔行不再以文本形式残留。
   */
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
    // 表头三格、数据两行三列
    expect(table!.querySelectorAll('thead th')).toHaveLength(3)
    expect(table!.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(table!.querySelectorAll('tbody td')).toHaveLength(6)
    expect(table!.querySelector('thead th')?.textContent).toBe('题')
    expect(table!.querySelectorAll('tbody tr')[0]!.querySelectorAll('td')[2]!.textContent).toBe('RangeError')
    // 对齐：第 1 列左、第 2 列居中、第 3 列右
    const headerCells = Array.from(table!.querySelectorAll('thead th')) as HTMLElement[]
    expect(headerCells[0]!.style.textAlign).toBe('left')
    expect(headerCells[1]!.style.textAlign).toBe('center')
    expect(headerCells[2]!.style.textAlign).toBe('right')
    // 分隔行与原文管道符不该以纯文本残留
    expect(body.textContent).not.toContain(':---')
    expect(body.textContent).not.toContain('| CONC-04')
  })

  /** 表格识别的前瞻条件：只有表头 + 分隔行同时在场才认，孤立的竖线不算表格。 */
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

  /** 守卫三：计数文案的 {n} 必须被替换（线上出现过「共 {n} 条」）。 */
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

/**
 * 同包多组件之后，「进展更新」可以被单独关掉。
 *
 * 关掉只卸掉宿主那一行，浏览器半边仍随本包的 bundle 加载；因此面板、页签与设置
 * 分区必须自己发现宿主不在并撤掉——否则插件管理页上写着「已关闭」，页面上却还
 * 挂着一格永远空的「进展更新」。
 */
describe('E. 宿主那一行被单独关掉', () => {
  /** 让已经排队的微任务跑完（探测的回调挂在这些微任务上）。 */
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  /** 一个会记住谁还活着的槽位面：disposer 真的把注册摘掉。 */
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
    // 路由自己回 JSON 404 才是「没装」；网关的纯文本 404 不算。
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { ok: false, error: 'not found' },
      { status: 404, headers: { 'content-type': 'application/json' } },
    )))
    const { ctx, live } = trackingCtx()
    installProgressUpdatesClient(ctx)
    // 探测是异步的：先按「装着」乐观注册，探测回来再决定。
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