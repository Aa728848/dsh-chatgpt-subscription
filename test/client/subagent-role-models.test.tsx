// @vitest-environment jsdom
/** Subagent role model selectors: local drafts, sparse role saves, unavailable routes and preference backups. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { SUBAGENT_ROLE_IDS, type SubagentRole } from '../../src/shared/contracts.ts'
import {
  SubagentSettingsController,
  readSubagentPreferences,
  routeKey,
  writeSubagentPreferences,
  type SubagentFormScope,
  type SubagentModelPreferences,
  type SubagentModelPreferencesPatch,
  type SubagentModelRoute,
} from '../../src/client/features/subagent/subagent-card-controller.ts'
import { SubagentCard } from '../../src/client/features/subagent/SubagentCard.tsx'
import { dictionaries, en, ru, zh } from '../../src/client/features/subagent/locales.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const ROUTES: SubagentModelRoute[] = [
  { provider: 'codex-chatgpt', model: 'gpt-5.6-sol' },
  { provider: 'codex-chatgpt', model: 'gpt-5.6-mini' },
  { provider: 'kimi-code', model: 'kimi-for-coding' },
]

const RETIRED: SubagentModelRoute = { provider: 'retired-provider', model: 'retired-model' }
const BACKUP_KEY = 'dsh-chatgpt-subscription:subagent-model-preferences'

type CatalogGroup = { provider: string; providerName: string; models: Array<{ id: string; name: string }> }

const CATALOG: CatalogGroup[] = [
  { provider: 'codex-chatgpt', providerName: 'ChatGPT', models: [
    { id: 'gpt-5.6-sol', name: '5.6 Sol' },
    { id: 'gpt-5.6-mini', name: '5.6 Mini' },
  ] },
  { provider: 'kimi-code', providerName: 'Kimi Code', models: [
    { id: 'kimi-for-coding', name: 'Kimi For Coding' },
  ] },
]

function makeForm<T>(initial: T) {
  let value = initial
  let revision = 1
  const listeners = new Set<() => void>()
  const writes: Array<{ ops: ReadonlyArray<{ op: 'set' | 'unset'; path: readonly string[]; value?: unknown }>; revision?: number }> = []
  const form: SubagentFormScope<T> & { writes: typeof writes } = {
    getSnapshot: () => ({
      status: 'ready' as const,
      value,
      base: value,
      user: undefined as unknown,
      revision,
      writable: true,
    }),
    subscribe: (listener) => {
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
  }
  return form
}

describe('subagent role model selectors', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    localStorage.clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  async function renderCard(options: {
    roles?: Partial<Record<SubagentRole, SubagentModelRoute>>
    defaultModels?: SubagentModelRoute[]
    catalog?: () => readonly CatalogGroup[]
    loadPreferences?: () => Promise<SubagentModelPreferences | undefined>
    savePreferences?: (patch: SubagentModelPreferencesPatch) => Promise<void>
  } = {}) {
    const limits = makeForm({ maxDepth: 1, maxActiveSubagents: 4 })
    const models = makeForm({ enabled: true, allowedModels: ROUTES })
    const savePreferences = options.savePreferences ?? vi.fn(async (_patch: SubagentModelPreferencesPatch) => {})
    const controller = new SubagentSettingsController({
      limits,
      modelSelection: models,
      loadCatalog: async () => ({ ok: true, groups: options.catalog ? options.catalog() : CATALOG }),
      loadPreferences: options.loadPreferences ?? (async () => ({
        subagentDefaultModels: options.defaultModels ?? ROUTES,
        subagentModelsByMainModel: {},
        subagentRoleModels: options.roles ?? {},
      })),
      savePreferences,
    })
    const face = controller.inject()
    const t = (key: keyof typeof zh): string => zh[key]
    await act(async () => {
      root.render(createElement(SubagentCard as never, { view: 'page', t, ...face }))
    })
    return { controller, face, models, savePreferences }
  }

  const roleSelect = (role: SubagentRole): HTMLSelectElement => {
    const select = container.querySelector<HTMLSelectElement>(`[data-dsh-part="subagent-role-${role}-model"]`)
    if (select === null) throw new Error(`Missing role select: ${role}`)
    return select
  }

  const saveButton = (): HTMLButtonElement => {
    const button = container.querySelector<HTMLButtonElement>('[data-dsh-part="subagent-save"]')
    if (button === null) throw new Error('Missing save button')
    return button
  }

  async function changeRole(role: SubagentRole, value: string): Promise<void> {
    await act(async () => {
      const select = roleSelect(role)
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  async function clickSave(): Promise<void> {
    await act(async () => { saveButton().click() })
  }

  const optionValues = (select: HTMLSelectElement): string[] => [...select.options].map(option => option.value)
  const optionGroup = (select: HTMLSelectElement, value: string): string | null => {
    const option = [...select.options].find(item => item.value === value)
    return option?.parentElement?.tagName === 'OPTGROUP' ? option.parentElement.getAttribute('label') : null
  }

  it('renders the bordered Dispatch role group with concise per-role descriptions', async () => {
    const { controller, face } = await renderCard({ roles: { executor: ROUTES[0]!, optimizer: ROUTES[2]! } })
    const defaultSelect = container.querySelector<HTMLSelectElement>('[data-dsh-part="subagent-default-model"]')!
    const roleGroup = container.querySelector<HTMLElement>('[data-dsh-part="subagent-role-models"]')!
    expect(defaultSelect.closest('.dsh-subagent-setting-row')!.nextElementSibling).toBe(roleGroup)
    expect(roleGroup.closest('section')).toBe(defaultSelect.closest('section'))
    expect(roleGroup.getAttribute('role')).toBe('group')
    expect(roleGroup.querySelectorAll('p')).toHaveLength(1 + SUBAGENT_ROLE_IDS.length)
    expect(roleGroup.querySelector('.dsh-subagent-block-title')!.textContent).toBe(zh.subagentRoleModelsTitle)
    expect(roleGroup.querySelector('p')!.textContent).toBe(zh.subagentRoleModelsHint)
    const hintId = roleGroup.querySelector('p')!.id

    const labels: Record<SubagentRole, string> = {
      executor: zh.subagentRoleExecutor,
      uiux: zh.subagentRoleUiux,
      architect: zh.subagentRoleArchitect,
      optimizer: zh.subagentRoleOptimizer,
      reviewer: zh.subagentRoleReviewer,
    }
    const values: Record<SubagentRole, string> = {
      executor: routeKey(ROUTES[0]!),
      uiux: '',
      architect: '',
      optimizer: routeKey(ROUTES[2]!),
      reviewer: '',
    }
    const descriptions: Record<SubagentRole, string> = {
      executor: zh.subagentRoleExecutorHint,
      uiux: zh.subagentRoleUiuxHint,
      architect: zh.subagentRoleArchitectHint,
      optimizer: zh.subagentRoleOptimizerHint,
      reviewer: zh.subagentRoleReviewerHint,
    }
    for (const role of SUBAGENT_ROLE_IDS) {
      const select = roleSelect(role)
      expect(select.classList.contains('dsh-subagent-select')).toBe(true)
      expect(select.classList.contains('dsh-subagent-setting-select')).toBe(true)
      expect(select.closest('.dsh-subagent-setting-row')).not.toBeNull()
      expect(select.value).toBe(values[role])
      expect(select.getAttribute('aria-label')).toBe(labels[role])
      expect(select.getAttribute('aria-describedby')).toBe(hintId)
      expect(container.querySelector(`label[for="${select.id}"]`)?.textContent).toBe(labels[role])
      expect(select.labels?.[0]?.textContent).toBe(labels[role])
      expect(select.options[0]!.value).toBe('')
      expect(select.options[0]!.textContent).toBe('用默认子代理模型')
      expect(select.closest('.dsh-subagent-setting-row')!.querySelector('.dsh-subagent-hint')!.textContent)
        .toBe(descriptions[role])
      expect(optionValues(select)).toEqual(['', ...ROUTES.map(routeKey)])
      expect(optionGroup(select, routeKey(ROUTES[0]!))).toBe('ChatGPT')
      expect(optionGroup(select, routeKey(ROUTES[2]!))).toBe('Kimi Code')
    }
    expect(face.store.getSnapshot().dirty).toBe(false)
    expect(saveButton().disabled).toBe(true)
    controller.dispose()
  })

  it('shows shared limits and saves model changes without strategy controls', async () => {
    const savePreferences = vi.fn(async (_patch: SubagentModelPreferencesPatch) => {})
    const { controller, face } = await renderCard({ roles: { executor: ROUTES[0]! }, savePreferences })
    expect(container.querySelector('[data-dsh-part="orchestration"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="swarm-model-settings"]')).toBeNull()
    expect(container.querySelectorAll('[data-dsh-part="subagent-limits"] input')).toHaveLength(2)
    expect(container.querySelectorAll('[role=tab]')).toHaveLength(0)
    const group = container.querySelector<HTMLElement>('[data-dsh-part="subagent-role-models"]')!
    expect(group.tagName).toBe('DIV')
    expect(group.querySelectorAll('select')).toHaveLength(5)
    expect(group.querySelector('.dsh-subagent-hint')?.textContent).toBe(zh.subagentRoleModelsHint)
    const uiux = roleSelect('uiux')
    expect(uiux.closest('details')).toBeNull()
    await changeRole('uiux', routeKey(ROUTES[2]!))
    expect(face.store.getSnapshot().dirty).toBe(true)
    expect(container.querySelector('[data-dsh-part="subagent-footer"]')?.textContent).toContain(zh.unsavedChanges)
    await clickSave()
    const patch = savePreferences.mock.calls[0]?.[0] as SubagentModelPreferencesPatch | undefined
    expect(patch?.subagentRoleModels).toMatchObject({ uiux: ROUTES[2] })
    expect(patch).not.toHaveProperty('orchestration')
    expect(face.store.getSnapshot().roleModels.executor).toEqual(ROUTES[0])
    controller.dispose()
  })

  it('shows the ordinary model pool expanded by default while UIUX remains directly editable', async () => {
    const savePreferences = vi.fn(async (_patch: SubagentModelPreferencesPatch) => {})
    const { controller, face } = await renderCard({ defaultModels: [ROUTES[1]!], savePreferences })
    const pool = container.querySelector<HTMLDetailsElement>('[data-dsh-part="subagent-pool"]')!
    expect(pool.open).toBe(true)
    const picker = roleSelect('uiux')
    expect(picker.closest('details')).toBeNull()
    await act(async () => { pool.querySelector('summary')!.click() })
    expect(pool.open).toBe(false)
    await changeRole('uiux', routeKey(ROUTES[0]!))
    expect(pool.open).toBe(false)
    expect(face.store.getSnapshot().dirty).toBe(true)
    await clickSave()
    const patch = savePreferences.mock.calls[0]?.[0] as SubagentModelPreferencesPatch | undefined
    expect(patch?.subagentRoleModels).toMatchObject({ uiux: ROUTES[0] })
    expect(patch).not.toHaveProperty('orchestration')
    expect(face.store.getSnapshot().dirty).toBe(false)
    controller.dispose()
  })

  it('keeps role routes in the Host upper bound without adding them to the generic pool', async () => {
    const { controller, face, models } = await renderCard({
      roles: { reviewer: ROUTES[0]! },
      defaultModels: [ROUTES[1]!],
    })
    expect(face.store.getSnapshot().defaultCount).toBe(1)
    await act(async () => { face.editLimit('maxDepth', '2') })
    await clickSave()
    const allowedWrite = models.writes.flatMap(write => write.ops)
      .find(op => op.path[0] === 'allowedModels')
    expect(allowedWrite?.value).toEqual([ROUTES[1], ROUTES[0]])
    expect(face.store.getSnapshot().defaultCount).toBe(1)
    expect(face.store.getSnapshot().roleModels).toEqual({ reviewer: ROUTES[0] })
    controller.dispose()
  })

  it('requires models or fork for an empty generic pool even when role models exist', async () => {
    const { controller, face } = await renderCard({
      roles: { reviewer: ROUTES[0]! },
      defaultModels: [],
    })
    expect(face.store.getSnapshot().invalid).toBe(true)
    expect(container.textContent).toContain(zh.subagentModelPerTargetRequired)
    expect(saveButton().disabled).toBe(true)
    controller.dispose()
  })

  it('allows an empty generic pool with same-model fork enabled and still writes only role routes to the Host bound', async () => {
    const { controller, face, models } = await renderCard({
      loadPreferences: async () => ({
        subagentDefaultModels: [],
        subagentModelsByMainModel: {},
        subagentRoleModels: { reviewer: ROUTES[0]! },
        subagentDefaultAllowParentFork: true,
      }),
    })
    expect(face.store.getSnapshot().invalid).toBe(false)
    await act(async () => { face.editLimit('maxDepth', '2') })
    await clickSave()
    const allowedWrite = models.writes.flatMap(write => write.ops)
      .find(op => op.path[0] === 'allowedModels')
    expect(allowedWrite?.value).toEqual([ROUTES[0]])
    expect(face.store.getSnapshot().defaultCount).toBe(0)
    controller.dispose()
  })

  it('does not restore an unavailable role route into the Host upper bound', async () => {
    const { controller, face, models } = await renderCard({
      roles: { reviewer: RETIRED },
      defaultModels: [ROUTES[0]!],
    })
    await act(async () => { face.editLimit('maxDepth', '2') })
    await clickSave()
    const allowedWrite = models.writes.flatMap(write => write.ops)
      .find(op => op.path[0] === 'allowedModels')
    expect(allowedWrite?.value).toEqual([ROUTES[0]])
    expect(face.store.getSnapshot().roleModels).toEqual({ reviewer: RETIRED })
    controller.dispose()
  })

  it('keeps every existing locale key and supplies Russian role copy', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(Object.keys(ru).sort()).toEqual(Object.keys(zh).sort())
    expect(dictionaries.ru).toBe(ru)
    expect(zh.subagentRoleModelInherit).toBe('用默认子代理模型')
    expect(en.subagentRoleModelInherit).toBe('Use default Subagent model')
    expect(ru.subagentRoleModelInherit).toBe('Модель субагента по умолчанию')
    expect(en.subagentRoleExecutor).toBe('Execution Subagent')
    expect(en.subagentRoleUiux).toBe('UI/UX Subagent')
    expect(en.subagentRoleArchitect).toBe('Architect Subagent')
    expect(en.subagentRoleOptimizer).toBe('Research and planning Subagent')
    expect(en.subagentRoleReviewer).toBe('Review Subagent')
    for (const key of [
      'subagentRoleModelsTitle', 'subagentRoleModelsHint',
      'subagentRoleExecutor', 'subagentRoleUiux', 'subagentRoleArchitect', 'subagentRoleOptimizer', 'subagentRoleReviewer',
      'subagentRoleExecutorHint', 'subagentRoleUiuxHint', 'subagentRoleArchitectHint', 'subagentRoleOptimizerHint', 'subagentRoleReviewerHint',
      'subagentRoleModelInherit',
    ] as const) {
      expect(ru[key], key).toMatch(/[А-Яа-яЁё]/)
      expect(ru[key], key).not.toBe(en[key])
    }
  })

  it('marks role edits dirty, discards them, and saves only changed or cleared roles', async () => {
    const savePreferences = vi.fn(async (_patch: SubagentModelPreferencesPatch) => {})
    const { controller, face } = await renderCard({
      roles: { executor: ROUTES[0]!, reviewer: ROUTES[2]! },
      savePreferences,
    })
    expect(saveButton().disabled).toBe(true)

    await changeRole('optimizer', routeKey(ROUTES[1]!))
    expect(roleSelect('optimizer').value).toBe(routeKey(ROUTES[1]!))
    expect(face.store.getSnapshot().dirty).toBe(true)
    expect(face.store.getSnapshot().roleModels).toEqual({
      executor: ROUTES[0],
      optimizer: ROUTES[1],
      reviewer: ROUTES[2],
    })
    expect(saveButton().disabled).toBe(false)

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="subagent-discard"]')!.click() })
    expect(roleSelect('optimizer').value).toBe('')
    expect(roleSelect('executor').value).toBe(routeKey(ROUTES[0]!))
    expect(roleSelect('reviewer').value).toBe(routeKey(ROUTES[2]!))
    expect(face.store.getSnapshot().dirty).toBe(false)
    expect(saveButton().disabled).toBe(true)

    await changeRole('optimizer', routeKey(ROUTES[1]!))
    await changeRole('executor', '')
    expect(face.store.getSnapshot().dirty).toBe(true)
    await clickSave()
    expect(savePreferences).toHaveBeenCalledTimes(1)
    const patch = savePreferences.mock.calls[0]![0]
    expect(patch.subagentRoleModels).toEqual({ optimizer: ROUTES[1], executor: null })
    expect(Object.keys(patch.subagentRoleModels ?? {}).sort()).toEqual(['executor', 'optimizer'])
    expect(face.store.getSnapshot().dirty).toBe(false)
    expect(face.store.getSnapshot().roleModels).toEqual({ optimizer: ROUTES[1], reviewer: ROUTES[2] })
    expect(roleSelect('executor').value).toBe('')
    expect(roleSelect('optimizer').value).toBe(routeKey(ROUTES[1]!))
    expect(roleSelect('reviewer').value).toBe(routeKey(ROUTES[2]!))
    controller.dispose()
  })

  it('keeps the role draft visible and retryable when saving fails', async () => {
    let attempts = 0
    const savePreferences = vi.fn(async (_patch: SubagentModelPreferencesPatch) => {
      attempts += 1
      if (attempts === 1) throw new Error('save failed')
    })
    const { controller, face } = await renderCard({ roles: { executor: ROUTES[0]! }, savePreferences })
    await changeRole('executor', routeKey(ROUTES[1]!))
    await clickSave()
    expect(savePreferences).toHaveBeenCalledTimes(1)
    expect(face.store.getSnapshot().failed).toBe(true)
    expect(face.store.getSnapshot().saving).toBe(false)
    expect(face.store.getSnapshot().dirty).toBe(true)
    expect(face.store.getSnapshot().roleModels.executor).toEqual(ROUTES[1])
    expect(roleSelect('executor').value).toBe(routeKey(ROUTES[1]!))
    expect(saveButton().disabled).toBe(false)
    expect(container.textContent).toContain(zh.saveFailed)

    await clickSave()
    expect(savePreferences).toHaveBeenCalledTimes(2)
    expect(savePreferences.mock.calls[0]![0].subagentRoleModels).toEqual({ executor: ROUTES[1] })
    expect(savePreferences.mock.calls[1]![0].subagentRoleModels).toEqual({ executor: ROUTES[1] })
    expect(face.store.getSnapshot().failed).toBe(false)
    expect(face.store.getSnapshot().dirty).toBe(false)
    expect(face.store.getSnapshot().roleModels.executor).toEqual(ROUTES[1])
    expect(roleSelect('executor').value).toBe(routeKey(ROUTES[1]!))
    controller.dispose()
  })

  it('merges sparse role updates into local backup and reads saved roles or the local fallback', async () => {
    localStorage.setItem(BACKUP_KEY, JSON.stringify({
      subagentDefaultModels: [ROUTES[0]],
      subagentModelsByMainModel: {},
      subagentRoleModels: { executor: ROUTES[0], reviewer: ROUTES[2] },
      subagentDefaultAllowParentFork: false,
      subagentAllowParentForkByMainModel: {},
    }))
    const saved: SubagentModelPreferences = {
      subagentDefaultModels: [ROUTES[0]!],
      subagentModelsByMainModel: {},
      subagentRoleModels: { executor: ROUTES[0]!, optimizer: ROUTES[1]! },
      subagentDefaultAllowParentFork: false,
      subagentAllowParentForkByMainModel: {},
    }
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, value: saved }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, value: { preferences: saved } }), { status: 200 }))
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetchMock)
    const patch: SubagentModelPreferencesPatch = {
      subagentRoleModels: { optimizer: ROUTES[1]!, reviewer: null },
    }

    await writeSubagentPreferences(patch)
    const backup = JSON.parse(localStorage.getItem(BACKUP_KEY)!) as {
      subagentDefaultModels: SubagentModelRoute[]
      subagentRoleModels: Partial<Record<SubagentRole, SubagentModelRoute>>
    }
    expect(backup.subagentRoleModels).toEqual({ executor: ROUTES[0], optimizer: ROUTES[1] })
    expect(backup.subagentDefaultModels).toEqual([ROUTES[0]])
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain('/preferences/update')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual(patch)

    const reloaded = await readSubagentPreferences()
    expect(reloaded?.subagentRoleModels).toEqual({ executor: ROUTES[0], optimizer: ROUTES[1] })
    const fallback = await readSubagentPreferences()
    expect(fallback?.subagentRoleModels).toEqual({ executor: ROUTES[0], optimizer: ROUTES[1] })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('keeps saved and drafted unavailable roles selectable and clearable after catalog reload', async () => {
    let catalog = CATALOG
    const savePreferences = vi.fn(async (_patch: SubagentModelPreferencesPatch) => {})
    const { controller, face } = await renderCard({
      roles: { executor: RETIRED, optimizer: ROUTES[0]! },
      catalog: () => catalog,
      savePreferences,
    })
    await changeRole('reviewer', routeKey(ROUTES[2]!))
    catalog = [{
      provider: 'codex-chatgpt',
      providerName: 'ChatGPT',
      models: [{ id: 'gpt-5.6-sol', name: '5.6 Sol' }],
    }]
    await act(async () => {
      controller.refreshCatalog()
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    const unavailableGroup = zh.subagentModelSelectionUnavailableGroup
    expect(roleSelect('executor').value).toBe(routeKey(RETIRED))
    expect(optionGroup(roleSelect('executor'), routeKey(RETIRED))).toBe(unavailableGroup)
    expect(roleSelect('optimizer').value).toBe(routeKey(ROUTES[0]!))
    expect(optionGroup(roleSelect('optimizer'), routeKey(ROUTES[0]!))).toBe('ChatGPT')
    expect(roleSelect('reviewer').value).toBe(routeKey(ROUTES[2]!))
    expect(optionGroup(roleSelect('reviewer'), routeKey(ROUTES[2]!))).toBe(unavailableGroup)
    const defaultSelect = container.querySelector<HTMLSelectElement>('[data-dsh-part="subagent-default-model"]')!
    expect(optionValues(defaultSelect)).toEqual(['', routeKey(ROUTES[0]!)])
    expect(optionValues(defaultSelect)).not.toContain(routeKey(RETIRED))
    expect(optionValues(defaultSelect)).not.toContain(routeKey(ROUTES[2]!))

    await changeRole('executor', '')
    await changeRole('reviewer', '')
    expect(roleSelect('executor').value).toBe('')
    expect(roleSelect('optimizer').value).toBe(routeKey(ROUTES[0]!))
    expect(optionValues(roleSelect('executor'))).toContain(routeKey(RETIRED))
    expect(optionValues(roleSelect('reviewer'))).not.toContain(routeKey(ROUTES[2]!))
    expect(face.store.getSnapshot().roleModels).toEqual({ optimizer: ROUTES[0] })
    expect(face.store.getSnapshot().dirty).toBe(true)
    await clickSave()
    expect(savePreferences).toHaveBeenCalledTimes(1)
    const patch = savePreferences.mock.calls[0]![0]
    expect(patch.subagentRoleModels).toEqual({ executor: null })
    expect(patch.subagentRoleModels).not.toHaveProperty('reviewer')
    expect(patch.subagentRoleModels).not.toHaveProperty('optimizer')
    expect(face.store.getSnapshot().dirty).toBe(false)
    expect(face.store.getSnapshot().roleModels).toEqual({ optimizer: ROUTES[0] })
    expect(roleSelect('executor').value).toBe('')
    expect(roleSelect('optimizer').value).toBe(routeKey(ROUTES[0]!))
    expect(roleSelect('reviewer').value).toBe('')
    expect(optionValues(roleSelect('executor'))).toEqual(['', routeKey(ROUTES[0]!)])
    expect(optionValues(roleSelect('reviewer'))).toEqual(['', routeKey(ROUTES[0]!)])
    controller.dispose()
  })

  it('saving unrelated settings omits the role patch while keeping roles in state and backup', async () => {
    const roles: Partial<Record<SubagentRole, SubagentModelRoute>> = {
      executor: ROUTES[0]!,
      reviewer: ROUTES[2]!,
    }
    const serverPreferences: SubagentModelPreferences = {
      subagentDefaultModels: ROUTES,
      subagentModelsByMainModel: {},
      subagentRoleModels: roles,
      subagentDefaultAllowParentFork: false,
      subagentAllowParentForkByMainModel: {},
    }
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, value: { preferences: serverPreferences } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { controller, face } = await renderCard({
      loadPreferences: readSubagentPreferences,
      savePreferences: writeSubagentPreferences,
    })
    const loadedBackup = JSON.parse(localStorage.getItem(BACKUP_KEY)!) as {
      subagentRoleModels: Partial<Record<SubagentRole, SubagentModelRoute>>
    }
    expect(loadedBackup.subagentRoleModels).toEqual(roles)
    await act(async () => { face.toggleAllowParentFork() })
    expect(face.store.getSnapshot().dirty).toBe(true)
    await clickSave()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const body = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)) as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(body, 'subagentRoleModels')).toBe(false)
    expect(face.store.getSnapshot().failed).toBe(false)
    expect(face.store.getSnapshot().dirty).toBe(false)
    expect(face.store.getSnapshot().roleModels).toEqual(roles)
    expect(roleSelect('executor').value).toBe(routeKey(ROUTES[0]!))
    expect(roleSelect('optimizer').value).toBe('')
    expect(roleSelect('reviewer').value).toBe(routeKey(ROUTES[2]!))
    const backup = JSON.parse(localStorage.getItem(BACKUP_KEY)!) as {
      subagentRoleModels: Partial<Record<SubagentRole, SubagentModelRoute>>
    }
    expect(backup.subagentRoleModels).toEqual(roles)
    controller.dispose()
  })

  it('rejects an ok response that silently drops role changes, while allowing a confirmed clear', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, value: { subagentRoleModels: {} } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, value: { subagentRoleModels: {} } }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(writeSubagentPreferences({ subagentRoleModels: { reviewer: ROUTES[0]! } }))
      .rejects.toThrow('did not confirm')
    const pending = JSON.parse(localStorage.getItem(BACKUP_KEY)!) as {
      subagentRoleModels: Partial<Record<SubagentRole, SubagentModelRoute>>
    }
    expect(pending.subagentRoleModels.reviewer).toEqual(ROUTES[0])
    await expect(writeSubagentPreferences({ subagentRoleModels: { reviewer: null } })).resolves.toBeUndefined()
    const cleared = JSON.parse(localStorage.getItem(BACKUP_KEY)!) as {
      subagentRoleModels: Partial<Record<SubagentRole, SubagentModelRoute>>
    }
    expect(cleared.subagentRoleModels.reviewer).toBeUndefined()
  })
})
