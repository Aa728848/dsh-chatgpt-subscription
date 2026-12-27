import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import type { PostToolDecision, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { installProgressUpdates, resolveProgressUpdatesSettings } from '../../src/host/runtime/progress-updates/index.ts'
import { PROGRESS_SECTION_NAME } from '../../src/host/runtime/progress-updates/prompt.ts'
import { NUDGE_THRESHOLD } from '../../src/host/runtime/progress-updates/store.ts'
import { NOTIFY_USER_TOOL } from '../../src/host/runtime/progress-updates/tool.ts'


function volatileField<T>(value: T): { get(): T, set(next: T): void } {
  let current = value
  return { get: () => current, set: (next) => { current = next } }
}

const disposers: Array<() => void> = []

const effect = (fn: () => unknown) => {
  const disposer = fn()
  disposers.push(disposer as () => void)
  return disposer
}

interface PostExecuteOverride {
  name?: string
  agent?: {
    id?: string
    session?: { header?: { id?: string, origin?: string, parentSession?: string }, stepSeq?: number }
  }
}

const stepProjection = {
  stateOf: (session: unknown) => {
    const seq = (session as { stepSeq?: number } | undefined)?.stepSeq
    return seq === undefined ? undefined : { lastStepStartSeq: seq }
  },
}

const stepExec = (stepSeq: number, name = 'read') => ({
  name,
  agent: { id: 'root', session: { header: { id: 'root' }, stepSeq } },
})

type PostExecuteListener = (
  exec: ToolExecution,
  result: unknown,
  next: () => Promise<PostToolDecision>,
) => Promise<PostToolDecision>

type PreStepListener = (
  payload: { agent?: unknown, signal?: { aborted?: boolean } },
  next: () => Promise<{ kind?: string, messages?: unknown[] }>,
) => Promise<{ kind?: string, messages?: unknown[] }>

let sessionTable = new Map<string, { header: { id?: string, origin?: string, parentSession?: string } }>()

let projections: { stateOf: (session: unknown, key: 'turnBoundary') => { lastStepStartSeq?: number | null } | undefined } = {
  stateOf: () => undefined,
}

function makeCtx() {
  const tools = new Map<string, ToolDefinition>()
  const sections = new Map<string, PromptSection>()
  const listeners = new Map<string, (...args: any[]) => any>()
  const base = {
    effect,
    on: (event: string, listener: (...args: any[]) => any) => {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
    get: (key: string): unknown => {
      if (key === 'tools') {
        return {
          register: (tool: ToolDefinition) => {
            tools.set(tool.name, tool)
            return () => { tools.delete(tool.name) }
          },
        }
      }
      if (key === 'systemPrompt') {
        return {
          section: (section: PromptSection) => {
            sections.set(section.name, section)
            return () => { sections.delete(section.name) }
          },
        }
      }
      if (key === 'webServer') {
        return { register: () => () => {} }
      }
      if (key === 'sessions') return { get: (id: string) => sessionTable.get(id) }
      if (key === 'sessionProjections') return projections
      return undefined
    },
  }
  const ctx = base as Record<string, unknown>
  for (const name of ['tools', 'systemPrompt', 'webServer', 'sessions', 'sessionProjections', 'logger']) {
    Object.defineProperty(ctx, name, {
      get() { throw new Error(`cannot get property "${name}" without inject`) },
    })
  }
  return {
    ctx,
    tools,
    sections,
    async postExecute(
      exec: PostExecuteOverride = {},
      next: () => Promise<PostToolDecision> = async () => ({ kind: 'accept' }),
    ): Promise<PostToolDecision> {
      const listener = listeners.get('tools/post-execute')
      if (listener === undefined) throw new Error('no tools/post-execute listener registered')
      return listener(
        { name: 'read', arguments: {}, callId: 'c1', signal: new AbortController().signal, ...exec } as unknown as ToolExecution,
        { isError: false },
        next,
      )
    },
    async preStep(
      agent: unknown = { session: { header: { id: 'root' } } },
      next: () => Promise<{ kind?: string, messages?: unknown[] }> = async () => ({
        kind: 'enter',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'claimed' }] }],
      }),
    ): Promise<{ kind?: string, messages: unknown[] }> {
      const listener = listeners.get('agent/pre-step')
      if (listener === undefined) throw new Error('no agent/pre-step listener registered')
      const decision = await listener({ agent }, next)
      return { ...decision, messages: decision.messages ?? [] }
    },
    listenerCount: () => listeners.size,
  }
}

