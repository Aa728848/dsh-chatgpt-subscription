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

const card = () => document.getElementById('dshsmp-popover')

describe('#165 会话子代理模型座位', () => {
  it('收敛为一个紧凑座位，编辑器只在点开后的浮层里', async () => {
    const api: SubagentSessionPolicyApi = { read: vi.fn(async () => policy), write: vi.fn(async (_id, next) => next) }
    const { host, root } = await mount(api)
    const seat = host.querySelector<HTMLButtonElement>('button.dshsmp-trigger')!
    expect(seat.getAttribute('aria-expanded')).toBe('false')
    expect(seat.textContent).toContain('subagentSeatLabel')
    expect(seat.textContent).toContain('sonnet')
    expect(card()).toBeNull()
    await act(async () => { root.unmount() })
    host.remove()
  })

  it('点开浮层后在卡片里编辑并写回当前会话', async () => {
    const api: SubagentSessionPolicyApi = { read: vi.fn(async () => policy), write: vi.fn(async (_id, next) => next) }
    const { host, root } = await mount(api)
    const seat = host.querySelector<HTMLButtonElement>('button.dshsmp-trigger')!
    await act(async () => { seat.click() })
    expect(seat.getAttribute('aria-expanded')).toBe('true')
    const panel = card()!
    expect(panel.getAttribute('role')).toBe('dialog')

    const fork = panel.querySelector<HTMLButtonElement>('button[aria-label="allowParentFork"]')!
    await act(async () => { fork.click() })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1]).toMatchObject({ allowParentFork: true })

    const opus = panel.querySelector<HTMLInputElement>('input[aria-label="claude/opus"]')!
    await act(async () => { opus.click() })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1].allowedModels).toHaveLength(2)

    // The default-model picker is the native shape: a provider rule, then rows.
    expect(panel.querySelector('.dshsmp-group-name')?.textContent).toBe('claude')
    const opusRow = [...panel.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      .find(row => row.textContent?.includes('opus'))!
    await act(async () => { opusRow.click() })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1].defaultModel).toEqual({ provider: 'claude', model: 'opus' })
    await act(async () => { root.unmount() })
    host.remove()
  })
})
