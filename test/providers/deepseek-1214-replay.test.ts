import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ContentBlock, type Message as DshMessage } from '@deepseek-ai/dsh-llm'
import { toToolCallId as ToolCallId } from '../../src/host/common/brand-compat.ts'
import { normalizeGenerateOptions, type GenerateOptions, type Message as CompatMessage } from '../../src/host/common/llm-compat.ts'
import { NO_RESOLVED_IMAGES } from '../../src/host/common/request-images.ts'
import { buildOpenAIRequest as buildCommandCodeRequest } from '../../src/host/providers/command-code/mapper.ts'
import { commandCodeModelDef } from '../../src/host/providers/command-code/model-catalog.ts'
import { buildOpenCodeZenChatRequest } from '../../src/host/providers/opencode-zen/mapper.ts'
import { OPENCODE_ZEN_MODEL_CATALOG } from '../../src/host/providers/opencode-zen/model-catalog.ts'
import { defaultOpenCodeZenSettings } from '../../src/host/providers/opencode-zen/token-store.ts'
import {
  DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
  buildQoderChatRequest,
  createQoderReplayDiagnostics,
} from '../../src/host/providers/qoder/mapper.ts'
import { QODER_MODEL_CATALOG_CN } from '../../src/host/providers/qoder/model-catalog.ts'
import { buildChatRequest as buildWorkBuddyRequest, workBuddySupportsOwnReasoningReplay } from '../../src/host/providers/workbuddy/mapper.ts'
import { FALLBACK_MODELS as WORKBUDDY_FALLBACK_MODELS } from '../../src/host/providers/workbuddy/model-catalog.ts'

type ReasoningField = 'reasoning' | 'reasoning_content'
interface Origin { provider?: string; model?: string }
interface WireMessage {
  role?: string
  content?: unknown
  reasoning?: unknown
  reasoning_content?: unknown
  tool_calls?: unknown
  tool_call_id?: unknown
  [key: string]: unknown
}

const TOOLS: NonNullable<GenerateOptions['tools']> = [{
  name: 'read_file',
  description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}]

function user(text: string): DshMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function result(callId: string, text: string): DshMessage {
  return createToolResultMessage({ callId: ToolCallId(callId), content: [{ type: 'text', text }], isError: false })
}

function call(callId: string, path: string): ContentBlock {
  return { type: 'tool-call', id: ToolCallId(callId), name: 'read_file', arguments: JSON.stringify({ path }) }
}

function wireMessages(body: Record<string, unknown>): WireMessage[] {
  if (!Array.isArray(body.messages)) throw new Error('expected a messages array')
  return body.messages as WireMessage[]
}

function wireAssistants(body: Record<string, unknown>): WireMessage[] {
  return wireMessages(body).filter((message) => message.role === 'assistant')
}

function onlyAssistant(body: Record<string, unknown>): WireMessage {
  const assistants = wireAssistants(body)
  if (assistants.length !== 1) throw new Error('expected exactly one assistant message')
  return assistants[0]!
}

interface ReplayRoute {
  readonly name: string
  readonly provider: string
  readonly model: string
  readonly reasoningField: ReasoningField
  readonly otherModel: string
  readonly otherProvider: string
  evidence(): void
  assistant(reasoning: string, extras?: readonly ContentBlock[], origin?: Origin): DshMessage
  build(options: GenerateOptions): Record<string, unknown>
  skippedForeignReasoning?(): number | undefined
}

function optionsFor(route: ReplayRoute, messages: readonly DshMessage[], withTools = true): GenerateOptions {
  return normalizeGenerateOptions({
    provider: route.provider,
    model: route.model,
    messages: [...messages],
    ...(withTools ? { tools: [...TOOLS] } : {}),
  })
}

const zenFast = OPENCODE_ZEN_MODEL_CATALOG.find((entry) => entry.id === 'deepseek-v4.1-flash-fast')!
const zenRoute: ReplayRoute = {
  name: 'OpenCode Zen',
  provider: 'opencode-zen',
  model: zenFast.id,
  reasoningField: 'reasoning_content',
  otherModel: 'deepseek-v4.1-flash',
  otherProvider: 'opencode-go',
  evidence() {
    expect(zenFast).toMatchObject({ canonicalId: 'deepseek/deepseek-v4.1-flash-1214', protocol: 'chat-completions', supportsTools: true })
  },
  assistant(reasoning, extras = [], origin = {}) {
    return createAssistantMessage({
      content: [{ type: 'reasoning', text: reasoning }, ...extras],
      source: {
        provider: origin.provider ?? 'opencode-zen',
        model: origin.model ?? zenFast.id,
        replayState: { response: { provider: 'opencode-zen', protocol: 'openai-chat' } },
      },
    })
  },
  build: (options) => buildOpenCodeZenChatRequest(options, NO_RESOLVED_IMAGES, zenFast, defaultOpenCodeZenSettings()),
}

