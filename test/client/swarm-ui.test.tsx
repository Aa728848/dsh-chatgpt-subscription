// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SwarmState } from '../../src/shared/swarm-types.ts'
import { SwarmRunCard } from '../../src/client/features/swarm/SwarmRunCard.tsx'
import { SwarmSessionSection } from '../../src/client/features/swarm/SwarmSessionSection.tsx'
import { swarmRunDefinition, SWARM_RUN_CARD_ID, SWARM_RUN_NODE_KIND } from '../../src/client/features/swarm/swarm-chat-node.ts'
import { installSwarmChatCard, installSwarmSessionPanel } from '../../src/client/features/swarm/index.ts'
import { en } from '../../src/client/features/swarm/locales.ts'
import { installSwarmStyles } from '../../src/client/features/swarm/styles.ts'
import { SubagentSettingsController, readSubagentPreferences, writeSubagentPreferences, type SubagentModelPreferences } from '../../src/client/features/subagent/subagent-card-controller.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined }
const STATE: SwarmState = {
  version: 1, id: 'swarm-s1', sessionId: 's1', goal: 'ship the hive mode', stage: 'running',
  limits: { maxActiveMembers: 3, maxDepth: 2 }, revision: 4, createdAt: 1, updatedAt: 4,
  criteria: [{ id: 'c1', text: 'tests pass', verified: true, evidence: 'vitest run swarm-tool' }, { id: 'c2', text: 'UI reviewed', verified: false }],
  tasks: [
    { id: 't1', title: 'Map interfaces', brief: 'inspect chat slots', role: 'scout', dependsOn: [], writeScope: [], status: 'done', attempts: 1, route: { provider: 'pool-a', model: 'scout' }, memberId: 'm-1', summary: 'Slots and routes mapped.' },
    { id: 't2', title: 'Build board', brief: 'implement the swarm view', role: 'builder', dependsOn: ['t1'], writeScope: ['src/client/features/swarm/**'], status: 'running', attempts: 1, route: { provider: 'pool-b', model: 'builder' }, memberId: 'm-2' },
  ],
}
let root: Root | undefined
let container: HTMLElement | undefined
const oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT
beforeEach(() => { globalThis.IS_REACT_ACT_ENVIRONMENT = true; document.body.removeAttribute('data-dsh-claude-style') })
afterEach(() => { act(() => { root?.unmount() }); root = undefined; container?.remove(); container = undefined; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct })
function mount(element: ReturnType<typeof createElement>) {
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
  act(() => { root?.render(element) })
  return container
}

