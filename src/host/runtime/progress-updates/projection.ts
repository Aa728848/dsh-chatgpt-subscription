/**
 * 把日志里的 `progress_update` 调用折叠成持久化进展，供重开与刷新后的面板读取。
 */

import { z } from 'zod'
import { CONSULT_ADVISOR_TOOL_NAME } from '../../../shared/advisor-contracts.ts'
import { MAX_UPDATES, capUpdates, type ProgressUpdate } from './store.ts'
import { NOTIFY_USER_TOOL } from './tool.ts'

/** 投影键；宿主读状态与客户端取 wire 值共用。 */
export const PROGRESS_UPDATES_PROJECTION_KEY = 'progressUpdates'

/**
 * 折叠状态版本。字段结构或折叠语义一变就加一；版本不匹配的旧行被丢弃重折，而不是
 * 续折成混着两套语义的数据。
 */
export const PROGRESS_UPDATES_STATE_VERSION = 4

/**
 * 折叠状态：只持久化进展环形缓冲与轮次活动；催促计数属于进程内状态，不进日志也不缓存。
 * `source` 记录所属会话，用于区分整棵委派树合并后的进展。
 */
export interface ProgressUpdatesProjectionState {
  updates: ProgressUpdate[]
  source?: string
  advisorCalls?: Record<string, boolean>
  /** 最近一次 turn/start 的事件时间。 */
  latestTurnStartedAt?: number
  /** 该轮开始后是否出现过进展（progress_update 或顾问反馈）；turn/start 会将它清零。 */
  latestTurnHasReport?: boolean
  /** 最近一次 reason.kind === 'completed' 的 turn/end 事件时间。 */
  lastCompletedTurnAt?: number
}

/** 从投影状态派生的轮次活动，只供面板区分“最近一次汇报”与“当前轮次”。 */
export interface ProgressActivity {
  lastReportAt?: number
  latestTurnStartedAt?: number
  latestTurnHasReport?: boolean
  lastCompletedTurnAt?: number
}

export interface ProjectionEventLike {
  readonly type?: unknown
  readonly seq?: unknown
  readonly time?: unknown
  readonly data?: unknown
}

export interface ProjectionHeaderLike {
  readonly id?: unknown
}

export interface ProgressUpdatesProjectionDefinition {
  readonly key: 'progressUpdates'
  readonly stateVersion: number
  readonly stateSchema: z.ZodType<ProgressUpdatesProjectionState>
  init(header: ProjectionHeaderLike, inheritedEventCount: unknown): ProgressUpdatesProjectionState
  apply(state: ProgressUpdatesProjectionState, event: ProjectionEventLike): ProgressUpdatesProjectionState
  readonly wire: {
    readonly viewSchema: z.ZodType<readonly ProgressUpdate[]>
    view(state: ProgressUpdatesProjectionState): readonly ProgressUpdate[]
  }
}

export interface SessionProjectionServiceLike {
  register?(definition: ProgressUpdatesProjectionDefinition): () => void
  stateOf?(session: unknown, key: string): unknown
  snapshot?(session: unknown, keys?: readonly string[]): { values?: Readonly<Record<string, unknown>> } | undefined
}

const UPDATE_SCHEMA = z.object({
  id: z.string(),
  kind: z.literal('advisor').optional(),
  title: z.string().optional(),
  message: z.string(),
  at: z.number(),
  source: z.string().optional(),
})

export const progressUpdatesStateSchema = z.object({
  updates: z.array(UPDATE_SCHEMA),
  source: z.string().optional(),
  advisorCalls: z.record(z.string(), z.boolean()).optional(),
  latestTurnStartedAt: z.number().optional(),
  latestTurnHasReport: z.boolean().optional(),
  lastCompletedTurnAt: z.number().optional(),
})

export const progressUpdatesViewSchema = z.array(UPDATE_SCHEMA)

function updateIdOf(seq: number, source: string | undefined): string {
  return source === undefined ? 'pu-' + seq : 'pu-' + seq + '-' + source
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 未结算顾问调用的上限；坏日志里的悬空调用不应无限增长。 */
const MAX_PENDING_ADVISOR_CALLS = 32

function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'object' && block !== null && !Array.isArray(block)
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string'
      ? (block as { text: string }).text
      : ''))
    .filter((text) => text !== '')
    .join('\n')
    .trim()
}

function appendAdvisorUpdate(
  state: ProgressUpdatesProjectionState,
  event: ProjectionEventLike,
  message: string,
): ProgressUpdatesProjectionState {
  const seq = event.seq
  if (typeof seq !== 'number' || !Number.isFinite(seq)) return state
  const at = event.time
  if (typeof at !== 'number' || !Number.isFinite(at)) return state
  const update: ProgressUpdate = {
    id: updateIdOf(seq, state.source),
    kind: 'advisor',
    message,
    at,
    ...(state.source === undefined ? {} : { source: state.source }),
  }
  return { ...state, updates: capUpdates([...state.updates, update]), latestTurnHasReport: true }
}

