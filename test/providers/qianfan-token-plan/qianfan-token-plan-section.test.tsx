// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QianfanTokenPlanSection } from '../../../src/client/providers/qianfan-token-plan/QianfanSection.tsx'
import { selectQianfanBadgeFacts } from '../../../src/client/providers/qianfan-token-plan/QianfanComposerQuota.tsx'
import { qianfanCacheHitRatio } from '../../../src/client/providers/qianfan-token-plan/useQianfanSection.ts'
import { catalogModelOptions } from '../../../src/host/providers/qianfan-token-plan/model-catalog.ts'
import { defaultQianfanSettings } from '../../../src/host/providers/qianfan-token-plan/token-store.ts'
import { QIANFAN_TOKEN_PLAN_PROVIDER_ID, type QianfanStatusDto } from '../../../src/shared/qianfan-token-plan-contracts.ts'

function makeStatus(overrides: Partial<QianfanStatusDto> = {}): QianfanStatusDto {
  const settings = defaultQianfanSettings()
  return {
    providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
    enabled: true,
    authenticated: true,
    hasCredentials: true,
    storagePath: 'Keychain: test',
    deployment: settings.deployment,
    models: catalogModelOptions(settings),
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    imageDetail: 'auto',
    quotaSupported: false,
    serving: true,
    conflict: null,
    ...overrides,
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const originalFetch = globalThis.fetch
/** The plugin-level proxy snapshot every line card reads beside its own routes. */
const PROXY_ROUTE = '/api/dsh-chatgpt-subscription/proxy'

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === PROXY_ROUTE) {
      return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
    }
    return Response.json({ ok: true, value: makeStatus() })
  }) as unknown as typeof fetch
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
})

async function renderCard(): Promise<string> {
  await act(async () => { root.render(<QianfanTokenPlanSection />) })
  await act(async () => { await Promise.resolve() })
  return container.textContent ?? ''
}

describe('qianfan settings card', () => {
  it('states why there is no quota meter instead of drawing an empty one', async () => {
    const text = await renderCard()
    expect(text).toContain('百度云控制台')
    expect(container.querySelector('.dshqfp-quota-bar')).toBeNull()
    expect(container.querySelector('.dshqfp-quota-fill')).toBeNull()
  })

  it('renders the per-line proxy block for this line', async () => {
    await renderCard()
    expect(container.querySelector('[data-line-proxy="qianfan-token-plan"]')).not.toBeNull()
    expect(container.querySelector('[data-line-proxy-active="qianfan-token-plan"]')).not.toBeNull()
  })

  it('offers every measured reasoning effort in the settings card', async () => {
    await renderCard()
    const select = container.querySelector('.dshqfp-thinking select')
    expect(select).not.toBeNull()
    expect(Array.from(select!.querySelectorAll('option')).map(option => option.value)).toEqual(['', 'none', 'low', 'medium', 'high', 'max'])
  })

  it('keeps the account heading to two actions', async () => {
    await renderCard()
    const head = container.querySelector('.dshqfp-account .dsha-grouphead')
    expect(head).not.toBeNull()
    expect(head!.querySelectorAll('button').length).toBeLessThanOrEqual(2)
  })

  it('renders a placeholder, never 0%, for an unmeasured cache rate', async () => {
    const text = await renderCard()
    expect(text).toContain('尚无数据')
    expect(qianfanCacheHitRatio(null)).toBeNull()
    expect(qianfanCacheHitRatio({ requests: 1, missedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 })).toBeNull()
  })

  it('renders no composer badge before any measurement', () => {
    expect(selectQianfanBadgeFacts(null)).toBeNull()
    const withHits = selectQianfanBadgeFacts(makeStatus({ cacheStats: { requests: 2, missedInputTokens: 60, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 8, reasoningTokens: 0 } }))
    expect(withHits?.text).toBe('40%')
  })
})
