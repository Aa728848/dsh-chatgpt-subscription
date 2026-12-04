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

  it('目录带描述时按皮肤结构渲染名称与描述行', async () => {
    const api: SubagentSessionPolicyApi = { read: vi.fn(async () => policy), write: vi.fn(async (_id, next) => next) }
    // A real directory hands back one stable snapshot; an unstable one would
    // re-render forever, which is the store's contract rather than this seat's.
    const snapshot = {
      status: 'ready',
      groups: [{
        id: 'claude',
        name: 'Claude API',
        models: [
          { id: 'sonnet', name: 'Claude Sonnet 4.5', description: '快速且便宜的日常模型。' },
          { id: 'opus', name: 'Claude Opus 5.5', description: '最强推理，价格也最高。' },
        ],
      }],
    }
    const directory = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(<SubagentSessionPolicyOption sessionId="s1" locked={false} reportFailure={() => undefined} t={t} api={api} directory={directory} />)
    })
    const seat = host.querySelector<HTMLButtonElement>('button.dshsmp-trigger')!
    await act(async () => { seat.click() })
    const panel = card()!
    // The skin's own structure: group rule, model copy, description line, check.
    expect(panel.querySelector('.dsh-claude-model-rule-name')?.textContent).toBe('Claude API')
    const described = [...panel.querySelectorAll('.dsh-claude-model-described')]
    expect(described).toHaveLength(1)
    expect(described[0]!.querySelector('.dsh-claude-model-desc')?.textContent).toBe('快速且便宜的日常模型。')
    expect(described[0]!.querySelector('.dsh-claude-popover-check')).not.toBeNull()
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

    // The picker is the advisor's own shape: a provider rule, then rows, and it
    // offers only the routes this session authorizes.
    expect(panel.querySelector('.dsh-claude-model-rule-name')?.textContent).toBe('claude')
    const rows = [...panel.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
    expect(rows.some(row => row.textContent?.includes('opus'))).toBe(false)

    const inheritRow = rows.find(row => row.textContent?.includes('inherit'))!
    await act(async () => { inheritRow.click() })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1].defaultModel).toBeUndefined()

    const sonnetRow = rows.find(row => row.textContent?.includes('sonnet'))!
    await act(async () => { sonnetRow.click() })
    expect(vi.mocked(api.write).mock.calls.at(-1)?.[1].defaultModel).toEqual({ provider: 'claude', model: 'sonnet' })
    await act(async () => { root.unmount() })
    host.remove()
  })
})