function parseArguments(raw: unknown): { message: string, title?: string } | undefined {
  if (typeof raw !== 'string') return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as { title?: unknown, message?: unknown }
  if (typeof record.message !== 'string') return undefined
  // 标题留白等于没给标题：卡片只该有一行正文，而不是空白标题行。
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  return title === '' ? { message: record.message } : { message: record.message, title }
}

function parseDispatchedArguments(raw: unknown): { message: string, title?: string } | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as { title?: unknown, message?: unknown }
  if (typeof record.message !== 'string') return undefined
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  return title === '' ? { message: record.message } : { message: record.message, title }
}

/**
 * 造一个折叠单元；每次登记都必须是新对象，闭包里不能捕获会话头，否则不同会话会
 * 串成一份。
 */
export function progressUpdatesProjection(): ProgressUpdatesProjectionDefinition {
  return {
    key: PROGRESS_UPDATES_PROJECTION_KEY as 'progressUpdates',
    stateVersion: PROGRESS_UPDATES_STATE_VERSION,
    stateSchema: progressUpdatesStateSchema,

    init(header) {
      const source = stringOf(header?.id)
      return source === undefined ? { updates: [] } : { updates: [], source }
    },

    apply(state, event) {
      // 轮次边界是“本轮有没有汇报”的客观信号：只靠 updates 的最后时间无法知道
      // 后续任务是否开始过。用事件顺序维护布尔值，同毫秒的事件也不会误判。
      if (event?.type === 'turn/start') {
        const at = event.time
        if (typeof at !== 'number' || !Number.isFinite(at)) return state
        return { ...state, latestTurnStartedAt: at, latestTurnHasReport: false }
      }
      if (event?.type === 'turn/end') {
        const data = event.data
        const reason = typeof data === 'object' && data !== null && !Array.isArray(data)
          ? (data as { reason?: unknown }).reason
          : undefined
        const kind = typeof reason === 'object' && reason !== null && !Array.isArray(reason)
          ? (reason as { kind?: unknown }).kind
          : undefined
        const at = event.time
        if (kind === 'completed' && typeof at === 'number' && Number.isFinite(at)) {
          return { ...state, lastCompletedTurnAt: at }
        }
        return state
      }

      // 两代调用形态都要认：PTC 下日志落 `tool/ptc-dispatch`（name 在 data.name，参数
      // 已解析），而 `tool/call` 的 name 是 `run_code`；只认后者会让面板在最常用路径上全空。
      const isNative = event?.type === 'tool/call'
      const isResult = event?.type === 'tool/result'
      const isDispatch = event?.type === 'tool/ptc-dispatch'
      if (!isNative && !isResult && !isDispatch) return state

      const data = event.data as { name?: unknown, arguments?: unknown } | null | undefined
      if (typeof data !== 'object' || data === null) return state

      if (isResult) {
        const message = (data as { message?: unknown }).message
        if (typeof message !== 'object' || message === null || Array.isArray(message)) return state
        const result = message as { toolCallId?: unknown, source?: unknown, content?: unknown, isError?: unknown }
        const source = result.source
        const sourceCallId = typeof source === 'object' && source !== null && !Array.isArray(source)
          ? stringOf((source as { callId?: unknown }).callId)
          : undefined
        const callId = stringOf(result.toolCallId) ?? sourceCallId
        if (callId === undefined || state.advisorCalls?.[callId] !== true) return state
        const advisorCalls = { ...(state.advisorCalls ?? {}) }
        delete advisorCalls[callId]
        const next = { ...state, advisorCalls }
        if (result.isError === true) return next
        const text = contentTextOf(result.content)
        return text === '' ? next : appendAdvisorUpdate(next, event, text)
      }

      if (isDispatch && data.name === CONSULT_ADVISOR_TOOL_NAME) {
        if ((data as { isError?: unknown }).isError === true) return state
        const text = contentTextOf((data as { content?: unknown }).content)
        return text === '' ? state : appendAdvisorUpdate(state, event, text)
      }

      if (isNative && data.name === CONSULT_ADVISOR_TOOL_NAME) {
        const callId = stringOf((data as { callId?: unknown }).callId)
        if (callId === undefined) return state
        const advisorCalls = { ...(state.advisorCalls ?? {}), [callId]: true }
        const pending = Object.keys(advisorCalls)
        if (pending.length > MAX_PENDING_ADVISOR_CALLS) delete advisorCalls[pending[0]!]
        return { ...state, advisorCalls }
      }

      if (data.name !== NOTIFY_USER_TOOL) return state

      // 原生调用的参数是未解析 JSON 原文，PTC 子调用的是已归一化对象。
      const body = isNative
        ? parseArguments(data.arguments)
        : parseDispatchedArguments(data.arguments)
      if (body === undefined) return state

      // seq 与 time 缺一不可：没有 seq 就没有稳定 id，没有 time 就排不出整棵树。
      const seq = event.seq
      if (typeof seq !== 'number' || !Number.isFinite(seq)) return state
      const at = event.time
      if (typeof at !== 'number' || !Number.isFinite(at)) return state

      const update: ProgressUpdate = {
        id: updateIdOf(seq, state.source),
        message: body.message,
        at,
        ...(body.title === undefined ? {} : { title: body.title }),
        ...(state.source === undefined ? {} : { source: state.source }),
      }
      return { ...state, updates: capUpdates([...state.updates, update]), latestTurnHasReport: true }
    },

    wire: {
      viewSchema: progressUpdatesViewSchema,
      view: state => state.updates,
    },
  }
}