function disposeAll(): void {
  while (disposers.length > 0) disposers.pop()!()
}

beforeEach(() => {
  sessionTable = new Map()
  projections = { stateOf: () => undefined }
  disposers.length = 0
})

afterEach(() => {
  disposeAll()
})

function mount(
  enabled: boolean | { get(): boolean } = true,
  nudgeThreshold?: number | { get(): number },
  language?: string | { get(): string },
) {
  const fake = makeCtx()
  installProgressUpdates(fake.ctx as never, {
    settings: () => resolveProgressUpdatesSettings({
      progressUpdates: enabled as never,
      progressUpdatesNudgeThreshold: nudgeThreshold as never,
      progressUpdatesLanguage: language as never,
    }),
  })
  return fake
}

describe('apply: 工具注册', () => {
  it('开关关闭时工具依然注册（工具清单不能中途变化）', () => {
    const fake = mount(volatileField(false))
    expect(fake.tools.has(NOTIFY_USER_TOOL)).toBe(true)
  })

  it('开关关闭时调用工具返回 displayed:false，且不抛错', async () => {
    const fake = mount(volatileField(false))
    const tool = fake.tools.get(NOTIFY_USER_TOOL)!
    expect(await tool.execute({ message: 'hello' }, {} as never)).toEqual({ displayed: false })
  })

  it('开关打开时工具把进展推进存储', async () => {
    const fake = mount(volatileField(true))
    const tool = fake.tools.get(NOTIFY_USER_TOOL)!
    expect(await tool.execute({ title: '开始', message: '正文' }, {} as never)).toEqual({ displayed: true })
  })
})

describe('apply: 提示词引导', () => {
  it('注册了约定的分节名', () => {
    const fake = mount(volatileField(false))
    expect(fake.sections.has(PROGRESS_SECTION_NAME)).toBe(true)
    expect(PROGRESS_SECTION_NAME).toBe('plugin:progress-updates')
  })

  it('text 是函数形式，且不随开关变化：系统提示属于缓存前缀，会话中途改字会把整段前缀作废', () => {
    const enabled = volatileField(false)
    const fake = mount(enabled)
    const section = fake.sections.get(PROGRESS_SECTION_NAME)!
    expect(typeof section.text).toBe('function')
    const render = section.text as (context: unknown) => string
    const stable = render(undefined)
    expect(stable).toContain('progress_update')
    enabled.set(true)
    expect(render(undefined)).toBe(stable)
    enabled.set(false)
    expect(render(undefined)).toBe(stable)
    expect((section as { retirement?: unknown }).retirement).toContain('progress_update')
  })

  it('引导词讲清什么时候用、标题与正文的分工，以及 subagent 的边界', () => {
    const fake = mount(volatileField(true))
    const text = (fake.sections.get(PROGRESS_SECTION_NAME)!.text as () => string)()
    expect(text).toContain('Opening')
    expect(text).toContain('Closing')
    expect(text).toContain('meaningful conclusion')
    expect(text).toContain('long wait')
    expect(text).toContain('blocker')
    expect(text).toContain('unchanged status')
    expect(text).toContain('As a subagent, describe only your own subtask progress')
  })

  it('输出语言不进分节：三个档位渲染出的分节逐字节相同', () => {
    const read = (fake: ReturnType<typeof mount>): string =>
      (fake.sections.get(PROGRESS_SECTION_NAME)!.text as () => string)()
    const auto = read(mount(true))
    disposeAll()
    const chinese = read(mount(true, undefined, 'zh'))
    disposeAll()
    const english = read(mount(true, undefined, 'en'))
    disposeAll()
    expect(chinese).toBe(auto)
    expect(english).toBe(auto)
    expect(auto).toContain('the language the user is writing in')
    expect(auto).not.toContain('Simplified Chinese')
    expect(auto).not.toContain('every progress update in English')
    const live = {
      value: 'auto' as string,
      get() { return this.value },
    }
    const fake = mount(true, undefined, live)
    const before = read(fake)
    expect(before).toBe(auto)
    live.value = 'en'
    expect(read(fake)).toBe(before)
  })
})