const WB_MODEL = 'deepseek-v4.1-flash-1214'
const WB_PROVIDER = 'workbuddy-subscription'
const workBuddyRoute: ReplayRoute = {
  name: 'WorkBuddy',
  provider: WB_PROVIDER,
  model: WB_MODEL,
  reasoningField: 'reasoning',
  otherModel: 'deepseek-v4.1-flash-1017',
  otherProvider: 'qoder',
  evidence() {
    expect(WORKBUDDY_FALLBACK_MODELS.find((entry) => entry.id === 'deepseek-v4.1-flash')?.description).toContain('1214')
    expect(workBuddySupportsOwnReasoningReplay('deepseek-v4.1-flash')).toBe(true)
    expect(workBuddySupportsOwnReasoningReplay(WB_MODEL)).toBe(true)
  },
  assistant(reasoning, extras = [], origin = {}) {
    const content: ContentBlock[] = [{ type: 'reasoning', text: reasoning }, ...extras]
    return createAssistantMessage({
      content,
      source: {
        provider: origin.provider ?? WB_PROVIDER,
        model: origin.model ?? WB_MODEL,
        replayState: {
          response: { provider: origin.provider ?? WB_PROVIDER, model: origin.model ?? WB_MODEL, form: 'plaintext' },
          blocks: content.map((block) => block.type === 'reasoning' ? {} : null),
        },
      },
    })
  },
  build: (options) => buildWorkBuddyRequest(options),
}

let lastQoderReplay: ReturnType<typeof createQoderReplayDiagnostics> | undefined
const qoderRoute: ReplayRoute = {
  name: 'Qoder',
  provider: 'qoder',
  model: 'DeepSeek-Flash',
  reasoningField: 'reasoning_content',
  otherModel: 'Qwen3.7-Plus',
  otherProvider: 'longcat',
  evidence() {
    expect(QODER_MODEL_CATALOG_CN.find((entry) => entry.upstreamKey === 'dfmodel')).toMatchObject({ id: 'DeepSeek-V4-Flash', reasoning: true })
  },
  assistant(reasoning, extras = [], origin = {}) {
    const content: ContentBlock[] = [{ type: 'reasoning', text: reasoning }, ...extras]
    return createAssistantMessage({
      content,
      source: {
        provider: origin.provider ?? 'qoder',
        model: 'DeepSeek-Flash',
        replayState: {
          response: { provider: origin.provider ?? 'qoder', model: origin.model ?? 'DeepSeek-V4.1-Flash-1214', form: 'full' },
          blocks: content.map((block) => block.type === 'reasoning' ? {} : null),
        },
      },
    })
  },
  build(options) {
    lastQoderReplay = createQoderReplayDiagnostics()
    return buildQoderChatRequest(options, NO_RESOLVED_IMAGES, DEFAULT_QODER_WIRE_REQUEST_OPTIONS, {
      modelKey: 'dfmodel',
      entry: undefined,
      cosyVersion: '1.1.72',
      replay: lastQoderReplay,
    })
  },
  skippedForeignReasoning: () => lastQoderReplay?.skippedForeignReasoning,
}

const CC_MODEL = 'deepseek/deepseek-v4.1-flash-ultrafast'
const commandCodeRoute: ReplayRoute = {
  name: 'Command Code',
  provider: 'command-code',
  model: CC_MODEL,
  reasoningField: 'reasoning_content',
  otherModel: 'deepseek/deepseek-v4.1-flash',
  otherProvider: 'opencode-zen',
  evidence() {
    expect(commandCodeModelDef(CC_MODEL)).toMatchObject({ id: CC_MODEL, inputModalities: ['text', 'image'] })
  },
  assistant(reasoning, extras = [], origin = {}) {
    return createAssistantMessage({
      content: [{ type: 'reasoning', text: reasoning }, ...extras],
      source: { provider: origin.provider ?? 'command-code', model: origin.model ?? CC_MODEL },
    })
  },
  build: (options) => buildCommandCodeRequest(options),
}

const routes: ReplayRoute[] = [zenRoute, workBuddyRoute, qoderRoute, commandCodeRoute]

