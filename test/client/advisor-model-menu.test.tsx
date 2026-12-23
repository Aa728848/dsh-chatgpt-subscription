// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { AdvisorEffortTrigger, AdvisorModelPane, AdvisorModelTrigger, type AdvisorApi } from '../../src/client/features/advisor/AdvisorModelOption.tsx'
import { installAdvisorStyles } from '../../src/client/features/advisor/styles.ts'
import type { AdvisorRoute, AdvisorStateDto } from '../../src/shared/advisor-contracts.ts'

const t = (key: string) => key
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
let scrollIntoViewMock: Mock<(arg?: boolean | ScrollIntoViewOptions) => void>
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  scrollIntoViewMock = vi.fn((_arg?: boolean | ScrollIntoViewOptions) => {})
  Element.prototype.scrollIntoView = scrollIntoViewMock
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.getElementById('dshadv-model-popover')?.remove()
  document.getElementById('dshadv-effort-popover')?.remove()
  delete (window as unknown as { __DSH_CLAUDE_STYLE_CONTROLS__?: unknown }).__DSH_CLAUDE_STYLE_CONTROLS__
  document.body.removeAttribute('data-dsh-claude-style')
  localStorage.clear()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

function state(): AdvisorStateDto {
  return {
    sessionId: 's1', enabled: false, selection: null, defaultEnabled: false, defaultSelection: null,
    limits: { maxTokens: 4096, timeoutMs: 540000, maxRetries: 1, contextTokenBudget: 100000, sessionTokenBudget: 200000 },
    inherited: true, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 },
  }
}
function directory(current: AdvisorRoute | null = null) {
  let value: ModelDirectoryState = {
    current: current as ModelDirectoryState['current'], routable: null, groups: [{ id: 'kimi-code', name: 'Kimi Code', models: [{
      id: 'k3', name: 'K3', description: '开放权重模型。', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
    }, {
      id: 'k4', name: 'K4', description: '另一款模型。', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] },
    }] }], failures: [], status: 'ready', pending: null, error: null,
  }
  const listeners = new Set<() => void>()
  return {
    subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
    getSnapshot: () => value,
    setCurrent(next: AdvisorRoute | null) {
      value = { ...value, current: next as ModelDirectoryState['current'] }
      for (const listener of listeners) listener()
    },
  }
}

