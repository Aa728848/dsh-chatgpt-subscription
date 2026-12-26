
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import type { PostToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_REMIND_AFTER_OCCURRENCES,
  POLLING_TOOL_NAMES,
  createToolRunawayGuard,
  observationFromToolExecution,
  renderExactActionRepeatReminder,
  renderPollingRepeatReminder,
  renderSameErrorFamilyReminder,
  type ToolRunawayGuard,
  type ToolRunawayGuardOptions,
  type ToolRunawayObservation,
  type ToolRunawayReminder,
  type ToolRunawaySignal,
  type ToolRunawaySignalKind,
} from '../../common/tool-runaway.ts'
import { isMinimaxOpenModel } from '../../runtime/open-models/profiles.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /** PTC 直调提醒。 */
    'minimax-direct-call-reminder': { kind: 'minimax-direct-call-reminder' } & { form?: 'notice', summary?: string }
    /** 失控守卫提醒。 */
    'minimax-runaway-guard': { kind: 'minimax-runaway-guard' } & { form?: 'notice', summary?: string }
  }
}

/** 本模块只对 MiniMax Code 这条线路生效。 */
export const MINIMAX_CODE_PROVIDER = 'minimax-code'

/**
 * 判断一个值是不是普通对象（原型是 `Object.prototype` 或 `null`）。
 * @param value - 任意值。
 * @returns 是普通对象时为 true。
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * 判断一个值是不是普通对象（不要求原型，数组也算对象）。
 * @param value - 任意值。
 * @returns 是对象时为 true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 读一个未知字段为非空字符串。
 * @param value - 候选值。
 * @returns 字符串，或任何其它类型的 undefined。
 */
function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 一次工具调用所属的线路。 */
export interface MinimaxSessionRoute {
  /** 当前会话被路由到的 provider id。 */
  readonly provider?: string
  /** 当前会话被路由到的 model id。 */
  readonly model?: string
  /** 当前会话标识。 */
  readonly sessionId?: string
}

/** 事件里 agent 上本模块会读的部分（结构化类型，不绑定具体 SDK 版本）。 */
interface AgentLike {
  readonly id?: unknown
  readonly session?: {
    readonly header?: { readonly id?: unknown }
    /** 会话当前被路由到的模型线路。老宿主上可能没有这个方法。 */
    requestHeader?(): { readonly config?: { readonly provider?: unknown; readonly model?: unknown } } | undefined
  }
  /** 宿主的模型选择面：先给已记录的选择，没有记录时才退回 agent 选项。 */
  readonly model?: { current?(): { readonly provider?: unknown; readonly model?: unknown } | undefined }
  readonly options?: { readonly provider?: unknown; readonly model?: unknown }
  readonly provider?: unknown
}

/**
 * 读取工具调用所属线路，按可靠性依次尝试请求头快照、模型选择面、agent 选项和 agent provider；
 * 任一来源抛错都不影响其他来源。
 */
