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
import { TencentTokenHubSection } from '../../../src/client/providers/tencent-tokenhub/TokenHubSection.tsx'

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
  await act(async () => { root.render(<TencentTokenHubSection />) })
  await act(async () => { await Promise.resolve() })
}

describe('tencent-tokenhub card proxy block', () => {
  it('renders the per-line proxy block for this line', async () => {
    await renderCard()
    const block = container.querySelector('[data-line-proxy="tencent-tokenhub"]')
    expect(block).not.toBeNull()
    // The mode control and the active-proxy line are what the block exists for.
    expect(block!.querySelector('select')).not.toBeNull()
    expect(container.querySelector('[data-line-proxy-active="tencent-tokenhub"]')).not.toBeNull()
  })

  it('keeps the proxy block out of a heading row', async () => {
    await renderCard()
    const head = container.querySelector('.dsha-grouphead')
    expect(head).not.toBeNull()
    expect(head!.querySelector('[data-line-proxy]')).toBeNull()
  })
})
