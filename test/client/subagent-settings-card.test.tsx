// @vitest-environment jsdom
/** Subagent card: registration in `plugins.item` at priority -10, summary/page rendering and the writes one save performs. Without configForms the whole registration is a no-op. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  GLOBAL_TARGET,
  SubagentSettingsController,
  parseRouteKey,
  routeKey,
  type SubagentFormScope,
  type SubagentModelRoute,
} from '../../src/client/features/subagent/subagent-card-controller.ts'
import {
  SUBAGENT_SLOT_ID,
  SUBAGENT_SLOT_ORDER,
  SUBAGENT_SLOT_PRIORITY,
  installSubagentSettingsCard,
} from '../../src/client/features/subagent/index.ts'
import { SubagentCard } from '../../src/client/features/subagent/SubagentCard.tsx'
import { NS_SUBAGENT, en, zh } from '../../src/client/features/subagent/locales.ts'
import { installSubagentStyles } from '../../src/client/features/subagent/styles.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const ROUTES: SubagentModelRoute[] = [
  { provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
  { provider: 'codex-chatgpt', model: 'gpt-5.6-mini' },
  { provider: 'kimi-code', model: 'kimi-for-coding' },
]

function makeForm<T>(initial: T, options: { writable?: boolean } = {}) {
  let value = initial
  let revision = 1
  const listeners = new Set<() => void>()
  const writes: Array<{ ops: ReadonlyArray<{ op: 'set' | 'unset'; path: readonly string[]; value?: unknown }>; revision?: number }> = []
  const snapshot = () => ({
    status: 'ready' as const,
    value,
    base: value,
    user: undefined as unknown,
    revision,
    writable: options.writable !== false,
  })
  const form: SubagentFormScope<T> & { writes: typeof writes; setValue(next: T): void } = {
    getSnapshot: snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    mutate: async (ops, expected) => {
      writes.push({ ops, revision: expected })
      for (const op of ops) {
        if (op.op === 'set') value = { ...(value as object), [op.path[0]!]: op.value } as T
      }
      revision += 1
      for (const listener of [...listeners]) listener()
      return true
    },
    writes,
    setValue: (next: T) => {
      value = next
      revision += 1
      for (const listener of [...listeners]) listener()
    },
  }
  return form
}

const CATALOG = [
  { provider: 'codex-chatgpt', providerName: 'ChatGPT', models: [
    { id: 'gpt-5.6-sol', name: '5.6 Sol' },
    { id: 'gpt-5.6-mini', name: '5.6 Mini' },
  ] },
  { provider: 'kimi-code', providerName: 'Kimi Code', models: [
    { id: 'kimi-for-coding', name: 'Kimi For Coding' },
  ] },
]

describe('subagent settings card', () => {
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
  })

  async function renderCard(options: {
    enabled?: boolean
    allowed?: SubagentModelRoute[]
    defaults?: SubagentModelRoute[]
    overrides?: Record<string, SubagentModelRoute[]>
    writable?: boolean
  } = {}) {
    const limits = makeForm({ maxDepth: 1, maxActiveSubagents: 4 }, { writable: options.writable })
    const models = makeForm(
      { enabled: options.enabled ?? true, allowedModels: options.allowed ?? ROUTES },
      { writable: options.writable },
    )
    const savePreferences = vi.fn(async (_patch: unknown) => {})
    const controller = new SubagentSettingsController({
      limits,
      modelSelection: models,
      loadCatalog: async () => ({ ok: true, groups: CATALOG }),
      loadPreferences: async () => ({
        subagentDefaultModels: options.defaults ?? ROUTES,
        subagentModelsByMainModel: options.overrides ?? {},
      }),
      savePreferences,
    })
    const face = controller.inject()
    const t = (key: keyof typeof zh): string => zh[key]
    await act(async () => {
      root.render(createElement(SubagentCard as never, { view: 'page', t, ...face }))
    })
    return { controller, limits, models, savePreferences, face }
  }

  it('renders the localized summary line for view=summary', async () => {
    const controller = new SubagentSettingsController({ loadPreferences: async () => ({}) })
    const face = controller.inject()
    const t = (key: keyof typeof zh): string => zh[key]
    await act(async () => {
      root.render(createElement(SubagentCard as never, { view: 'summary', t, ...face }))
    })
    expect(container.textContent).toBe('设置子智能体的递归层级、数量和模型。')
    controller.dispose()
  })

  it('renders one shared pair of limits alongside models without manual strategy controls', async () => {
    const { controller } = await renderCard()
    expect(container.querySelector('[data-dsh-part="subagent-form"]')).not.toBeNull()
    expect(container.querySelector<HTMLInputElement>('[data-dsh-part="plugin-config-subagent-depth"]')?.value).toBe('1')
    expect(container.querySelector<HTMLInputElement>('[data-dsh-part="plugin-config-subagent-capacity"]')?.value).toBe('4')
    expect(container.querySelectorAll('[data-dsh-part="subagent-limits"] input')).toHaveLength(2)
    expect(container.querySelector('[data-dsh-part="orchestration"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="swarm-model-settings"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="subagent-enabled-switch"]')?.getAttribute('aria-checked')).toBe('true')
    const select = container.querySelector('[data-dsh-part="subagent-main-model"]') as HTMLSelectElement
    expect(select.getAttribute('aria-label')).toBe(zh.subagentMainModelLabel)
    expect(select.options).toHaveLength(4)
    expect(select.options[0]!.value).toBe(GLOBAL_TARGET)
    expect(select.options[1]!.value).toBe('codex-chatgpt/gpt-5.6-sol')
    expect(container.querySelectorAll('[data-dsh-part="subagent-model"]')).toHaveLength(3)
    expect((container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).disabled).toBe(true)
    controller.dispose()
  })

  it('saves one pair of host limits, including depth zero, without rewriting model preferences', async () => {
    const { controller, limits, models, savePreferences } = await renderCard()
    const depth = container.querySelector<HTMLInputElement>('[data-dsh-part="plugin-config-subagent-depth"]')!
    const active = container.querySelector<HTMLInputElement>('[data-dsh-part="plugin-config-subagent-capacity"]')!
    const save = container.querySelector<HTMLButtonElement>('[data-dsh-part="subagent-save"]')!
    const edit = (input: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await edit(active, '0')
    await edit(depth, '1.5')
    expect(save.disabled).toBe(true)
    expect(container.textContent).toContain(zh.subagentCapacityInvalid)
    expect(container.textContent).toContain(zh.subagentDepthInvalid)
    expect(container.textContent).not.toContain(zh.subagentModelPerTargetRequired)
    await edit(active, '40')
    await edit(depth, '0')
    expect(limits.writes).toHaveLength(0)
    expect(save.disabled).toBe(false)
    await act(async () => { save.click() })
    expect(limits.writes).toEqual([{ revision: 1, ops: [
      { op: 'set', path: ['maxDepth'], value: 0 },
      { op: 'set', path: ['maxActiveSubagents'], value: 40 },
    ] }])
    expect(savePreferences).not.toHaveBeenCalled()
    expect(models.writes).toHaveLength(0)
    expect(save.disabled).toBe(true)
    controller.dispose()
  })

  it('keeps rejected limit edits visible and restores the shared values on discard', async () => {
    const { controller, limits, face } = await renderCard()
    limits.mutate = async () => false
    await act(async () => { face.editLimit('maxDepth', '5') })
    await act(async () => { face.save() })
    expect(face.store.getSnapshot()).toMatchObject({ dirty: true, failed: true, maxDepth: { value: '5' } })
    await act(async () => { face.discard() })
    expect(face.store.getSnapshot()).toMatchObject({ dirty: false, failed: false, maxDepth: { value: '1' } })
    controller.dispose()
  })

  it('creates a per-main-model override seeded from the global default on first toggle', async () => {
    const { controller, face, savePreferences } = await renderCard()
    await act(async () => { face.setActiveTarget('codex-chatgpt/gpt-5.6-sol') })
    expect(container.textContent).toContain(zh.subagentTargetFollowGlobalStatus)
    const rows = [...container.querySelectorAll<HTMLLabelElement>('[data-dsh-part="subagent-model"]')]
    await act(async () => { rows[1]!.querySelector('input')!.click() })

    expect(container.textContent).toContain(zh.subagentTargetOverrideStatus.replace('{count}', '2'))
    expect(container.querySelector('[data-dsh-part="subagent-reset-to-global"]')).not.toBeNull()
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    const patch = savePreferences.mock.calls[0]?.[0] as unknown as {
      subagentDefaultModels: SubagentModelRoute[]
      subagentModelsByMainModel: Record<string, SubagentModelRoute[] | null>
    }
    expect(patch.subagentModelsByMainModel['codex-chatgpt/gpt-5.6-sol']).toEqual([
      { provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
      { provider: 'kimi-code', model: 'kimi-for-coding' },
    ])
    controller.dispose()
  })

  it('removes an override with the reset-to-global button', async () => {
    const { controller, face, savePreferences } = await renderCard({
      overrides: { 'codex-chatgpt/gpt-5.6-sol': [{ provider: 'kimi-code', model: 'kimi-for-coding' }] },
    })
    await act(async () => { face.setActiveTarget('codex-chatgpt/gpt-5.6-sol') })
    expect(container.textContent).toContain(zh.subagentTargetOverrideStatus.replace('{count}', '1'))
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-reset-to-global"]') as HTMLButtonElement).click() })
    expect(container.textContent).toContain(zh.subagentTargetFollowGlobalStatus)
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    const patch = savePreferences.mock.calls[0]?.[0] as unknown as {
      subagentModelsByMainModel: Record<string, SubagentModelRoute[] | null>
    }
    // A removed key is sent as `null`, so the host deletes it from the document.
    expect(patch.subagentModelsByMainModel['codex-chatgpt/gpt-5.6-sol']).toBeNull()
    controller.dispose()
  })

  it('writes the union of every list to the host allowlist on save', async () => {
    const { controller, face, models, savePreferences } = await renderCard({
      allowed: [],
      defaults: [{ provider: 'codex-chatgpt', model: 'gpt-5.6-sol' }],
      overrides: { 'kimi-code/kimi-for-coding': [{ provider: 'kimi-code', model: 'kimi-for-coding' }] },
    })
    await act(async () => { face.toggleModel('codex-chatgpt/gpt-5.6-mini') })
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    expect(savePreferences).toHaveBeenCalledTimes(1)
    const write = models.writes[0]
    expect(write).toBeDefined()
    // The host allowlist must be the union of both lists, or a model in a per-primary list is rejected at dispatch.
    const allowed = write!.ops.find(op => op.path[0] === 'allowedModels')!.value as SubagentModelRoute[]
    expect(allowed.map(routeKey).sort()).toEqual([
      'codex-chatgpt/gpt-5.6-mini',
      'codex-chatgpt/gpt-5.6-sol',
      'kimi-code/kimi-for-coding',
    ])
    controller.dispose()
  })

  it('repairs a pending native allowlist sync after reopening settings', async () => {
    const first = ROUTES[0]!
    const child = ROUTES[2]!
    const { face, models } = await renderCard({
      allowed: [first],
      defaults: [first],
      overrides: { 'codex-chatgpt/gpt-5.6-sol': [child] },
    })
    // The plugin write landed but the native form still holds the previous list.
    expect(face.store.getSnapshot().dirty).toBe(true)
    await act(async () => face.save())
    expect(models.getSnapshot().value?.allowedModels).toEqual([first, child])
    expect(face.store.getSnapshot().dirty).toBe(false)
  })

  it('marks the draft invalid when the global list would end up empty', async () => {
    const { controller, face } = await renderCard({ defaults: [{ provider: 'codex-chatgpt', model: 'gpt-5.6-sol' }] })
    await act(async () => { face.toggleModel('codex-chatgpt/gpt-5.6-sol') })
    expect(container.textContent).toContain(zh.subagentModelPerTargetRequired)
    expect((container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).disabled).toBe(true)
    controller.dispose()
  })

  it('seeds the global default from the host allowlist when preferences are empty', async () => {
    const { controller, face } = await renderCard({ defaults: [] })
    // No global list in preferences: the host's allowedModels is the seed.
    const checked = [...container.querySelectorAll<HTMLInputElement>('[data-dsh-part="subagent-model"] input')]
    expect(checked.filter(input => input.checked)).toHaveLength(3)
    expect(container.textContent).toContain(zh.subagentChipGlobal.replace('{count}', '3'))
    controller.dispose()
  })

  it('registers into plugins.item with the shadowing priority and deduplicates entries("plugins.item") by id', () => {
    const registered: Array<Record<string, unknown>> = []
    const injections: string[] = []
    const forms = {
      get: (id: string) => makeForm(id === 'subagent' ? { maxDepth: 1, maxActiveSubagents: 4 } : { enabled: true, allowedModels: [] }),
      whileServed: (_namespaces: readonly string[], register: () => () => void) => register(),
    }
    const rawLedger = [
      { options: { id: 'subagent', order: 10, priority: -10, label: 'ours' } },
      { options: { id: 'shell', order: 5, priority: 0, label: 'shell' } },
      { options: { id: 'subagent', order: 10, priority: 0, label: 'host' } },
    ]
    const slots = {
      entries: (key: string) => (key === 'plugins.item' ? rawLedger : []),
      inject: (name: string, factory: () => () => void) => { injections.push(name); return factory() },
      register: (options: Record<string, unknown>, _component: unknown) => { registered.push(options); return () => {} },
    }
    const ctx = {
      effect: (fn: () => unknown) => { fn(); return () => {} },
      get: (name: string) => (name === 'configForms' ? forms : undefined),
      locale: { bind: () => (key: string) => key },
      slots,
    }
    const dispose = installSubagentSettingsCard(ctx as never)
    expect(injections).toContain('plugins.item')
    expect(registered).toHaveLength(1)
    expect(registered[0]!.name).toBe('plugins.item')
    expect(registered[0]!.id).toBe(SUBAGENT_SLOT_ID)
    expect(registered[0]!.order).toBe(SUBAGENT_SLOT_ORDER)
    expect(registered[0]!.priority).toBe(SUBAGENT_SLOT_PRIORITY)
    expect(registered[0]!.locale).toBe(NS_SUBAGENT)
    const deduped = slots.entries('plugins.item')
    expect(deduped).toHaveLength(2)
    expect(deduped.map(e => e.options.id)).toEqual(['shell', 'subagent'])
    expect((deduped[1]!.options as { label: string }).label).toBe('ours')
    dispose()
    expect(slots.entries('plugins.item')).toHaveLength(3)
  })

  it('is a clean no-op when configForms is absent', () => {
    const ctx = {
      effect: (fn: () => unknown) => { fn(); return () => {} },
      get: () => undefined,
      locale: { bind: () => (key: string) => key },
      slots: { inject: () => { throw new Error('must not be reached') }, register: () => () => {} },
    }
    expect(() => installSubagentSettingsCard(ctx as never)).not.toThrow()
  })

  it('parses a route key on the first slash only', () => {
    expect(parseRouteKey('codex-chatgpt/gpt-5.6-sol')).toEqual({ provider: 'codex-chatgpt', model: 'gpt-5.6-sol' })
    expect(parseRouteKey('openrouter/anthropic/claude')).toEqual({ provider: 'openrouter', model: 'anthropic/claude' })
    expect(parseRouteKey('nope')).toBeUndefined()
  })

  it('keeps the English and Chinese dictionaries on the same key set', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(en.subagentTitle).toBe('Subagent')
  })

  it('normalizes the real DSH ModelProviderGroup shape ({ id, name, models }) without undefined provider routes', async () => {
    const limits = makeForm({ maxDepth: 1, maxActiveSubagents: 8 })
    const models = makeForm({
      enabled: true,
      allowedModels: [
        { provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' },
        { provider: 'workbuddy-subscription', model: 'deepseek-v4.1-flash' },
      ],
    })
    const controller = new SubagentSettingsController({
      limits,
      modelSelection: models,
      loadCatalog: async () => ({
        ok: true,
        groups: [
          {
            id: 'minimax-code',
            name: 'MiniMax Code（编程订阅）',
            models: [{ id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash' }],
          },
          {
            id: 'workbuddy-subscription',
            name: 'WorkBuddy（CodeBuddy 订阅）',
            models: [{ id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash' }],
          },
        ] as unknown as never,
      }),
      loadPreferences: async () => ({ subagentDefaultModels: [], subagentModelsByMainModel: {} }),
      savePreferences: async () => {},
    })
    const face = controller.inject()
    const t = (key: keyof typeof zh): string => zh[key]
    await act(async () => {
      root.render(createElement(SubagentCard as never, { view: 'page', t, ...face }))
    })
    const select = container.querySelector('[data-dsh-part="subagent-main-model"]') as HTMLSelectElement
    expect(select.options[1]!.value).toBe('minimax-code/MiniMax-M3.1-Flash')
    expect(select.options[2]!.value).toBe('workbuddy-subscription/deepseek-v4.1-flash')
    expect(container.textContent).not.toContain('undefined/')
    expect(container.textContent).not.toContain(zh.subagentModelSelectionUnavailable)
    const checked = [...container.querySelectorAll<HTMLInputElement>('[data-dsh-part="subagent-model"] input')]
    expect(checked).toHaveLength(2)
    expect(checked.every(input => input.checked)).toBe(true)
    controller.dispose()
  })

  it('installs its own owned stylesheet', () => {
    installSubagentStyles()
    const tag = document.querySelector('style[data-plugin-css$="/subagent"]')
    expect(tag).not.toBeNull()
    expect(tag!.textContent).toContain('.dsh-subagent-form')
    expect(tag!.textContent).toContain('.dsh-subagent-fork-card')
    tag!.remove()
  })

  it('supports global and per-main-model allowParentFork overrides and resets cleanly', async () => {
    const { controller, face, savePreferences } = await renderCard({
      defaults: [{ provider: 'codex-chatgpt', model: 'gpt-5.6-mini' }],
    })
    const forkSwitch = () => container.querySelector('[data-dsh-part="subagent-fork-switch"]') as HTMLButtonElement
    expect(forkSwitch().getAttribute('aria-checked')).toBe('false')

    await act(async () => { face.setActiveTarget('kimi-code/kimi-for-coding') })
    expect(forkSwitch().getAttribute('aria-checked')).toBe('false')
    await act(async () => { forkSwitch().click() })
    expect(forkSwitch().getAttribute('aria-checked')).toBe('true')
    expect(container.textContent).toContain(zh.subagentTargetForkOnlyOverrideStatus)
    expect(container.querySelector('[data-dsh-part="subagent-fork-reset"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="subagent-reset-to-global"]')).not.toBeNull()

    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    const saved = savePreferences.mock.calls[0]?.[0] as unknown as {
      subagentDefaultAllowParentFork: boolean
      subagentAllowParentForkByMainModel: Record<string, boolean | null>
      subagentModelsByMainModel: Record<string, SubagentModelRoute[] | null>
    }
    expect(saved.subagentDefaultAllowParentFork).toBe(false)
    expect(saved.subagentAllowParentForkByMainModel).toEqual({ 'kimi-code/kimi-for-coding': true })
    expect(saved.subagentModelsByMainModel).toEqual({})

    await act(async () => { (container.querySelector('[data-dsh-part="subagent-fork-reset"]') as HTMLButtonElement).click() })
    expect(forkSwitch().getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).toContain(zh.subagentTargetFollowGlobalStatus)
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    const cleared = savePreferences.mock.calls[1]?.[0] as unknown as {
      subagentAllowParentForkByMainModel: Record<string, boolean | null>
    }
    expect(cleared.subagentAllowParentForkByMainModel['kimi-code/kimi-for-coding']).toBeNull()
    controller.dispose()
  })

  it('supports selecting, saving, and clearing the 0.2.3-alpha.3 defaultModel even when allowlist selection is off', async () => {
    const { controller, face, models } = await renderCard({ enabled: false, allowed: [] })
    const defaultSelect = () => container.querySelector('[data-dsh-part="subagent-default-model"]') as HTMLSelectElement
    expect(defaultSelect()).not.toBeNull()
    expect(defaultSelect().value).toBe('')
    expect(defaultSelect().options[0]!.textContent).toBe(zh.subagentDefaultModelInherit)

    await act(async () => { face.selectDefaultModel('kimi-code/kimi-for-coding') })
    expect(defaultSelect().value).toBe('kimi-code/kimi-for-coding')
    expect((container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    expect(models.writes).toHaveLength(1)
    expect(models.writes[0]!.ops).toContainEqual({
      op: 'set',
      path: ['defaultModel'],
      value: { provider: 'kimi-code', model: 'kimi-for-coding' },
    })

    await act(async () => { face.selectDefaultModel(undefined) })
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    expect(models.writes).toHaveLength(2)
    expect(models.writes[1]!.ops).toContainEqual({ op: 'unset', path: ['defaultModel'] })
    controller.dispose()
  })

  it('summarizes each configured main agent and flags a default model outside its list', async () => {
    const { controller, face } = await renderCard({
      defaults: [ROUTES[0]!, ROUTES[1]!],
      overrides: { 'kimi-code/kimi-for-coding': [ROUTES[2]!] },
    })
    const chips = () => [...container.querySelectorAll<HTMLButtonElement>('[data-dsh-part="subagent-chips"] button')]
    // Global default plus configured primary models, each with its model count and fork state.
    expect(chips().map(chip => chip.textContent)).toEqual([
      zh.subagentChipGlobal + zh.subagentChipModels.replace('{count}', '2') + ' · ' + zh.subagentChipForkOff,
      'Kimi For Coding' + zh.subagentChipModels.replace('{count}', '1') + ' · ' + zh.subagentChipForkOff,
    ])
    expect(container.querySelector('[data-dsh-part="subagent-selected-count"]')?.textContent)
      .toBe(zh.subagentSelectedCount.replace('{count}', '2'))

    // A primary model still following global also appears in the tabs while edited.
    await act(async () => { face.setActiveTarget('codex-chatgpt/gpt-5.6-mini') })
    expect(chips()).toHaveLength(3)

    // A default model present only in the global list is flagged on the per-model row.
    expect(container.querySelector('[data-dsh-part="subagent-default-uncovered"]')).toBeNull()
    await act(async () => { face.selectDefaultModel('codex-chatgpt/gpt-5.6-sol') })
    expect(face.store.getSnapshot().defaultModelUncovered).toEqual(['kimi-code/kimi-for-coding'])
    expect(container.querySelector('[data-dsh-part="subagent-default-uncovered"]')?.textContent).toContain('Kimi For Coding')
    await act(async () => { face.setActiveTarget(GLOBAL_TARGET) })
    const tagged = [...container.querySelectorAll('[data-dsh-part="subagent-model"]')]
      .filter(row => row.querySelector('.dsh-subagent-model-tag') !== null)
    expect(tagged).toHaveLength(1)
    expect(tagged[0]!.textContent).toContain('5.6 Sol')
    controller.dispose()
  })

  it('omits defaultModel op on save when defaultModel was never modified (legacy host compatibility)', async () => {
    const { controller, face, models } = await renderCard({ enabled: true })
    await act(async () => { face.toggleEnabled() })
    await act(async () => { (container.querySelector('[data-dsh-part="subagent-save"]') as HTMLButtonElement).click() })
    expect(models.writes).toHaveLength(1)
    expect(models.writes[0]!.ops.some(op => op.path[0] === 'defaultModel')).toBe(false)
    controller.dispose()
  })
})
