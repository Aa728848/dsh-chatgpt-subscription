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

async function mount(api: SubagentSessionPolicyApi) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<SubagentSessionPolicyOption sessionId="s1" locked={false} reportFailure={() => undefined} t={t} api={api} />)
  })
  return { host, root }
}

describe('#165 会话子代理模型菜单', () => {
  it('折叠时只占一行，标题不收缩、当前默认值在右侧省略', async () => {
    const api: SubagentSessionPolicyApi = { read: vi.fn(async () => policy), write: vi.fn(async (_id, next) => next) }
    const { host, root } = await mount(api)
    const row = host.querySelector<HTMLButtonElement>('button[role="menuitem"]')!
    expect(row.className).toContain('dshcat-row')
    expect(row.getAttribute('aria-expanded')).toBe('false')
    expect(row.textContent).toContain('subagentLabel')
    expect(row.textContent).toContain('claude/sonnet')
    expect(host.querySelector('select')).toBeNull()
    await act(async () => { root.unmount() })
    host.remove()
  })

  it('展开后在限高容器内编辑，并写回当前会话', async () => {
    const api: SubagentSessionPolicyApi = { read: vi.fn(async () => policy), write: vi.fn(async (_id, next) => next) }
    const { host, root } = await mount(api)
    const row = host.querySelector<HTMLButtonElement>('button[role="menuitem"]')!
    await act(async () => { row.click() })
    expect(row.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.dshsmp-editor')).not.toBeNull()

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
