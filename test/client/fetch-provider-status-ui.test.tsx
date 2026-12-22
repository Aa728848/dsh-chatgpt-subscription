// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexSubscriptionSection, FetchProviderStatusCard } from '../../src/client/providers/codex-chatgpt/CodexSubscriptionSection.tsx'
import { LineProxySection } from '../../src/client/common/LineProxySection.tsx'
import { zh } from '../../src/client/providers/codex-chatgpt/locales.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

const t = ((key: keyof typeof zh) => zh[key]) as never

/** A host reporting the full fetch diagnostics, as the current route does. */
const fullStatus = (overrides: Record<string, unknown> = {}): unknown => ({
  switcher: {
    state: 'applied',
    configuredSearchProvider: 'deepseek-official',
    configuredFetchProvider: 'codex-subscription',
  },
  fetchConfiguration: {
    fetchProvider: 'auto',
    fetchMaxBodyChars: 100_000,
    fetchMaxResponseBytes: 2_097_152,
  },
  ...overrides,
})

describe('fetch provider status card', () => {
  it('shows the configured provider, switcher state, mode and plugin limits the host reported', () => {
    const html = renderToStaticMarkup(<FetchProviderStatusCard status={fullStatus() as never} t={t} />)
    expect(html).toContain(zh.fetchStatus)
    expect(html).toContain('codex-subscription')
    expect(html).toContain(zh.switcherStateApplied)
    expect(html).toContain('auto')
    expect(html).toContain('100000')
    expect(html).toContain('2097152')
    expect(html).toContain(zh.fetchConfigSource)
    expect(html).toContain('data-fetch-status="applied"')
  })

  it('translates every switcher state rather than showing the raw enum', () => {
    for (const [state, label] of [
      ['idle', zh.switcherStateIdle],
      ['applying', zh.switcherStateApplying],
      ['applied', zh.switcherStateApplied],
      ['missing', zh.switcherStateMissing],
      ['failed', zh.switcherStateFailed],
    ] as const) {
      const html = renderToStaticMarkup(<FetchProviderStatusCard status={fullStatus({
        switcher: { state, configuredSearchProvider: null, configuredFetchProvider: null },
      }) as never} t={t} />)
      expect(html).toContain(label)
      expect(html).toContain(`data-fetch-status="${state}"`)
    }
  })

  /** A reported `null` means the host pinned no provider; no `switcher` at all means it said nothing, and the second must not borrow the first's label. */
  it('reads a reported null provider as the DSH default and an absent switcher as unknown', () => {
    const reported = renderToStaticMarkup(<FetchProviderStatusCard status={fullStatus({
      switcher: { state: 'idle', configuredSearchProvider: null, configuredFetchProvider: null },
    }) as never} t={t} />)
    expect(reported).toContain(zh.fetchProviderDshDefault)
    expect(reported).not.toContain('codex-subscription')

    const absent = renderToStaticMarkup(<FetchProviderStatusCard status={{ fetchConfiguration: { fetchProvider: 'auto', fetchMaxBodyChars: 100_000, fetchMaxResponseBytes: 2_097_152 } } as never} t={t} />)
    expect(absent).not.toContain(zh.fetchConfiguredProvider)
    expect(absent).not.toContain(zh.fetchProviderDshDefault)
    expect(absent).not.toContain(zh.switcherState)
    // The reported mode is still shown.
    expect(absent).toContain(zh.fetchModeAuto)

    const nullSwitcher = renderToStaticMarkup(<FetchProviderStatusCard status={fullStatus({ switcher: null }) as never} t={t} />)
    expect(nullSwitcher).not.toContain(zh.fetchConfiguredProvider)
    expect(nullSwitcher).toContain(zh.fetchModeAuto)
  })

  it('flags the limits as plugin-fetch-only for auto and dsh alike', () => {
    for (const mode of ['auto', 'dsh'] as const) {
      const html = renderToStaticMarkup(<FetchProviderStatusCard status={fullStatus({
        fetchConfiguration: { fetchProvider: mode, fetchMaxBodyChars: 100_000, fetchMaxResponseBytes: 2_097_152 },
      }) as never} t={t} />)
      expect(html).toContain(zh.fetchLimitsInactive)
      expect(html).toContain('100000')
    }
    const plugin = renderToStaticMarkup(<FetchProviderStatusCard status={fullStatus({
      fetchConfiguration: { fetchProvider: 'plugin', fetchMaxBodyChars: 100_000, fetchMaxResponseBytes: 2_097_152 },
    }) as never} t={t} />)
    expect(plugin).not.toContain(zh.fetchLimitsInactive)
  })

  it('never prints a proxy URL, even when the status carries one', () => {
    const html = renderToStaticMarkup(<FetchProviderStatusCard status={fullStatus({
      detectedProxy: 'http://127.0.0.1:7890',
      activeProxy: 'http://user:secret@127.0.0.1:7890',
    }) as never} t={t} />)
    expect(html).not.toContain('127.0.0.1')
    expect(html).not.toContain('http')
  })

  it('drops rows a host could not have meant, and renders nothing at all without either block', () => {
    const garbage = renderToStaticMarkup(<FetchProviderStatusCard status={{
      switcher: { state: 'weird', configuredFetchProvider: '' },
      fetchConfiguration: { fetchProvider: 'nope', fetchMaxBodyChars: 0, fetchMaxResponseBytes: 1.5 },
    } as never} t={t} />)
    expect(garbage).not.toContain(zh.switcherState)
    expect(garbage).toContain(zh.fetchProviderDshDefault)
    expect(garbage).not.toContain(zh.fetchMode)
    expect(garbage).not.toContain(zh.fetchMaxBodyChars)

    // A host predating the feature sends neither block: no card, no crash.
    expect(renderToStaticMarkup(<FetchProviderStatusCard status={{} as never} t={t} />)).toBe('')
    expect(renderToStaticMarkup(<FetchProviderStatusCard status={null} t={t} />)).toBe('')
    expect(renderToStaticMarkup(<FetchProviderStatusCard status={undefined} t={t} />)).toBe('')
  })
})

