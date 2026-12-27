import { describe, expect, it } from 'vitest'
import { markAgentLoopRequest, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import {
  GOAL_SUMMARY_PURPOSE,
  installGoalSummary,
  parseGoalSummary,
} from '../../src/host/runtime/goal-summary/index.ts'

type Listener = (...args: unknown[]) => unknown
type Chunk = Record<string, unknown>
interface LlmLike { stream(request: GenerateOptions): AsyncIterable<Chunk> }

const source = [
  '1. 用 `wc/recovery` 定义持久化恢复根，并记录每次尝试与失败原因。',
  '2. 让 `QoderRegistrationProvider` 引入真实注册流程并暴露恢复入口。',
  '3. `request.cpp` 增加持久化恢复请求，同时保持现有注册行为不变。',
  '4. 为恢复路径补充单元测试，覆盖成功、失败、未知和重试场景。',
  '5. 运行 `cargo fmt --all -- --check` 与 `cargo test -p deepseek-backend-qoder-registration --no-fail-fast`。',
].join('\n')

const routeA = { provider: 'minimax-code', model: 'MiniMax-M4' } as const
const routeB = { provider: 'kimi-code', model: 'k3.1-pro' } as const

const summary = JSON.stringify({
  items: [
    '1. 用 `wc/recovery` 定义持久化恢复根并记录失败原因',
    '2. 让 `QoderRegistrationProvider` 暴露真实注册与恢复入口',
    '3. `request.cpp` 增加持久化恢复请求且保持现有行为',
    '4. 补齐成功、失败、未知与重试测试',
    '5. 运行 `cargo fmt --all -- --check` 和对应 `cargo test`',
  ],
})

function createHost(options: { summaryText?: string; summaryChunks?: Chunk[]; mainChunks?: Chunk[] } = {}) {
  const listeners = new Map<string, Listener[]>()
  const requests: GenerateOptions[] = []
  const terminal = (request: GenerateOptions): AsyncIterable<Chunk> => (async function* () {
    if (request.purpose === GOAL_SUMMARY_PURPOSE) {
      for (const chunk of options.summaryChunks ?? [
        { type: 'text-delta', index: 0, text: options.summaryText ?? summary },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 123 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ]) yield chunk
      return
    }
    for (const chunk of options.mainChunks ?? [{ type: 'finish', reason: { kind: 'tool-calls' } }]) yield chunk
  })()
  const dispatch = (request: GenerateOptions): AsyncIterable<Chunk> => {
    const chain = [...(listeners.get('llm/stream') ?? [])]
    let index = 0
    const next = (): AsyncIterable<Chunk> => index >= chain.length
      ? terminal(request)
      : chain[index++]!(request, next) as AsyncIterable<Chunk>
    return next()
  }
  const llm: LlmLike = {
    stream(request) {
      requests.push(request)
      return dispatch(request)
    },
  }
  const ctx = {
    on(event: string, listener: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== listener)) }
    },
    get(name: string): unknown {
      return name === 'llm' ? llm : undefined
    },
  }
  return { ctx, requests, llm }
}

function mainRequest(sessionId = 'session-1', route: { provider: string; model: string } = routeA): GenerateOptions {
  return {
    provider: route.provider,
    model: route.model,
    reasoningEffort: 'high',
    system: 'stable system',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'stable system' }] },
      { role: 'user', content: [{ type: 'text', text: source }] },
    ],
    tools: [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
    maxTokens: 8_192,
    stop: ['main-stop'],
    sessionId,
  } as unknown as GenerateOptions
}

async function consume(stream: AsyncIterable<Chunk>): Promise<void> {
  for await (const chunk of stream) if (chunk.type === 'finish') break
}

async function run(host: ReturnType<typeof createHost>, request: GenerateOptions, main = true): Promise<void> {
  await consume(host.llm.stream(main ? markAgentLoopRequest(request) : request))
}

