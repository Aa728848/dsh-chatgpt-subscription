// @vitest-environment jsdom
/** Browser tests for the agent-runtime settings section. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  SETTINGS_SECTION_ID,
  SETTINGS_SECTION_ORDER,
  installProgressUpdatesClient,
} from '../../src/client/features/progress-updates/index.ts'
import { ProgressUpdatesSettingsSection } from '../../src/client/features/progress-updates/settings-section.tsx'
import { PLUGIN_ID } from '../../src/client/common/plugin-style.ts'
import { STYLE_NAME as PROGRESS_STYLE_NAME, installProgressUpdatesStyles } from '../../src/client/features/progress-updates/styles.ts'
import { SeedProviderIcon } from '../../src/client/features/progress-updates/seed-provider-icon.tsx'
import type { ProgressSettingsForm, ProgressUpdatesSettingsValues } from '../../src/client/features/progress-updates/settings-binding.ts'
import type { ReasoningSeedProviderInfo, ReasoningSeedRouteOption } from '../../src/shared/reasoning-seed-models.ts'
import { REASONING_SEED_NAME_MEMORY_KEY } from '../../src/client/features/progress-updates/reasoning-seed-catalog.ts'
import { NS_PROGRESS_UPDATES, en, zh } from '../../src/client/features/progress-updates/locales.ts'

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

async function openSettingsGroup(part: 'cache' | 'execution' | 'tools'): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>(`[data-dsh-part="settings-${part}-configure"]`)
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



  it('点击一级设置行的文字或空白区域也能进入二级页', async () => {
    const form = fakeForm({ cacheWarmup: false, scaffoldingMode: 'minimal' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
    } as never)))

    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.dsh-progress-card[data-nav]'))
    expect(rows).toHaveLength(9)
    expect(rows.every((row) => row.tagName === 'BUTTON' && row.type === 'button')).toBe(true)
    expect(rows.every((row) => row.querySelectorAll('button').length === 0)).toBe(true)

    const cacheRow = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-row-cache-group"]')!
    await act(async () => { cacheRow.querySelector<HTMLElement>('.dsh-progress-card-copy')!.click() })
    expect(container.querySelector('[data-dsh-part="settings-cache-detail"]')).not.toBeNull()
  })

  it('二级页沿用一级页的紧凑行距和图标但不加外框', async () => {
    const form = fakeForm({ })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
    } as never)))

    const pages = [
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
    const form = fakeForm({ cacheWarmup: false, scaffoldingMode: 'minimal' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
    } as never)))
    const chipsOf = (part: string): string[] => Array.from(
      container.querySelectorAll(`[data-dsh-part="${part}"] .dsh-progress-chip`),
      (node) => node.textContent ?? '',
    )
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
    expect(container.querySelectorAll('.dsh-progress-card')).toHaveLength(9)
  })

  it('顾问配置通过二级页进入，全局开关在二级页内，返回后主列表恢复', async () => {
    const form = fakeForm({ })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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
    const form = fakeForm({ })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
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
    const form = fakeForm({ reasoningSeedTargets: [] })
    const load = vi.fn(async () => SEED_ROUTE_CATALOG)
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadReasoningSeedRoutes: load,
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
    const form = fakeForm({ reasoningSeedTargets: [] })
    let finish!: (routes: readonly ReasoningSeedRouteOption[]) => void
    const loading = new Promise<readonly ReasoningSeedRouteOption[]>((resolve) => { finish = resolve })
    const load = vi.fn(async (options?: {
      readonly onRoutes?: (routes: readonly ReasoningSeedRouteOption[]) => void
    }) => {
      options?.onRoutes?.(SEED_ROUTE_CATALOG.filter((route) => route.provider === 'qoder'))
      return loading
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadReasoningSeedRoutes: load,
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
      settings: form, loadReasoningSeedRoutes: load,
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
      settings: form, loadReasoningSeedRoutes: load,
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
      reasoningSeedTargets: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      key: 'after-disable',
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
    const form = fakeForm({ reasoningSeedTargets: [{ provider: 'qoder', model: 'MiniMax-M4' }] })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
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
      reasoningSeedTargets: [{ provider: 'qoder', model: 'MiniMax-M4' }],
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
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
      deepseekV41FlashReasoningSeed: true,
      minimaxM4ReasoningSeed: true,
    })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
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
      user: { },
      value: { },
      revision: 1,
    }
    const rejectingForm: ProgressSettingsForm = {
      subscribe: () => () => undefined,
      getSnapshot: () => writableSnapshot,
      set: async () => false,
      dispose: () => undefined,
    }
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: rejectingForm, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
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
      user: { },
      value: { },
      revision: 2,
    }
    const readonlyForm: ProgressSettingsForm = {
      subscribe: () => () => undefined,
      getSnapshot: () => readonlySnapshot,
      set: async () => false,
      dispose: () => undefined,
    }
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      key: 'readonly', settings: readonlyForm, loadReasoningSeedRoutes: async () => SEED_ROUTE_CATALOG,
    } as never)))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-reasoning-seed-configure"]')!.click()
    })
    const readonlyAlert = container.querySelector('[data-dsh-part="settings-reasoning-seed-error"]')
    expect(readonlyAlert?.getAttribute('role')).toBe('alert')
    expect(readonlyAlert?.textContent).toContain(zh.settingsUnavailable)
  })

  it('顾问设置行写入的是本插件 Config 的 advisor 字段', async () => {
    const form = fakeForm({ })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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
    const form = fakeForm({ })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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




  it('压缩阈值逐字输入期间不回写，失焦时才提交一次', async () => {
    const form = fakeForm({ compactAfterTasksThreshold: 1 })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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
      settings: form,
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
      settings: form,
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
      settings: form,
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
      settings: form,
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
      settings: form,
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
      settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')?.getAttribute('aria-checked')).toBe('true')

    // Only an explicit false is off: this reads "not false", not "true".
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: fakeForm({ planModePipeline: false }),
    } as never)))
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('计划模式管线开关写回的是本插件 Config 的 planModePipeline', async () => {
    const form = fakeForm({ planModePipeline: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
    } as never)))
    await openSettingsGroup('execution')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-plan-mode-pipeline-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['planModePipeline', false]])
  })

  it('调度执行守卫开关缺键时读成开，显式关闭时回显关闭', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')?.getAttribute('aria-checked')).toBe('true')

    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: fakeForm({ dispatchExecutionGuard: false }),
    } as never)))
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('调度执行守卫开关写回的是本插件 Config 的 dispatchExecutionGuard', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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
      settings: form,
    } as never)))
    await openSettingsGroup('execution')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-tool-runaway-guard-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['toolRunawayGuard', false]])
  })

  it('没有设置服务时调度执行守卫开关是禁用的', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      } as never)))
    await openSettingsGroup('execution')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-dispatch-execution-guard-switch"]')?.disabled).toBe(true)
  })

  it('Agent Teams 策略段开关缺键时读成开，显式 false 才回显关闭', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: fakeForm({}),
    } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.getAttribute('aria-checked')).toBe('true')

    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: fakeForm({ teamPolicyCacheGuard: false }),
    } as never)))
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('Agent Teams 策略段开关写回的是本插件 Config 的 teamPolicyCacheGuard', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
    } as never)))
    await openSettingsGroup('tools')
    const toggle = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(form.writes).toEqual([['teamPolicyCacheGuard', false]])
  })

  it('没有设置服务时 Agent Teams 策略段开关是禁用的', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-team-policy-cache-guard-switch"]')?.disabled).toBe(true)
  })

  it('媒体工具开关缺键读成开，点击写回 mediaTools 并显示重载与缓存提示', async () => {
    const form = fakeForm({})
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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
      settings: fakeForm({ mediaTools: false }),
    } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-media-tools-switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('没有设置服务时媒体工具开关禁用并说明原因', async () => {
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      } as never)))
    await openSettingsGroup('tools')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-media-tools-switch"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLElement>('[data-dsh-part="settings-row-media-tools"]')?.textContent).toContain(zh.settingsUnavailable)
  })

  it('未声明检索字段时设置页默认开启', async () => {
    const form = fakeForm({ cacheWarmup: true })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
    } as never)))
    await openSettingsGroup('cache')
    expect(container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-retrieval-switch"]')?.getAttribute('aria-checked')).toBe('true')
  })


  it('模型状态锚复用原配置键，任一专项开启即可独立选择档位', async () => {
    const form = fakeForm({ })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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
      } as never)))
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

  /** A late `configForms` service must not leave the settings page permanently read-only. */
  it('设置服务晚于本插件上线时，设置页重新取一次就拿到可写表单', () => {
    const { ctx, registrations, services } = makeCtx()
    installProgressUpdatesClient(ctx)
    const section = registrationOf(registrations, 'settings.section')

    const before = section.inject?.() as { settings?: unknown }
    expect(before.settings).toBeUndefined()

    services.configForms = fakeConfigFormsService({ cacheWarmup: false })
    const after = section.inject?.() as { settings?: unknown }

    expect(after.settings).toBeDefined()
  })

  /** A missing field must read as on, not off, because the host default is on. */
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
    const form = fakeForm({ promptInjectionEnabled: false, promptInjectionText: '', promptInjectionExcludePresets: 'dispatch' })
    const loadPresets = vi.fn(async () => [
      { id: 'direct', name: '直通模式', description: '极简直通' },
      { id: 'dispatch', name: '调度模式' },
      { id: 'reverse', name: '逆向模式' },
    ])
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadPromptInjectionPresets: loadPresets,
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
    const form = fakeForm({ promptInjectionEnabled: true, promptInjectionExcludePresets: 'direct, old-custom' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form,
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
    const form = fakeForm({ promptInjectionEnabled: true, promptInjectionExcludePresets: 'old-custom' })
    const loadPresets = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 'dispatch', name: '调度模式' }])
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadPromptInjectionPresets: loadPresets,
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
    const form = fakeForm({ promptInjectionEnabled: false, promptInjectionExcludePresets: '' })
    await act(async () => root.render(createElement(ProgressUpdatesSettingsSection, {
      settings: form, loadPromptInjectionPresets: async () => [],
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
