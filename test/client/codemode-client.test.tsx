// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { apply as applyClient } from '../../src/client/index.tsx'
import { CodeRunToolView, flattenCodeRunOutput } from '../../src/client/features/codemode/CodeRunToolView.tsx'
import {
  extractDirectSubCallNames,
  extractRunningToolActivities,
  formatCodeRunActivityTitle,
} from '../../src/client/features/codemode/sub-call-activity.ts'
import { installSessionIslandActivities } from '../../src/client/features/session-island/index.tsx'
import { zh as hubZh } from '../../src/client/providers/codex-chatgpt/locales.ts'
import { SHIKI_TOKEN_COLORS, tokenizeCodeLines } from '../../src/client/features/codemode/highlight.ts'
import { CODE_RUN_TOOL_NAME } from '../../src/client/features/codemode/tool-name.ts'
import { installCodemodeStyles } from '../../src/client/features/codemode/styles.ts'
import { TRANSPORT_TOOL_NAME } from '../../src/host/runtime/codemode/transport.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

describe('code_run 客户端语法高亮与槽位对齐', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it('客户端工具名与宿主侧传输工具名严格一致，并在 tool.call.toolview 注册', () => {
    expect(CODE_RUN_TOOL_NAME).toBe(TRANSPORT_TOOL_NAME)
    const registrations: { name: string; key?: string; component: unknown }[] = []
    const ctx = {
      effect: (fn: () => unknown) => { fn() },
      get: () => undefined,
      locale: {
        register: () => () => undefined,
        bind: () => (key: string) => key,
        subscribe: () => () => undefined,
      },
      modelDirectories: {
        directoryFor: () => ({ store: {}, load: async () => undefined }),
      },
      conversation: {},
      sessions: {},
      remote: {},
      slots: {
        inject: (_slot: string, cb: () => unknown) => { cb() },
        register: (spec: { name: string; key?: string }, component: unknown) => {
          registrations.push({ name: spec.name, key: spec.key, component })
          return () => undefined
        },
      },
    }
    applyClient(ctx as never)
    const match = registrations.find((entry) => entry.name === 'tool.call.toolview' && entry.key === 'code_run')
    expect(match).toBeDefined()
    expect(match?.component).toBe(CodeRunToolView)
  })

  it('语法高亮分词器：无损还原嵌套模板字符串与正则表达式，并赋予 --shiki-* 主题变量', () => {
    const sample = 'const patterns = [/catalogVersion:"([^"]+)"/g];\nconst r = await tools.win_bash({ command: `node -e \'${patterns.length}\'` }); return r;'
    const lines = tokenizeCodeLines(sample, 'typescript')
    const reconstructed = lines.map((line) => line.map((token) => token.text).join('')).join('\n')
    expect(reconstructed).toBe(sample)

    const flat = lines.flat()
    expect(flat.some((token) => token.text === 'const' && token.kind === 'keyword')).toBe(true)
    expect(flat.some((token) => token.text === 'await' && token.kind === 'keyword')).toBe(true)
    expect(flat.some((token) => token.text === 'win_bash' && token.kind === 'function')).toBe(true)
    expect(flat.some((token) => token.text.includes('/catalogVersion:') && token.kind === 'string-expression')).toBe(true)
    // Template interpolation restores code inside `${...}` instead of swallowing it as string text.
    expect(flat.some((token) => token.text === 'patterns' && token.kind === 'plain')).toBe(true)
    expect(SHIKI_TOKEN_COLORS.keyword).toContain('var(--shiki-token-keyword')

    const pySample = '# comment\nasync def run():\n  return await tools.read({"file_path": "a.py"})'
    const pyLines = tokenizeCodeLines(pySample, 'python')
    expect(pyLines.map((line) => line.map((t) => t.text).join('')).join('\n')).toBe(pySample)
    expect(pyLines[0]?.[0]?.kind).toBe('comment')
    expect(pyLines[1]?.some((t) => t.text === 'async' && t.kind === 'keyword')).toBe(true)
  })

  it('CodeRunToolView：折叠行展示「工具调用 · description」，展开后展示高亮纯源码与独立输出区，不再暴露原始输入 JSON', () => {
    const code = 'const res = await tools.read({ file_path: "package.json" })\nreturn res'
    const argsRaw = JSON.stringify({
      code,
      description: '提取官方 catalogVersion',
      timeoutMs: 120000,
    })
    const inspect = vi.fn()

    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'call-1',
        toolName: 'code_run',
        phase: 'result',
        inspect,
        block: {
          callId: 'call-1',
          kind: 'tool-result',
          isError: false,
          call: { name: 'code_run', argsRaw },
          content: [{ type: 'text', text: 'b21583dbdf3e90f95560cf976a9d952223' }],
        },
      }))
    })

    // Collapsed: generic program title, description as summary, no raw JSON key.
    expect(container.textContent).toContain('工具调用')
    expect(container.textContent).toContain('提取官方 catalogVersion')
    expect(container.querySelector('.dshc-code-card')).toBeNull()

    const row = container.querySelector('[data-disclosure-row]') as HTMLElement
    expect(row).not.toBeNull()
    act(() => {
      row.click()
    })

    const pre = container.querySelector('pre.shiki') as HTMLElement
    expect(pre).not.toBeNull()
    // Only stripped source renders, without the outer JSON wrapper.
    expect(pre.textContent).toBe(code)
    expect(pre.textContent).not.toContain('timeoutMs')
    const spans = Array.from(pre.querySelectorAll('span'))
    expect(spans.some((el) => el.textContent === 'const' && el.getAttribute('style')?.includes('--shiki-token-keyword'))).toBe(true)

    // The separate output area shows the result text.
    const outLabel = container.querySelector('.dshc-code-io-label')
    const outText = container.querySelector('.dshc-code-io-text')
    expect(outLabel?.textContent).toBe('输出')
    expect(outText?.textContent).toBe('b21583dbdf3e90f95560cf976a9d952223')

    const card = container.querySelector('.dshc-code-card') as HTMLElement
    expect(card.getAttribute('data-code-wrap')).toBe('true')
    const wrapBtn = container.querySelector('.dshc-code-action') as HTMLButtonElement
    act(() => {
      wrapBtn.click()
    })
    expect(card.getAttribute('data-code-wrap')).toBe('false')

    const inspectBtn = container.querySelector('.dshc-code-inspect-btn') as HTMLButtonElement
    act(() => {
      inspectBtn.click()
    })
    expect(inspect).toHaveBeenCalledTimes(1)
  })

  it('流式 preparing 阶段与错误状态正常渲染', () => {
    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'call-2',
        phase: 'preparing',
        block: {
          callId: 'call-2',
          phase: 'preparing',
          args: {
            text: (key: string) => (key === 'description' ? '流式生成摘要' : undefined),
          },
        },
      }))
    })
    expect(container.textContent).toContain('流式生成摘要')
    expect(container.querySelector('[data-expandable="true"]')).toBeNull()

    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'call-2',
        phase: 'result',
        block: {
          callId: 'call-2',
          kind: 'tool-result',
          isError: true,
          call: { name: 'code_run', argsRaw: JSON.stringify({ code: 'throw new Error("bad")', description: '原摘要' }) },
          content: [{ type: 'text', text: 'program failed (runtime): bad\nsecond line' }],
        },
      }))
    })
    const summary = container.querySelector('.dshc-code-summary')
    expect(summary?.getAttribute('data-state')).toBe('error')
    expect(summary?.textContent).toBe('program failed (runtime): bad')
  })

  it('flattenCodeRunOutput：对齐 DSH 0.2.2-rc.2 resultText，带末尾换行符的相邻块不产生双空行', () => {
    const out = flattenCodeRunOutput({
      kind: 'tool-result',
      content: [
        { type: 'text', text: 'first line\n' },
        { type: 'text', text: 'second line\n' },
      ],
    })
    expect(out).toBe('first line\nsecond line\n')
  })

  it('sub-call-activity：正确归类子调用标题与 ×N 计数，并在 turn/end 清空残留活跃指示', () => {
    const t = (key: keyof typeof hubZh) => hubZh[key]
    expect(formatCodeRunActivityTitle([], t)).toEqual({ title: '工具调用', activity: undefined, count: 0 })
    expect(formatCodeRunActivityTitle(['read', 'read_image', 'document_read'], t)).toEqual({
      title: '读取文件 ×3',
      activity: 'read',
      count: 3,
    })
    expect(formatCodeRunActivityTitle(['read', 'bash'], t)).toEqual({
      title: '工具调用 ×2',
      activity: undefined,
      count: 2,
    })
    expect(formatCodeRunActivityTitle(['skill', 'skill'], t)).toEqual({
      title: '加载技能 ×2',
      activity: 'skills',
      count: 2,
    })

    const entries = [
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { parentCallId: 'p1', subCallId: 's1', name: 'grep' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch', data: { parentCallId: 'p1', subCallId: 's1', name: 'grep' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { parentCallId: 'p1', subCallId: 's2', name: 'glob' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { parentCallId: 'other', subCallId: 's3', name: 'bash' } } },
    ]
    expect(extractDirectSubCallNames(entries, 'p1')).toEqual(['grep', 'glob'])

    const advisorSet = new Set(['consult_advisor'])
    const runningEntries = [
      { type: 'event', event: { type: 'tool/call', data: { callId: 'a1', name: 'consult_advisor' } } },
      { type: 'event', event: { type: 'tool/ptc-dispatch-start', data: { subCallId: 'a2', name: 'consult_advisor' } } },
      { type: 'event', event: { type: 'tool/result', data: { callId: 'a1' } } },
    ]
    expect(extractRunningToolActivities(runningEntries, advisorSet, true)).toEqual([{ id: 'a2', status: 'running' }])
    expect(extractRunningToolActivities(runningEntries, advisorSet, false)).toEqual([])
    expect(extractRunningToolActivities(
      [...runningEntries, { type: 'event', event: { type: 'turn/end', data: {} } }],
      advisorSet,
      true,
    )).toEqual([])
  })

  it('CodeRunToolView：标题行展示子调用活动概括，完全展开只打开子调用而不自动展开源码', () => {
    const baseBlock = {
      callId: 'call-act',
      kind: 'tool-result' as const,
      isError: false,
      call: { name: 'code_run', argsRaw: JSON.stringify({ code: 'return 1', description: '批量读取' }) },
      content: [{ type: 'text', text: 'done' }],
    }

    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'call-act',
        phase: 'result',
        block: baseBlock,
        useSubCalls: () => ['read', 'read', 'read_image'],
        useProgramCallsOpen: () => false,
      }))
    })
    const rootEl = container.querySelector('.dshc-code-root') as HTMLElement
    expect(rootEl.getAttribute('data-activity')).toBe('read')
    expect(rootEl.getAttribute('data-subcall-count')).toBe('3')
    expect(container.textContent).toContain('读取文件 ×3')
    expect(container.querySelector('.dshc-code-card')).toBeNull()

    // Verbose exposes the child rows; the source block stays collapsed.
    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'call-act',
        phase: 'result',
        block: baseBlock,
        useSubCalls: () => ['read', 'read', 'read_image'],
        useProgramCallsOpen: () => true,
      }))
    })
    expect(rootEl.getAttribute('data-collapsed')).toBe('false')
    expect(container.querySelector('.dshc-code-card')).toBeNull()

    // The row still toggles its own source without collapsing the child rows.
    act(() => {
      (container.querySelector('[data-disclosure-row]') as HTMLElement).click()
    })
    expect(container.querySelector('.dshc-code-card')).not.toBeNull()
    expect(rootEl.getAttribute('data-collapsed')).toBe('false')
    act(() => {
      (container.querySelector('[data-disclosure-row]') as HTMLElement).click()
    })
    expect(container.querySelector('.dshc-code-card')).toBeNull()
    expect(rootEl.getAttribute('data-collapsed')).toBe('false')

    // Leaving verbose restores the user's previous collapsed state.
    act(() => {
      root.render(createElement(CodeRunToolView, {
        callId: 'call-act',
        phase: 'result',
        block: baseBlock,
        useSubCalls: () => ['read', 'read', 'read_image'],
        useProgramCallsOpen: () => false,
      }))
    })
    expect(container.querySelector('.dshc-code-card')).toBeNull()
    expect(rootEl.getAttribute('data-collapsed')).toBe('true')
  })

  it('CodeRunToolView：程序行折叠时隐藏宿主追加的子调用列表，展开后恢复', () => {
    installCodemodeStyles()
    const argsRaw = JSON.stringify({ code: 'return 1', description: '加载两个技能' })
    act(() => {
      root.render(createElement('div', { 'data-chat-call-id': 'call-group' },
        createElement('div', { 'data-slot': 'tool.call.toolview' },
          createElement(CodeRunToolView, {
            callId: 'call-group',
            toolName: 'code_run',
            phase: 'result',
            block: {
              callId: 'call-group',
              kind: 'tool-result',
              isError: false,
              call: { name: 'code_run', argsRaw },
              content: [{ type: 'text', text: 'done' }],
              subCalls: [{ name: 'skill' }, { name: 'skill' }],
            },
            useSubCalls: () => ['skill', 'skill'],
          }),
        ),
        createElement('div', null,
          createElement('div', { 'data-subcalls': '' }, 'nested calls')),
      ))
    })

    const program = container.querySelector('[data-program-call="code_run"]') as HTMLElement
    expect(program.getAttribute('data-activity')).toBe('skills')
    expect(program.getAttribute('data-collapsed')).toBe('true')
    expect(container.textContent).toContain('加载技能 ×2')
    expect(container.textContent).toContain('加载两个技能')
    const nested = container.querySelector('[data-chat-call-id] > div:has(> [data-subcalls])') as HTMLElement
    expect(window.getComputedStyle(nested).display).toBe('none')

    act(() => {
      (container.querySelector('[data-disclosure-row]') as HTMLElement).click()
    })
    expect(program.getAttribute('data-collapsed')).toBe('false')
    expect(window.getComputedStyle(nested).display).not.toBe('none')
  })

  it('installSessionIslandActivities：新旧活动服务均注册来源与图标', () => {
    // Older generation without inject: no throw and no slot registrations.
    const legacySlots = { inject: vi.fn(), register: vi.fn() }
    installSessionIslandActivities({ slots: legacySlots })
    expect(legacySlots.inject).not.toHaveBeenCalled()

    const sources: Array<{ id: string; title: () => string }> = []
    const panelSources: Array<{
      id: string
      observe: (sessionId: unknown) => { getSnapshot: () => ReadonlyArray<{ id: string; status: string; text: string }> }
    }> = []
    const slotIcons: Array<{ name: string; key: string }> = []
    installSessionIslandActivities({
      sessions: {
        binding: () => ({
          session: { getSnapshot: () => ({ running: true }) },
          eventSource: {
            getSnapshot: () => ({ entries: [{ type: 'tool/call', data: { callId: 'call-1', name: 'consult_advisor' } }] }),
            subscribe: () => () => undefined,
          },
        }),
      },
      slots: {
        inject: (_name, cb) => cb(),
        register: (meta) => {
          slotIcons.push(meta)
          return () => undefined
        },
      },
      inject: (deps, cb) => {
        if (deps[0] === 'sessionPanelActivities') {
          cb({
            sessionPanelActivities: {
              register: (src) => {
                panelSources.push(src)
                return () => undefined
              },
            },
            effect: (fn) => fn(),
          })
          return
        }
        expect(deps).toEqual(['sessionActivities'])
        cb({
          sessionActivities: {
            registerSource: (src) => {
              sources.push({ id: src.id, title: src.title })
              return () => undefined
            },
          },
          effect: (fn) => fn(),
        })
      },
    })
    expect(sources.map(s => s.id)).toEqual(['dsh-chatgpt-advisor', 'dsh-chatgpt-media'])
    expect(panelSources.map(s => s.id)).toEqual(['dsh-chatgpt-advisor', 'dsh-chatgpt-media'])
    expect(panelSources[0]?.observe('session-1').getSnapshot()).toEqual([
      { id: 'call-1', status: 'running', text: '顾问评审' },
    ])
    expect(slotIcons).toEqual([
      { name: 'conversation.session.panel.activity.icon', key: 'dsh-chatgpt-advisor' },
      { name: 'conversation.session.panel.activity.icon', key: 'dsh-chatgpt-media' },
    ])
  })
})