export interface ProjectedProgressReadout {
  updates: ProgressUpdate[]
  /** 只有 stateOf 路径有完整折叠状态；旧 snapshot 只有 wire 数组。 */
  state?: ProgressUpdatesProjectionState
}

/**
 * 读取折叠进展：先问宿主 `stateOf`，再问旧版 `snapshot`。值一律过 schema，形状不对
 * 就按不可用处理，让调用方回退到内存而不是渲染坏数据。
 */
export function readProjectedProgress(
  projections: SessionProjectionServiceLike,
  session: unknown,
): ProjectedProgressReadout | undefined {
  const stateOf = projections.stateOf
  if (typeof stateOf === 'function') {
    let state: unknown
    try {
      state = stateOf.call(projections, session, PROGRESS_UPDATES_PROJECTION_KEY)
    } catch {
      // 会话没 attach 或服务正在拆除：按不可用处理。
      return undefined
    }
    if (state === undefined) return undefined
    const parsed = progressUpdatesStateSchema.safeParse(state)
    return parsed.success ? { updates: parsed.data.updates, state: parsed.data } : undefined
  }

  const snapshot = projections.snapshot
  if (typeof snapshot !== 'function') return undefined
  let values: Readonly<Record<string, unknown>> | undefined
  try {
    values = snapshot.call(projections, session, [PROGRESS_UPDATES_PROJECTION_KEY])?.values
  } catch {
    return undefined
  }
  if (values === undefined) return undefined
  const parsed = progressUpdatesViewSchema.safeParse(values[PROGRESS_UPDATES_PROJECTION_KEY])
  return parsed.success ? { updates: parsed.data } : undefined
}

export function readProjectedUpdates(
  projections: SessionProjectionServiceLike,
  session: unknown,
): ProgressUpdate[] | undefined {
  return readProjectedProgress(projections, session)?.updates
}

/** 从多个会话的折叠状态合成工作脉络的活动摘要；没有任何活动信号时保持缺省。 */
export function progressActivityOf(states: readonly ProgressUpdatesProjectionState[]): ProgressActivity | undefined {
  let lastReportAt: number | undefined
  let latestTurnStartedAt: number | undefined
  let latestTurnHasReport = false
  let lastCompletedTurnAt: number | undefined

  for (const state of states) {
    for (const update of state.updates) {
      if (Number.isFinite(update.at) && (lastReportAt === undefined || update.at > lastReportAt)) {
        lastReportAt = update.at
      }
    }
    const started = state.latestTurnStartedAt
    if (typeof started === 'number' && Number.isFinite(started)) {
      if (latestTurnStartedAt === undefined || started > latestTurnStartedAt) {
        latestTurnStartedAt = started
        latestTurnHasReport = state.latestTurnHasReport === true
      } else if (started === latestTurnStartedAt && state.latestTurnHasReport === true) {
        latestTurnHasReport = true
      }
    }
    const completed = state.lastCompletedTurnAt
    if (typeof completed === 'number' && Number.isFinite(completed)
      && (lastCompletedTurnAt === undefined || completed > lastCompletedTurnAt)) {
      lastCompletedTurnAt = completed
    }
  }

  if (lastReportAt === undefined && latestTurnStartedAt === undefined && lastCompletedTurnAt === undefined) {
    return undefined
  }
  return {
    ...(lastReportAt === undefined ? {} : { lastReportAt }),
    ...(latestTurnStartedAt === undefined ? {} : { latestTurnStartedAt, latestTurnHasReport }),
    ...(lastCompletedTurnAt === undefined ? {} : { lastCompletedTurnAt }),
  }
}

/** 按时间合并多个会话的进展并截断到环形缓冲上限，保留最新的一批。 */
export function mergeProjectedUpdates(lists: readonly (readonly ProgressUpdate[])[]): ProgressUpdate[] {
  const merged = ([] as ProgressUpdate[]).concat(...lists.map(list => [...list]))
  merged.sort((left, right) => left.at - right.at)
  return capUpdates(merged)
}