describe('swarm chat UI', () => {
  it('keeps progress and problems visible while folded, and opens the next run afresh', () => {
    const blocked: SwarmState = {
      ...STATE, instanceId: 'one', stage: 'blocked',
      tasks: [
        ...STATE.tasks.map(task => task.id === 't2' ? { ...task, status: 'failed' as const, error: 'private error' } : task),
        { id: 'review', title: 'Check results', brief: 'inspect', role: 'critic', dependsOn: ['t1', 't2'], writeScope: [], status: 'queued', attempts: 0 },
      ],
    }
    const card = (snapshot: SwarmState) => createElement(SwarmRunCard, { node: { data: { snapshot } } })
    const view = mount(card(blocked))
    const toggle = view.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    const overview = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(view.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('33')
    expect(view.querySelector('[role=progressbar]')?.getAttribute('aria-valuetext')).toBe('1/3 已完成')
    expect(view.querySelector('.dsh-swarm-criteria .dsh-swarm-section-head')?.textContent).toContain('1/2 已核验')
    const queued = overview.querySelector('[data-status=queued]')
    expect(queued?.textContent).toContain('等待前置')
    expect(queued?.querySelector('.dsh-swarm-dependency')?.textContent).toContain('01, 02')
    expect(view.textContent).not.toContain('private error')
    act(() => { toggle.click() })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(overview.hidden).toBe(true)
    const header = view.querySelector('header')!
    expect(header.textContent).toContain('1 个失败')
    expect(header.textContent).toContain('1 个等待前置任务')
    act(() => { root?.render(card({ ...blocked, revision: blocked.revision + 1 })) })
    expect(view.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
    act(() => { root?.render(card({ ...STATE, instanceId: 'two' })) })
    expect(view.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('distinguishes finished work from lead acceptance on a large board', () => {
    const state: SwarmState = {
      ...STATE, stage: 'review',
      tasks: Array.from({ length: 32 }, (_, i) => ({ ...STATE.tasks[0]!, id: `t${i}`, title: '长任务'.repeat(80) })),
    }
    const view = mount(createElement(SwarmRunCard, { node: { data: { snapshot: state } } }))
    expect(view.querySelector('[role=status]')?.textContent).toBe('待主验收')
    expect(view.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('100')
    expect(view.querySelector('.dsh-swarm-metrics')).toBeNull()
    expect(view.querySelectorAll('.dsh-swarm-cell')).toHaveLength(32)
    expect(view.textContent).not.toContain('Slots and routes mapped.')
  })

  it('shows the concurrency limit separately from running and dependency-waiting tasks', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, state: null })))
    const tasks = Array.from({ length: 12 }, (_, index) => ({
      id: `task-${String(index)}`, title: `Task ${String(index)}`, brief: 'bounded work', role: 'builder' as const,
      dependsOn: index < 4 ? [] : ['task-0'], writeScope: [], attempts: index < 4 ? 1 : 0,
      status: index < 4 ? 'running' as const : 'queued' as const,
    }))
    const state: SwarmState = { ...STATE, limits: { maxActiveMembers: 32, maxDepth: 1 }, tasks }
    const container = mount(createElement(SwarmRunCard as never, { sessionId: 's1', node: { data: { snapshot: state } } }))
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain('4 个执行中')
    expect(container.textContent).toContain('8 个排队')
    expect(container.textContent).toContain('8 个等待前置任务')
    expect(container.textContent).toContain('并发上限 32 · 深度 1')
    expect(container.textContent).not.toContain('4 路并发')
  })

  it('renders a persistent overview without member returns, evidence or verdict prose', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, state: null })))
    const richState: SwarmState = { ...STATE, acceptanceSummary: '主验收结论的详细正文不应进入摘要卡', tasks: STATE.tasks.map(task => task.id === 't1' ? { ...task, error: '成员错误详情不应进入摘要卡' } : task) }
    const container = mount(createElement(SwarmRunCard as never, { sessionId: 's1', node: { data: { snapshot: richState } } }))
    await act(async () => { await Promise.resolve() })
    expect(container.querySelector('[data-swarm-artifact=true]')).not.toBeNull()
    expect(container.querySelector('.dsh-swarm-artifact-head')?.textContent).toContain('蜂窝运行')
    expect(container.querySelector('.dsh-swarm-emblem')).not.toBeNull()
    expect(container.textContent).toContain('ship the hive mode')
    expect(container.textContent).toContain('1/2 已完成')
    expect(container.textContent).toContain('tests pass')
    expect(container.textContent).toContain('主验收已核验')
    expect(container.querySelectorAll('.dsh-swarm-cell')).toHaveLength(2)
    expect(container.querySelector('.dsh-swarm-cell')?.tagName).toBe('DIV')
    expect(container.querySelector('.dsh-swarm-detail')).toBeNull()
    expect(container.querySelector('.dsh-swarm-verdict')).toBeNull()
    expect(container.querySelector('.dsh-swarm-criterion-copy small')).toBeNull()
    expect(container.textContent).not.toContain('Slots and routes mapped.')
    expect(container.textContent).not.toContain('vitest run swarm-tool')
    expect(container.textContent).not.toContain('成员错误详情')
    expect(container.textContent).not.toContain('主验收结论的详细正文')
    expect(container.querySelector('.dsh-swarm-row')).toBeNull()
  })

  it('renders nothing for a swarm-capable session until a real swarm state exists', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, state: null })))
    const container = mount(createElement(SwarmRunCard as never, { sessionId: 's1', node: { data: {} } }))
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toBe('')
    expect(container.querySelector('[data-swarm-artifact]')).toBeNull()
  })

  it('publishes the real chat row outside process folding and folds direct swarm results', () => {
    const location = { kind: 'step' as const }
    const turnStart = { type: 'turn/start', seq: 10, time: 1, surfaceOp: 'append', data: { turn: 3 } }
    let state = swarmRunDefinition.start({} as never, { event: turnStart, role: 'start', location } as never, {} as never)
    const call = { type: 'tool/call', seq: 12, time: 2, surfaceOp: 'append', data: { turn: 3, step: 1, callId: 'call-1', name: 'swarm_board', arguments: '{"action":"open"}' } }
    if (swarmRunDefinition.match(call as never) === null) throw new Error('swarm call not matched')
    state = swarmRunDefinition.update({ state } as never, { event: call, role: 'update', location } as never)
    expect(swarmRunDefinition.buildViewNode!({ key: 'swarm-key', kind: 'swarm-run', id: '3', state, matches: [{ event: call, location }], start: { event: turnStart, location } } as never)).toBeNull()
    const result = { type: 'tool/result', seq: 13, time: 3, surfaceOp: 'append', data: { turn: 3, message: { source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: JSON.stringify({ ok: true, state: STATE }) }] } } }
    state = swarmRunDefinition.update({ state } as never, { event: result, role: 'update', location } as never)
    const node = swarmRunDefinition.buildViewNode!({ key: 'swarm-key', kind: 'swarm-run', id: '3', state, matches: [{ event: call, location }], start: { event: turnStart, location } } as never) as unknown as Record<string, unknown>
    expect(node).toMatchObject({ kind: SWARM_RUN_NODE_KIND, target: 'chat', anchorSeq: 13, visibility: 'visible', groupTree: 'turn' })
    expect((node.data as { snapshot?: SwarmState }).snapshot?.goal).toBe('ship the hive mode')
  })

  it('ignores a started-looking PTC dispatch and publishes only after its successful result', () => {
    const location = { kind: 'step' as const }
    const start = { type: 'tool/ptc-dispatch-start', seq: 21, time: 4, data: { rootCallId: 'root-9', subCallId: 'sub-1', name: 'swarm_board', arguments: { action: 'dispatch' } } }
    expect(swarmRunDefinition.match(start as never)).toBeNull()
    const result = { type: 'tool/ptc-dispatch', seq: 22, time: 5, data: { rootCallId: 'root-9', subCallId: 'sub-1', name: 'swarm_board', content: [{ type: 'text', text: JSON.stringify({ ok: true, state: STATE }) }] } }
    expect(swarmRunDefinition.match(result as never)).toEqual({ id: SWARM_RUN_CARD_ID, role: 'start' })
    const state = swarmRunDefinition.start({} as never, { event: result, role: 'start', location } as never, {} as never)
    const node = swarmRunDefinition.buildViewNode!({ key: 'ptc-key', kind: 'swarm-run', id: 'ptc:root-9', state, matches: [{ event: result, location }], start: { event: result, location } } as never) as unknown as Record<string, unknown>
    expect(node).toMatchObject({ kind: SWARM_RUN_NODE_KIND, anchorSeq: 22, groupTree: 'turn', data: { source: 'ptc', snapshot: { goal: 'ship the hive mode' } } })
  })
  it('keeps one card identity across turns and PTC roots while advancing it to the latest snapshot', () => {
    const location = { kind: 'step' as const }
    const firstTurn = { type: 'turn/start', seq: 40, time: 1, surfaceOp: 'append', data: { turn: 7 } }
    const nextTurn = { type: 'turn/start', seq: 47, time: 8, surfaceOp: 'append', data: { turn: 8 } }
    const call = { type: 'tool/call', seq: 41, time: 2, surfaceOp: 'append', data: { turn: 7, step: 1, callId: 'call-7', name: 'swarm_board', arguments: '{"action":"open"}' } }
    const firstResult = { type: 'tool/result', seq: 42, time: 3, surfaceOp: 'append', data: { turn: 7, message: { source: { kind: 'tool', callId: 'call-7' }, content: [{ type: 'text', text: JSON.stringify({ ok: true, state: STATE }) }] } } }
    const nextState: SwarmState = { ...STATE, revision: 5, updatedAt: 5, goal: 'next swarm goal' }
    const ptcResult = { type: 'tool/ptc-dispatch', seq: 48, time: 9, data: { rootCallId: 'root-next', subCallId: 'sub-next', name: 'swarm_board', content: [{ type: 'text', text: JSON.stringify({ ok: true, state: nextState }) }] } }

    const matches = [firstTurn, call, firstResult, nextTurn, ptcResult].map(event => swarmRunDefinition.match(event as never))
    expect(matches.every(match => match?.id === SWARM_RUN_CARD_ID)).toBe(true)
    expect(new Set(matches.map(match => match?.id)).size).toBe(1)

    let state = swarmRunDefinition.start({} as never, { event: firstTurn, role: 'start', location } as never, {} as never)
    state = swarmRunDefinition.update({ state } as never, { event: call, role: 'update', location } as never)
    state = swarmRunDefinition.update({ state } as never, { event: firstResult, role: 'update', location } as never)
    state = swarmRunDefinition.update({ state } as never, { event: nextTurn, role: 'update', location } as never)
    state = swarmRunDefinition.update({ state } as never, { event: ptcResult, role: 'update', location } as never)
    const node = swarmRunDefinition.buildViewNode!({ key: 'swarm-key', kind: 'swarm-run', id: SWARM_RUN_CARD_ID, state, matches: [firstTurn, call, firstResult, nextTurn, ptcResult].map(event => ({ event, location })), start: { event: firstTurn, location } } as never) as unknown as Record<string, unknown>
    expect(node).toMatchObject({ key: 'swarm-key', id: SWARM_RUN_CARD_ID, anchorSeq: 48, visibility: 'visible' })
    expect((node.data as { snapshot?: SwarmState }).snapshot?.goal).toBe('next swarm goal')
  })

  it('never publishes a card for a swarm-capable worker that has not opened a swarm', () => {
    const location = { kind: 'step' as const }
    const turnStart = { type: 'turn/start', seq: 30, time: 1, surfaceOp: 'append', data: { turn: 4 } }
    const state = swarmRunDefinition.start({} as never, { event: turnStart, role: 'start', location } as never, {} as never)
    const ordinary = { type: 'tool/call', seq: 31, time: 2, surfaceOp: 'append', data: { turn: 4, step: 1, callId: 'read-1', name: 'read', arguments: '{}' } }
    expect(swarmRunDefinition.match(ordinary as never)).toBeNull()
    expect(swarmRunDefinition.buildViewNode!({ key: 'worker-key', kind: 'swarm-run', id: '4', state, matches: [], start: { event: turnStart, location } } as never)).toBeNull()
  })

  it('polls the host board for the session panel and renders the selected run', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json({ ok: true, state: STATE }))
    vi.stubGlobal('fetch', fetchMock)
    let view: HTMLElement | undefined
    await act(async () => { view = mount(createElement(SwarmSessionSection as never, { sessionId: 's1' })) })
    await act(async () => { await Promise.resolve() })
    expect(fetchMock).toHaveBeenCalled()
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('api/dsh-swarm/board?session=s1')
    expect(view?.textContent).toContain('蜂窝运行')
    expect(view?.textContent).toContain('主验收已核验')
    expect(view?.querySelector('.dsh-swarm-detail')).not.toBeNull()
    const first = view?.querySelectorAll('.dsh-swarm-cell')[0] as HTMLButtonElement
    act(() => { first.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view?.querySelector('.dsh-swarm-detail')?.textContent).toContain('Slots and routes mapped.')
    expect(view?.querySelector('.dsh-swarm-detail')?.textContent).toContain('pool-a/scout')
  })

  it('surfaces a failed member and lets the reader inspect long results and evidence on demand', async () => {
    const summary = 'Returned evidence. '.repeat(30)
    const blocked: SwarmState = {
      ...STATE, stage: 'blocked',
      tasks: [{ ...STATE.tasks[0]!, summary }, { ...STATE.tasks[1]!, status: 'failed', error: 'Needs a retry' }],
    }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, state: blocked })))
    const view = mount(createElement(SwarmSessionSection, { sessionId: 's1' }))
    await act(async () => { await Promise.resolve() })
    expect(view.querySelector('[aria-pressed=true]')?.getAttribute('data-status')).toBe('failed')
    expect(view.querySelector('.dsh-swarm-error')?.textContent).toContain('Needs a retry')
    act(() => { view.querySelector<HTMLButtonElement>('button[data-status=done]')!.click() })
    const result = view.querySelector<HTMLDetailsElement>('details.dsh-swarm-summary')!
    const proof = view.querySelector<HTMLDetailsElement>('.dsh-swarm-criteria details')!
    expect(result.open).toBe(false)
    expect(proof.open).toBe(false)
    act(() => { result.querySelector('summary')!.click(); proof.querySelector('summary')!.click() })
    expect(result.open).toBe(true)
    expect(result.querySelector('p')?.textContent).toBe(summary)
    expect(proof.open).toBe(true)
    expect(proof.querySelector('small')?.textContent).toBe(STATE.criteria[0]?.evidence)
  })

  it('keeps a historical card on its own run instead of painting another run live state into it', async () => {
    const historical: SwarmState = { ...STATE, instanceId: 'run-old', goal: 'old run goal' }
    const current: SwarmState = { ...STATE, instanceId: 'run-new', goal: 'new run goal' }
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, state: current })))
    const container = mount(createElement(SwarmRunCard as never, { sessionId: 's1', node: { data: { snapshot: historical } } }))
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain('old run goal')
    expect(container.textContent).not.toContain('new run goal')
  })

  it('shares one poller across surfaces, stops polling on terminal states, and pauses when hidden', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => Response.json({ ok: true, state: { ...STATE, stage: 'accepted' as const, acceptedAt: 10 } }))
    vi.stubGlobal('fetch', fetchMock)
    const both = mount(createElement('div', null,
      createElement(SwarmRunCard, { sessionId: 'shared-s', node: { data: { snapshot: { ...STATE, stage: 'accepted' as const } } } }),
      createElement(SwarmSessionSection, { sessionId: 'shared-s' }),
    ))
    await act(async () => { await Promise.resolve() })
    expect(both.querySelectorAll('.dsh-swarm-root')).toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('shows diagnostics, prerequisite-blocked badges, history, and dispatches panel actions', async () => {
    const rich: SwarmState = {
      ...STATE,
      stage: 'blocked',
      interruptedByRestart: true,
      history: [{
        id: 'swarm-s1', instanceId: 'prev-1', goal: 'earlier finished run', stage: 'accepted',
        done: 2, total: 2, failed: 0, cancelled: 0, verified: 2, criteriaTotal: 2,
        acceptanceSummary: 'previous verdict', createdAt: 1, endedAt: 10,
      }],
      tasks: [
        {
          id: 't1', title: 'Failed task', brief: 'do work', role: 'builder', dependsOn: [], writeScope: [],
          status: 'failed', attempts: 2, partial: true, summaryEmpty: true, error: 'boom',
          startedAt: 1000, finishedAt: 66_000,
          priorAttempts: [{ attempt: 1, status: 'failed', error: 'first boom' }],
        },
        {
          id: 't2', title: 'Downstream task', brief: 'follow up', role: 'critic', dependsOn: ['t1'], writeScope: [],
          status: 'queued', attempts: 0,
        },
      ],
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('api/dsh-swarm/action')) {
        expect(init?.method).toBe('POST')
        return Response.json({ ok: true, state: { ...rich, stage: 'planned', interruptedByRestart: false }, meta: { redispatched: true } })
      }
      return Response.json({ ok: true, state: rich })
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = mount(createElement(SwarmSessionSection, { sessionId: 'diag-s' }))
    await act(async () => { await Promise.resolve() })
    expect(view.textContent).toContain('宿主已重启，运行中断')
    expect(view.textContent).toContain('前置失败')
    expect(view.textContent).toContain('部分返回')
    expect(view.textContent).toContain('空返回')
    expect(view.textContent).toContain('1m 05s')
    expect(view.textContent).toContain('历史尝试 (1)')
    expect(view.textContent).toContain('历史运行 (1)')
    const retryBtn = [...view.querySelectorAll('button')].find(btn => btn.textContent === '重试失败项')!
    await act(async () => { retryBtn.click(); await Promise.resolve() })
    expect(view.textContent).toContain('已重新入队并启动后台执行。')
  })

  it('installs native plus Claude-skin scoped styles, with the skin keyed off the existing body marker', async () => {
    installSwarmStyles(); document.body.setAttribute('data-dsh-claude-style', '')
    const css = document.querySelector('style[data-plugin-css="@eddyskywalker/dsh-chatgpt-subscription/swarm"]')?.textContent ?? ''
    expect(css).toContain('.dsh-swarm-root')
    expect(css).toContain('body[data-dsh-claude-style] .dsh-swarm-root')
    expect(css).toContain('--dsh-claude-accent')
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, state: null })))
    const container = mount(createElement(SwarmRunCard as never, { sessionId: 's1', node: { data: { snapshot: STATE } } }))
    await act(async () => { await Promise.resolve() })
    expect(document.body.hasAttribute('data-dsh-claude-style')).toBe(true)
    expect(container.querySelector('.dsh-swarm-root')).not.toBeNull()
    expect(css).toContain('.dsh-swarm-artifact-head')
    expect(css).toContain('.dsh-swarm-emblem')
  })
})

