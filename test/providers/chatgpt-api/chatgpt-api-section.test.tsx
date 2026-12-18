// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ChatGptApiSection } from '../../../src/client/providers/chatgpt-api/ChatGptApiSection.tsx'
import { installChatGptApiStyles, STYLE_ID } from '../../../src/client/providers/chatgpt-api/styles.ts'
import {
  CHATGPT_API_DEFAULT_BASE_URL,
  CHATGPT_API_PROVIDER_ID,
  type ChatGptApiModelDto,
  type ChatGptApiStatusDto,
} from '../../../src/shared/chatgpt-api-contracts.ts'

function model(id: string, enabled = true): ChatGptApiModelDto {
  return {
    id, name: id, hint: 'Responses · text+image', enabled,
    contextWindow: 500_000, defaultContextWindow: 500_000, maxOutputTokens: 128_000,
    reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    supportsImages: true, supportsAudio: false, supportsVideo: false,
    supportsReasoningSummary: true, supportsVerbosity: true, supportsServerCompaction: true,
  }
}
function status(): ChatGptApiStatusDto {
  return {
    providerId: CHATGPT_API_PROVIDER_ID, enabled: true, authenticated: true, storagePath: 'encrypted',
    baseUrl: CHATGPT_API_DEFAULT_BASE_URL, defaultBaseUrl: CHATGPT_API_DEFAULT_BASE_URL,
    accounts: [{ id: 'acc_1', alias: 'Primary', isPrimary: true, baseUrl: CHATGPT_API_DEFAULT_BASE_URL }],
    activeAccountId: 'acc_1', rotationStrategy: 'sequential',
    models: [model('gpt-6.2-sol'), model('gpt-6.2-astra', false)],
    contextWindowOverrides: {}, defaultReasoningEffort: 'medium', reasoningSummary: 'auto', verbosity: 'low',
    fastMode: false, serverCompaction: true, cacheTtl: 'auto', videoRead: true,
    cacheStats: { requests: 4, measuredRequests: 3, inputTokens: 160, measuredInputTokens: 100, cachedTokens: 75, cacheWriteTokens: 25, lastAt: 1 },
    catalog: { state: 'ready', fetchedAt: 1, error: null }, serving: true, conflict: null,
  }
}

let container: HTMLDivElement
let root: Root
const originalFetch = globalThis.fetch
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/status')) return Response.json({ ok: true, value: status() })
    return Response.json({ ok: true, value: {} })
  }) as unknown as typeof fetch
  installChatGptApiStyles()
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
  document.getElementById(STYLE_ID)?.remove()
})

describe('ChatGPT API settings section', () => {
  it('renders the account, model list, reasoning and compaction controls', async () => {
    await act(async () => root.render(createElement(ChatGptApiSection)))
    await act(async () => { await Promise.resolve() })
    expect(container.querySelector('[data-provider="chatgpt-api"]')).not.toBeNull()
    expect(container.textContent).toContain('gpt-6.2-sol')
    expect(container.textContent).toContain('Primary')
    expect(container.textContent).toContain('缓存命中率')
    expect(container.textContent).toContain('75%')
    expect(container.textContent).toContain('最高')
    expect(container.textContent).toContain('最高')
    const compaction = container.querySelector<HTMLInputElement>('input[aria-label="服务端压缩"]')
    expect(compaction?.checked).toBe(true)
    const fastMode = container.querySelector<HTMLInputElement>('input[aria-label="优先服务层"]')
    expect(fastMode?.checked).toBe(false)
    expect(container.querySelector('select[aria-label="默认推理等级"]')).not.toBeNull()
    expect(container.querySelector('select[aria-label="推理摘要"]')).not.toBeNull()
    expect(container.querySelector('select[aria-label="提示缓存最短保留时间"]')).not.toBeNull()
    expect(container.querySelector('select[aria-label="输出详略"]')).not.toBeNull()
  })
})