export function minimaxSessionRouteOf(agent: unknown): MinimaxSessionRoute {
  const record = isRecord(agent) ? (agent as unknown as AgentLike) : undefined
  const session = record?.session

  let provider: string | undefined
  let model: string | undefined
  try {
    const config = session?.requestHeader?.()?.config
    provider = stringOf(config?.provider)
    model = stringOf(config?.model)
  } catch {
    // 会话正在拆除、或这一代宿主没有 requestHeader：退回下一个来源。
    provider = undefined
    model = undefined
  }
  if (provider === undefined || model === undefined) {
    try {
      const current = record?.model?.current?.()
      provider ??= stringOf(current?.provider)
      model ??= stringOf(current?.model)
    } catch {
      // 忽略读取失败。
    }
  }
  if (provider === undefined) provider = stringOf(record?.options?.provider)
  if (provider === undefined) provider = stringOf(record?.provider)
  if (model === undefined) model = stringOf(record?.options?.model)

  // 会话 id 只认会话头，退一步才用 agent 自己的 id：前者是日志与引用归属的真名。
  const sessionId = stringOf(session?.header?.id) ?? stringOf(record?.id)
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

/**
 * 判断一次工具调用是不是 MiniMax Code 这条线路上的。
 * @param agent - 事件里的调用方 agent。
 * @returns 是 MiniMax Code 时为 true。
 */
export function isMinimaxSession(agent: unknown): boolean {
  return minimaxSessionRouteOf(agent).provider === MINIMAX_CODE_PROVIDER
}

/**
 * 判断是否对这次工具调用启用 MiniMax 无损参数修复：整条 minimax-code 线路，或聚合线路上的 MiniMax 模型。
 */
export function isMinimaxArgumentRepairSession(agent: unknown): boolean {
  const route = minimaxSessionRouteOf(agent)
  if (route.provider === MINIMAX_CODE_PROVIDER) return true
  return isMinimaxOpenModel(route.model)
}

/** 无损的数字字符串：允许小数、指数、前导负号。 */
const NUMERIC_STRING = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u

/**
 * 无 schema 时按字段名强转的顶层数字字段：模型写成字符串时校验会失败，转回无损。
 */
export const NUMERIC_TOOL_FIELDS: readonly string[] = Object.freeze([
  'offset',
  'limit',
  'timeout',
  'timeoutMs',
  'timeout_ms',
  'line',
  'delta_x',
  'delta_y',
  'x',
  'y',
  'ref',
])

/**
 * 无 schema 时按字段名强转的顶层布尔字段；只接受 `"true"` / `"false"`，避免猜测。
 */
export const BOOLEAN_TOOL_FIELDS: readonly string[] = Object.freeze([
  'replace_all',
  'wait',
  'run_in_background',
  'new_tab',
  'multi_select',
])

/** 一次参数修复的结果。 */
export interface MinimaxArgumentRepair {
  /** 修复后的参数；没有修复时与传入值等价。 */
  readonly value: unknown
  /** 修复项的名字，按发生顺序。 */
  readonly fixes: string[]
}

/**
 * 按 schema 做无损强转并记录修复项：拆 `{ item: X }`、数字字符串转数字、布尔字符串转布尔。
 */
function coerceBySchema(value: unknown, schema: unknown, fixes: string[]): unknown {
  if (!isRecord(schema)) return value
  const type = schema['type']

  if (type === 'array') {
    let current = value
    if (isPlainRecord(current) && Object.keys(current).length === 1 && 'item' in current) {
      const inner = current['item']
      current = Array.isArray(inner) ? [...inner] : [inner]
      fixes.push('item_wrapper')
    }
    const items = schema['items']
    if (Array.isArray(current) && items !== undefined) {
      current = current.map(entry => coerceBySchema(entry, items, fixes))
    }
    return current
  }

  if (type === 'number' || type === 'integer') {
    if (typeof value === 'string' && NUMERIC_STRING.test(value)) {
      const parsed = Number(value)
      if (Number.isFinite(parsed) && (type !== 'integer' || Number.isInteger(parsed))) {
        fixes.push('number_string')
        return parsed
      }
    }
    return value
  }

  if (type === 'boolean') {
    if (value === 'true') {
      fixes.push('boolean_string')
      return true
    }
    if (value === 'false') {
      fixes.push('boolean_string')
      return false
    }
    return value
  }

  if (type === 'object') {
    const properties = schema['properties']
    if (!isPlainRecord(value) || !isRecord(properties)) return value
    const next: Record<string, unknown> = { ...value }
    for (const [key, subSchema] of Object.entries(properties)) {
      if (!(key in next)) continue
      next[key] = coerceBySchema(next[key], subSchema, fixes)
    }
    return next
  }

  // 没有显式 type 时仍然按 properties / items 递归：不少 schema 只写了结构。
  const properties = schema['properties']
  if (isPlainRecord(value) && isRecord(properties)) {
    const next: Record<string, unknown> = { ...value }
    for (const [key, subSchema] of Object.entries(properties)) {
      if (!(key in next)) continue
      next[key] = coerceBySchema(next[key], subSchema, fixes)
    }
    return next
  }
  const items = schema['items']
  if (Array.isArray(value) && items !== undefined) {
    return value.map(entry => coerceBySchema(entry, items, fixes))
  }
  return value
}

/**
 * 无 schema 时只按字段名强转顶层已知字段；嵌套结构没有依据，不做猜测。
 */
function coerceByKnownFields(args: Record<string, unknown>, fixes: string[]): void {
  for (const field of NUMERIC_TOOL_FIELDS) {
    const current = args[field]
    if (typeof current !== 'string' || !NUMERIC_STRING.test(current)) continue
    const parsed = Number(current)
    if (!Number.isFinite(parsed)) continue
    args[field] = parsed
    fixes.push('number_string')
  }
  for (const field of BOOLEAN_TOOL_FIELDS) {
    const current = args[field]
    if (current === 'true') {
      args[field] = true
      fixes.push('boolean_string')
    } else if (current === 'false') {
      args[field] = false
      fixes.push('boolean_string')
    }
  }
}

/**
 * 固定顺序修复工具参数：先解析 `edits` JSON 字符串，再按 schema 强转，最后在无 schema 时按字段名强转。
 * 解析失败保持原样；入参不被修改。
 */
export function repairMinimaxToolArguments(
  toolName: string,
  args: unknown,
  schema?: unknown,
): MinimaxArgumentRepair {
  void toolName
  if (!isPlainRecord(args)) return { value: args, fixes: [] }

  const fixes: string[] = []
  const working: Record<string, unknown> = { ...args }

  // 1) edits 的 JSON 字符串。
  if (typeof working['edits'] === 'string') {
    const parsed = tryParseJson(working['edits'])
    if (Array.isArray(parsed)) {
      working['edits'] = parsed
      fixes.push('edits_json_string')
    }
  }

  // 2) 按 schema 强转。
  if (schema !== undefined) {
    const coerced = coerceBySchema(working, schema, fixes)
    if (isPlainRecord(coerced)) Object.assign(working, coerced)
  } else {
    // 3) 没有 schema：按字段名强转顶层。
    coerceByKnownFields(working, fixes)
  }

  return { value: working, fixes }
}

/**
 * 解析一段 JSON，失败时返回 undefined（不抛）。
 * @param text - 待解析的文本。
 * @returns 解析结果，或 undefined。
 */
function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * PTC 模式下需要提醒改用 `run_code` 的原生工具名。
 */
export const DIRECT_CALL_REMINDER_TOOLS: readonly string[] = Object.freeze([
  'read',
  'edit',
  'write',
  'grep',
  'glob',
  'win_bash',
  'bash',
  'pwsh',
])

/**
 * 各个原生工具在 `run_code` 里的调用示例参数。
 *
 * 例子必须**真的能跑**：提醒里给一个跑不通的示例，比不给示例更糟。
 */
const DIRECT_CALL_EXAMPLE_ARGS: Readonly<Record<string, string>> = Object.freeze({
  read: '{ file_path: "README.md" }',
  write: '{ file_path: "README.md", content: "..." }',
  edit: '{ file_path: "README.md", old_string: "...", new_string: "..." }',
  grep: '{ pattern: "TODO", path: "." }',
  glob: '{ pattern: "src/**/*.ts" }',
  bash: '{ command: "ls -la" }',
  win_bash: '{ command: "ls -la" }',
  pwsh: '{ command: "Get-ChildItem" }',
})

/**
 * 造一条 `run_code` 调用示例。
 * @param toolName - 工具名。
 * @returns 一句可读的调用示例。
 */
function directCallExampleOf(toolName: string): string {
  const args = DIRECT_CALL_EXAMPLE_ARGS[toolName] ?? '{ ... }'
  return `await tools.${toolName}(${args})`
}

/**
 * 渲染 PTC 直调提醒，文案与官方 direct-call-reminder 同形。
 */
export function renderDirectCallReminder(toolNames: readonly string[]): string {
  const names = [...new Set(toolNames.filter(name => name !== ''))]
  if (names.length === 0) {
    return [
      '<system-reminder>',
      'Do not call tools directly in this turn. Call them inside run_code. Put your next tool calls in one run_code program.',
      '</system-reminder>',
    ].join('\n')
  }
  const listed = names.join(', ')
  const pronoun = names.length === 1 ? 'it' : 'them'
  // 示例最多两个工具：再多就不是示例，是清单。
  const example = names.slice(0, 2).map(name => directCallExampleOf(name)).join('; ')
  return [
    '<system-reminder>',
    `Do not call ${listed} directly in this turn. Call ${pronoun} inside run_code: ${example}. Put your next tool calls in one run_code program.`,
    '</system-reminder>',
  ].join('\n')
}

/** 失控守卫能识别的信号。 */
export type MinimaxRunawaySignalKind = ToolRunawaySignalKind

/** 一次工具执行的可观察事实。 */
export type MinimaxRunawayObservation = ToolRunawayObservation

/** 一条要注入模型的提醒。 */
export type MinimaxRunawayReminder = ToolRunawayReminder

/** 守卫观察到的一次信号。 */
export type MinimaxRunawaySignal = ToolRunawaySignal

/** 工具级失控守卫。 */
export type MinimaxRunawayGuard = ToolRunawayGuard

/** 失控守卫选项。 */
export type MinimaxRunawayGuardOptions = ToolRunawayGuardOptions

export {
  DEFAULT_REMIND_AFTER_OCCURRENCES,
  POLLING_TOOL_NAMES,
  renderExactActionRepeatReminder,
  renderPollingRepeatReminder,
  renderSameErrorFamilyReminder,
}

/**
 * 为 MiniMax Code 会话创建工具级失控守卫（实现位于共享 `tool-runaway.ts`）。
 */
export function createMinimaxRunawayGuard(
  options: MinimaxRunawayGuardOptions = {},
): MinimaxRunawayGuard {
  return createToolRunawayGuard(options)
}

/** 工具注册面（本模块用到的两条接缝）。 */
interface ToolsLike {
  /** 注册一条单调守卫；返回注销器。 */
  guard?: (guard: (execution: unknown) => string | undefined) => (() => void) | undefined
  /** 查一个工具的定义。 */
  get?: (name: string, scope?: unknown) => unknown
}

/** 本模块读得到的宿主上下文（结构化类型，不绑定具体 SDK 版本）。 */
export interface MinimaxRuntimeEnhancementsContext {
  /** Cordis 的副作用登记。 */
  effect?<T>(execute: () => T, label?: string): unknown
  /** Cordis 的事件总线。 */
  on?(event: string, listener: (...args: never[]) => unknown): () => void
  /** 服务查找：**调用时**读可选服务。 */
  get?(name: string): unknown
  /** 工具注册面（没走 `get` 时的兜底读法）。 */
  readonly tools?: unknown
}

/**
 * 读宿主上下文上的工具注册面。
 * @param ctx - 宿主上下文。
 * @returns 工具注册面；没有时为 undefined。
 */
function toolsServiceOf(ctx: MinimaxRuntimeEnhancementsContext): ToolsLike | undefined {
  const read = ctx.get
  if (typeof read === 'function') {
    try {
      const found = read.call(ctx, 'tools')
      if (found !== undefined) return found as ToolsLike
    } catch {
      // 服务缺席或正在拆除：走下面的兜底读法。
    }
  }
  const direct = ctx.tools
  return direct === undefined ? undefined : (direct as ToolsLike)
}

/**
 * 判断会话是否处于 PTC：优先注册表 `modeFor`，其次 `run_code` 可见性，最后 agent 声明。
 * 读不出来按非 PTC 处理。
 */
export function isPtcSessionOf(agent: unknown, tools: unknown): boolean {
  const mode = declaredModeOf(tools, agent)
  if (mode !== undefined) return mode
  if (runCodeTransportVisible(tools, agent) === true) return true
  return declaredPresentationOf(agent) === 'ptc'
}

/**
 * 读注册表的呈现模式判定；undefined 表示该宿主没有这条接缝。
 */
function declaredModeOf(tools: unknown, agent: unknown): boolean | undefined {
  const record = isRecord(tools) ? (tools as { modeFor?: (scope: unknown) => unknown }) : undefined
  const modeFor = record?.modeFor
  if (typeof modeFor !== 'function') return undefined
  try {
    const mode = modeFor.call(tools, agent)
    if (mode === 'ptc') return true
    if (mode === 'native') return false
  } catch {
    // 这一代宿主没有这条接缝，或它正在拆除。
  }
  return undefined
}

/**
 * `run_code` 对当前作用域是否可见；undefined 表示该宿主没有这条接缝。
 */
function runCodeTransportVisible(tools: unknown, agent: unknown): boolean | undefined {
  const record = isRecord(tools) ? (tools as { get?: (name: string, scope?: unknown) => unknown }) : undefined
  const get = record?.get
  if (typeof get !== 'function') return undefined
  try {
    return get.call(tools, 'run_code', agent) !== undefined
  } catch {
    return undefined
  }
}

/**
 * 读 agent 自己声明的呈现模式。
 * @param agent - 调用方 agent。
 * @returns 'ptc' / 'native' / undefined。
 */
function declaredPresentationOf(agent: unknown): 'ptc' | 'native' | undefined {
  const record = isRecord(agent) ? agent : undefined
  const options = isRecord(record?.['options']) ? (record?.['options'] as Record<string, unknown>) : undefined
  const agentOptions = isRecord(record?.['agentOptions']) ? (record?.['agentOptions'] as Record<string, unknown>) : undefined
  const preset = isRecord(record?.['preset']) ? (record?.['preset'] as Record<string, unknown>) : undefined
  const candidates: unknown[] = [
    options?.['presentation'],
    options?.['toolPresentation'],
    options?.['toolsMode'],
    options?.['mode'],
    agentOptions?.['presentation'],
    preset?.['presentation'],
  ]
  for (const candidate of candidates) {
    if (candidate === 'ptc') return 'ptc'
    if (candidate === 'native') return 'native'
  }
  return undefined
}

/**
 * 直接调用的判据是没有父调用；同时识别 DSH `parent` 和官方 `parentToolCallId`。
 */
export function isDirectToolCall(exec: unknown): boolean {
  const record = isRecord(exec) ? exec : undefined
  if (record?.['parent'] !== undefined) return false
  if (record?.['parentToolCallId'] !== undefined) return false
  return true
}

/**
 * 读一次执行是不是「模型直接调了需要提醒的原生工具」。
 * @param exec - 工具执行。
 * @returns 工具名；不是这类调用时为 undefined。
 */
export function directCallToolNameOf(exec: unknown): string | undefined {
  const record = isRecord(exec) ? exec : undefined
  const name = stringOf(record?.['name'])
  if (name === undefined || !DIRECT_CALL_REMINDER_TOOLS.includes(name)) return undefined
  if (!isDirectToolCall(exec)) return undefined
  return name
}

/**
 * 把附加上下文接到 post-execute 决策上，并保持其原有形状。
 */
function withAdditionalContexts(decision: PostToolDecision, contexts: UserMessage[]): PostToolDecision {
  const additionalContexts = [...decision.additionalContexts ?? [], ...contexts]
  if (decision.kind === 'block') {
    return { kind: 'block', feedback: decision.feedback, additionalContexts }
  }
  if (decision.value !== undefined) {
    return { kind: 'accept', value: decision.value, additionalContexts }
  }
  if (decision.content !== undefined) {
    return { kind: 'accept', content: decision.content, additionalContexts }
  }
  return { kind: 'accept', additionalContexts }
}

/**
 * 造一条 PTC 直调提醒上下文。
 * @param toolName - 被直接调用的工具名。
 * @returns 可直接放进 `additionalContexts` 的用户角色消息。
 */
function createDirectCallReminder(toolName: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: renderDirectCallReminder([toolName]) }],
    source: {
      kind: 'minimax-direct-call-reminder',
      form: 'notice',
      summary: `PTC direct call: ${toolName}`,
    },
  })
}