describe('同主模型目标摘要', () => {
  it('不为最终答案、取消、换路由、关停或已经失败的同一摘要多发请求', async () => {
    const host = createHost({ summaryText: 'invalid summary' })
    let enabled = true
    const handle = installGoalSummary(host.ctx, { enabled: () => enabled })
    handle.request('session-1', source, routeA)
    await run(host, mainRequest('session-1', routeB))
    await run(host, mainRequest())
    handle.request('session-1', source, routeA)
    enabled = false
    await run(host, mainRequest())
    enabled = true
    await run(host, mainRequest())
    handle.request('session-1', source, routeA)
    await run(host, { ...mainRequest(), signal: AbortSignal.abort() })
    expect(host.requests.filter(r => r.purpose)).toHaveLength(0)
    for (let i = 0; i < 2; i++) {
      handle.request('session-1', source, routeA)
      await run(host, mainRequest())
      await handle.whenIdle()
    }
    expect(host.requests.filter(r => r.purpose)).toHaveLength(1)
    expect(handle.lookup(source, routeA)).toBeUndefined()
    handle.dispose()
    const stopped = createHost({ mainChunks: [{ type: 'finish', reason: { kind: 'stop' } }] })
    const done = installGoalSummary(stopped.ctx)
    done.request('session-1', source, routeA)
    await run(stopped, mainRequest())
    await done.whenIdle()
    expect(stopped.requests).toHaveLength(1)
    done.dispose()
  })

  it('主请求成功后复用原前缀，只在尾部追加摘要指令并缓存严格结果', async () => {
    const host = createHost()
    const handle = installGoalSummary(host.ctx)
    const main = mainRequest()
    handle.request('session-1', source, routeA)

    await run(host, main)
    await handle.whenIdle()

    expect(host.requests).toHaveLength(2)
    const summaryRequest = host.requests[1]!
    expect(summaryRequest).toMatchObject({
      provider: main.provider,
      model: main.model,
      reasoningEffort: main.reasoningEffort,
      system: main.system,
      sessionId: main.sessionId,
      purpose: GOAL_SUMMARY_PURPOSE,
      maxTokens: 2_048,
    })
    expect(summaryRequest.stop).toBeUndefined()
    expect(summaryRequest.tools).toBe(main.tools)
    expect(summaryRequest.messages.slice(0, main.messages.length)).toEqual(main.messages)
    expect(summaryRequest.messages.at(-1)).toMatchObject({ role: 'user', source: { kind: 'goal-summary', form: 'notice' } })
    expect(handle.lookup(source, routeA)).toBe(JSON.parse(summary).items.join(' '))
    expect(handle.usage(source, routeA)?.cacheReadTokens).toBe(123)

    handle.request('session-1', source, routeA)
    await run(host, mainRequest())
    await handle.whenIdle()
    expect(host.requests).toHaveLength(3)
    expect(host.requests.filter(request => request.purpose === GOAL_SUMMARY_PURPOSE)).toHaveLength(1)

    // 相同目标切换模型后必须重新用新主模型摘要，不能复用旧路由结果。
    handle.request('session-1', source, routeB)
    await run(host, mainRequest('session-1', routeB))
    await handle.whenIdle()
    expect(host.requests).toHaveLength(5)
    expect(host.requests.filter(request => request.purpose === GOAL_SUMMARY_PURPOSE)).toHaveLength(2)
    expect(handle.lookup(source, routeB)).toBe(JSON.parse(summary).items.join(' '))
    handle.dispose()
  })

  it('非 agent-loop 请求、主流失败与工具调用都不会产生摘要', async () => {
    const unmarked = createHost()
    const unmarkedHandle = installGoalSummary(unmarked.ctx)
    unmarkedHandle.request('session-1', source, routeA)
    await run(unmarked, mainRequest(), false)
    await unmarkedHandle.whenIdle()
    expect(unmarked.requests).toHaveLength(1)
    expect(unmarkedHandle.lookup(source, routeA)).toBeUndefined()
    unmarkedHandle.dispose()

    const failed = createHost({ mainChunks: [{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }] })
    const failedHandle = installGoalSummary(failed.ctx)
    failedHandle.request('session-1', source, routeA)
    await run(failed, mainRequest())
    await failedHandle.whenIdle()
    expect(failed.requests).toHaveLength(1)
    failedHandle.dispose()

    const toolCall = createHost({
      summaryChunks: [
        { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read', argumentsDelta: '{}' },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ],
    })
    const toolHandle = installGoalSummary(toolCall.ctx)
    toolHandle.request('session-1', source, routeA)
    await run(toolCall, mainRequest())
    await toolHandle.whenIdle()
    expect(toolHandle.lookup(source, routeA)).toBeUndefined()
    toolHandle.dispose()
  })

  it('输出缺项、编号错位或凭空出现代码片段时整份拒绝', () => {
    expect(parseGoalSummary(JSON.stringify({ items: JSON.parse(summary).items.slice(1) }), source)).toBeUndefined()
    expect(parseGoalSummary(JSON.stringify({ items: ['2. 错位', ...JSON.parse(summary).items.slice(1)] }), source)).toBeUndefined()
    expect(parseGoalSummary(JSON.stringify({ items: JSON.parse(summary).items.map((item: string) => item.replace('`wc/recovery`', '`rm -rf`')) }), source)).toBeUndefined()
    expect(parseGoalSummary(JSON.stringify({ items: JSON.parse(summary).items.map((item: string, index: number) => index === 3 ? '4. do it' : item) }), source)).toBeUndefined()
    expect(parseGoalSummary(JSON.stringify({ items: ['1. 第一项', '1. 第二项'] }), '1. 第一项\n1. 第二项')).toBeUndefined()
    expect(parseGoalSummary(JSON.stringify({ items: ['1. 部署到生产环境'] }), '1. 不得部署到生产环境。')).toBeUndefined()
    expect(parseGoalSummary(JSON.stringify({ items: ['1. 不得部署到生产环境'] }), '1. 不得部署到生产环境。')).toBe('1. 不得部署到生产环境')
    expect(parseGoalSummary(summary, source)).toBe(JSON.parse(summary).items.join(' '))
  })
})
