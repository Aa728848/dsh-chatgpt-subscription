// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { XiaomiMimoTokenPlanSection } from '../../../src/client/providers/xiaomi-mimo/MimoSection.tsx'
import { selectXiaomiMimoBadgeFacts } from '../../../src/client/providers/xiaomi-mimo/MimoComposerQuota.tsx'
import { catalogModelOptions } from '../../../src/host/providers/xiaomi-mimo/model-catalog.ts'
import { defaultXiaomiMimoSettings } from '../../../src/host/providers/xiaomi-mimo/token-store.ts'
import { XIAOMI_MIMO_PROVIDER_ID, type XiaomiMimoStatusDto } from '../../../src/shared/xiaomi-mimo-contracts.ts'

function makeStatus(authenticated = false): XiaomiMimoStatusDto {
  return {
    providerId: XIAOMI_MIMO_PROVIDER_ID, enabled: true, authenticated, hasCredentials: authenticated,
    storagePath: 'Keychain: test', region: 'cn', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    models: catalogModelOptions(defaultXiaomiMimoSettings()), contextWindowOverrides: {},
    defaultReasoningEffort: null, cacheEnabled: true, cacheTtl: '5m', thinkingSummary: true,
    imageDetail: 'auto', maxPixels: null, quotaSupported: false, serving: true, conflict: null,
  }
}
let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let current: XiaomiMimoStatusDto
const originalFetch = globalThis.fetch
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  current = makeStatus()
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/xiaomi-mimo/api/')) {
      const method = init?.method ?? 'GET'
      if (url.endsWith('/credentials') && method === 'PUT') current = makeStatus(true)
      return Response.json({ ok: true, value: current })
    }
    return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
  }) as typeof fetch
})
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); globalThis.fetch = originalFetch
})

describe('Xiaomi MiMo Token Plan card', () => {
  it('renders the shared card shape with one heading action and a three-region selector', async () => {
    await act(async () => root.render(<XiaomiMimoTokenPlanSection />))
    expect(container.querySelector('.dsha-group')).not.toBeNull()
    expect(container.querySelectorAll('.dsha-grouphead')[0]!.querySelectorAll('button')).toHaveLength(1)
    const region = [...container.querySelectorAll('select')].find(node => node.getAttribute('aria-label') === '套餐区域')!
    expect([...region.querySelectorAll('option')].map(option => option.getAttribute('value'))).toEqual(['cn', 'sgp', 'ams'])
  })

  it('says the upstream publishes no quota instead of rendering a fabricated number', async () => {
    current = makeStatus(true)
    await act(async () => root.render(<XiaomiMimoTokenPlanSection />))
    expect(container.textContent).toContain('上游不提供可读取的额度接口')
    expect(container.textContent).not.toMatch(/剩余\s*Credits?[:：]?\s*\d/)
    expect(selectXiaomiMimoBadgeFacts(null)).toBeNull()
  })

  it('sends the key only in the credential body and never renders it back', async () => {
    await act(async () => root.render(<XiaomiMimoTokenPlanSection />))
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => { setter?.call(input, 'tp-secret-value'); input.dispatchEvent(new Event('input', { bubbles: true })) })
    await act(async () => container.querySelector<HTMLButtonElement>('.dshmimo-key-row button')!.click())
    const call = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.find(([url]) => String(url).endsWith('/credentials'))
    expect(call?.[1]?.method).toBe('PUT')
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ apiKey: 'tp-secret-value' })
    expect(container.textContent).not.toContain('tp-secret-value')
  })
})