/**
 * 造一条失控守卫提醒上下文。
 * @param reminder - 提醒。
 * @returns 可直接放进 `additionalContexts` 的用户角色消息。
 */
function createRunawayReminder(reminder: MinimaxRunawayReminder): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: reminder.text }],
    source: {
      kind: 'minimax-runaway-guard',
      form: 'notice',
      summary: `runaway guard: ${reminder.kind} x${reminder.occurrences}`,
    },
  })
}

/**
 * 读取一次工具调用的参数 schema，找不到时为 undefined。
 */
function schemaOf(tools: ToolsLike | undefined, name: string, agent: unknown): unknown {
  const get = tools?.get
  if (typeof get !== 'function') return undefined
  try {
    const definition = get.call(tools, name, agent)
    if (!isRecord(definition)) return undefined
    return definition['parameters']
  } catch {
    return undefined
  }
}

/**
 * 尽力把修复后的参数写回执行；新宿主会冻结执行参数，写回失败时保持静默。
 */
function repairExecutionArguments(execution: unknown, tools: ToolsLike | undefined): void {
  const record = isRecord(execution) ? execution : undefined
  const args = record?.['arguments']
  if (!isPlainRecord(args)) return
  const name = stringOf(record?.['name'])
  if (name === undefined) return
  const agent = record?.['agent']
  const schema = schemaOf(tools, name, agent)
  const repaired = repairMinimaxToolArguments(name, args, schema)
  if (repaired.fixes.length === 0) return
  const target = repaired.value
  if (!isPlainRecord(target)) return
  try {
    for (const key of Object.keys(args)) {
      if (!(key in target)) delete (args as Record<string, unknown>)[key]
    }
    Object.assign(args, target)
  } catch {
    // 参数被冻结：这一代宿主上写不回去，安静放弃。
  }
}