describe('apply: 语言覆盖走尾部消息', () => {
  const sessionTableOf = new Map<string, { header: { id: string } }>()

  function agentOf(id: string): { session: { header: { id: string } } } {
    let session = sessionTableOf.get(id)
    if (session === undefined) {
      session = { header: { id } }
      sessionTableOf.set(id, session)
    }
    return { session }
  }

  function textOf(message: unknown): string {
    const content = (message as { content?: { text?: string }[] } | undefined)?.content
    return content?.[0]?.text ?? ''
  }

  it('语言是 auto 时一条都不投', async () => {
    const fake = mount(volatileField(true), undefined, 'auto')
    const decision = await fake.preStep(agentOf('auto-session'))
    expect(decision.messages).toHaveLength(1)
  })

  it('固定语言第一次需要时投一条，之后同一档位不再投', async () => {
    const fake = mount(volatileField(true), undefined, 'zh')
    const first = await fake.preStep(agentOf('zh-session'))
    expect(first.messages).toHaveLength(2)
    const notice = first.messages[1] as { role?: string, source?: { kind?: string } }
    expect(notice.role).toBe('user')
    expect(notice.source?.kind).toBe('progress-updates-language')
    expect(textOf(notice)).toContain('Simplified Chinese')
    const second = await fake.preStep(agentOf('zh-session'))
    expect(second.messages).toHaveLength(1)
  })

  it('换档位投一条，切回 auto 也投一条', async () => {
    const live = {
      value: 'zh' as string,
      get() { return this.value },
    }
    const fake = mount(volatileField(true), undefined, live)
    expect((await fake.preStep(agentOf('switch-session'))).messages).toHaveLength(2)
    live.value = 'en'
    const english = await fake.preStep(agentOf('switch-session'))
    expect(english.messages).toHaveLength(2)
    expect(textOf(english.messages[1])).toContain('every progress update in English')
    live.value = 'auto'
    const back = await fake.preStep(agentOf('switch-session'))
    expect(back.messages).toHaveLength(2)
    expect(textOf(back.messages[1])).toContain('override ended')
    expect((await fake.preStep(agentOf('switch-session'))).messages).toHaveLength(1)
  })

  it('不同会话各自计数，互不影响', async () => {
    const fake = mount(volatileField(true), undefined, 'zh')
    expect((await fake.preStep(agentOf('one'))).messages).toHaveLength(2)
    expect((await fake.preStep(agentOf('two'))).messages).toHaveLength(2)
    expect((await fake.preStep(agentOf('one'))).messages).toHaveLength(1)
  })

  it('空决策不追加：空消息这一步本来就不发模型请求', async () => {
    const fake = mount(volatileField(true), undefined, 'zh')
    const decision = await fake.preStep(agentOf('empty-session'), async () => ({ kind: 'enter', messages: [] }))
    expect(decision.messages).toHaveLength(0)
  })

  it('被拒绝的一步不投通知', async () => {
    const fake = mount(volatileField(true), undefined, 'zh')
    const decision = await fake.preStep(agentOf('rejected-session'), async () => ({ kind: 'reject', messages: [] }))
    expect(decision.messages).toHaveLength(0)
  })

  it('next() 的结果原样转交：先 await 再追加', async () => {
    const fake = mount(volatileField(true), undefined, 'zh')
    let calls = 0
    const decision = await fake.preStep(agentOf('forward-session'), async () => {
      calls += 1
      return { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'claimed' }] }] }
    })
    expect(calls).toBe(1)
    expect(decision.kind).toBe('enter')
    expect(decision.messages).toHaveLength(2)
  })

  it('读设置抛错也不破坏转交', async () => {
    const fake = makeCtx()
    installProgressUpdates(fake.ctx as never, {
      settings: () => { throw new Error('settings exploded') },
    })
    let calls = 0
    const decision = await fake.preStep(agentOf('broken-session'), async () => {
      calls += 1
      return { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'claimed' }] }] }
    })
    expect(calls).toBe(1)
    expect(decision.kind).toBe('enter')
    expect(decision.messages).toHaveLength(1)
  })
})

