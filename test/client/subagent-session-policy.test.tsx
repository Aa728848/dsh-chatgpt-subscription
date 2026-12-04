// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { SubagentSessionPolicyOption, type SubagentSessionPolicyApi } from '../../src/client/features/subagent-session-policy/SubagentSessionPolicyOption.tsx'
import type { SubagentSessionPolicyDto } from '../../src/shared/subagent-session-policy.ts'

const t = (key: string) => key
const policy: SubagentSessionPolicyDto = {
  version: 1, enabled: true, allowedModels: [{ provider: 'claude', model: 'sonnet' }],
  defaultModel: { provider: 'claude', model: 'sonnet' }, allowParentFork: false,
  availableModels: [{ provider: 'claude', model: 'sonnet' }, { provider: 'claude', model: 'opus' }],
}

describe('#165 会话子代理模型菜单', () => {
  it('写入当前会话的 fork、允许列表和默认模型', async () => {
    const api: SubagentSessionPolicyApi = {
      read: vi.fn(async () => policy),
      write: vi.fn(async (_sessionId, next) => next),
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => { root.render(<SubagentSessionPolicyOption sessionId="s1" locked={false} reportFailure={() => undefined} t={t} api={api} />) })
    expect(host.textContent).toContain('subagentLabel')

    const fork = host.querySelector<HTMLButtonElement>('button[aria-label="allowParentFork"]')!
    await act(async () => { fork.click() })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1]).toMatchObject({ allowParentFork: true })

    const opus = host.querySelector<HTMLInputElement>('input[aria-label="claude/opus"]')!
    await act(async () => { opus.click() })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1].allowedModels).toHaveLength(2)

    const select = host.querySelector<HTMLSelectElement>('select')!
    select.value = 'claude\0opus'
    await act(async () => { select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1].defaultModel).toEqual({ provider: 'claude', model: 'opus' })
    await act(async () => { root.unmount() })
    host.remove()
  })
})
