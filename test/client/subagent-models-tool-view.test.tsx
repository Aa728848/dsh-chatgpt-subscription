// @vitest-environment jsdom
/** The model-discovery row groups routes by purpose instead of feeding the host's line splitter one prose blob. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement, type FunctionComponent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  parseSubagentModelsOutput,
  SubagentModelsToolView,
  type SubagentModelsToolViewProps,
} from '../../src/client/features/subagent/SubagentModelsToolView.tsx'
import { zh } from '../../src/client/features/subagent/locales.ts'

const FULL_OUTPUT = [
  'workbuddy-subscription — WorkBuddy（CodeBuddy订阅）',
  '',
  'Authorized child routes for this Session (already filtered by the Session allowlist; only these routes are accepted — omit `provider`, `model`, and `reasoning_effort` to use the authorized default workbuddy-subscription/deepseek-v4.1-flash, or pass `provider` and `model` as separate fields):',
  '- workbuddy-subscription/deepseek-v4.1-flash -> provider: "workbuddy-subscription", model: "deepseek-v4.1-flash"',
  'Same-route fork: "subagent_fork" is available to the main agent. It keeps the main agent\'s model and inherits this conversation, takes no provider/model, and a subagent cannot fork again.',
  '',
  'Dispatch role routes (required for a matching Dispatch mandate; not candidates for other presets or unroled delegation):',
  '- executor -> provider: "workbuddy-subscription", model: "deepseek-v4.1-flash"',
  '- uiux -> provider: "claude-api", model: "claude-opus-5-5"',
  '- optimizer -> provider: "workbuddy-subscription", model: "deepseek-v4.1-flash"',
  '- reviewer -> provider: "sub2api", model: "gpt-6.3-astra"',
  'A matching Dispatch mandate must use its configured role route above while it is available. Only when the role is unset or its route is unavailable, use a generic route above; if none works, use subagent_fork.',
  '',
  'Reasoning effort: after choosing a route, call list_subagent_models({provider, model}) to see its effort IDs. If efforts are listed, choose a task-fit ID and pass it as reasoning_effort with provider and model to subagent instead of leaving it blank to the default; if none are listed, omit reasoning_effort.',
].join('\n')

function expandedDisclosure() {
  return { expanded: true, toggle: () => undefined }
}

let root: Root | undefined
let container: HTMLElement | undefined
const originalActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = originalActEnvironment
  act(() => { root?.unmount() })
  root = undefined
  container?.remove()
  container = undefined
})

function render(props: SubagentModelsToolViewProps): HTMLElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const View = SubagentModelsToolView as unknown as FunctionComponent<SubagentModelsToolViewProps>
  act(() => { root?.render(createElement(View, props)) })
  return container
}

function resultProps(text: string): SubagentModelsToolViewProps {
  return {
    toolName: 'list_subagent_models',
    phase: 'result',
    useDisclosure: expandedDisclosure,
    block: { kind: 'result', isError: false, content: [{ type: 'text', text }] },
  }
}

describe('子代理模型发现卡片', () => {
  it('把通用路由、四个 Dispatch 角色和同源分叉分组', () => {
    const parsed = parseSubagentModelsOutput(FULL_OUTPUT)
    expect(parsed.providers).toEqual([{ id: 'workbuddy-subscription', name: 'WorkBuddy（CodeBuddy订阅）' }])
    expect(parsed.routes).toEqual([{ provider: 'workbuddy-subscription', model: 'deepseek-v4.1-flash', route: 'workbuddy-subscription/deepseek-v4.1-flash', isDefault: true, unavailable: false }])
    expect(parsed.roles.map(row => row.role)).toEqual(['executor', 'uiux', 'optimizer', 'reviewer'])
    expect(parsed.roles[1]?.route).toBe('claude-api/claude-opus-5-5')
    expect(parsed.fork).toEqual({ available: true, tool: 'subagent_fork' })
    const view = render(resultProps(FULL_OUTPUT))
    expect(view.querySelectorAll('.dshc-subagent-models-role-row')).toHaveLength(4)
    expect(view.querySelectorAll('.dshc-subagent-models-route-row')).toHaveLength(1)
    expect(view.textContent).toContain(zh.subagentModelsGeneral)
    expect(view.textContent).toContain(zh.subagentModelsRoles)
    expect(view.textContent).toContain(zh.subagentModelsFork)
    expect(view.textContent).toContain('claude-api/claude-opus-5-5')
    expect(view.querySelector('.dshc-subagent-models-route-row')?.textContent).toContain(zh.subagentModelsDefault)
    expect(view.querySelector('.dshc-subagent-models-raw summary')?.textContent).toBe(zh.subagentModelsRaw)
  })

  it('区分不可用角色，并把详细查询的思考档位显示为选项', () => {
    const text = [
      'minimax-code/MiniMax-M3.1-Flash — MiniMax',
      'Reasoning efforts:',
      'high (default) — High',
      'low — Low: quicker',
      'Authorized child routes for this Session (already filtered by the Session allowlist; only these routes are accepted):',
      '- minimax-code/MiniMax-M3.1-Flash -> provider: "minimax-code", model: "MiniMax-M3.1-Flash"',
      'Dispatch role routes (required for a matching Dispatch mandate; not candidates for other presets or unroled delegation):',
      '- reviewer -> provider: "claude", model: "claude-sonnet-4-6" (unavailable; use the generic pool or fork)',
    ].join('\n')
    const parsed = parseSubagentModelsOutput(text)
    expect(parsed.efforts).toEqual([
      { id: 'high', name: 'High', isDefault: true },
      { id: 'low', name: 'Low', description: 'quicker', isDefault: false },
    ])
    expect(parsed.roles[0]?.unavailable).toBe(true)
    const view = render(resultProps(text))
    expect(view.querySelectorAll('.dshc-subagent-models-effort')).toHaveLength(2)
    expect(view.querySelector('.dshc-subagent-models-effort[data-default]')?.textContent).toContain('high')
    expect(view.querySelector('.dshc-subagent-models-role-row')?.getAttribute('data-unavailable')).toBe('true')
  })

  it('严格 Dispatch 输出只把已配置角色归入角色组，未配置角色不伪装成通用路由', async () => {
    const { strictDispatchRoleNotice } = await import('../../src/host/runtime/guards/subagent-model-authorization.ts')
    const text = strictDispatchRoleNotice(
      { uiux: { provider: 'claude-api', model: 'claude-opus-5-5' }, reviewer: { provider: 'sub2api', model: 'gpt-6.3-astra' } },
      { provider: 'ollama', model: 'default-child' },
      [{ provider: 'claude-api', model: 'claude-opus-5-5' }],
    )
    const parsed = parseSubagentModelsOutput(text)
    expect(parsed.known).toBe(true)
    expect(parsed.routes).toEqual([])
    expect(parsed.roles.map(row => [row.role, row.unavailable])).toEqual([
      ['uiux', false],
      ['reviewer', true],
    ])
    const view = render(resultProps(text))
    expect(view.querySelectorAll('.dshc-subagent-models-role-row')).toHaveLength(2)
    expect(view.querySelectorAll('.dshc-subagent-models-route-row')).toHaveLength(0)

    const emptyRoles = parseSubagentModelsOutput(strictDispatchRoleNotice({}, undefined, undefined))
    expect(emptyRoles.known).toBe(true)
    expect(emptyRoles.roles).toEqual([])
    const emptyView = render(resultProps(strictDispatchRoleNotice({}, undefined, undefined)))
    expect(emptyView.textContent).toContain(zh.subagentModelsRoleHint)
  })

  it('非结构化文本保留为原始输出，折叠时不显示正文', () => {
    const view = render(resultProps('plain custom text'))
    expect(view.querySelector('.dshc-subagent-models-raw-text')?.textContent).toBe('plain custom text')
    act(() => { root?.unmount() })
    root = undefined
    container?.remove()
    container = undefined
    const collapsed = render({
      ...resultProps(FULL_OUTPUT),
      useDisclosure: () => ({ expanded: false, toggle: () => undefined }),
    })
    expect(collapsed.querySelector('.dshc-subagent-models-body')).toBeNull()
    expect(collapsed.textContent).toContain(zh.subagentModelsTitle)
  })
})
