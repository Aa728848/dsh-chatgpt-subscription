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
import { OpenCodeZenSection } from '../../../src/client/providers/opencode-zen/OpenCodeZenSection.tsx'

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
  await act(async () => { root.render(<OpenCodeZenSection />) })
  await act(async () => { await Promise.resolve() })
}

describe('opencode-zen card proxy block', () => {
  it('renders the per-line proxy block for this line', async () => {
    await renderCard()
    const block = container.querySelector('[data-line-proxy="opencode-zen"]')
    expect(block).not.toBeNull()
    // The mode control and the active-proxy line are what the block exists for.
    expect(block!.querySelector('select')).not.toBeNull()
    expect(container.querySelector('[data-line-proxy-active="opencode-zen"]')).not.toBeNull()
  })

  it('uses the shared key-state row and puts models before reasoning', async () => {
    await renderCard()
    const account = container.querySelector('.dshzen-account')
    expect(account?.querySelector(':scope > .dsha-empty')).not.toBeNull()
    const models = container.querySelector('.dshzen-models')
    const thinking = container.querySelector('.dshzen-thinking')
    expect(models).not.toBeNull()
    expect(thinking).not.toBeNull()
    expect(models!.compareDocumentPosition(thinking!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps the proxy block out of a heading row', async () => {
    await renderCard()
    const head = container.querySelector('.dsha-grouphead')
    expect(head).not.toBeNull()
    expect(head!.querySelector('[data-line-proxy]')).toBeNull()
  })
})