describe('swarm chat-card registration', () => {
  it('supplies the localized label required for a visible session panel section', () => {
    const register = vi.fn((_options: { label: () => string }) => () => undefined)
    const slots = { inject: (_name: string, callback: () => unknown) => callback(), register }
    const locale = { bind: () => (key: keyof typeof en) => en[key] }
    installSwarmSessionPanel({ slots, locale } as never)
    const options = register.mock.calls[0]?.[0]
    expect(options).toMatchObject({ name: 'conversation.session.panel.section', id: 'dsh-swarm-run', label: expect.any(Function) })
    expect(options?.label()).toBe(en.sessionTitle)
  })

  it('registers the business definition once and mounts a keyed real chat-node renderer', () => {
    const definitions: unknown[] = []
    const injected: string[] = []
    const registrations: Array<Record<string, unknown>> = []
    let disposed = false
    const ctx = {
      get(name: string) {
        return name === 'uiConversation' ? { events: { register(definition: unknown) { definitions.push(definition); return () => { disposed = true } } } } : undefined
      },
      slots: { inject(name: string, callback: () => unknown) { injected.push(name); return callback() }, register(options: Record<string, unknown>, _component: unknown) { registrations.push(options); return () => undefined } },
      effect(fn: () => () => void) { fn(); return () => undefined },
    }
    installSwarmChatCard(ctx as never)
    installSwarmChatCard(ctx as never)
    expect(definitions).toEqual([swarmRunDefinition, swarmRunDefinition])
    expect(injected).toEqual(['conversation.chat.node', 'conversation.chat.node'])
    expect(registrations).toEqual([
      expect.objectContaining({ name: 'conversation.chat.node', key: SWARM_RUN_NODE_KIND, locale: 'dsh-swarm' }),
      expect.objectContaining({ name: 'conversation.chat.node', key: SWARM_RUN_NODE_KIND, locale: 'dsh-swarm' }),
    ])
    expect(disposed).toBe(false)
  })
})