describe('search source wording', () => {
  it('names the setting the search source and points at the auto fetch mode', () => {
    expect(zh.searchProvider).toBe('搜索来源')
    expect(zh.searchProvider).not.toContain('抓取')
    expect(zh.searchProviderHint).toContain('auto')
    expect(zh.searchProviderHint).toContain('跟随')
  })
})

async function mountSection(status: Record<string, unknown>): Promise<{ container: HTMLElement; teardown: () => Promise<void> }> {
  const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  const originalFetch = globalThis.fetch
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.fetch = vi.fn(async () => Response.json({ ok: true, value: {
    authenticated: false,
    account: null,
    storage: { kind: 'memory', encrypted: false, available: true },
    login: { active: false, loginId: null, expiresAt: null },
    quota: { state: 'signed-out', buckets: [], credits: null, individualLimit: null, spendControlReached: null, resetCredits: null, fetchedAt: null, stale: false },
    preferences: {
      quickQuotaVisible: false,
      fastMode: false,
      outputVerbosity: null,
      reasoningSummary: null,
      visibleModelIds: ['gpt-5.6-sol'],
      searchProvider: 'dsh',
      contextWindowOverrides: {},
      proxyMode: 'auto',
      customProxyUrl: null,
      noProxy: null,
      lineProxies: {},
      writable: true,
    },
    ...status,
  } })) as typeof fetch
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => root.render(createElement(CodexSubscriptionSection, { t } as never)))
  return {
    container,
    teardown: async () => {
      await act(async () => root.unmount())
      container.remove()
      globalThis.fetch = originalFetch
      globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment
    },
  }
}