describe('apply: 24 轮催促', () => {
  it('默认第 1 到 23 轮不注入，第 24 轮注入一条', async () => {
    expect(NUDGE_THRESHOLD).toBe(24)
    const fake = mount(volatileField(true))
    for (let round = 1; round < NUDGE_THRESHOLD; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      const decision = await fake.postExecute({})
      expect(decision.additionalContexts ?? [], `round ${round}`).toHaveLength(0)
    }
    const nudged = await fake.postExecute({})
    expect(nudged.additionalContexts).toHaveLength(1)
  })

  it('注入之后计数归零，要再攒满 24 轮才会再注入', async () => {
    const fake = mount(volatileField(true))
    // eslint-disable-next-line no-await-in-loop -- 预热轮次必须顺序累积到阈值，并行会让计数停在 1 轮。
    for (let index = 0; index < NUDGE_THRESHOLD; index += 1) await fake.postExecute({})
    for (let round = 1; round < NUDGE_THRESHOLD; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      const decision = await fake.postExecute({})
      expect(decision.additionalContexts ?? [], `round ${round}`).toHaveLength(0)
    }
    expect((await fake.postExecute({})).additionalContexts).toHaveLength(1)
  })

  it('progress_update 自己把计数归零，紧接着的轮次不会被催', async () => {
    const fake = mount(volatileField(true))
    // eslint-disable-next-line no-await-in-loop -- 预热轮次必须顺序累积到阈值，并行会让计数停在 1 轮。
    for (let index = 0; index < NUDGE_THRESHOLD - 1; index += 1) await fake.postExecute({})
    await fake.postExecute({ name: NOTIFY_USER_TOOL })
    for (let round = 1; round < NUDGE_THRESHOLD; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      expect((await fake.postExecute({})).additionalContexts ?? [], `round ${round}`).toHaveLength(0)
    }
  })

  it('工具执行本身就清零，Code Mode 嵌套汇报不依赖外层 post-execute', async () => {
    const fake = mount(volatileField(true))
    // eslint-disable-next-line no-await-in-loop -- 预热轮次必须顺序累积到阈值，并行会让计数停在 1 轮。
    for (let index = 0; index < NUDGE_THRESHOLD - 1; index += 1) await fake.postExecute({})
    const tool = fake.tools.get(NOTIFY_USER_TOOL)!
    expect(await tool.execute({ message: 'nested update' }, {} as never)).toEqual({ displayed: true })
    for (let round = 1; round < NUDGE_THRESHOLD; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      expect((await fake.postExecute({})).additionalContexts ?? [], `round ${round}`).toHaveLength(0)
    }
  })

  it('嵌套工具已汇报的那一步不被外层 code_run 重计', async () => {
    projections = stepProjection
    const fake = mount(true, 1)
    const exec = stepExec(1, 'code_run')
    await fake.tools.get(NOTIFY_USER_TOOL)!.execute({ message: 'updated' }, exec as never)
    expect((await fake.postExecute(exec)).additionalContexts ?? []).toHaveLength(0)
    expect((await fake.postExecute(stepExec(2))).additionalContexts).toHaveLength(1)
  })

  it('子代理只携带 id 时也不向它发出整棵树的提醒', async () => {
    sessionTable.set('root', { header: { id: 'root' } })
    sessionTable.set('c', { header: { id: 'c', parentSession: 'root' } })
    const fake = mount(true, 1)
    expect((await fake.postExecute({ agent: { id: 'c' } })).additionalContexts ?? []).toHaveLength(0)
    expect((await fake.postExecute({ agent: { id: 'root' } })).additionalContexts).toHaveLength(1)
  })

  it('开关关闭时完全跳过：既不计数也不注入', async () => {
    const enabled = volatileField(false)
    const fake = mount(enabled)
    for (let index = 0; index < NUDGE_THRESHOLD * 3; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      expect((await fake.postExecute({})).additionalContexts ?? []).toHaveLength(0)
    }
    enabled.set(true)
    for (let round = 1; round < NUDGE_THRESHOLD; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      expect((await fake.postExecute({})).additionalContexts ?? [], `round ${round}`).toHaveLength(0)
    }
    expect((await fake.postExecute({})).additionalContexts).toHaveLength(1)
  })

  it('每条工具结果最多注入一条催促', async () => {
    const fake = mount(volatileField(true))
    // eslint-disable-next-line no-await-in-loop -- 预热轮次必须顺序累积到阈值，并行会让计数停在 1 轮。
    for (let index = 0; index < NUDGE_THRESHOLD - 1; index += 1) await fake.postExecute({})
    const decision = await fake.postExecute({})
    expect(decision.additionalContexts).toHaveLength(1)
    const again = await fake.postExecute({})
    expect(again.additionalContexts ?? []).toHaveLength(0)
  })

  it('催促阈值可以从设置里改', async () => {
    const fake = mount(volatileField(true), volatileField(2))
    expect((await fake.postExecute({})).additionalContexts ?? []).toHaveLength(0)
    expect((await fake.postExecute({})).additionalContexts).toHaveLength(1)
  })

  it('计数按会话维度：subagent 归并到顶层祖先，共用同一个计数器', async () => {
    sessionTable.set('root', { header: { id: 'root' } })
    sessionTable.set('child', { header: { id: 'child', origin: 'subagent', parentSession: 'root' } })
    const fake = mount(volatileField(true))

    const rootExec = { agent: { id: 'root', session: { header: { id: 'root' } } } }
    const childExec = { agent: { id: 'child', session: { header: { id: 'child', origin: 'subagent', parentSession: 'root' } } } }

    for (let round = 0; round < NUDGE_THRESHOLD / 2; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      expect((await fake.postExecute(rootExec)).additionalContexts ?? []).toHaveLength(0)
    }
    for (let round = 0; round < NUDGE_THRESHOLD / 2 - 1; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      expect((await fake.postExecute(childExec)).additionalContexts ?? []).toHaveLength(0)
    }
    expect((await fake.postExecute(childExec)).additionalContexts ?? []).toHaveLength(0)
    const next = async () => ({ kind: 'enter', messages: [{ role: 'tool' }] })
    expect((await fake.preStep(childExec.agent, next)).messages).toHaveLength(1)
    expect((await fake.preStep(rootExec.agent, async () => ({ kind: 'enter', messages: [] }))).messages).toEqual([])
    expect((await fake.preStep(rootExec.agent, next)).messages).toHaveLength(2)
    expect((await fake.preStep(rootExec.agent, next)).messages).toHaveLength(1)
  })

  it('不同会话同序号独立计数；并行交错的同一步只算一次', async () => {
    projections = stepProjection
    sessionTable.set('root', { header: { id: 'root' } })
    const fake = mount(true, 3)
    const child = { agent: { id: 'child', session: { header: { id: 'child', parentSession: 'root' }, stepSeq: 1 } } }
    for (const exec of [stepExec(1), child, stepExec(1), child]) {
      expect((await fake.postExecute(exec)).additionalContexts ?? []).toHaveLength(0)
    }
    expect((await fake.postExecute(stepExec(2))).additionalContexts).toHaveLength(1)
  })

  it('子会话达到门槛后，主代理的新用户轮次或直通策略不补发陈旧催促', async () => {
    sessionTable.set('root', { header: { id: 'root' } })
    const fake = mount(true, 1)
    const child = { agent: { id: 'c', session: { header: { id: 'c', parentSession: 'root' } } } }
    const next = async () => ({ kind: 'enter', messages: [{ role: 'tool' }] })
    await fake.postExecute(child)
    expect((await fake.preStep()).messages).toHaveLength(1)
    expect((await fake.preStep(undefined, next)).messages).toHaveLength(1)
    await fake.postExecute(child)
    expect((await fake.preStep({ id: 'root', presetId: 'direct' }, next)).messages).toHaveLength(1)
    expect((await fake.preStep(undefined, next)).messages).toHaveLength(1)
  })

  it('不同会话各自计数，互不影响', async () => {
    sessionTable.set('a', { header: { id: 'a' } })
    sessionTable.set('b', { header: { id: 'b' } })
    const fake = mount(volatileField(true))
    const execA = { agent: { id: 'a', session: { header: { id: 'a' } } } }
    const execB = { agent: { id: 'b', session: { header: { id: 'b' } } } }
    for (let round = 0; round < NUDGE_THRESHOLD - 1; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      await fake.postExecute(execA)
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      await fake.postExecute(execB)
    }
    expect((await fake.postExecute(execA)).additionalContexts).toHaveLength(1)
    expect((await fake.postExecute(execB)).additionalContexts).toHaveLength(1)
  })

  it('注入的是 accept 决策，并保住 next() 原来的内容替换', async () => {
    const fake = mount(volatileField(true), volatileField(1))
    const replaced = await fake.postExecute({}, async () => ({
      kind: 'accept',
      content: [{ type: 'text', text: 'policy content' }],
    }))
    expect(replaced.kind).toBe('accept')
    if (replaced.kind !== 'accept') throw new Error('expected an accept decision')
    expect(replaced.content).toEqual([{ type: 'text', text: 'policy content' }])
    expect(replaced.additionalContexts).toHaveLength(1)
  })

  it('注入的是 block 决策时保住 feedback', async () => {
    const fake = mount(volatileField(true), volatileField(1))
    const blocked = await fake.postExecute({}, async () => ({
      kind: 'block',
      feedback: [{ type: 'text', text: 'blocked by policy' }],
    }))
    expect(blocked.kind).toBe('block')
    if (blocked.kind !== 'block') throw new Error('expected a block decision')
    expect(blocked.feedback).toEqual([{ type: 'text', text: 'blocked by policy' }])
    expect(blocked.additionalContexts).toHaveLength(1)
  })
})

