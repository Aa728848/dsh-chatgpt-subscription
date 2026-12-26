// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { UpdateCheck } from '../../src/client/hub/UpdateCheck.tsx'
import { HubOverview } from '../../src/client/hub/HubOverview.tsx'
import { ProviderHubSection } from '../../src/client/hub/ProviderHubSection.tsx'
import { zh } from '../../src/client/providers/codex-chatgpt/locales.ts'
import type { UpdateApplyDto, UpdateAutoStatusDto, UpdateCheckDto, UpdateFailureDto } from '../../src/shared/update-contracts.ts'

const t = ((key: keyof typeof zh) => zh[key]) as never

/** One check answer, with the fields each outcome cares about. */
function checkDto(overrides: Partial<UpdateCheckDto> = {}): UpdateCheckDto {
  return {
    current: '0.34.0',
    latest: '0.99.0',
    updateAvailable: true,
    installKind: 'registry',
    canApply: true,
    command: 'dsh plugin add @eddyskywalker/dsh-chatgpt-subscription@latest',
    checkedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function autoDto(overrides: Partial<UpdateAutoStatusDto> = {}): UpdateAutoStatusDto {
  return {
    settings: { enabled: false, registry: null, intervalMs: 21_600_000 },
    installKind: 'registry',
    capability: 'native',
    phase: 'idle',
    trigger: null,
    registryIsDefault: false,
    current: '0.34.0',
    latest: null,
    target: null,
    registryUsed: null,
    checkedAt: null,
    finishedAt: null,
    outcome: null,
    ...overrides,
  }
}

describe('UpdateCheck', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    globalThis.fetch = originalFetch
    vi.useRealTimers()
  })

  /** A Host answering the check with `check` and the apply with `apply`. */
  function mockHost(options: {
    check?: UpdateCheckDto | 'network-failure'
    apply?: { ok: true; value: UpdateApplyDto } | UpdateFailureDto
    auto?: UpdateAutoStatusDto
  }) {
    const calls: Array<{ url: string; method: string }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method ?? 'GET' })
      if (url.includes('/update/auto')) {
        return Response.json({ ok: true, value: options.auto ?? autoDto() })
      }
      if (url.includes('/update/apply')) {
        return Response.json(options.apply ?? { ok: true, value: { installed: '0.35.0', restartRequired: true, removedFirst: false } })
      }
      if (options.check === 'network-failure' || options.check === undefined) {
        return Response.json({ ok: false, error: { code: 'internal', message: 'boom' } }, { status: 500 })
      }
      return Response.json({ ok: true, value: options.check })
    }) as typeof fetch
    return calls
  }

  function mockAutomaticHost(initial: UpdateAutoStatusDto) {
    let current = initial
    const bodies: UpdateAutoStatusDto['settings'][] = []
    const patches: Array<{ enabled?: boolean; registry?: string | null }> = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/update/auto') && init?.method === 'POST') {
        const patch = JSON.parse(String(init.body)) as { enabled?: boolean; registry?: string | null }
        patches.push(patch)
        current = {
          ...current,
          phase: patch.enabled ?? current.settings.enabled ? 'scheduled' : 'idle',
          settings: {
            ...current.settings,
            ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
            ...(patch.registry === undefined ? {} : { registry: patch.registry }),
          },
        }
        return Response.json({ ok: true, value: current })
      }
      if (url.includes('/update/auto')) return Response.json({ ok: true, value: current })
      return Response.json({ ok: true, value: checkDto() })
    }) as typeof fetch
    return { patches, bodies }
  }

  async function render() {
    await act(async () => root.render(createElement(UpdateCheck, { t } as never)))
  }

  const button = (): HTMLButtonElement => container.querySelector('.dsh-hub-update-button')!
  const control = (): Element => container.querySelector('.dsh-hub-update')!
  const row = (): Element => container.querySelector('.dsh-hub-update-row')!
  const status = (): string => container.querySelector('.dsh-hub-update-state')?.textContent ?? ''
  const command = (): string => container.querySelector('.dsh-hub-update-command')?.textContent ?? ''
  const panelToggle = (): HTMLButtonElement => container.querySelector('[aria-controls="dsh-hub-update-panel"]')!
  const panel = (): Element | null => container.querySelector('#dsh-hub-update-panel')
  const autoSwitch = (): HTMLButtonElement => panel()!.querySelector('[role="switch"]')!
  const registryInput = (): HTMLInputElement => container.querySelector('#dsh-hub-update-registry')!
  const notice = (): Element | null => container.querySelector('.dsh-hub-update-notice')
  const classesOf = (element: Element): string[] => [...element.children].map((node) => node.className.split(' ')[0] ?? '')
  /** The icon's accessible name, the only place the state is spelled out. */
  const name = (): string | null => button().getAttribute('aria-label')

  async function clickButton(): Promise<void> {
    await act(async () => button().click())
    await act(async () => { await Promise.resolve() })
  }

  async function openPanel(): Promise<void> {
    await act(async () => panelToggle().click())
  }

  async function submitRegistry(value: string): Promise<void> {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(registryInput(), value)
      registryInput().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => registryInput().form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  }

  it('reads only local automatic status before the icon is clicked', async () => {
    const calls = mockHost({ check: checkDto() })
    await render()
    expect(calls).toEqual([{ url: '/api/dsh-chatgpt-subscription/update/auto', method: 'GET' }])
    // The icon carries its meaning in the accessible name, not visible text.
    expect(button().textContent).toBe('')
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(button().title).toBe(zh.hubUpdateCheck)
    expect(button().disabled).toBe(false)
    // No status line before an answer: there is nothing true to say yet.
    expect(status()).toBe('')
  })

  it('draws a ring icon inside the button and no visible label', async () => {
    mockHost({ check: checkDto() })
    await render()
    const icon = button().querySelector('svg')
    expect(icon).not.toBeNull()
    expect(icon?.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(icon?.getAttribute('stroke')).toBe('currentColor')
    expect(button().textContent).toBe('')
  })

  it('marks the offer with a dot instead of widening the button', async () => {
    mockHost({ check: checkDto() })
    await render()
    expect(container.querySelector('.dsh-hub-update-dot')).toBeNull()
    await clickButton()
    // One click can install: the accent dot appears and the icon keeps its size.
    expect(container.querySelector('.dsh-hub-update-dot')).not.toBeNull()
    expect(name()).toBe('下载并校验 v0.99.0')
    // The dot sits inside the button beside the icon.
    expect(button().querySelector('.dsh-hub-update-dot')).not.toBeNull()
    expect(button().querySelector('svg')).not.toBeNull()
  })

  it('shows no dot for an offer this Host cannot perform', async () => {
    mockHost({ check: checkDto({ canApply: false, reason: 'development-install', installKind: 'link' }) })
    await render()
    await clickButton()
    // The command is the way out here; nothing invites a click that cannot work.
    expect(container.querySelector('.dsh-hub-update-dot')).toBeNull()
    expect(name()).toBe(zh.hubUpdateCheck)
  })

  it('renders the icon last in its row, so the text beside it can never move it', async () => {
    mockHost({ check: checkDto() })
    await render()
    // Before any answer only the settings toggle precedes the icon, which holds the row's right edge.
    expect(classesOf(row())).toEqual(['dsh-hub-update-settings-button', 'dsh-hub-update-button'])
    await clickButton()
    // Text appears on its left while the icon stays the last child, so the row does not shift.
    expect(classesOf(row())).toEqual(['dsh-hub-update-state', 'dsh-hub-update-settings-button', 'dsh-hub-update-button'])
  })

  it('puts the command on its own line under the row, not beside the icon', async () => {
    mockHost({ check: checkDto({ canApply: false, reason: 'development-install', installKind: 'link' }) })
    await render()
    await clickButton()
    // The control is a column: status row, then command.
    expect(classesOf(control())).toEqual(['dsh-hub-update-row', 'dsh-hub-update-command'])
    expect(classesOf(row())).toEqual(['dsh-hub-update-state', 'dsh-hub-update-settings-button', 'dsh-hub-update-button'])
    const code = container.querySelector('.dsh-hub-update-command')!
    expect(code.tagName).toBe('CODE')
    expect(code.textContent).not.toBe('')
  })

  it('keeps the icon last when the status line is an error', async () => {
    mockHost({
      check: checkDto(),
      apply: { ok: false, error: { code: 'install-failed', message: 'pnpm: ENOSPC' } },
    })
    await render()
    await clickButton()
    await clickButton()
    // The error is a sibling before the icon, not a line under it.
    expect(classesOf(row())).toEqual(['dsh-hub-update-state', 'dsh-hub-update-state', 'dsh-hub-update-settings-button', 'dsh-hub-update-button'])
    expect(row().lastElementChild?.className).toBe('dsh-hub-update-button')
    expect(container.querySelectorAll('.dsh-hub-note-danger')).toHaveLength(1)
  })

  it('reports the newest version when one click can install it', async () => {
    const calls = mockHost({ check: checkDto() })
    await render()
    await clickButton()
    expect(calls).toEqual([
      { url: '/api/dsh-chatgpt-subscription/update/auto', method: 'GET' },
      { url: '/api/dsh-chatgpt-subscription/update/check', method: 'GET' },
    ])
    // The button names the specific version rather than a generic "update".
    expect(name()).toBe('下载并校验 v0.99.0')
    expect(status()).toContain('0.99.0')
    expect(status()).toContain('0.34.0')
    expect(command()).toBe('')
  })

  it('reports "up to date" and keeps offering a re-check', async () => {
    mockHost({ check: checkDto({ latest: '0.34.0', updateAvailable: false, canApply: false }) })
    await render()
    await clickButton()
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(status()).toBe('已是最新版本 0.34.0')
  })

  it('offers only the command on a local development link', async () => {
    mockHost({ check: checkDto({ installKind: 'link', canApply: false, reason: 'development-install' }) })
    await render()
    await clickButton()
    // No auto-update button: the offer would replace the linked checkout.
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(status()).toBe('有新版本 0.99.0；当前是本地链接安装，无法自动下载更新')
    expect(command()).toBe('dsh plugin add @eddyskywalker/dsh-chatgpt-subscription@latest')
    // The command is selectable read-only text, not a button.
    expect(container.querySelector('.dsh-hub-update-command')?.tagName).toBe('CODE')
  })

  it('offers only the command when the Host has no plugin manager', async () => {
    mockHost({ check: checkDto({ canApply: false, reason: 'plugin-manager-missing' }) })
    await render()
    await clickButton()
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(status()).toBe('有新版本 0.99.0；宿主未提供版本查询能力，无法自动下载更新')
    expect(command()).not.toBe('')
  })

  it('reports a failed check in place, without the command', async () => {
    mockHost({ check: checkDto({ latest: null, updateAvailable: false, canApply: false, reason: 'registry-unreachable' }) })
    await render()
    await clickButton()
    expect(status()).toBe(zh.hubUpdateCheckFailed)
    expect(container.querySelector('.dsh-hub-update-state')?.className).toContain('dsh-hub-note-danger')
    expect(command()).toBe('')
  })

  it('shows the running version is unknown rather than claiming up to date', async () => {
    mockHost({ check: checkDto({ current: null, latest: '0.99.0', updateAvailable: false, canApply: false }) })
    await render()
    await clickButton()
    expect(status()).toBe('最新版本 0.99.0，当前版本未知')
  })

  it('downloads and verifies the update, and says a restart is needed', async () => {
    const calls = mockHost({ check: checkDto() })
    await render()
    await clickButton()
    await clickButton()
    const post = calls.find((call) => call.method === 'POST')
    expect(post?.url).toBe('/api/dsh-chatgpt-subscription/update/apply')
    expect(status()).toBe('已下载并校验 v0.35.0，重启 DSH 后生效')
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(container.querySelector('.dsh-hub-update-dot')).toBeNull()
  })

  it('always reports a staged restart even if an older Host claims live application', async () => {
    mockHost({
      check: checkDto(),
      apply: { ok: true, value: { installed: '0.35.0', restartRequired: false, removedFirst: false } },
    })
    await render()
    await clickButton()
    await clickButton()
    expect(status()).toBe('已下载并校验 v0.35.0，重启 DSH 后生效')
    expect(container.querySelector('.dsh-hub-update-state')?.className).not.toContain('dsh-hub-note-danger')
  })

  it('keeps the same staged wording when an older Host reports removedFirst', async () => {
    mockHost({
      check: checkDto(),
      apply: { ok: true, value: { installed: '0.35.0', restartRequired: true, removedFirst: true } },
    })
    await render()
    await clickButton()
    await clickButton()
    // Naming the removal is honest: the plugin was briefly uninstalled.
    expect(status()).toBe('已下载并校验 v0.35.0，重启 DSH 后生效')
  })

  it('shows a download or verification failure in red without claiming a rollback', async () => {
    mockHost({
      check: checkDto(),
      apply: {
        ok: false,
        error: {
          code: 'install-failed',
          message: 'pnpm: ENOSPC The installed copy had already been removed…',
          rollback: 'restored',
          restoredVersion: '0.34.0',
        },
      },
    })
    await render()
    await clickButton()
    await clickButton()
    const alert = container.querySelector('[role="alert"]')
    // The red line says the update failed and which version is running again.
    expect(alert?.textContent).toContain('pnpm: ENOSPC')
    expect(alert?.textContent).toContain('pnpm: ENOSPC')
    expect(alert?.className).toContain('dsh-hub-note-danger')
  })

  it('shows the download failure detail and keeps the offer for a retry', async () => {
    const recovery = 'dsh plugin add @eddyskywalker/dsh-chatgpt-subscription@0.34.0'
    mockHost({
      check: checkDto(),
      apply: {
        ok: false,
        error: {
          code: 'install-failed',
          message: `pnpm: ENOSPC Putting 0.34.0 back failed as well (pnpm: E404), so the plugin is most likely no longer installed. Reinstall it by hand with ${recovery} and restart the Host.`,
          rollback: 'failed',
        },
      },
    })
    await render()
    await clickButton()
    await clickButton()
    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('ENOSPC')
    expect(alert?.textContent).toContain(recovery)
    expect(alert?.className).toContain('dsh-hub-note-danger')
    // The offer stays: retrying is possible once the Host is fixed.
    expect(name()).toBe('下载并校验 v0.99.0')
  })

  it('shows a failed download in place, keeping the offer', async () => {
    mockHost({
      check: checkDto(),
      apply: { ok: false, error: { code: 'install-failed', message: 'pnpm: ENOSPC' } },
    })
    await render()
    await clickButton()
    await clickButton()
    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toBe('pnpm: ENOSPC')
    expect(alert?.className).toContain('dsh-hub-note-danger')
    expect(name()).toBe('下载并校验 v0.99.0')
    expect(button().disabled).toBe(false)
  })

  it('disables and spins the icon while a request is in flight', async () => {
    let release: (value: Response) => void = () => undefined
    globalThis.fetch = vi.fn(async () => await new Promise<Response>((resolve) => { release = resolve })) as typeof fetch
    await render()
    await act(async () => button().click())
    expect(button().disabled).toBe(true)
    // The wait is the ring turning, not the control changing size.
    expect(button().className).toContain('dsh-hub-update-busy')
    expect(name()).toBe(zh.hubUpdateChecking)
    await act(async () => {
      release(Response.json({ ok: true, value: checkDto({ updateAvailable: false, latest: '0.34.0', canApply: false }) }))
      await Promise.resolve()
    })
    expect(button().disabled).toBe(false)
    expect(button().className).not.toContain('dsh-hub-update-busy')
  })

  it('anchors the settings panel beneath the header controls without widening them', async () => {
    mockAutomaticHost(autoDto())
    await render()
    expect(panel()).toBeNull()
    expect(panelToggle().getAttribute('aria-expanded')).toBe('false')
    expect(panelToggle().textContent).toBe('')
    expect(panelToggle().getAttribute('aria-label')).toBe(zh.hubUpdateAutoSettings)
    expect(panelToggle().getAttribute('title')).toBe(zh.hubUpdateAutoSettings)
    expect(panelToggle().querySelector('svg')).not.toBeNull()
    await openPanel()
    expect(panelToggle().getAttribute('aria-expanded')).toBe('true')
    expect(panel()!.parentElement).toBe(control())
    await openPanel()
    expect(panel()).toBeNull()
  })

  it('uses the hub controls instead of browser-default ones', async () => {
    mockAutomaticHost(autoDto())
    await render()
    await openPanel()
    expect(autoSwitch().className).toBe('dsh-hub-switch')
    expect(registryInput().className).toBe('dsh-hub-search')
    expect(panel()!.querySelector('button[type="submit"]')?.className).toBe('dsh-hub-tool-btn')
    expect(container.querySelector('input[type="checkbox"], details')).toBeNull()
  })

  it('enables automatic updates and saves a custom registry through the Host', async () => {
    const host = mockAutomaticHost(autoDto())
    await render()
    await openPanel()
    expect(autoSwitch().disabled).toBe(false)
    await act(async () => autoSwitch().click())
    expect(host.patches[0]).toEqual({ enabled: true })
    expect(autoSwitch().getAttribute('aria-checked')).toBe('true')
    await submitRegistry('https://registry.npmmirror.com/')
    expect(host.patches[1]).toEqual({ registry: 'https://registry.npmmirror.com/' })
    expect(registryInput().value).toBe('https://registry.npmmirror.com/')
  })

  it('keeps an unsaved registry draft when the switch is flipped', async () => {
    const host = mockAutomaticHost(autoDto())
    await render()
    await openPanel()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(registryInput(), 'https://registry.npmmirror.com/')
      registryInput().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => autoSwitch().click())
    expect(host.patches).toEqual([{ enabled: true }])
    expect(registryInput().value).toBe('https://registry.npmmirror.com/')
  })

  it('keeps a localized settings error and the draft across status polling', async () => {
    vi.useFakeTimers()
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST'
      ? Response.json({ ok: false, error: { code: 'invalid-settings', message: 'The npm registry must use http or https.' } }, { status: 400 })
      : Response.json({ ok: true, value: autoDto() })) as typeof fetch
    await render()
    await openPanel()
    await submitRegistry('ftp://mirror')
    expect(panel()!.querySelector('[role="alert"]')?.textContent).toBe(zh.hubUpdateAutoRegistryInvalid)
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(panel()!.querySelector('[role="alert"]')?.textContent).toBe(zh.hubUpdateAutoRegistryInvalid)
    expect(registryInput().value).toBe('ftp://mirror')
  })

  it('shows the local DSH incompatibility details without opening the panel', async () => {
    mockAutomaticHost(autoDto({
      settings: { enabled: true, registry: null, intervalMs: 21_600_000 },
      phase: 'skipped',
      target: '0.99.0',
      outcome: {
        code: 'incompatible', from: '0.34.0', to: '0.99.0', localDshVersion: '0.3.0-rc.5', requirements: ['engines.dsh: >=0.4.0'],
      },
    }))
    await render()
    const alert = notice()!.querySelector('[role="alert"]')!
    expect(alert.textContent).toContain('0.99.0')
    expect(alert.textContent).toContain('0.3.0-rc.5')
    expect(alert.textContent).toContain('DSH >=0.4.0')
    expect(alert.textContent).not.toContain('engines.dsh')
    expect(row().contains(alert)).toBe(false)
  })

  it.each([
    'network-error', 'incompatible', 'exempted', 'compatibility-unavailable', 'deprecated',
    'quarantined', 'install-failed', 'automatic-unavailable', 'overridden',
  ] as const)('does not leave the past automatic %s failure active after automatic updates are disabled', async (code) => {
    mockAutomaticHost(autoDto({
      phase: 'failed', trigger: 'auto', target: '0.99.0',
      outcome: { code, from: '0.34.0', to: '0.99.0', message: 'previous automatic failure' },
    }))
    await render()
    expect(notice()).toBeNull()
    await openPanel()
    expect(panel()!.querySelector('.dsh-hub-note-danger')).toBeNull()
    expect(panel()!.querySelector('[role="alert"]')).toBeNull()
    expect(panel()!.textContent).not.toContain(zh.hubUpdateFailed)
  })

  it('keeps a manual failure visible even when automatic updates are disabled', async () => {
    mockAutomaticHost(autoDto({
      phase: 'failed', trigger: 'manual', target: '0.99.0',
      outcome: { code: 'install-failed', from: '0.34.0', to: '0.99.0', message: 'manual install refused' },
    }))
    await render()
    const alert = notice()!.querySelector('[role="alert"]')!
    expect(alert.textContent).toContain(zh.hubUpdateFailed)
    expect(alert.textContent).toContain('manual install refused')
  })

  it.each([
    ['compatibility-unavailable', zh.hubUpdateCompatibilityUnavailable],
    ['cancelled', zh.hubUpdateAutoCancelled],
    ['not-a-bundle', zh.hubUpdateAutoNoLatest],
  ] as const)('localizes the %s outcome instead of showing the Host message', async (code, expected) => {
    mockAutomaticHost(autoDto({
      settings: { enabled: true, registry: null, intervalMs: 21_600_000 },
      phase: 'skipped', trigger: 'auto', outcome: { code, from: '0.34.0', to: '0.99.0', message: 'Host prose' },
    }))
    await render()
    await openPanel()
    expect(container.textContent).toContain(expected)
    expect(container.textContent).not.toContain('Host prose')
  })

  it('says a download can proceed while sessions run and waits for restart', async () => {
    mockAutomaticHost(autoDto({
      settings: { enabled: true, registry: null, intervalMs: 21_600_000 },
      phase: 'skipped', trigger: 'auto', target: '0.99.0',
      outcome: { code: 'sessions-active', from: '0.34.0', to: '0.99.0', activeSessions: 2, message: 'Host prose' },
    }))
    await render()
    const alert = notice()!
    expect(alert.textContent).toContain('0.99.0')
    expect(alert.textContent).toContain('会话运行期间下载')
    expect(alert.textContent).toContain('重启 DSH 后生效')
    expect(alert.textContent).not.toContain('Host prose')
    expect(row().contains(alert)).toBe(false)
    await openPanel()
    expect(panel()!.textContent).toContain(zh.hubUpdateAutoInterval)
  })

  it('keeps routine results in the panel', async () => {
    mockAutomaticHost(autoDto({
      phase: 'skipped', trigger: 'auto', outcome: { code: 'up-to-date', from: '0.34.0', to: '0.34.0' },
    }))
    await render()
    expect(notice()).toBeNull()
    await openPanel()
    expect(panel()!.querySelector('[role="status"]')?.textContent).toBe('自动检查：已是最新版本 0.34.0')
  })

  it('does not promise another retry after automatic updates are disabled while waiting', async () => {
    mockAutomaticHost(autoDto({
      phase: 'skipped', trigger: 'auto', target: '0.99.0',
      outcome: { code: 'sessions-active', from: '0.34.0', to: '0.99.0', activeSessions: 2 },
    }))
    await render()
    expect(notice()).toBeNull()
    await openPanel()
    expect(panel()!.querySelector('[role="status"]')?.textContent).toBe(zh.hubUpdateAutoCancelled)
  })

  it('keeps the settings section mounted for an outcome code from a newer plugin', async () => {
    mockAutomaticHost(autoDto({
      phase: 'skipped', trigger: 'auto', target: '0.99.0',
      outcome: { code: 'future-outcome' as never, from: '0.34.0', to: '0.99.0', message: 'newer Host detail' },
    }))
    await render()
    expect(notice()?.textContent).toContain(zh.hubUpdateFailed)
    expect(notice()?.textContent).toContain('newer Host detail')
    await openPanel()
    expect(panel()!.textContent).toContain(zh.hubUpdateAutoSettings)
  })

  it('ignores an incomplete legacy outcome instead of reporting a phantom failure', async () => {
    mockAutomaticHost({
      settings: { enabled: false, registry: null, intervalMs: 21_600_000 },
      installKind: 'link', capability: 'native', phase: 'idle', outcome: {},
    } as unknown as UpdateAutoStatusDto)
    await render()
    expect(notice()).toBeNull()
    await openPanel()
    expect(panel()!.textContent).not.toContain(zh.hubUpdateFailed)
    expect(panel()!.textContent).not.toContain('undefined')
    expect(panel()!.textContent).not.toContain(zh.hubUpdateAutoChecked)
  })

  it.each([
    'up-to-date', 'updated', 'restart-required', 'overridden', 'incompatible', 'prerelease', 'deprecated',
    'not-a-bundle', 'latest-unavailable', 'network-error', 'automatic-unavailable', 'quarantined',
    'install-failed', 'rollback-failed', 'outcome-unknown', 'cancelled', 'exempted',
    'compatibility-unavailable', 'sessions-active', 'activity-unavailable',
  ] as const)('renders the known %s outcome without a missing-message failure', async (code) => {
    mockAutomaticHost(autoDto({ phase: 'skipped', trigger: 'auto', outcome: { code, from: '0.34.0', to: '0.99.0' } }))
    await render()
    expect(container.querySelectorAll('button')).toHaveLength(2)
  })

  it('shows a manual recovery command after rollback failure', async () => {
    mockAutomaticHost(autoDto({
      phase: 'failed',
      target: '0.99.0',
      outcome: { code: 'rollback-failed', from: '0.34.0', to: '0.99.0', rollback: 'failed', message: 'restore failed' },
    }))
    await render()
    expect(notice()?.textContent).toContain(zh.hubUpdateAutoRecovery)
    expect(notice()?.querySelector('code')?.textContent).toBe('dsh plugin add @eddyskywalker/dsh-chatgpt-subscription@0.34.0')
  })

  it('disables automatic controls on a legacy Host', async () => {
    mockAutomaticHost(autoDto({ capability: 'legacy-manual-only' }))
    await render()
    await openPanel()
    expect(autoSwitch().disabled).toBe(true)
    expect(registryInput().disabled).toBe(true)
    expect(panel()!.textContent).toContain(zh.hubUpdateAutoUnavailable)
  })

  it('invalidates a stale manual offer after the registry changes', async () => {
    mockAutomaticHost(autoDto())
    await render()
    await clickButton()
    expect(container.querySelector('.dsh-hub-update-dot')).not.toBeNull()
    await openPanel()
    await submitRegistry('https://registry.npmmirror.com/')
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(container.querySelector('.dsh-hub-update-dot')).toBeNull()
  })

  it('keeps a successful install visible when the later status refresh fails', async () => {
    let autoReads = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/update/auto')) {
        autoReads += 1
        return autoReads === 1 ? Response.json({ ok: true, value: autoDto() }) : Response.json({ ok: false, error: { message: 'status unavailable' } }, { status: 500 })
      }
      if (url.includes('/update/apply')) return Response.json({ ok: true, value: { installed: '0.35.0', restartRequired: true, removedFirst: false } })
      return Response.json({ ok: true, value: checkDto() })
    }) as typeof fetch
    await render()
    await clickButton()
    await clickButton()
    expect(status()).toBe('已下载并校验 v0.35.0，重启 DSH 后生效')
    await openPanel()
    expect(panel()!.querySelector('[role="alert"]')?.textContent).toContain('status unavailable')
  })

  it('says a manual result once when the Host status repeats it', async () => {
    let installed = false
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/update/auto')) {
        return Response.json({ ok: true, value: installed
          ? autoDto({ trigger: 'manual', phase: 'succeeded', outcome: { code: 'restart-required', from: '0.34.0', to: '0.35.0' } })
          : autoDto() })
      }
      if (url.includes('/update/apply')) {
        installed = true
        return Response.json({ ok: true, value: { installed: '0.35.0', restartRequired: true, removedFirst: false } })
      }
      return Response.json({ ok: true, value: checkDto() })
    }) as typeof fetch
    await render()
    await clickButton()
    await clickButton()
    expect(status()).toBe('已下载并校验 v0.35.0，重启 DSH 后生效')
    expect(notice()).toBeNull()
  })
  it('invalidates a manual offer when polling adopts another registry', async () => {
    vi.useFakeTimers()
    let current = autoDto()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/update/auto')
      ? Response.json({ ok: true, value: current })
      : Response.json({ ok: true, value: checkDto() })) as typeof fetch
    await render()
    await clickButton()
    expect(container.querySelector('.dsh-hub-update-dot')).not.toBeNull()
    current = { ...current, settings: { ...current.settings, registry: 'https://registry.npmmirror.com/' } }
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(container.querySelector('.dsh-hub-update-dot')).toBeNull()
  })

  it('shows the restarted version as running after a persisted manual stage', async () => {
    mockAutomaticHost(autoDto({
      trigger: 'manual', phase: 'succeeded', outcome: { code: 'updated', from: '0.34.0', to: '0.35.0' },
    }))
    await render()
    await openPanel()
    expect(panel()!.querySelector('[role="status"]')?.textContent).toBe('当前运行 v0.35.0')
  })

  it('shows a staged version once and does not offer the same download again', async () => {
    const calls = mockHost({
      check: checkDto(),
      auto: autoDto({
        settings: { enabled: true, registry: null, intervalMs: 21_600_000 }, phase: 'succeeded', trigger: 'auto', target: '0.99.0',
        outcome: { code: 'restart-required', from: '0.34.0', to: '0.99.0' },
      }),
    })
    await render()
    expect(notice()?.textContent).toContain('已下载并校验 v0.99.0')
    expect(notice()?.textContent).toContain('重启 DSH 后生效')
    await clickButton()
    expect(name()).toBe(zh.hubUpdateCheck)
    expect(status()).toBe('已下载并校验 v0.99.0，重启 DSH 后生效')
    expect(calls.some((call) => call.method === 'POST')).toBe(false)
  })

  it('does not call a missing latest tag up to date', async () => {
    mockHost({ check: checkDto({ latest: null, updateAvailable: false, canApply: false, reason: 'latest-unavailable' }) })
    await render()
    await clickButton()
    expect(status()).toBe(zh.hubUpdateAutoNoLatest)
  })
})