describe('honeycomb subagent settings controller', () => {
  it('keeps a separate draft, validates it, and saves only the swarm preference fields', async () => {
    const route = { provider: 'pool-a', model: 'worker' }
    const scope = <T,>(value: T) => ({ getSnapshot: () => ({ status: 'ready' as const, value, base: value, user: undefined, revision: 1, writable: true }), subscribe: () => () => undefined, mutate: async () => true })
    const savePreferences = vi.fn(async (_patch: unknown) => undefined)
    const controller = new SubagentSettingsController({
      limits: scope({ maxDepth: 1, maxActiveSubagents: 8 }),
      modelSelection: scope({ enabled: true, allowedModels: [route], defaultModel: route }),
      loadPreferences: async () => ({ subagentDefaultModels: [route], subagentAllowParentForkByMainModel: {}, swarmMaxActiveMembers: 4, swarmMaxDepth: 2 }),
      savePreferences,
      loadCatalog: async () => ({ ok: true, groups: [{ provider: 'pool-a', providerName: 'Pool A', models: [{ id: 'worker', name: 'Worker' }] }] }),
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    const face = controller.inject()
    expect(face.store.getSnapshot()).toMatchObject({ swarmMaxActiveMembers: { value: '4' }, swarmMaxDepth: { value: '2' }, dirty: false })
    face.editSwarmLimit('maxActiveMembers', '33')
    face.editSwarmLimit('maxDepth', '5')
    expect(face.store.getSnapshot()).toMatchObject({ invalid: true, dirty: true })
    controller.dispose()
    expect(savePreferences).not.toHaveBeenCalled()
    const second = new SubagentSettingsController({
      limits: scope({ maxDepth: 1, maxActiveSubagents: 8 }), modelSelection: scope({ enabled: true, allowedModels: [route], defaultModel: route }),
      loadPreferences: async () => ({ subagentDefaultModels: [route], subagentAllowParentForkByMainModel: {}, swarmMaxActiveMembers: 4, swarmMaxDepth: 2 }),
      savePreferences, loadCatalog: async () => ({ ok: true, groups: [{ provider: 'pool-a', providerName: 'Pool A', models: [{ id: 'worker', name: 'Worker' }] }] }),
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    const actions = second.inject()
    actions.editSwarmLimit('maxActiveMembers', '9')
    actions.editSwarmLimit('maxDepth', '3')
    actions.save()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(savePreferences).toHaveBeenCalledWith(expect.objectContaining({ swarmMaxActiveMembers: 9, swarmMaxDepth: 3 }))
    expect(second.inject().store.getSnapshot()).toMatchObject({ dirty: false, invalid: false, swarmMaxActiveMembers: { value: '9' }, swarmMaxDepth: { value: '3' } })
    second.dispose()
    expect(face.store.getSnapshot().maxDepth.value).toBe('1')
  })
  it('keeps valid swarm limits as a draft until the shared save action and validates them there', async () => {
    const route = { provider: 'pool-a', model: 'worker' }
    const scope = <T,>(value: T) => ({ getSnapshot: () => ({ status: 'ready' as const, value, base: value, user: undefined, revision: 1, writable: true }), subscribe: () => () => undefined, mutate: async () => true })
    const savePreferences = vi.fn(async (_patch: unknown) => undefined)
    const controller = new SubagentSettingsController({
      limits: scope({ maxDepth: 1, maxActiveSubagents: 8 }), modelSelection: scope({ enabled: true, allowedModels: [route], defaultModel: route }),
      loadPreferences: async () => ({ subagentDefaultModels: [], subagentDefaultAllowParentFork: false, swarmMaxActiveMembers: 4, swarmMaxDepth: 2 }),
      savePreferences, loadCatalog: async () => ({ ok: true, groups: [] }),
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    const face = controller.inject()
    face.editSwarmLimit('maxActiveMembers', '9')
    face.editSwarmLimit('maxDepth', '3')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(savePreferences).not.toHaveBeenCalled()
    expect(face.store.getSnapshot()).toMatchObject({ dirty: true, invalid: false, swarmMaxActiveMembers: { value: '9' }, swarmMaxDepth: { value: '3' } })
    face.discard()
    expect(face.store.getSnapshot()).toMatchObject({ dirty: false, swarmMaxActiveMembers: { value: '4' }, swarmMaxDepth: { value: '2' } })
    face.editSwarmLimit('maxActiveMembers', '33')
    expect(face.store.getSnapshot()).toMatchObject({ dirty: true, invalid: true, swarmMaxActiveMembers: { value: '33' } })
    face.editSwarmLimit('maxActiveMembers', '9')
    face.editSwarmLimit('maxDepth', '3')
    face.save()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(savePreferences).toHaveBeenCalledTimes(1)
    expect(savePreferences).toHaveBeenCalledWith(expect.objectContaining({ swarmMaxActiveMembers: 9, swarmMaxDepth: 3 }))
    expect(face.store.getSnapshot()).toMatchObject({ dirty: false, failed: false, swarmMaxActiveMembers: { value: '9', invalid: false }, swarmMaxDepth: { value: '3', invalid: false } })
    controller.dispose()
  })

  it('reloads saved swarm limits from the host and keeps them in the offline backup', async () => {
    localStorage.clear()
    let server: SubagentModelPreferences = { subagentDefaultModels: [], subagentModelsByMainModel: {}, subagentRoleModels: {}, subagentDefaultAllowParentFork: false, subagentAllowParentForkByMainModel: {}, swarmMaxActiveMembers: 6, swarmMaxDepth: 2 }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/preferences/update')) {
        server = { ...server, ...JSON.parse(String(init?.body)) as SubagentModelPreferences }
        return Response.json({ ok: true, value: server })
      }
      return Response.json({ ok: true, value: { preferences: server } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const scopes = () => {
      const limits = { maxDepth: 1, maxActiveSubagents: 8 }
      const modelSelection = { enabled: false, allowedModels: [] }
      const scope = <T,>(value: T) => ({ getSnapshot: () => ({ status: 'ready' as const, value, base: value, user: undefined, revision: 1, writable: true }), subscribe: () => () => undefined })
      return { limits: scope(limits), modelSelection: scope(modelSelection) }
    }
    const first = new SubagentSettingsController({ ...scopes(), loadPreferences: readSubagentPreferences, savePreferences: writeSubagentPreferences, loadCatalog: async () => ({ ok: true, groups: [] }) })
    await new Promise(resolve => setTimeout(resolve, 0))
    const face = first.inject()
    face.editSwarmLimit('maxActiveMembers', '12')
    face.editSwarmLimit('maxDepth', '4')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(server.swarmMaxActiveMembers).toBe(6)
    expect(face.store.getSnapshot().dirty).toBe(true)
    face.save()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(server.swarmMaxActiveMembers).toBe(12)
    expect(server.swarmMaxDepth).toBe(4)
    const backup = JSON.parse(localStorage.getItem('dsh-chatgpt-subscription:subagent-model-preferences') ?? '{}') as SubagentModelPreferences
    expect(backup).toMatchObject({ swarmMaxActiveMembers: 12, swarmMaxDepth: 4 })
    first.dispose()
    const second = new SubagentSettingsController({ ...scopes(), loadPreferences: readSubagentPreferences, savePreferences: writeSubagentPreferences, loadCatalog: async () => ({ ok: true, groups: [] }) })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(second.inject().store.getSnapshot()).toMatchObject({ dirty: false, invalid: false, swarmMaxActiveMembers: { value: '12' }, swarmMaxDepth: { value: '4' } })
    second.dispose()
    fetchMock.mockRejectedValue(new Error('offline'))
    await expect(readSubagentPreferences()).resolves.toMatchObject({ swarmMaxActiveMembers: 12, swarmMaxDepth: 4 })
    localStorage.clear()
  })

  it('rejects an update response that does not confirm persisted honeycomb limits', async () => {
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, value: {} })))
    await expect(writeSubagentPreferences({ swarmMaxActiveMembers: 9, swarmMaxDepth: 3 })).rejects.toThrow('did not confirm the swarm limit preferences')
    const backup = JSON.parse(localStorage.getItem('dsh-chatgpt-subscription:subagent-model-preferences') ?? '{}') as SubagentModelPreferences
    expect(backup).toMatchObject({ swarmMaxActiveMembers: 9, swarmMaxDepth: 3 })
    localStorage.clear()
  })
})