describe('per-line proxy card', () => {
  it('renders the three modes and saves only the line it belongs to', async () => {
    const snapshot = {
      lineProxies: { 'codex-chatgpt': { mode: 'direct' as const, customProxyUrl: null } },
      noProxy: 'corp.example',
      detectedProxy: 'http://127.0.0.1:7890',
      activeProxies: { 'codex-chatgpt': null },
    }
    const saved: unknown[] = []
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    await act(async () => {
      root.render(createElement(LineProxySection, {
        line: 'codex-chatgpt',
        snapshot: snapshot as never,
        onSave: async (patch: unknown) => { saved.push(patch) },
      } as never))
    })
    const select = host.querySelector('select[aria-label="' + zh.proxyMode + '"]') as HTMLSelectElement
    expect(select.value).toBe('direct')
    // The shared bypass list also appears on this card.
    expect((host.querySelector('#codex-chatgpt-no-proxy') as HTMLInputElement).value).toBe('corp.example')
    expect(host.textContent).toContain(zh.proxyDirectActive)

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
      setter.call(select, 'auto')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(saved).toEqual([{ lineProxies: { 'codex-chatgpt': { mode: 'auto', customProxyUrl: null } } }])
    await act(async () => root.unmount())
    host.remove()
  })

  it('shows masked proxy URLs, sends keep sentinel when untouched/redacted and never echoes secrets', async () => {
    const { KEEP_PROXY_CREDENTIALS } = await import('../../src/shared/contracts.ts')
    const snapshot = {
      lineProxies: { 'antigravity-acp': { mode: 'custom', customProxyUrl: 'http://proxy.example:3128/', customProxyUrlRedacted: true } },
      noProxy: null,
      detectedProxy: null,
      activeProxies: { 'antigravity-acp': 'http://proxy.example:3128/' },
    }
    const saved: Array<{ lineProxies?: Record<string, { mode: string; customProxyUrl?: string | null }> }> = []
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    await act(async () => {
      root.render(createElement(LineProxySection, {
        line: 'antigravity-acp',
        snapshot: snapshot as never,
        onSave: async (patch: unknown) => { saved.push(patch as (typeof saved)[number]) },
      } as never))
    })
    expect(host.innerHTML).not.toContain('secret')
    expect((host.querySelector('#antigravity-acp-proxy-url') as HTMLInputElement).value).toBe('http://proxy.example:3128/')

    const select = host.querySelector('select[aria-label="' + zh.proxyMode + '"]') as HTMLSelectElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(select, 'custom')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(saved).toEqual([{ lineProxies: { 'antigravity-acp': { mode: 'custom', customProxyUrl: KEEP_PROXY_CREDENTIALS } } }])

    // Explicitly typing a new full URL and saving writes that exact URL.
    const input = host.querySelector('#antigravity-acp-proxy-url') as HTMLInputElement
    const inputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      inputSetter.call(input, 'http://bob:newpw@proxy.example:3128')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveBtn = [...host.querySelectorAll('button')].find(b => b.textContent === zh.save || b.getAttribute('aria-label') === zh.saveProxyUrl)!
    await act(async () => { saveBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(saved.at(-1)).toEqual({ lineProxies: { 'antigravity-acp': { mode: 'custom', customProxyUrl: 'http://bob:newpw@proxy.example:3128' } } })
    await act(async () => root.unmount())
    host.remove()
  })

  it('saves the shared bypass list from any line card', async () => {
    const saved: unknown[] = []
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    await act(async () => {
      root.render(createElement(LineProxySection, {
        line: 'kimi-code',
        snapshot: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: { 'kimi-code': 'http://127.0.0.1:7890' } } as never,
        onSave: async (patch: unknown) => { saved.push(patch) },
      } as never))
    })
    const input = host.querySelector('#kimi-code-no-proxy') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, ' copilot.tencent.com ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const save = host.querySelector('[aria-label="' + zh.saveNoProxy + '"]') as HTMLButtonElement
    await act(async () => { save.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(saved).toEqual([{ noProxy: 'copilot.tencent.com' }])
    await act(async () => root.unmount())
    host.remove()
  })
})

describe('proxy bypass card', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('offers the bypass list in the proxy section and saves the typed list', async () => {
    const harness = await mountSection({})
    try {
      const { container } = harness
      const input = container.querySelector('#codex-chatgpt-no-proxy') as HTMLInputElement | null
      expect(input).not.toBeNull()
      expect(input!.getAttribute('aria-label')).toBe(zh.noProxy)
      expect(input!.getAttribute('placeholder')).toBe(zh.noProxyPlaceholder)
      expect(container.textContent).toContain(zh.noProxyHint)

      // Saving posts the raw draft; the host canonicalizes and its answer is what the field then shows.
      const calls: Array<{ url: string; body: unknown }> = []
      const answering = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
        return Response.json({ ok: true, value: {
          quickQuotaVisible: false, fastMode: false, outputVerbosity: null, reasoningSummary: null,
          visibleModelIds: ['gpt-5.6-sol'], searchProvider: 'dsh', contextWindowOverrides: {},
          proxyMode: 'auto', customProxyUrl: null, noProxy: 'copilot.tencent.com', lineProxies: {}, writable: true,
        } })
      })
      vi.stubGlobal('fetch', answering)
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
        setter.call(input, ' copilot.tencent.com ')
        input!.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const save = container.querySelector('[aria-label="' + zh.saveNoProxy + '"]') as HTMLButtonElement | null
      expect(save).not.toBeNull()
      await act(async () => {
        save!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const posted = calls.find((call) => call.url.endsWith('/preferences/update'))
      expect(posted?.body).toEqual({ noProxy: 'copilot.tencent.com' })
      const field = container.querySelector('#codex-chatgpt-no-proxy') as HTMLInputElement
      expect(field.value).toBe('copilot.tencent.com')
    } finally {
      await harness.teardown()
    }
  })
})

describe('fetch status in the settings tab', () => {
  it('renders below the search source selector when the host reports the blocks', async () => {
    const harness = await mountSection(fullStatus() as Record<string, unknown>)
    try {
      const { container } = harness
      const card = container.querySelector('[data-fetch-status]')
      expect(card).not.toBeNull()
      const groups = container.querySelector('.dsh-codex-segments')
      expect(groups).not.toBeNull()
      expect(groups!.compareDocumentPosition(card!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(container.textContent).toContain('codex-subscription')
      expect(container.textContent).toContain(zh.switcherStateApplied)
      expect(container.textContent).toContain('2097152')
    } finally {
      await harness.teardown()
    }
  })

  it('still renders the whole tab on a host that reports neither block', async () => {
    const harness = await mountSection({})
    try {
      const { container } = harness
      expect(container.querySelector('[data-fetch-status]')).toBeNull()
      expect(container.textContent).toContain(zh.searchProvider)
      expect(container.querySelector('.dsh-codex-segments')).not.toBeNull()
    } finally {
      await harness.teardown()
    }
  })
})
