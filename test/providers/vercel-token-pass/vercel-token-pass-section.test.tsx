// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { VercelTokenPassSection } from '../../../src/client/providers/vercel-token-pass/VercelTokenPassSection.tsx'
import { selectVercelTokenPassBadgeFacts } from '../../../src/client/providers/vercel-token-pass/VercelTokenPassComposerQuota.tsx'
import {
  VERCEL_TOKEN_PASS_DASHBOARD_URL,
  VERCEL_TOKEN_PASS_DOCS_URL,
  VERCEL_TOKEN_PASS_PROVIDER_ID,
  type VercelTokenPassCatalogRefreshDto,
  type VercelTokenPassModelOption,
  type VercelTokenPassStatusDto,
} from '../../../src/shared/vercel-token-pass-contracts.ts'

const SECRET = 'vck_test-secret-value-123'

function model(id: string, name: string, enabled: boolean): VercelTokenPassModelOption {
  return {
    id, name, hint: id, enabled, defaultContextWindow: 256_000, contextWindow: 256_000, defaultMaxTokens: 8_192,
    maxOutputTokens: 32_768, reasoningEfforts: ['none', 'high'], supportsImages: false, description: null,
    supportsTools: true, thinkingDisableable: true, supportsExplicitCache: false, described: true,
  }
}

function makeStatus(authenticated = false, patch: Partial<VercelTokenPassStatusDto> = {}): VercelTokenPassStatusDto {
  return {
    providerId: VERCEL_TOKEN_PASS_PROVIDER_ID, enabled: true, authenticated, hasCredentials: authenticated,
    storagePath: 'Keychain: test', baseUrl: 'https://ai-gateway.vercel.sh/v1',
    models: [
      model('moonshotai/kimi-k3', 'Kimi K3', true),
      model('zai/glm-5.3', 'GLM 5.3', false),
      model('zai/glm-5.3-flash', 'GLM 5.3 Flash', false),
      model('deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', true),
      model('amazon/ergo-1.0', 'Ergo 1.0', false),
    ],
    contextWindowOverrides: {}, defaultReasoningEffort: null, imageDetail: 'auto', cacheEnabled: true,
    cacheStats: { requests: 0, missedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    catalog: { source: 'bundled', fetchedAt: null, count: 5 }, quotaSupported: false, serving: true, conflict: null,
    ...patch,
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let current: VercelTokenPassStatusDto
let refreshResult: VercelTokenPassCatalogRefreshDto
const originalFetch = globalThis.fetch
const fetchMock = () => globalThis.fetch as unknown as ReturnType<typeof vi.fn>
const calls = (suffix: string, method: string) => fetchMock().mock.calls.filter(([url, init]) =>
  String(url).endsWith('/vercel-token-pass/api' + suffix) && ((init as RequestInit | undefined)?.method ?? 'GET') === method)

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  current = makeStatus()
  refreshResult = { catalog: { source: 'live', fetchedAt: 1_700_000_000_000, count: 6 }, changed: true }
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/vercel-token-pass/api/')) {
      const method = init?.method ?? 'GET'
      if (url.endsWith('/credentials') && method === 'PUT') current = makeStatus(true)
      if (url.endsWith('/credentials') && method === 'DELETE') current = makeStatus(false)
      if (url.endsWith('/settings')) {
        const body = JSON.parse(String(init?.body)) as { enabledModelIds?: string[]; cacheEnabled?: boolean }
        current = {
          ...current,
          ...(body.cacheEnabled === undefined ? {} : { cacheEnabled: body.cacheEnabled }),
          models: body.enabledModelIds === undefined ? current.models : current.models.map(m => ({ ...m, enabled: body.enabledModelIds!.includes(m.id) })),
        }
      }
      if (url.endsWith('/catalog/refresh')) {
        current = { ...current, catalog: refreshResult.catalog }
        return Response.json({ ok: true, value: refreshResult })
      }
      if (url.endsWith('/connection')) return Response.json({ ok: true, value: { connected: true, latencyMs: 12, model: null, checkedAt: 1 } })
      return Response.json({ ok: true, value: current })
    }
    return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
  }) as typeof fetch
})

afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); globalThis.fetch = originalFetch
})

async function render(onModelChange?: () => void): Promise<void> {
  await act(async () => { root.render(<VercelTokenPassSection onModelChange={onModelChange} />) })
  await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
}

function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function lastBody(suffix: string, method = 'POST'): unknown {
  const list = calls(suffix, method)
  return JSON.parse(String((list[list.length - 1]![1] as RequestInit).body))
}

describe('Vercel Token Pass settings card', () => {
  it('renders the shared split model selector with search and whole-vendor toggles', async () => {
    await render()
    expect(container.querySelector('.dshvercel-page[data-provider="vercel-token-pass"]')).not.toBeNull()
    expect(container.querySelector('.dsh-mcl-is-split')).not.toBeNull()
    const vendors = [...container.querySelectorAll('[data-vendor]')].map(node => node.getAttribute('data-vendor'))
    expect(vendors.length).toBeGreaterThanOrEqual(4)
    expect(vendors).toEqual(expect.arrayContaining(['moonshot', 'zai', 'deepseek', 'amazon']))

    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('.dsh-mcl-search')!, 'glm') })
    expect([...container.querySelectorAll('.dsh-mcl-option')].map(node => node.getAttribute('title'))).toEqual(['zai/glm-5.3', 'zai/glm-5.3-flash'])
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('.dsh-mcl-search')!, '') })

    await act(async () => { container.querySelector<HTMLButtonElement>('[data-vendor="zai"]')!.click() })
    const groupSelectAll = container.querySelector<HTMLButtonElement>('.dsh-mcl-pane-head .dsh-mcl-action')!
    await act(async () => { groupSelectAll.click() })
    expect(lastBody('/settings')).toEqual({ enabledModelIds: ['moonshotai/kimi-k3', 'deepseek/deepseek-v4.1-flash', 'zai/glm-5.3', 'zai/glm-5.3-flash'] })
    expect(container.querySelector('.dshvercel-context')).not.toBeNull()
  })

  it('saves and removes the key without ever rendering it', async () => {
    const onModelChange = vi.fn()
    await render(onModelChange)
    const input = container.querySelector<HTMLInputElement>('.dshvercel-key-row input[type="password"]')!
    await act(async () => { typeInto(input, SECRET) })
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshvercel-key-row button')!.click() })
    expect(calls('/credentials', 'PUT')).toHaveLength(1)
    expect(lastBody('/credentials', 'PUT')).toEqual({ apiKey: SECRET })
    expect(container.querySelector<HTMLInputElement>('.dshvercel-key-row input')!.value).toBe('')
    expect(container.innerHTML).not.toContain(SECRET)
    expect(onModelChange).toHaveBeenCalledTimes(1)

    const remove = [...container.querySelectorAll<HTMLButtonElement>('.dshvercel-account .dsha-grouphead button')].at(-1)!
    await act(async () => { remove.click() })
    expect(calls('/credentials', 'DELETE')).toHaveLength(1)
    expect(container.querySelectorAll('.dshvercel-account .dsha-grouphead button')).toHaveLength(1)
    expect(container.innerHTML).not.toContain(SECRET)
  })

  it('posts thinking, image detail and cache-marker settings', async () => {
    await render()
    const selects = [...container.querySelectorAll<HTMLSelectElement>('select.dsha-select')]
    const effort = container.querySelector<HTMLSelectElement>('.dshvercel-thinking select')!
    expect([...effort.querySelectorAll('option')].map(option => option.value)).toEqual(['', 'none', 'low', 'medium', 'high', 'xhigh', 'max'])
    await act(async () => { effort.value = 'xhigh'; effort.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(lastBody('/settings')).toEqual({ defaultReasoningEffort: 'xhigh' })

    const detail = container.querySelector<HTMLSelectElement>('.dshvercel-vision select')!
    expect(selects).toContain(detail)
    await act(async () => { detail.value = 'high'; detail.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(lastBody('/settings')).toEqual({ imageDetail: 'high' })

    const cacheSwitch = container.querySelector<HTMLInputElement>('.dshvercel-cache input[role="switch"]')!
    expect(cacheSwitch.checked).toBe(true)
    await act(async () => { cacheSwitch.click() })
    expect(lastBody('/settings')).toEqual({ cacheEnabled: false })
    expect(container.querySelector<HTMLInputElement>('.dshvercel-cache input[role="switch"]')!.checked).toBe(false)
    expect(container.innerHTML).not.toContain('caching')
  })

  it('refreshes the catalog without a key and reports model changes only when the catalog changed', async () => {
    const onModelChange = vi.fn()
    await render(onModelChange)
    const refresh = container.querySelector<HTMLButtonElement>('.dshvercel-catalog .dsha-grouphead button')!
    expect(refresh.disabled).toBe(false)
    const statusReads = calls('/status', 'GET').length
    await act(async () => { refresh.click() })
    expect(calls('/catalog/refresh', 'POST')).toHaveLength(1)
    expect(calls('/status', 'GET').length).toBe(statusReads + 1)
    expect(onModelChange).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.dshvercel-catalog')!.textContent).toContain('6')

    refreshResult = { ...refreshResult, changed: false }
    await act(async () => { container.querySelector<HTMLButtonElement>('.dshvercel-catalog .dsha-grouphead button')!.click() })
    expect(calls('/catalog/refresh', 'POST')).toHaveLength(2)
    expect(onModelChange).toHaveBeenCalledTimes(1)
  })

  it('explains the missing quota API instead of drawing a bar or a zero balance', async () => {
    current = makeStatus(true)
    await render()
    const quota = container.querySelector('.dshvercel-quota[data-quota-supported="false"]')!
    expect(quota).not.toBeNull()
    expect(quota.querySelector('.dsha-empty')?.textContent?.length).toBeGreaterThan(0)
    expect(container.querySelector('[class*="quota-bar"], [class*="quota-fill"], progress, [role="progressbar"]')).toBeNull()
    expect(quota.textContent).not.toMatch(/\d+\s*%|\$\s*0|余额[:：]\s*0/)
    expect([...quota.querySelectorAll('a')].map(a => a.getAttribute('href'))).toContain(VERCEL_TOKEN_PASS_DASHBOARD_URL)
  })

  it('always warns that standard gateway keys can fall back to credits and links the official pages', async () => {
    await render()
    const warning = container.querySelector('.dshvercel-billing')!
    expect(warning.textContent).toContain('AI Gateway')
    expect(warning.textContent).toContain('Token Pass')
    const links = [...container.querySelectorAll<HTMLAnchorElement>('.dshvercel-account a')].map(a => a.getAttribute('href'))
    expect(links).toEqual(expect.arrayContaining([VERCEL_TOKEN_PASS_DASHBOARD_URL, VERCEL_TOKEN_PASS_DOCS_URL]))
  })

  it('treats empty cache denominators as unknown and never counts writes as hits', async () => {
    await render()
    const ratioRow = [...container.querySelectorAll('.dshvercel-cache .dsha-row')][0]!
    expect(ratioRow.textContent).not.toContain('%')
    expect(selectVercelTokenPassBadgeFacts(current)).toBeNull()
    const writesOnly = makeStatus(true, { cacheStats: { requests: 1, missedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 500, outputTokens: 0, reasoningTokens: 0 } })
    expect(selectVercelTokenPassBadgeFacts(writesOnly)?.text).toBe('0%')
    const mixed = makeStatus(true, { cacheStats: { requests: 2, missedInputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 600, outputTokens: 0, reasoningTokens: 0 } })
    expect(selectVercelTokenPassBadgeFacts(mixed)?.text).toBe('30%')
  })
})