describe('where the control lives', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    globalThis.fetch = originalFetch
    vi.useRealTimers()
  })

  it('keeps the update control out of the overview body', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/update/auto')
      ? Response.json({ ok: true, value: autoDto() })
      : Response.json({ ok: true, value: { providers: [] } })) as typeof fetch
    await act(async () => root.render(createElement(HubOverview, { t, onOpen: () => undefined } as never)))
    expect(container.querySelector('.dsh-hub-overview')).not.toBeNull()
    // The control belongs to the section header, not the overview body.
    expect(container.querySelector('.dsh-hub-update')).toBeNull()
    expect(container.querySelector('.dsh-hub-hintrow')).toBeNull()
  })

  it('puts the section title and the control in one header row', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/update/auto')
      ? Response.json({ ok: true, value: autoDto() })
      : Response.json({ ok: true, value: { providers: [] } })) as typeof fetch
    sessionStorage.removeItem('dsh-chatgpt-subscription:hub-view')
    await act(async () => root.render(createElement(ProviderHubSection, { t, close: () => undefined } as never)))
    const header = container.querySelector('.dsh-codex-page > header')!
    expect(header.className).toContain('dsh-hub-head')
    expect(header.querySelector('#dsh-hub-title')?.textContent).toBe(zh.hubTitle)
    expect(header.lastElementChild?.className).toBe('dsh-hub-update')
    expect(header.lastElementChild?.querySelector('.dsh-hub-update-button')).not.toBeNull()
    expect(container.querySelector('.dsh-hub-overview')).not.toBeNull()
    expect(container.querySelector('.dsh-hub-overview .dsh-hub-update')).toBeNull()
  })
})
