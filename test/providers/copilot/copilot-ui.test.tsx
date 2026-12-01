// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CopilotSection } from '../../../src/client/providers/copilot/CopilotSection.tsx'
import type { CopilotLoginFlowDto, CopilotWebStatus } from '../../../src/shared/copilot-contracts.ts'

const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
let root: Root | null = null
let container: HTMLDivElement | null = null
let realFetch: typeof fetch | undefined

function flow(status: CopilotLoginFlowDto['status']): CopilotLoginFlowDto {
  return {
    status,
    userCode: status === 'pending' ? 'ABCD-1234' : null,
    verificationUri: status === 'pending' ? 'https://github.com/login/device' : null,
    expiresAt: status === 'pending' ? Date.now() + 900_000 : null,
    misses: 0,
    login: null,
    plan: null,
    error: null,
  }
}

function status(login: CopilotLoginFlowDto): CopilotWebStatus {
  return {
    enabled: true,
    providerId: 'copilot',
    serving: true,
    conflict: null,
    authenticated: false,
    accounts: [],
    rotationStrategy: 'sequential',
    selectedAccountId: null,
    models: [],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    catalogCount: 0,
    catalogSource: 'fallback',
    login,
    quotaError: null,
  }
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise<void>(resolve => { setTimeout(resolve, 0) }) })
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  realFetch = globalThis.fetch
})

afterEach(async () => {
  if (root !== null) await act(async () => root!.unmount())
  root = null
  container?.remove()
  container = null
  if (realFetch !== undefined) globalThis.fetch = realFetch
  realFetch = undefined
  globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment
  vi.restoreAllMocks()
})

describe('Copilot 登录轮询', () => {
  it('待授权状态会轮询到结束并回读完整状态', async () => {
    const calls: string[] = []
    let statusReads = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/status')) {
        statusReads += 1
        return Response.json({ ok: true, value: status(flow(statusReads === 1 ? 'pending' : 'idle')) })
      }
      if (url.endsWith('/login/poll')) {
        return Response.json({ ok: true, value: flow('idle') })
      }
      return Response.json({ ok: false, error: 'not mocked' }, { status: 404 })
    }) as typeof fetch

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(createElement(CopilotSection, {})))
    await flush()
    await flush()

    expect(calls.filter(url => url.endsWith('/login/poll'))).toHaveLength(1)
    expect(statusReads).toBeGreaterThanOrEqual(2)
    expect(container.textContent).not.toContain('ABCD-1234')
  })
})