/**
 * 安装 MiniMax Code 运行时增强，返回卸载函数。
 */
export function installMinimaxRuntimeEnhancements(
  ctx: MinimaxRuntimeEnhancementsContext,
  options: { remindAfterOccurrences?: number; runawayEnabled?: () => boolean } = {},
): () => void {
  /** 登记一个副作用；上下文没有 effect 时立即执行（测试用假上下文）。 */
  const track = (execute: () => unknown, label: string): void => {
    if (typeof ctx.effect === 'function') ctx.effect(execute, label)
    else execute()
  }

  const tools = toolsServiceOf(ctx)
  /** 每个 agent 一台守卫：连击是**这个会话**的事。 */
  const guards = new WeakMap<object, MinimaxRunawayGuard>()
  /**
   * 没有 agent 的执行（有人绕过 agent-loop 直接调 `ctx.tools.execute`）共用这一台。
   *
   * 它是**一台**，不是每次新建：连击要跨调用累积，新建一台等于永远停在第一次。
   */
  const agentlessGuard = createMinimaxRunawayGuard(options)

  /**
   * 取一个 agent 的守卫。
   * @param agent - 调用方 agent。
   * @returns 守卫。
   */
  const guardOf = (agent: unknown): MinimaxRunawayGuard => {
    const key = isRecord(agent) ? agent : undefined
    if (key === undefined) return agentlessGuard
    const existing = guards.get(key)
    if (existing !== undefined) return existing
    const created = createMinimaxRunawayGuard(options)
    guards.set(key, created)
    return created
  }

  // 1) 参数修复：守卫面。守卫**永远不拦**，只改参数（覆盖 minimax-code 与跨线路 MiniMax 模型）。
  track(() => {
    if (typeof tools?.guard !== 'function') return () => undefined
    const dispose = tools.guard((execution: unknown) => {
      try {
        const agent = isRecord(execution) ? execution['agent'] : undefined
        if (!isMinimaxArgumentRepairSession(agent)) return undefined
        repairExecutionArguments(execution, tools)
      } catch {
        // 修复失败不该让这一次工具调用失败。
      }
      return undefined
    })
    return () => { dispose?.() }
  }, 'dsh-chatgpt-subscription: minimax argument repair guard')

  // 2) 参数修复：pre-execute 面（同一份修复，早一步做；覆盖 minimax-code 与跨线路 MiniMax 模型）。
  const disposePreExecute = ctx.on?.('tools/pre-execute', (async (
    exec: ToolExecution,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    // 先修再转交：后来的 pre-execute 监听器看到的应该是修好的参数。
    try {
      if (isMinimaxArgumentRepairSession((exec as { agent?: unknown }).agent)) {
        repairExecutionArguments(exec, tools)
      }
    } catch {
      // 修复失败不该影响这一次调用。
    }
    return next()
  }) as never)

  // 3) 直调提醒 + 失控守卫：post-execute 面。
  const disposePostExecute = ctx.on?.('tools/post-execute', (async (
    exec: ToolExecution,
    result: unknown,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    try {
      const agent = (exec as { agent?: unknown }).agent
      if (!isMinimaxSession(agent)) return decision
      const contexts: UserMessage[] = []

      const directName = directCallToolNameOf(exec)
      if (directName !== undefined && isPtcSessionOf(agent, tools)) {
        contexts.push(createDirectCallReminder(directName))
      }

      const runawayActive = (() => {
        try { return options.runawayEnabled?.() !== false } catch { return true }
      })()
      if (runawayActive) {
        const reminder = guardOf(agent).observe(
          observationFromToolExecution(exec.name, exec.arguments, result),
        )
        if (reminder !== undefined) contexts.push(createRunawayReminder(reminder))
      }

      if (contexts.length === 0) return decision
      return withAdditionalContexts(decision, contexts)
    } catch {
      // 旁路：任何一步失败都不该影响这一步本身。
      return decision
    }
  }) as never)

  // 4) 新的一轮用户输入：连击归零（官方在 turn 结束时清检测连击）。
  const disposePreStep = ctx.on?.('agent/pre-step', (async (
    payload: { agent?: unknown; messages?: unknown[] },
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    try {
      const messages = Array.isArray(payload?.messages) ? payload.messages : []
      const isNewUserTurn = messages.some(message => {
        const source = isRecord(message) ? message['source'] : undefined
        return isRecord(source) && source['kind'] === 'user'
      })
      if (!isNewUserTurn) return decision
      const agent = payload?.agent
      if (isRecord(agent)) guards.get(agent)?.reset()
    } catch {
      return decision
    }
    return decision
  }) as never)

  // 5) agent 拆除：这台会话的连击计数一起走。
  const disposeDisposed = ctx.on?.('agent/disposed', ((payload: { agent?: unknown }) => {
    const agent = payload?.agent
    if (isRecord(agent)) guards.delete(agent)
  }) as never)

  return () => {
    disposePreExecute?.()
    disposePostExecute?.()
    disposePreStep?.()
    disposeDisposed?.()
  }
}