describe('Advisor composer entry', () => {
  it('renders neither advisor seat when the feature state endpoint is unavailable', async () => {
    const api: AdvisorApi = {
      read: vi.fn(async () => { throw new Error('HTTP 404') }),
      write: vi.fn(async () => state()),
    }
    await act(async () => {
      root.render(<>
        <AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
      </>)
    })
    expect(api.read).toHaveBeenCalledTimes(2)
    expect(container.querySelector('.dshadv-trigger, .dshadv-effort-trigger')).toBeNull()
  })

  it('opens its own popover and toggles the current conversation', async () => {
    const current = state()
    const write = vi.fn(async (_session: string, patch: { enabled?: boolean }) => ({ ...current, ...patch }))
    const api: AdvisorApi = { read: async () => current, write }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-trigger, .dshadv-effort-trigger')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { trigger.click() })
    expect(document.getElementById('dshadv-model-popover')).not.toBeNull()
    const toggle = document.querySelector<HTMLButtonElement>('#dshadv-model-popover [role=switch]')!
    await act(async () => { toggle.click() })
    expect(write).toHaveBeenCalledWith('s1', { enabled: true })
  })

  it('selects an advisor route without touching the main model selector', async () => {
    const current = state()
    const write = vi.fn(async (_session: string, patch: { selection?: AdvisorRoute }) => ({ ...current, selection: patch.selection ?? null }))
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    await act(async () => {
      root.render(<AdvisorModelPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    // The row keeps the model's own name and nothing else: no description line.
    const choice = container.querySelector<HTMLButtonElement>('[role=menuitemradio]')!
    expect(choice.querySelector('.dshadv-model-name')?.textContent).toBe('K3')
    expect(choice.textContent).toBe('K3')
    await act(async () => { choice.click() })
    expect(write).toHaveBeenCalledWith('s1', { selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } })
  })

  it('renders no visible privacy paragraph and no native select', async () => {
    const current = state()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    expect(container.textContent).not.toContain('privacy')
    expect(container.querySelector('select')).toBeNull()
  })

  it('closes on Escape', async () => {
    const current = state()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshadv-trigger')!.click() })
    expect(document.getElementById('dshadv-model-popover')).not.toBeNull()
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.getElementById('dshadv-model-popover')).toBeNull()
  })

  it('exposes reasoning as its own seat, separate from the model seat', async () => {
    const current: AdvisorStateDto = { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
    const write = vi.fn(async (_session: string, patch: { selection?: AdvisorRoute }) => ({ ...current, selection: patch.selection ?? null }))
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    await act(async () => {
      root.render(<AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-effort-trigger')!
    expect(trigger.textContent).toBe('High')
    expect(container.querySelector('.dshadv-trigger')).toBeNull()
    await act(async () => { trigger.click() })
    const slider = document.querySelector<HTMLElement>('#dshadv-effort-popover [role=slider]')!
    expect(slider.getAttribute('aria-valuetext')).toBe('High')
    await act(async () => { slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(write).toHaveBeenCalledWith('s1', { selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'max' } })
  })

  it('keeps reasoning adjustable inside the model pane used by the compact seat', async () => {
    const current: AdvisorStateDto = { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
    const write = vi.fn(async (_session: string, patch: { selection?: AdvisorRoute }) => ({ ...current, selection: patch.selection ?? null }))
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    await act(async () => {
      root.render(<AdvisorModelPane compact sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const wrapper = container.querySelector('.dshadv-model-effort')!
    const slider = wrapper.querySelector<HTMLElement>('[role=slider]')!
    expect(slider.getAttribute('aria-valuetext')).toBe('High')
    await act(async () => { slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(write).toHaveBeenCalledWith('s1', { selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'max' } })
  })

  it('keeps reasoning out of the model pane on the wide two-seat layout', async () => {
    const current: AdvisorStateDto = { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    expect(container.querySelector('.dshadv-model-effort')).toBeNull()
    expect(container.querySelector('[role=slider]')).toBeNull()
  })

  it('retains the advisor caption while the selected model is shown beside it', async () => {
    const current: AdvisorStateDto = { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-trigger')!
    expect(trigger.getAttribute('data-enabled')).toBe('true')
    expect(trigger.querySelector('.dshadv-trigger-caption')?.textContent).toBe('label')
    expect(trigger.querySelector('.dshadv-trigger-label')?.textContent).toBe('k3')
  })

  it('closes the advisor while the main route matches and restores it when either route changes', async () => {
    const current: AdvisorStateDto = { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
    const dir = directory({ provider: 'kimi-code', model: 'k3' })
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<>
        <AdvisorModelTrigger sessionId="s1" directory={dir} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorEffortTrigger sessionId="s1" directory={dir} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
      </>)
    })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-trigger')!
    expect(trigger.getAttribute('data-enabled')).toBe('false')
    expect(trigger.querySelector('.dshadv-trigger-label')).toBeNull()
    expect(container.querySelector('.dshadv-effort-trigger')).toBeNull()
    await act(async () => { trigger.click() })
    let toggle = document.querySelector<HTMLButtonElement>('#dshadv-model-popover [role=switch]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.disabled).toBe(true)
    expect(document.querySelector('#dshadv-model-popover .dshadv-off-hint')?.textContent).toBe('sameModelHint')
    const choices = [...document.querySelectorAll<HTMLButtonElement>('#dshadv-model-popover [role=menuitemradio]')]
    expect(choices.map((choice) => choice.getAttribute('aria-label'))).toEqual(['K3', 'K4'])
    expect(choices.every((choice) => !choice.disabled)).toBe(true)

    await act(async () => { dir.setCurrent({ provider: 'kimi-code', model: 'k4' }) })
    expect(trigger.getAttribute('data-enabled')).toBe('true')
    expect(trigger.querySelector('.dshadv-trigger-label')?.textContent).toBe('k3')
    expect(container.querySelector('.dshadv-effort-trigger')?.textContent).toBe('High')
    toggle = document.querySelector<HTMLButtonElement>('#dshadv-model-popover [role=switch]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.disabled).toBe(false)
    expect(document.querySelector('#dshadv-model-popover .dshadv-off-hint')).toBeNull()

    await act(async () => { dir.setCurrent({ provider: 'kimi-code', model: 'k3' }) })
    expect(trigger.getAttribute('data-enabled')).toBe('false')
    expect(container.querySelector('.dshadv-effort-trigger')).toBeNull()
  })

  it('gives the compact composer one menu button without removing effort access', () => {
    installAdvisorStyles()
    const css = document.getElementById('dsh-advisor-style')?.textContent ?? ''
    expect(css).toContain('@container (max-width:560px)')
    expect(css).toContain('.dshadv-effort-trigger{display:none}')
    expect(css).toContain('.dshadv-trigger[data-enabled=true] .dshadv-trigger-label{display:none}')
  })

  it('keeps one high-contrast switch style block without chip-fill or overlay-background colors', () => {
    installAdvisorStyles()
    const css = document.getElementById('dsh-advisor-style')?.textContent ?? ''
    const base = [...css.matchAll(/^\.dshadv-switch\{([^}]*)\}/gm)].map((match) => match[1])
    expect(base).toHaveLength(1)
    expect(base[0]).not.toContain('--dsw-specific-selector')
    expect(base[0]).toContain('box-sizing:border-box')
    expect(base[0]).toContain('border-radius:999px')
    expect(base[0]).toContain('corner-shape:round')

    const thumb = [...css.matchAll(/^\.dshadv-switch::before\{([^}]*)\}/gm)].map((match) => match[1])
    expect(thumb).toHaveLength(1)
    expect(thumb[0]).toContain('var(--dsw-alias-switch-thumb')
    expect(thumb[0]).not.toContain('--dsw-alias-bg-overlay')
    expect(thumb[0]).toContain('box-shadow:')
    expect(thumb[0]).toContain('corner-shape:round')

    expect(css).toContain('.dshadv-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary')
    expect(css).toContain('.dshadv-switch[aria-checked=true]::before{background:var(--dsw-alias-label-primary-foreground')
    expect(css).toContain('.dshadv-switch:disabled{')
    expect(css).toContain('.dshadv-switch:focus-visible{')
  })
})

describe('Advisor model list native DSH alignment', () => {
  function multiDirectory() {
    const base = directory()
    const snap = base.getSnapshot()
    const value: ModelDirectoryState = {
      ...snap,
      groups: [
        snap.groups[0]!,
        { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'ds-flash', name: 'DeepSeek-V4.1-Flash' }] },
      ],
    }
    return { ...base, getSnapshot: () => value }
  }

  it('renders native non-folding MenuGroup headings and rows even when Claude skin attributes and fold state are present', async () => {
    document.body.setAttribute('data-dsh-claude-style', '')
    localStorage.setItem('dsh-claude-style:model-group-expanded:kimi-code', 'false')
    const current: AdvisorStateDto = { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    const tWithAccount = (key: string) => key === 'accountProvider' ? 'DeepSeek 账号' : key
    await act(async () => {
      root.render(<AdvisorModelPane sessionId="s1" directory={multiDirectory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={tWithAccount} api={api} />)
    })
    expect(container.querySelector('[class*="dsh-claude-"]')).toBeNull()
    const groups = [...container.querySelectorAll<HTMLElement>('section[role="group"]')]
    expect(groups).toHaveLength(2)
    const headings = [...container.querySelectorAll<HTMLElement>('[data-menu-group-heading]')]
    expect(headings.map((h) => h.textContent)).toEqual(['DeepSeek 账号', 'Kimi Code'])
    expect(headings[0]!.className).toBe('dshadv-menu-group-heading')

    let choices = [...container.querySelectorAll<HTMLElement>('[role=menuitemradio]')]
    expect(choices.map((c) => c.getAttribute('aria-label'))).toEqual(['DeepSeek-V4.1-Flash', 'K3', 'K4'])
    expect(choices.every((c) => c.closest('[hidden]') === null)).toBe(true)

    // Clicking a native heading neither folds the group nor writes the skin's fold storage.
    await act(async () => { headings[1]!.click() })
    choices = [...container.querySelectorAll<HTMLElement>('[role=menuitemradio]')]
    expect(choices.every((c) => c.closest('[hidden]') === null)).toBe(true)
    expect(localStorage.getItem('dsh-claude-style:model-group-expanded:kimi-code')).toBe('false')
    expect(localStorage.length).toBe(1)

    // Trailing check slot mirrors native ModelSelect: check only on the selected row, primary ink label.
    const checkedRow = container.querySelector<HTMLElement>('[role=menuitemradio][aria-checked="true"]')!
    expect(checkedRow.querySelector('.dshadv-check svg')).not.toBeNull()
    expect(checkedRow.querySelector('.dshadv-model-name')?.textContent).toBe('K3')
    for (const row of [...container.querySelectorAll<HTMLElement>('[role=menuitemradio]')].filter((r) => r !== checkedRow)) {
      expect(row.querySelector('.dshadv-check')).not.toBeNull()
      expect(row.querySelector('.dshadv-check svg')).toBeNull()
    }

    // Bare searchbox input (never type=search or skin search field) plus clear button and Arrow/Enter picking.
    const input = container.querySelector<HTMLInputElement>('input[role="searchbox"]')!
    expect(input.type).toBe('text')
    expect(input.className).toBe('dshadv-search')
    expect(input.autofocus).toBe(false)
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(container.querySelectorAll('[data-highlighted]')).toHaveLength(1)
    expect(scrollIntoViewMock).toHaveBeenCalled()
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(api.write).toHaveBeenCalledWith('s1', { selection: { provider: 'deepseek-account', model: 'ds-flash', reasoningEffort: undefined } })

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'K4')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('[role=menuitemradio]')).toHaveLength(1)
    const clear = container.querySelector<HTMLButtonElement>('.dshadv-search-clear')!
    expect(clear.getAttribute('aria-label')).toBe('clearSearch')
    await act(async () => { clear.click() })
    expect(container.querySelectorAll('[role=menuitemradio]')).toHaveLength(3)
  })

  it('gives the trigger popover native MenuSurface material without the skin card class even in compact skin mode', async () => {
    document.body.setAttribute('data-dsh-claude-style', '')
    ;(window as unknown as { __DSH_CLAUDE_STYLE_CONTROLS__?: unknown }).__DSH_CLAUDE_STYLE_CONTROLS__ = {
      has: () => true,
      mount: (_id: string, options: { onReady?: (d: { update(): void; wake(): void; measure(): void }) => void }) => {
        options.onReady?.({ update: () => {}, wake: () => {}, measure: () => {} })
        return () => {}
      },
    }
    container.style.containerType = 'inline-size'
    Object.defineProperty(container, 'clientWidth', { value: 400, configurable: true })
    const current: AdvisorStateDto = { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshadv-trigger')!.click() })
    const popover = document.getElementById('dshadv-model-popover')!
    expect(popover.classList.contains('dshadv-model-popover')).toBe(true)
    expect(popover.getAttribute('data-menu-material')).toBe('translucent')
    expect(popover.classList.contains('dsh-claude-popover-card')).toBe(false)
    expect(popover.querySelector('.dshadv-popover-material')).not.toBeNull()
    expect(popover.querySelector('.dsh-claude-model-group-section')).toBeNull()
    expect(popover.querySelector('.dsh-claude-model-search')).toBeNull()
    expect(popover.querySelector('[class*="dsh-claude-model"]')).toBeNull()
  })

  it('keeps native model list CSS deduplicated and free of skin selectors or overlay fills', () => {
    installAdvisorStyles()
    const css = document.getElementById('dsh-advisor-style')?.textContent ?? ''
    expect(css).not.toContain('dsh-claude-model')
    expect(css).not.toContain('dsh-claude-popover')
    expect(css).not.toContain('dshsmp')
    expect([...css.matchAll(/^\.dshadv-popover-head\{/gm)]).toHaveLength(1)
    expect([...css.matchAll(/^\.dshadv-effort-tinted\{/gm)]).toHaveLength(1)

    const card = [...css.matchAll(/^\.dshadv-model-popover\{([^}]*)\}/gm)].map((m) => m[1])
    expect(card).toHaveLength(1)
    expect(card[0]).toContain('background:transparent')
    expect(card[0]).toContain('isolation:isolate')
    expect(card[0]).not.toContain('--dsw-alias-bg-overlay')

    const material = [...css.matchAll(/^\.dshadv-popover-material\{([^}]*)\}/gm)].map((m) => m[1])
    expect(material[0]).toContain('var(--dsw-menu-surface-fill')
    expect(material[0]).toContain('var(--dsw-menu-backdrop-filter')

    const heading = [...css.matchAll(/^\.dshadv-menu-group-heading\{([^}]*)\}/gm)].map((m) => m[1])
    expect(heading[0]).toContain('position:sticky')
    expect(heading[0]).toContain('color:var(--dsw-alias-label-tertiary')
    expect(css).not.toContain('.dshadv-choice[aria-checked=true]')
    const choice = [...css.matchAll(/^\.dshadv-choice\{([^}]*)\}/gm)].map((m) => m[1])
    expect(choice).toHaveLength(1)
    expect(choice[0]).toContain('padding:5px 7px')
    expect(choice[0]).toContain('font-size:12px')
    expect(choice[0]).toContain('color:var(--dsw-alias-label-primary')
  })
})

describe('Advisor effort seat under the Claude skin', () => {
  interface MountedCard {
    options: {
      card: HTMLElement
      read: () => unknown
      onPick: (levelId: string | undefined) => void
      disabled?: boolean
      onReady?: (drive: { update: () => void, wake: () => void, measure: () => void }) => void
    }
    drive: { update: ReturnType<typeof vi.fn>, wake: ReturnType<typeof vi.fn>, measure: ReturnType<typeof vi.fn> }
    stop: ReturnType<typeof vi.fn>
  }

  function installSkin(): MountedCard[] {
    const mounted: MountedCard[] = []
    const controls = {
      has: (id: string) => id === 'effort-card',
      mount: (_id: string, options: MountedCard['options']) => {
        const drive = { update: vi.fn(), wake: vi.fn(), measure: vi.fn() }
        options.onReady?.(drive)
        const stop = vi.fn()
        mounted.push({ options, drive, stop })
        return stop
      },
    }
    ;(window as unknown as { __DSH_CLAUDE_STYLE_CONTROLS__?: unknown }).__DSH_CLAUDE_STYLE_CONTROLS__ = controls
    return mounted
  }

  function selected(): AdvisorStateDto {
    return { ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } }
  }

  it('hands the seat to the skin card, reads the same ladder and commits through the advisor api', async () => {
    const current = selected()
    const write = vi.fn(async (_session: string, patch: { selection?: AdvisorRoute }) => ({ ...current, selection: patch.selection ?? null }))
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    const mounted = installSkin()
    await act(async () => {
      root.render(<AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-effort-trigger')!
    // The skin's accent-ramp position travels with the seat, so its stylesheet can colour it without owning the state.
    expect(trigger.getAttribute('data-tint')).toBe('')
    expect(trigger.style.getPropertyValue('--dshadv-effort-tint')).toBe('0')
    await act(async () => { trigger.click() })
    const card = document.getElementById('dshadv-effort-popover')!
    expect(card.className).toContain('dsh-claude-effort-popover')
    expect(card.getAttribute('data-open')).toBe('true')
    expect(card.querySelector('.dshadv-skin-effort')).not.toBeNull()
    expect(mounted).toHaveLength(1)
    expect(mounted[0].options.read()).toEqual({
      reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
      effective: 'high',
      label: 'High',
    })
    await act(async () => { mounted[0].options.onPick('max') })
    expect(write).toHaveBeenCalledWith('s1', { selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'max' } })
    await act(async () => { root.unmount() })
    expect(mounted[0].stop).toHaveBeenCalled()
  })

  it('repaints the mounted card when the level changes under it', async () => {
    const current = selected()
    const write = vi.fn(async (_session: string, patch: { selection?: AdvisorRoute }) => ({ ...current, selection: patch.selection ?? null }))
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    const mounted = installSkin()
    await act(async () => {
      root.render(<AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshadv-effort-trigger')!.click() })
    const before = mounted[0].drive.update.mock.calls.length
    await act(async () => { mounted[0].options.onPick('max') })
    expect(mounted[0].drive.update.mock.calls.length).toBeGreaterThan(before)
  })

  it('keeps its own slider when the skin is absent or older than the control', async () => {
    const current = selected()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    ;(window as unknown as { __DSH_CLAUDE_STYLE_CONTROLS__?: unknown }).__DSH_CLAUDE_STYLE_CONTROLS__ = { has: () => false, mount: vi.fn() }
    await act(async () => {
      root.render(<AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshadv-effort-trigger')!.click() })
    const slider = document.querySelector<HTMLElement>('#dshadv-effort-popover [role=slider]')!
    expect(slider.getAttribute('aria-valuetext')).toBe('High')
    expect(document.querySelector('#dshadv-effort-popover .dshadv-skin-effort')).toBeNull()
  })

  it('falls back to its own slider when the skin control cannot build', async () => {
    const current = selected()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    ;(window as unknown as { __DSH_CLAUDE_STYLE_CONTROLS__?: unknown }).__DSH_CLAUDE_STYLE_CONTROLS__ = {
      has: () => true,
      mount: () => { throw new Error('the skin control cannot build here') },
    }
    await act(async () => {
      root.render(<AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshadv-effort-trigger')!.click() })
    const slider = document.querySelector<HTMLElement>('#dshadv-effort-popover [role=slider]')!
    expect(slider.getAttribute('aria-valuetext')).toBe('High')
  })

  it('uses the skin card for reasoning embedded in the compact model pane', async () => {
    const current = selected()
    const write = vi.fn(async (_session: string, patch: { selection?: AdvisorRoute }) => ({ ...current, selection: patch.selection ?? null }))
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    const mounted = installSkin()
    await act(async () => {
      root.render(<AdvisorModelPane compact sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    expect(container.querySelector('.dshadv-model-effort .dshadv-skin-effort')).not.toBeNull()
    expect(mounted).toHaveLength(1)
    expect(mounted[0].options.read()).toEqual({
      reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
      effective: 'high',
      label: 'High',
    })
    await act(async () => { mounted[0].options.onPick('max') })
    expect(write).toHaveBeenCalledWith('s1', { selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'max' } })
    await act(async () => { root.unmount() })
    expect(mounted[0].stop).toHaveBeenCalled()
  })
})