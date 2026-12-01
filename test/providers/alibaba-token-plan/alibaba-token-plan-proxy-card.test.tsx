// @vitest-environment jsdom
/**
 * The card carries the per-line proxy block, the way every other line card does.
 *
 * The block renders from defaults before its snapshot resolves, so the assertion does not
 * depend on the plugin-level proxy route answering: it checks that the section is mounted
 * for THIS line id, not that a proxy is configured.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { AlibabaTokenPlanSection } from '../../../src/client/providers/alibaba-token-plan/AtpSection.tsx'

const PROXY_ROUTE = '/api/dsh-chatgpt-subscription/proxy'

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const originalFetch = globalThis.fetch

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === PROXY_ROUTE) {
      return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
    }
    return Response.json({ ok: true, value: {} })
  }) as unknown as typeof fetch
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
})

async function renderCard(): Promise<void> {
  await act(async () => { root.render(<AlibabaTokenPlanSection />) })
  await act(async () => { await Promise.resolve() })
}

describe('alibaba-token-plan card proxy block', () => {
  it('renders the per-line proxy block for this line', async () => {
    await renderCard()
    const block = container.querySelector('[data-line-proxy="alibaba-token-plan"]')
    expect(block).not.toBeNull()
    // The mode control and the active-proxy line are what the block exists for.
    expect(block!.querySelector('select')).not.toBeNull()
    expect(container.querySelector('[data-line-proxy-active="alibaba-token-plan"]')).not.toBeNull()
  })

  it('keeps the proxy block out of a heading row', async () => {
    await renderCard()
    const head = container.querySelector('.dsha-grouphead')
    expect(head).not.toBeNull()
    expect(head!.querySelector('[data-line-proxy]')).toBeNull()
  })
})

const STATUS_ROUTE = '/alibaba-token-plan/api/status'
const SETTINGS_ROUTE = '/alibaba-token-plan/api/settings'

function statusPayload(explicitCache: boolean) {
  return {
    providerId: 'alibaba-token-plan', enabled: true, authenticated: true, hasCredentials: true,
    accessKeyConfigured: false, quotaReadable: true, storagePath: '/tmp/x', deployment: 'bailian',
    models: [], contextWindowOverrides: {}, defaultReasoningEffort: null, imageDetail: 'auto',
    explicitCache, serving: true, conflict: null,
  }
}

describe('alibaba-token-plan card explicit cache switch', () => {
  it('shows the switch off by default and posts the new value when toggled', async () => {
    const posted: unknown[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === STATUS_ROUTE) return Response.json({ ok: true, value: statusPayload(false) })
      if (url === SETTINGS_ROUTE) {
        posted.push(JSON.parse(String(init?.body ?? '{}')) as unknown)
        return Response.json({ ok: true, value: statusPayload(true) })
      }
      if (url === PROXY_ROUTE) {
        return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
      }
      return Response.json({ ok: true, value: {} })
    }) as unknown as typeof fetch

    await renderCard()
    const box = container.querySelector('.dshatp-cache input[type="checkbox"]') as HTMLInputElement | null
    expect(box).not.toBeNull()
    expect(box!.checked).toBe(false)

    await act(async () => { box!.click() })
    await act(async () => { await Promise.resolve() })

    expect(posted).toEqual([{ explicitCache: true }])
  })
})