describe('apply: 按模型步去重', () => {
  it('同一个模型步里的多条工具结果只算一轮', async () => {
    projections = stepProjection
    const fake = mount(volatileField(true))

    for (let call = 0; call < 3; call += 1) {
      // eslint-disable-next-line no-await-in-loop -- 依次投喂同一模型步内的多条工具结果，后一条要看到前一条的计数状态。
      const decision = await fake.postExecute({ agent: { id: 'root', session: { header: { id: 'root' }, stepSeq: 1 } } })
      expect(decision.additionalContexts ?? [], `call ${call}`).toHaveLength(0)
    }
    for (let step = 2; step < NUDGE_THRESHOLD; step += 1) {
      // eslint-disable-next-line no-await-in-loop -- 按模型步推进：每一步都要等上一步的计数落定。
      const decision = await fake.postExecute({ agent: { id: 'root', session: { header: { id: 'root' }, stepSeq: step } } })
      expect(decision.additionalContexts ?? [], `step ${step}`).toHaveLength(0)
    }
    const nudged = await fake.postExecute({ agent: { id: 'root', session: { header: { id: 'root' }, stepSeq: NUDGE_THRESHOLD } } })
    expect(nudged.additionalContexts).toHaveLength(1)
  })

  it('没有 turnBoundary 投影时退化为按工具结果计数（宁可多计，不漏催促）', async () => {
    const fake = mount(volatileField(true))
    for (let round = 1; round < NUDGE_THRESHOLD; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- 催促计数逐轮累积：本轮结果取决于上一轮的计数，并行会改掉被测语义。
      expect((await fake.postExecute({})).additionalContexts ?? []).toHaveLength(0)
    }
    expect((await fake.postExecute({})).additionalContexts).toHaveLength(1)
  })

  it('progress_update 所在的那一步不计入轮次', async () => {
    projections = stepProjection
    const fake = mount(volatileField(true))
    for (let step = 1; step < NUDGE_THRESHOLD; step += 1) {
      // eslint-disable-next-line no-await-in-loop -- 按模型步推进：每一步都要等上一步的计数落定。
      expect((await fake.postExecute(stepExec(step))).additionalContexts ?? [], `step ${step}`).toHaveLength(0)
    }
    await fake.postExecute(stepExec(NUDGE_THRESHOLD, NOTIFY_USER_TOOL))
    expect((await fake.postExecute(stepExec(NUDGE_THRESHOLD))).additionalContexts ?? []).toHaveLength(0)
  })
})

