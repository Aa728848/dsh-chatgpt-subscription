// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { AdvisorEffortTrigger, AdvisorModelMenuEntry, AdvisorModelMenuPane, AdvisorModelPane, AdvisorModelTrigger, type AdvisorApi } from '../../src/client/features/advisor/AdvisorModelOption.tsx'
import { installAdvisorStyles } from '../../src/client/features/advisor/styles.ts'
import type { AdvisorRoute, AdvisorStateDto } from '../../src/shared/advisor-contracts.ts'

const t = (key: string) => key
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
beforeEach(() => { container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.getElementById('dshadv-model-popover')?.remove()
  document.getElementById('dshadv-effort-popover')?.remove()
  document.body.removeAttribute('data-dsh-claude-style')
  try { localStorage.removeItem('dsh-claude-style:model-group-expanded:kimi-code') } catch { /* storage optional */ }
  delete (window as unknown as { __DSH_CLAUDE_STYLE_CONTROLS__?: unknown }).__DSH_CLAUDE_STYLE_CONTROLS__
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
  const activeState = (): AdvisorStateDto => ({ ...state(), enabled: true, selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } })

  it('renders neither advisor seat when the feature state endpoint is unavailable', async () => {
    const api: AdvisorApi = {
      read: vi.fn(async () => { throw new Error('HTTP 404') }),
      write: vi.fn(async () => state()),
    }
    await act(async () => {
      root.render(<>
        <AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorModelMenuEntry sessionId="s1" directory={directory()} openPane={vi.fn()} reportFailure={vi.fn()} locked={false} t={t} api={api} />
      </>)
    })
    expect(container.querySelector('.dshadv-trigger, .dshadv-effort-trigger, .dshadv-menu-entry')).toBeNull()
  })

  it('hides composer seats while off and turns the advisor on from the model-menu pane', async () => {
    const current = state()
    const write = vi.fn(async (_session: string, patch: { enabled?: boolean }) => ({ ...current, ...patch }))
    const api: AdvisorApi = { read: async () => current, write }
    const openPane = vi.fn()
    await act(async () => {
      root.render(<>
        <AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorEffortTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorModelMenuEntry sessionId="s1" directory={directory()} openPane={openPane} reportFailure={vi.fn()} locked={false} t={t} api={api} />
      </>)
    })
    expect(container.querySelector('.dshadv-trigger, .dshadv-effort-trigger')).toBeNull()
    const entry = container.querySelector<HTMLButtonElement>('.dshadv-menu-entry')!
    expect(entry.getAttribute('role')).toBe('menuitem')
    expect(entry.getAttribute('data-model-menu-pane')).toBe('advisor')
    expect(entry.getAttribute('data-dsh-part')).toBe('model-menu-entry')
    expect(entry.querySelector('.dshadv-menu-entry-value')?.textContent).toBe('disabled')
    await act(async () => { entry.click() })
    expect(openPane).toHaveBeenCalledWith({ key: 'advisor', title: 'model' })

    await act(async () => {
      root.render(<AdvisorModelMenuPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const pane = container.querySelector<HTMLElement>('[data-dsh-part="model-menu-pane"]')!
    expect(pane).not.toBeNull()
    const toggle = pane.querySelector<HTMLButtonElement>('[role=switch]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    await act(async () => { toggle.click() })
    expect(write).toHaveBeenCalledWith('s1', { enabled: true })
  })

  it('opens its own popover while active and toggles the current conversation off', async () => {
    const current = activeState()
    const write = vi.fn(async (_session: string, patch: { enabled?: boolean }) => ({ ...current, ...patch }))
    const api: AdvisorApi = { read: async () => current, write }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-trigger')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { trigger.click() })
    expect(document.getElementById('dshadv-model-popover')).not.toBeNull()
    const toggle = document.querySelector<HTMLButtonElement>('#dshadv-model-popover [role=switch]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await act(async () => { toggle.click() })
    expect(write).toHaveBeenCalledWith('s1', { enabled: false })
  })

  it('selects an advisor route without touching the main model selector, laid out like the native model list', async () => {
    const current = state()
    const write = vi.fn(async (_session: string, patch: { selection?: AdvisorRoute }) => ({ ...current, selection: patch.selection ?? null }))
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    await act(async () => {
      root.render(<AdvisorModelPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    expect(container.querySelector('input[role=searchbox]')).not.toBeNull()
    expect(container.querySelector('.dshadv-group-heading')?.textContent).toBe('Kimi Code')
    expect(container.querySelector('.dsh-claude-model-group-toggle')).toBeNull()
    // The row keeps the model's own name and nothing else: no description line.
    const choice = container.querySelector<HTMLButtonElement>('[role=menuitemradio]')!
    expect(choice.querySelector('.dsh-claude-model-name')?.textContent).toBe('K3')
    expect(choice.querySelector('.dsh-claude-model-desc')).toBeNull()
    expect(choice.querySelector('.dshadv-check svg')).toBeNull()
    await act(async () => { choice.click() })
    expect(write).toHaveBeenCalledWith('s1', { selection: { provider: 'kimi-code', model: 'k3', reasoningEffort: 'high' } })
  })

  it('filters models through the search box and clears the query', async () => {
    const current = state()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const input = container.querySelector<HTMLInputElement>('input[role=searchbox]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'k4')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    let names = [...container.querySelectorAll('[role=menuitemradio]')].map((el) => el.getAttribute('aria-label'))
    expect(names).toEqual(['K4'])
    const clear = container.querySelector<HTMLButtonElement>('button[aria-label="clearSearch"]')!
    expect(clear).not.toBeNull()
    await act(async () => { clear.click() })
    names = [...container.querySelectorAll('[role=menuitemradio]')].map((el) => el.getAttribute('aria-label'))
    expect(names).toEqual(['K3', 'K4'])
  })

  it('renders no visible privacy paragraph and no native select', async () => {
    const current = activeState()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshadv-trigger')!.click() })
    const popover = document.getElementById('dshadv-model-popover')!
    expect(popover.textContent).not.toContain('privacy')
    expect(document.querySelector('select')).toBeNull()
  })

  it('closes on Escape', async () => {
    const current = activeState()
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
    const current = activeState()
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
    const current = activeState()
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

  it('keeps reasoning out of the model pane on the wide two-seat layout but offers it in the model-menu pane when active', async () => {
    const current = activeState()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<>
        <AdvisorModelPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorModelMenuPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
      </>)
    })
    expect(container.querySelector('.dshadv-model-effort')).toBeNull()
    expect(container.querySelector('.dshadv-menu-effort [role=slider]')).not.toBeNull()
  })

  it('retains the advisor caption while the selected model is shown beside it', async () => {
    const current = activeState()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-trigger')!
    expect(trigger.getAttribute('data-enabled')).toBe('true')
    expect(trigger.querySelector('.dshadv-trigger-caption')?.textContent).toBe('label')
    expect(trigger.querySelector('.dshadv-trigger-label')?.textContent).toBe('k3')
  })

  it('hides composer seats while the main route matches and restores them when the route changes', async () => {
    const current = activeState()
    const write = vi.fn(async () => current)
    const dir = directory({ provider: 'kimi-code', model: 'k3' })
    const api: AdvisorApi = { read: async () => current, write: write as AdvisorApi['write'] }
    await act(async () => {
      root.render(<>
        <AdvisorModelTrigger sessionId="s1" directory={dir} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorEffortTrigger sessionId="s1" directory={dir} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
        <AdvisorModelMenuPane sessionId="s1" directory={dir} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />
      </>)
    })
    expect(container.querySelector('.dshadv-trigger, .dshadv-effort-trigger')).toBeNull()
    const pane = container.querySelector<HTMLElement>('[data-dsh-part="model-menu-pane"]')!
    const toggle = pane.querySelector<HTMLButtonElement>('[role=switch]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.disabled).toBe(true)
    expect(pane.querySelector('.dshadv-off-hint')?.textContent).toBe('sameModelHint')
    const choices = [...pane.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')]
    expect(choices.map((choice) => choice.getAttribute('aria-label'))).toEqual(['K3', 'K4'])
    expect(choices.every((choice) => !choice.disabled)).toBe(true)

    await act(async () => { dir.setCurrent({ provider: 'kimi-code', model: 'k4' }) })
    const trigger = container.querySelector<HTMLButtonElement>('.dshadv-trigger')!
    expect(trigger.getAttribute('data-enabled')).toBe('true')
    expect(trigger.querySelector('.dshadv-trigger-label')?.textContent).toBe('k3')
    expect(container.querySelector('.dshadv-effort-trigger')?.textContent).toBe('High')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.disabled).toBe(false)

    await act(async () => { dir.setCurrent({ provider: 'kimi-code', model: 'k3' }) })
    expect(container.querySelector('.dshadv-trigger, .dshadv-effort-trigger')).toBeNull()
    expect(document.getElementById('dshadv-model-popover')).toBeNull()
  })

  it('draws foldable skin groups with real carets inside the skin sub-card when the skin stamp is present', async () => {
    document.body.setAttribute('data-dsh-claude-style', '')
    const current = activeState()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<AdvisorModelTrigger sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} />)
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshadv-trigger')!.click() })
    const popover = document.getElementById('dshadv-model-popover')!
    expect(popover.className).toContain('dsh-claude-popover-card')
    expect(popover.className).toContain('dsh-claude-model-popover-sub')
    expect(popover.getAttribute('data-open')).toBe('true')
    const groupToggle = popover.querySelector<HTMLButtonElement>('.dsh-claude-model-group-toggle')!
    expect(groupToggle.getAttribute('aria-expanded')).toBe('true')
    expect(groupToggle.querySelector('.dsh-claude-model-group-caret svg')).not.toBeNull()
    const contentId = groupToggle.getAttribute('aria-controls')!
    expect(document.getElementById(contentId)?.hidden).toBe(false)
    await act(async () => { groupToggle.click() })
    expect(groupToggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(contentId)?.hidden).toBe(true)
    expect(localStorage.getItem('dsh-claude-style:model-group-expanded:kimi-code')).toBe('false')
  })

  it('never carries the skin sub-body class that data-view=pane hides inside a plugin pane', async () => {
    document.body.setAttribute('data-dsh-claude-style', '')
    const current = activeState()
    const api: AdvisorApi = { read: async () => current, write: vi.fn(async () => current) }
    await act(async () => {
      root.render(<div className="dsh-claude-model-popover-sub" data-view="pane">
        <div className="dsh-claude-model-plugin-body"><AdvisorModelMenuPane sessionId="s1" directory={directory()} load={vi.fn()} locked={false} reportFailure={vi.fn()} t={t} api={api} /></div>
      </div>)
    })
    const list = container.querySelector('.dshadv-list')!
    expect(list.classList.contains('dsh-claude-model-sub-body')).toBe(false)
    expect(list.querySelectorAll('[role=menuitemradio]')).toHaveLength(2)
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