describe.each(routes)('DeepSeek V4.1 Flash 1214 · $name replay', (route) => {
  it('pins the evidence for this real 1214 route', () => {
    route.evidence()
  })

  it('replays same-model reasoning when tools are declared but the previous turn made no call', () => {
    const reasoning = '1214 思考：先读配置，再比较候选'
    const body = route.build(optionsFor(route, [
      user('开始'),
      route.assistant(reasoning, [{ type: 'text', text: 'answer' }]),
      user('继续'),
    ]))
    expect(body.tools).toHaveLength(1)
    const assistant = onlyAssistant(body)
    expect(assistant[route.reasoningField]).toBe(reasoning)
    expect(assistant[route.reasoningField === 'reasoning' ? 'reasoning_content' : 'reasoning']).toBeUndefined()
    expect(assistant.tool_calls).toBeUndefined()
    expect(route.skippedForeignReasoning?.() ?? 0).toBe(0)
  })

  it('replays every round of a multi-turn tool exchange with interleaved result ids', () => {
    const first = '第一轮思考：先并行读取两个文件'
    const second = '第二轮思考：根据上一轮结果继续'
    const body = route.build(optionsFor(route, [
      user('检查两个文件'),
      route.assistant(first, [{ type: 'text', text: '先读取' }, call('call_alpha', 'a.ts'), call('call_beta', 'b.ts')]),
      result('call_beta', 'B contents'),
      result('call_alpha', 'A contents'),
      route.assistant(second, [call('call_gamma', 'c.ts')]),
      result('call_gamma', 'C contents'),
      user('继续总结'),
    ]))
    const wire = wireMessages(body)
    const assistants = wireAssistants(body)
    expect(assistants).toHaveLength(2)
    expect(assistants.map((assistant) => assistant[route.reasoningField])).toEqual([first, second])
    expect(assistants[0]!.tool_calls).toEqual([
      { id: 'call_alpha', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
      { id: 'call_beta', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } },
    ])
    expect(assistants[1]!.tool_calls).toEqual([
      { id: 'call_gamma', type: 'function', function: { name: 'read_file', arguments: '{"path":"c.ts"}' } },
    ])
    expect(wire.filter((message) => message.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'call_beta', content: 'B contents' },
      { role: 'tool', tool_call_id: 'call_alpha', content: 'A contents' },
      { role: 'tool', tool_call_id: 'call_gamma', content: 'C contents' },
    ])
    const firstAt = wire.indexOf(assistants[0]!)
    expect(wire.slice(firstAt + 1, firstAt + 3)).toEqual([
      { role: 'tool', tool_call_id: 'call_beta', content: 'B contents' },
      { role: 'tool', tool_call_id: 'call_alpha', content: 'A contents' },
    ])
    expect(wire[firstAt + 3]).toBe(assistants[1])
    const secondAt = wire.indexOf(assistants[1]!)
    expect(wire[secondAt + 1]).toEqual({ role: 'tool', tool_call_id: 'call_gamma', content: 'C contents' })
  })

  it('replays an ordinary turn without tools and without prior tool calls', () => {
    const reasoning = '普通轮次的同模型思考'
    const body = route.build(optionsFor(route, [
      user('问'),
      route.assistant(reasoning, [{ type: 'text', text: '答' }]),
      user('再问'),
    ], false))
    expect(body.tools ?? []).toEqual([])
    expect(onlyAssistant(body)[route.reasoningField]).toBe(reasoning)
  })

  it('keeps retained prefix reasoning verbatim after a compaction checkpoint', () => {
    const original = '原始思考：保留 "quotes"、<tag> 与换行\n第二行完全不变'
    const prefix = optionsFor(route, [
      user('早期请求'),
      route.assistant(original, [{ type: 'text', text: '早期原文回答' }]),
    ]).messages
    const checkpoint: CompatMessage = {
      id: 'compact-checkpoint-1',
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '<compacted-summary>中间对话的摘要，不是原始思考</compacted-summary>' }],
    }
    const tail = optionsFor(route, [user('继续当前工作')]).messages
    const body = route.build({ ...optionsFor(route, []), messages: [...prefix, checkpoint, ...tail] })
    const assistant = onlyAssistant(body)
    expect(assistant[route.reasoningField]).toBe(original)
    expect(assistant.content).toBe('早期原文回答')
  })

  it('never replays another model or another provider trace for the same request', () => {
    const reasoning = '不能错投的思考'
    for (const source of [
      route.assistant(reasoning, [{ type: 'text', text: '错模型' }], { model: route.otherModel }),
      route.assistant(reasoning, [{ type: 'text', text: '错提供方' }], { provider: route.otherProvider }),
    ]) {
      const body = route.build(optionsFor(route, [user('开始'), source, user('继续')]))
      const assistant = onlyAssistant(body)
      expect(assistant[route.reasoningField]).toBeUndefined()
      expect(JSON.stringify(body)).not.toContain(reasoning)
      if (route.skippedForeignReasoning) expect(route.skippedForeignReasoning()).toBe(1)
    }
  })
})

it('Qoder rejects a 1214 trace when the request upstream key belongs to another model', () => {
  const reasoning = '切换模型后不能继续回放'
  const messages = optionsFor(qoderRoute, [user('开始'), qoderRoute.assistant(reasoning, [{ type: 'text', text: '答' }]), user('继续')]).messages
  const replay = createQoderReplayDiagnostics()
  const body = buildQoderChatRequest({ ...optionsFor(qoderRoute, []), messages }, NO_RESOLVED_IMAGES, DEFAULT_QODER_WIRE_REQUEST_OPTIONS, {
    modelKey: 'qmodel_latest',
    entry: undefined,
    cosyVersion: '1.1.72',
    replay,
  })
  expect(onlyAssistant(body).reasoning_content).toBeUndefined()
  expect(JSON.stringify(body)).not.toContain(reasoning)
  expect(replay.skippedForeignReasoning).toBe(1)
})