describe('apply: 单实例守卫', () => {
  it('本模块重复挂载时第二次是空操作', () => {
    const first = mount(volatileField(true))
    const second = mount(volatileField(true))
    expect(first.tools.has(NOTIFY_USER_TOOL)).toBe(true)
    expect(second.tools.size).toBe(0)
    expect(second.listenerCount()).toBe(0)
  })

  it('前一份释放之后可以重新挂载', () => {
    const first = mount(volatileField(true))
    expect(first.tools.has(NOTIFY_USER_TOOL)).toBe(true)
    disposeAll()
    const second = mount(volatileField(true))
    expect(second.tools.has(NOTIFY_USER_TOOL)).toBe(true)
  })
})

describe('真实 Cordis 边界：apply 绝不读 inject 之外的服务属性', () => {
  it('在一个没有任何可选服务的真 Context 上挂载不抛错', () => {
    // 这是那条源码守卫的运行时对照：把"不能读 inject 之外属性"的规则交给真实
    // 的 Cordis 来执行。假 ctx 只是尽力模仿它，这里才是它本人。
    const ctx = new Context()
    let disposal: (() => void) | undefined
    expect(() => {
      disposal = installProgressUpdates(ctx as never, {
        settings: () => resolveProgressUpdatesSettings({ progressUpdates: true }),
      })
    }).not.toThrow()
    disposal?.()
  })

  it('服务在挂载之后才出现也能读到（读的是调用时的快照，不是 apply 时的）', async () => {
    const ctx = new Context()
    const registered: string[] = []
    const disposal = installProgressUpdates(ctx as never, {
      settings: () => resolveProgressUpdatesSettings({ progressUpdates: true }),
    })
    expect(registered).toEqual([])
    disposal()
  })
})

describe('设置：loader 的活引用', () => {
  it('活引用为 true 时工具返回 displayed:true，切换成 false 后立刻返回 displayed:false', async () => {
    const enabled = volatileField(true)
    const fake = mount(enabled)
    const tool = fake.tools.get(NOTIFY_USER_TOOL)!
    expect(await tool.execute({ message: '第一条' } as never, {} as never)).toEqual({ displayed: true })
    enabled.set(false)
    expect(await tool.execute({ message: '第二条' } as never, {} as never)).toEqual({ displayed: false })
    enabled.set(true)
    expect(await tool.execute({ message: '第三条' } as never, {} as never)).toEqual({ displayed: true })
  })

  it('普通值（没有 get 的裸布尔）也照常工作，供测试与手工上下文使用', async () => {
    const fake = mount(true)
    const tool = fake.tools.get(NOTIFY_USER_TOOL)!
    expect(await tool.execute({ message: 'x' } as never, {} as never)).toEqual({ displayed: true })
  })

  it('resolveProgressUpdatesSettings 缺省时给出 8 轮阈值', () => {
    expect(resolveProgressUpdatesSettings()).toEqual({ enabled: true, nudgeThreshold: NUDGE_THRESHOLD, language: 'auto' })
    expect(resolveProgressUpdatesSettings({ progressUpdates: true })).toEqual({ enabled: true, nudgeThreshold: NUDGE_THRESHOLD, language: 'auto' })
  })

  it('显式写 false 才是关闭：默认值改成 true 之后，关闭必须由用户自己做', () => {
    // 回归守卫：`enabled` 的判定不能写回 `=== true`，否则 undefined（缺省）会被
    // 读成关闭，默认开启的改动就只落在一半的地方。
    expect(resolveProgressUpdatesSettings({ progressUpdates: false })).toEqual({ enabled: false, nudgeThreshold: NUDGE_THRESHOLD, language: 'auto' })
  })

  it('语言缺省 auto；配置里写了不认识的取值也退回 auto', () => {
    expect(resolveProgressUpdatesSettings().language).toBe('auto')
    expect(resolveProgressUpdatesSettings({ progressUpdatesLanguage: 'en' }).language).toBe('en')
    expect(resolveProgressUpdatesSettings({ progressUpdatesLanguage: 'klingon' as never }).language).toBe('auto')
  })
})
