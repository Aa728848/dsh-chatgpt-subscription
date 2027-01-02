/**
 * V4.1 Flash 专属 Append-Only 紧凑状态锚：在长步、高水位、压缩恢复等节点向请求尾部
 * 追加目标、任务、活动文件与完成条件，并在模型切换时发出缓存失效诊断。
 */
import { allowsModelGuidance, readStateAnchorSetting, type ModelScaffoldingOptions, type StateAnchorOption } from '../scaffolding-policy.ts'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type {} from '@deepseek-ai/dsh-llm/types'
import { isDeepSeekV41Flash, readScopeRoute, resolveDeepSeekFlashGeneration, type FlashGenerationResolver } from './match.ts'
import { resolveDshCompactionCeiling } from '../compaction-gate.ts'
import { defaultResolveReservedOutputTokens, readPressurePolicy } from '../compaction/pressure.ts'
import { readDshContextPressure } from '../context-pressure.ts'
type ScopeRoute = ReturnType<typeof readScopeRoute>
import {
  asRuntimeEventHost,
  disposeRuntimeSubscriptions,
  isRuntimeHookEnabled,
  subscribeRuntimeEvent,
  type RuntimeEventHost,
} from '../event-host.ts'
import {
  absorbGoalMessages,
  createGoalLedger,
  currentGoal,
  currentGoalSource,
  currentDoneWhen,
  earlierGoals,
  messageText,
  recoverGoalFromEvents,
  type GoalLedger,
} from './goal-intake.ts'
import type { GoalSummaryLookup } from '../goal-summary/index.ts'

export { compactGoalSummary, completionConditions, isRealUserMessage, mergeGoalUpdate } from './goal-intake.ts'

export const DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND = 'deepseek-v41-flash-anchor'

export const DEEPSEEK_V41_FLASH_ANCHOR_PREFIX = '[V4.1-Flash State Anchor'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'deepseek-v41-flash-anchor': { kind: 'deepseek-v41-flash-anchor' } & { form?: 'notice'; summary?: string }
  }
}

export type StateAnchorMode = 'off' | 'recovery' | 'full'

export type AnchorTier = 'swa-short' | 'swa-deep' | 'long-context' | 'v41-flash'

export interface AnchorScheduleSpec {
  readonly tier: AnchorTier
  readonly stepInterval: number
  readonly minPeriodicRatio: number
  readonly minPeriodicFloorTokens: number
  readonly watermarkRatios: readonly number[]
}

export interface DerivedAnchorSchedule {
  readonly stepInterval: number
  readonly minPeriodicTokens: number
  readonly watermarks: readonly number[]
}

/** 统一的分档比例基线：开源模型收拢为三档，V4.1 Flash 保留专属档。 */
export const ANCHOR_TIER_SPECS: Readonly<Record<AnchorTier, AnchorScheduleSpec>> = Object.freeze({
  'swa-short': Object.freeze({
    tier: 'swa-short',
    stepInterval: 12,
    minPeriodicRatio: 0.12,
    minPeriodicFloorTokens: 12_000,
    watermarkRatios: Object.freeze([0.25, 0.52, 0.78]),
  }),
  'swa-deep': Object.freeze({
    tier: 'swa-deep',
    stepInterval: 16,
    minPeriodicRatio: 0.16,
    minPeriodicFloorTokens: 16_000,
    watermarkRatios: Object.freeze([0.30, 0.58, 0.80]),
  }),
  'long-context': Object.freeze({
    tier: 'long-context',
    stepInterval: 20,
    minPeriodicRatio: 0.18,
    minPeriodicFloorTokens: 16_000,
    watermarkRatios: Object.freeze([0.32, 0.60, 0.82]),
  }),
  'v41-flash': Object.freeze({
    tier: 'v41-flash',
    stepInterval: 14,
    minPeriodicRatio: 0.14,
    minPeriodicFloorTokens: 16_000,
    watermarkRatios: Object.freeze([0.28, 0.56, 0.80]),
  }),
})

const COMPACT_WATERMARK_RATIOS: readonly number[] = Object.freeze([0.45, 0.78])
const DEFAULT_FALLBACK_WINDOW = 128_000
export const ANCHOR_REFERENCE_WINDOW = 1_000_000

function roundToQuantum(value: number, quantum: number): number {
  if (quantum <= 1) return Math.round(value)
  return Math.round(value / quantum) * quantum
}

/**
 * 按当前线路有效上下文窗口派生步数、静默门槛与水位线。
 * 保证 `0 < minPeriodicTokens < watermarks[0] < ... < contextWindow`，杜绝参数倒挂与超窗。
 */
export function deriveAnchorSchedule(
  contextWindow: number,
  spec: AnchorScheduleSpec,
): DerivedAnchorSchedule {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.floor(contextWindow)
    : DEFAULT_FALLBACK_WINDOW
  const stepInterval = Number.isFinite(spec.stepInterval) && spec.stepInterval >= 1
    ? Math.floor(spec.stepInterval)
    : 16
  if (safeWindow < 8) {
    return Object.freeze({
      stepInterval,
      minPeriodicTokens: 0,
      watermarks: Object.freeze([]),
    })
  }
  const ratios = safeWindow < 64_000 ? COMPACT_WATERMARK_RATIOS : spec.watermarkRatios
  const quantum = safeWindow >= 64_000 ? 1_000 : safeWindow >= 4_000 ? 100 : 1
  const watermarks: number[] = []
  const count = ratios.length
  for (let i = 0; i < count; i += 1) {
    const ratio = ratios[i]!
    const prev = watermarks.length > 0 ? watermarks[watermarks.length - 1]! : 1
    const maxForSlot = safeWindow - (count - i)
    if (prev >= maxForSlot) break
    const raw = roundToQuantum(safeWindow * ratio, quantum)
    const clamped = Math.min(maxForSlot, Math.max(prev + 1, raw))
    watermarks.push(clamped)
  }
  if (watermarks.length === 0) {
    return Object.freeze({
      stepInterval,
      minPeriodicTokens: 0,
      watermarks: Object.freeze([]),
    })
  }
  const firstWatermark = watermarks[0]!
  const scaledMin = roundToQuantum(safeWindow * spec.minPeriodicRatio, quantum)
  const wantedMin = Math.max(scaledMin, spec.minPeriodicFloorTokens)
  const cap = firstWatermark - quantum >= 1 ? firstWatermark - quantum : firstWatermark - 1
  const minPeriodicTokens = cap >= 1
    ? Math.max(1, Math.min(cap, wantedMin))
    : 0
  return Object.freeze({
    stepInterval,
    minPeriodicTokens,
    watermarks: Object.freeze(watermarks),
  })
}

/** 周期锚温和退避：抑制超长 Append-Only 会话里的旧便签堆积，压缩或新回合后清零。 */
export function effectivePeriodicInterval(
  baseInterval: number,
  periodicAnchorsInEpoch: number,
  unchanged: boolean,
): number {
  const safeBase = Number.isFinite(baseInterval) && baseInterval >= 1 ? Math.floor(baseInterval) : 1
  if (safeBase <= 1) return 1
  const count = Number.isFinite(periodicAnchorsInEpoch) && periodicAnchorsInEpoch > 0
    ? Math.floor(periodicAnchorsInEpoch)
    : 0
  let factor = count >= 5 ? 2 : count >= 3 ? 1.5 : 1
  if (unchanged && count >= 2) factor = Math.min(2.5, factor + 0.5)
  return Math.max(safeBase, Math.ceil(safeBase * factor))
}

const DEFAULT_V41_SCHEDULE = deriveAnchorSchedule(ANCHOR_REFERENCE_WINDOW, ANCHOR_TIER_SPECS['v41-flash'])

export const ANCHOR_STEP_INTERVAL = DEFAULT_V41_SCHEDULE.stepInterval

export const ANCHOR_MIN_PERIODIC_TOKENS = DEFAULT_V41_SCHEDULE.minPeriodicTokens

export const ANCHOR_CONTEXT_WATERMARKS: readonly number[] = DEFAULT_V41_SCHEDULE.watermarks

export const ANCHOR_CONSECUTIVE_ERROR_THRESHOLD = 2

export const EFFORT_DRIFT_WARN_MIN_TOKENS = 32_000

const MAX_ANCHOR_CHARS = 640
const LONG_GOAL_THRESHOLD = 160
const MAX_GOAL_RENDER_CHARS = 2_400
const MIN_TASKS_BUDGET = 160
const MIN_EARLIER_BUDGET = 80
const MIN_FILES_BUDGET = 80
const MAX_DONE_WHEN_CHARS = 600
const MAX_TRACKED_SESSIONS = 1_024
const MAX_PENDING_COMPACTIONS = 512
const MAX_CACHED_MODEL_WINDOWS = 256
export const ANCHOR_TASK_STALE_STEP_THRESHOLD = 8
const MAX_TASK_ITEM_CHARS = 48
const MAX_ACTIVE_FILES = 4
const MAX_FILE_LABEL_CHARS = 36

interface SessionEventLike {
  readonly type?: unknown
  readonly data?: unknown
}

interface AgentLike {
  readonly id?: unknown
  readonly session?: {
    readonly header?: { readonly parentSession?: unknown }
    readonly events?: readonly SessionEventLike[]
    snapshotEvents?(): readonly SessionEventLike[]
  }
}

interface PreStepPayloadLike {
  readonly agent?: AgentLike
  readonly messages?: readonly unknown[]
  readonly turn?: unknown
  readonly step?: unknown
  readonly signal?: { readonly aborted?: boolean }
  readonly modelSelection?: unknown
}

interface PreStepDecisionLike {
  readonly kind?: string
  readonly messages?: readonly unknown[]
  readonly [key: string]: unknown
}

interface ToolExecutionLike {
  readonly name?: unknown
  readonly arguments?: unknown
  readonly agent?: unknown
  readonly parent?: unknown
}

interface ToolExecutionResultLike {
  readonly isError?: unknown
}

export interface AnchorSessionState {
  goals: GoalLedger
  stepsInTurn: number
  lastAnchoredStep: number
  crossedWatermarkIndex: number
  lastCrossedWatermarkTokens: number
  lastWatermarksKey: string
  periodicAnchorsInEpoch: number
  lastAnchorFingerprint: string | undefined
  activeFiles: string[]
  taskLine: string
  taskLineAgeSteps: number
  modelHandoffPending: boolean
  lastModelSwitchNotice: string | undefined
  compactionAnchorPending: boolean
  lastEffort: string | undefined
  lastEffortWarnedTransition: string | undefined
  observedChars: number
  lastReportedPromptTokens: number | undefined
  observedCharsAtReport: number
}

/** 跨 V4.1 Flash 与开源模型共享的会话状态账本，确保中途换模型时不丢失待办老化与交接状态。 */
export interface StateAnchorSessionStore {
  readonly states: WeakMap<object, AnchorSessionState>
  readonly statesBySessionId: Map<string, AnchorSessionState>
  readonly pendingCompactions: Set<string>
  readonly modelWindowCache: Map<string, number>
  readonly modelWindowInFlight: Set<string>
  readonly observedStreams: WeakSet<object>
  readonly compactionEvents: WeakSet<object>
  deleteSession(sessionId: string): void
  clear(): void
}

export function createStateAnchorSessionStore(): StateAnchorSessionStore {
  const statesBySessionId = new Map<string, AnchorSessionState>()
  const pendingCompactions = new Set<string>()
  const modelWindowCache = new Map<string, number>()
  const modelWindowInFlight = new Set<string>()
  return {
    states: new WeakMap<object, AnchorSessionState>(),
    statesBySessionId,
    pendingCompactions,
    modelWindowCache,
    modelWindowInFlight,
    observedStreams: new WeakSet<object>(),
    compactionEvents: new WeakSet<object>(),
    deleteSession(sessionId: string): void {
      if (typeof sessionId !== 'string' || sessionId === '') return
      statesBySessionId.delete(sessionId)
      pendingCompactions.delete(sessionId)
    },
    clear(): void {
      statesBySessionId.clear()
      pendingCompactions.clear()
      modelWindowCache.clear()
      modelWindowInFlight.clear()
    },
  }
}

export interface StateAnchorOptions extends ModelScaffoldingOptions {
  readonly generationOf?: FlashGenerationResolver | undefined
  readonly resolveReservedOutputTokens?: (agent: unknown, route: ScopeRoute) => number | undefined
  readonly enabled?: () => boolean
  readonly mode?: StateAnchorOption
  readonly stepInterval?: number
  readonly minPeriodicTokens?: number
  readonly contextWatermarks?: readonly number[]
  readonly consecutiveErrorThreshold?: number
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
  readonly resolveContextWindow?: (agent: unknown, route: ScopeRoute) => number | undefined
  readonly sessionStore?: StateAnchorSessionStore
  readonly goalSummary?: GoalSummaryLookup
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

function sanitizeWatermarks(values: readonly number[]): readonly number[] {
  const out: number[] = []
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    const rounded = Math.floor(value)
    if (out.length === 0 || rounded > out[out.length - 1]!) out.push(rounded)
  }
  return out
}

function truncateUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = Math.max(0, maxChars - 3)
  while (end > 0 && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1
  return text.slice(0, end).trimEnd() + '...'
}

function createSessionState(): AnchorSessionState {
  return {
    goals: createGoalLedger(),
    stepsInTurn: 0,
    lastAnchoredStep: 0,
    crossedWatermarkIndex: -1,
    lastCrossedWatermarkTokens: 0,
    lastWatermarksKey: '',
    periodicAnchorsInEpoch: 0,
    lastAnchorFingerprint: undefined,
    activeFiles: [],
    taskLine: '',
    taskLineAgeSteps: 0,
    modelHandoffPending: false,
    lastModelSwitchNotice: undefined,
    compactionAnchorPending: false,
    lastEffort: undefined,
    lastEffortWarnedTransition: undefined,
    observedChars: 0,
    lastReportedPromptTokens: undefined,
    observedCharsAtReport: 0,
  }
}

function resetStateAfterCompaction(state: AnchorSessionState, reanchor: boolean): void {
  state.compactionAnchorPending = reanchor
  state.observedChars = 0
  state.lastReportedPromptTokens = undefined
  state.observedCharsAtReport = 0
  state.crossedWatermarkIndex = -1
  state.lastCrossedWatermarkTokens = 0
  state.periodicAnchorsInEpoch = 0
  state.lastAnchorFingerprint = undefined
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next()
    if (oldest.done === true) break
    map.delete(oldest.value)
  }
}

function addBoundedSet<T>(set: Set<T>, value: T, maxSize: number): void {
  set.delete(value)
  set.add(value)
  while (set.size > maxSize) {
    const oldest = set.values().next()
    if (oldest.done === true) break
    set.delete(oldest.value)
  }
}

function readInlineContextWindow(agent: unknown, modelSelection?: unknown): number | undefined {
  const pick = (candidate: unknown): number | undefined =>
    isRecord(candidate)
      ? (isRecord(candidate.context) ? positiveInt(candidate.context.contextWindow) : undefined) ?? positiveInt(candidate.contextWindow)
      : undefined
  const direct = pick(modelSelection)
  if (direct !== undefined) return direct
  if (!isRecord(agent)) return undefined
  const modelService = agent['model']
  if (isRecord(modelService) && typeof modelService['current'] === 'function') {
    try {
      const fromCurrent = pick((modelService['current'] as () => unknown).call(modelService))
      if (fromCurrent !== undefined) return fromCurrent
    } catch {
    }
  }
  const session = agent['session']
  if (isRecord(session)) {
    const requestHeader = session['requestHeader']
    if (typeof requestHeader === 'function') {
      try {
        const header = (requestHeader as () => unknown).call(session)
        if (isRecord(header)) {
          const fromHeader = pick(header['config'])
          if (fromHeader !== undefined) return fromHeader
        }
      } catch {
      }
    }
    const fromSession = pick(session)
    if (fromSession !== undefined) return fromSession
  }
  return pick(agent['options']) ?? pick(agent['config']) ?? pick(agent)
}

function resolveCachedModelWindow(
  host: RuntimeEventHost | undefined,
  store: StateAnchorSessionStore,
  route: ScopeRoute,
): number | undefined {
  if (route.provider === undefined || route.model === undefined) return undefined
  const key = `${route.provider.trim().toLowerCase()}\0${route.model.trim()}`
  const cached = store.modelWindowCache.get(key)
  if (cached !== undefined) return cached
  if (store.modelWindowInFlight.has(key) || typeof host?.get !== 'function') return undefined
  let llm: unknown
  try {
    llm = host.get('llm')
  } catch {
    return undefined
  }
  if (!isRecord(llm) || typeof llm['resolveModelInfo'] !== 'function') return undefined
  store.modelWindowInFlight.add(key)
  try {
    const pending = (llm['resolveModelInfo'] as (provider: string, model: string) => unknown)(route.provider, route.model)
    void Promise.resolve(pending)
      .then((info) => {
        if (!isRecord(info)) return
        const win = (isRecord(info.context) ? positiveInt(info.context.contextWindow) : undefined)
          ?? positiveInt(info.contextWindow)
        if (win !== undefined) setBoundedMap(store.modelWindowCache, key, win, MAX_CACHED_MODEL_WINDOWS)
      })
      .catch(() => undefined)
      .finally(() => {
        store.modelWindowInFlight.delete(key)
      })
  } catch {
    store.modelWindowInFlight.delete(key)
  }
  return undefined
}

function promptTokensFromUsage(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined
  const input = nonNegativeInt(usage['inputTokens']) ?? 0
  const cacheRead = nonNegativeInt(usage['cacheReadTokens']) ?? 0
  const cacheWrite = nonNegativeInt(usage['cacheWriteTokens']) ?? 0
  const total = input + cacheRead + cacheWrite
  return total > 0 ? total : undefined
}

/** 把 `TodoItem[]` 归纳成完成数、进行中与下一项的紧凑行。 */
export function summarizeTodoItems(rawTodos: readonly unknown[]): string {
  const todos = rawTodos.filter(isRecord)
  if (todos.length === 0) return ''
  const label = (todo: Record<string, unknown>): string => {
    const text = typeof todo['content'] === 'string' ? todo['content'].replace(/\s+/g, ' ').trim() : ''
    return text.length <= MAX_TASK_ITEM_CHARS ? text : text.slice(0, MAX_TASK_ITEM_CHARS - 3).trimEnd() + '...'
  }
  const done = todos.filter(todo => todo['status'] === 'completed').length
  const now = todos.find(todo => todo['status'] === 'in_progress')
  const pending = todos.find(todo => todo['status'] === 'pending')
  const parts = [`${done}/${todos.length} done`]
  if (now !== undefined && label(now).length > 0) parts.push(`NOW: ${label(now)}`)
  if (pending !== undefined && label(pending).length > 0) parts.push(`NEXT: ${label(pending)}`)
  return parts.join(' | ')
}

export function hasOpenTaskLine(taskLine: string): boolean {
  const match = /^(\d+)\/(\d+)\s+done/.exec(taskLine)
  if (match === null) return taskLine.length > 0
  return Number(match[1]) < Number(match[2])
}

/** 把 `todo_write` 参数归纳成完成数、进行中与下一项的紧凑行。 */
export function summarizeTodos(args: unknown): string | undefined {
  if (!isRecord(args) || !Array.isArray(args['todos'])) return undefined
  return summarizeTodoItems(args['todos'])
}

/**
 * 从持久化 `todos` / `todoReminder` 投影或历史 `todo/write` 事件恢复任务进度；两者都
 * 没有时返回 undefined，让调用方保留内存态并兼容旧代宿主。
 */
export function readSessionTaskLine(ctx: unknown, agent: unknown): string | undefined {
  if (!isRecord(agent) || !isRecord(agent['session'])) return undefined
  const session = agent['session']
  if (isRecord(ctx) && typeof ctx['get'] === 'function') {
    let projections: unknown
    try {
      projections = (ctx['get'] as (name: string) => unknown).call(ctx, 'sessionProjections')
    } catch {
      projections = undefined
    }
    if (isRecord(projections) && typeof projections['stateOf'] === 'function') {
      const stateOf = projections['stateOf'] as (target: unknown, key: string) => unknown
      try {
        const currentTodos = stateOf.call(projections, session, 'todos')
        if (Array.isArray(currentTodos)) return summarizeTodoItems(currentTodos)
      } catch {
      }
      try {
        const reminder = stateOf.call(projections, session, 'todoReminder')
        if (isRecord(reminder) && Array.isArray(reminder['unfinishedTodos']) && reminder['unfinishedTodos'].length > 0) {
          return summarizeTodoItems(reminder['unfinishedTodos'])
        }
      } catch {
      }
    }
  }
  const sessionLike = session as { events?: readonly SessionEventLike[]; snapshotEvents?: () => readonly SessionEventLike[] }
  let events: readonly SessionEventLike[] | undefined
  if (Array.isArray(sessionLike.events)) {
    events = sessionLike.events
  } else if (typeof sessionLike.snapshotEvents === 'function') {
    try {
      const snap = sessionLike.snapshotEvents()
      if (Array.isArray(snap)) events = snap
    } catch {
      events = undefined
    }
  }
  if (events !== undefined) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'todo/write') continue
      if (isRecord(event.data) && Array.isArray(event.data['todos'])) {
        return summarizeTodoItems(event.data['todos'])
      }
    }
  }
  return undefined
}

function shortFileLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim()
  if (normalized.length <= MAX_FILE_LABEL_CHARS) return normalized
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join('/')
    if (tail.length <= MAX_FILE_LABEL_CHARS) return '.../' + tail
  }
  return '...' + normalized.slice(-(MAX_FILE_LABEL_CHARS - 3))
}

function safeFileLabel(path: unknown): string | undefined {
  if (typeof path !== 'string' || path.length > 4096 || !path.trim()
    || /[\u0000-\u001f]|:\/\//.test(path)) return undefined
  return shortFileLabel(path)
}

function extractTargetFile(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined
  for (const key of ['path', 'file_path', 'filePath', 'target', 'file', 'AbsolutePath', 'Path']) {
    const label = safeFileLabel(args[key])
    if (label) return label
  }
  return undefined
}

function recordActiveFile(state: AnchorSessionState, file: string): void {
  const existing = state.activeFiles.indexOf(file)
  if (existing >= 0) state.activeFiles.splice(existing, 1)
  state.activeFiles.push(file)
  if (state.activeFiles.length > MAX_ACTIVE_FILES) {
    state.activeFiles.splice(0, state.activeFiles.length - MAX_ACTIVE_FILES)
  }
}

/** 宿主只在 provider/model 真正切换时注入这条 notice；仅改 effort 不会命中。 */
export function modelSwitchNoticeText(message: unknown): string | undefined {
  if (!isRecord(message) || !isRecord(message['source'])) return undefined
  const source = message['source']
  if (source['kind'] !== 'model-selection' || source['form'] !== 'notice') return undefined
  const text = messageText(message['content']).replace(/\s+/g, ' ').trim()
  return text.length > 0 ? text : undefined
}

export function defaultEstimateContextTokens(
  agent: unknown,
  observedChars: number,
  options?: { readonly skipDshPressure?: boolean },
): number {
  const dshPressure = options?.skipDshPressure ? undefined : readDshContextPressure(agent)
  if (typeof dshPressure?.contextTokens === 'number' && dshPressure.contextTokens > 0) {
    return dshPressure.contextTokens
  }
  let chars = Number.isFinite(observedChars) && observedChars > 0 ? observedChars : 0
  if (isRecord(agent) && isRecord(agent['session'])) {
    const session = agent['session'] as {
      deriveMessages?: () => readonly { content?: unknown }[]
      events?: readonly SessionEventLike[]
      snapshotEvents?: () => readonly SessionEventLike[]
    }
    if (typeof session.deriveMessages === 'function') {
      try {
        const derived = session.deriveMessages()
        if (Array.isArray(derived)) {
          let derivedChars = 0
          for (const message of derived) {
            const content = message?.content
            if (typeof content === 'string') {
              derivedChars += content.length
            } else if (Array.isArray(content)) {
              for (const block of content) {
                if (!isRecord(block)) continue
                if (typeof block['text'] === 'string') derivedChars += block['text'].length
                else if (typeof block['arguments'] === 'string') derivedChars += block['arguments'].length
              }
            }
          }
          return estimateContextTokensFromChars(Math.max(chars, derivedChars))
        }
      } catch {
        // Fall back to event-log estimation if deriveMessages throws on an older host.
      }
    }
    let events: readonly SessionEventLike[] | undefined
    if (Array.isArray(session.events)) {
      events = session.events
    } else if (typeof session.snapshotEvents === 'function') {
      try {
        const snap = session.snapshotEvents()
        if (Array.isArray(snap)) events = snap
      } catch {
        events = undefined
      }
    }
    if (events !== undefined && events.length > 0) {
      // 压缩前的旧事件已被摘要替换，仅从最近一次 compaction/end 开始估算当前上下文。
      let startIndex = 0
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.type === 'compaction/end') {
          startIndex = i
          break
        }
      }
      let eventChars = 0
      for (let i = startIndex; i < events.length; i += 1) {
        const event = events[i]
        const data = event?.data
        if (!isRecord(data)) continue
        if (event?.type === 'compaction/end') {
          if (typeof data['summary'] === 'string') eventChars += data['summary'].length
          continue
        }
        const msg = isRecord(data['message']) ? data['message'] : data
        const content = msg['content']
        if (typeof content === 'string') {
          eventChars += content.length
        } else if (Array.isArray(content)) {
          for (const block of content) {
            if (!isRecord(block)) continue
            if (typeof block['text'] === 'string') eventChars += block['text'].length
            else if (typeof block['arguments'] === 'string') eventChars += block['arguments'].length
          }
        }
      }
      if (eventChars > chars) chars = eventChars
    }
  }
  return estimateContextTokensFromChars(chars)
}

// 混合代码与中英文按 3.5 字符约 1 token 估算；只用于即将进入模型上下文的文本。
export function estimateContextTokensFromChars(chars: number): number {
  return Number.isFinite(chars) && chars > 0 ? Math.floor(chars / 3.5) : 0
}

function formatApproxTokens(tokens: number): string {
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`
  return String(tokens)
}

export type StateAnchorTrigger = 'periodic' | 'watermark' | 'compaction' | 'consecutive-errors'

/** 渲染不可变完成条件；每条保持完整，超限只标记数量而不静默截断。 */
export function renderDoneWhenBlock(conditions: readonly string[]): string[] {
  if (conditions.length === 0) return []
  const header = 'DONE-WHEN (task-stated):'
  const lines = [header]
  let used = header.length
  let omitted = 0
  for (const condition of conditions) {
    const line = `- ${condition}`
    if (used + line.length + 1 > MAX_DONE_WHEN_CHARS) {
      omitted += 1
      continue
    }
    lines.push(line)
    used += line.length + 1
  }
  if (omitted > 0) lines.push(`- +${omitted} more in the original task request`)
  return lines
}

/**
 * 渲染紧凑锚点：头部、ALERT、GOAL、RULE 始终保留；剩余空间依次给 TASKS、EARLIER，
 * 再按新到旧给 FILES。DONE-WHEN 使用独立预算并放到 RULE 前，靠近请求尾部。
 */
export function renderStateAnchorText(input: {
  readonly step: number
  readonly reason: StateAnchorTrigger
  readonly goal: string
  /** 任务明确写出的完成条件；独立于 GOAL 正文，不参与普通摘要预算。 */
  readonly doneWhen?: readonly string[] | undefined
  /** V4.1 Flash：把 DONE-WHEN 与 RULE 放到锚点尾部。 */
  readonly tailPack?: boolean | undefined
  readonly earlierGoal?: string | undefined
  readonly tasks?: string | undefined
  /** 未完成任务连续未变化的步数；达到阈值时前置 STALE 提示。 */
  readonly taskStaleSteps?: number | undefined
  /** 换模型后的首个锚点：由新模型核对并更新一次过期待办。 */
  readonly taskHandoff?: boolean | undefined
  readonly activeFiles: readonly string[]
  readonly consecutiveErrors: number
  readonly lastErrorTool?: string | undefined
  readonly prefix?: string | undefined
  readonly modelLabel?: string | undefined
  readonly goalMerged?: boolean | undefined
  readonly ruleLine?: string | undefined
}): string {
  // 水位 token 只用于内部触发；渲染给模型会被误读成剩余预算或上下文上限。
  const header = `${input.prefix ?? DEEPSEEK_V41_FLASH_ANCHOR_PREFIX}${input.modelLabel === undefined ? '' : ` | model=${input.modelLabel}`} | step=${input.step} | trigger=${input.reason}]`
  const isLongGoal = input.goal.length > LONG_GOAL_THRESHOLD
  const renderedGoal = isLongGoal ? truncateUtf16Safe(input.goal, MAX_GOAL_RENDER_CHARS) : input.goal
  const goalLine = renderedGoal.length > 0
    ? `${input.goalMerged === true ? 'GOAL (later parts override earlier)' : 'GOAL'}: ${renderedGoal}`
    : undefined
  const toolLabel = input.lastErrorTool ? ` (${input.lastErrorTool})` : ''
  const alertLine = input.reason === 'consecutive-errors'
    ? `ALERT: ${input.consecutiveErrors} consecutive tool failures${toolLabel}. Do NOT retry the same approach; switch to minimal verification or inspect the root definition.`
    : undefined
  const hasTasks = input.tasks !== undefined && input.tasks.length > 0
  const earlier = !hasTasks && input.earlierGoal !== undefined ? input.earlierGoal : ''
  const doneWhen = renderDoneWhenBlock(input.doneWhen ?? [])
  const ruleLine = input.ruleLine === undefined
    ? (earlier.length > 0
      ? `RULE: GOAL refines EARLIER; keep EARLIER objectives unless explicitly cancelled; continue from TASKS/NOW${doneWhen.length > 0 ? '; verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check' : ''}.`
      : `RULE: GOAL is the latest request; later parts override earlier; verify via tools/PTC; continue from TASKS/NOW${doneWhen.length > 0 ? '; verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check' : ''}.`)
    : earlier.length > 0 && !input.ruleLine.includes('EARLIER')
      ? `${input.ruleLine} GOAL refines EARLIER; keep EARLIER objectives unless explicitly cancelled.`
      : input.ruleLine

  const fixed = [header, goalLine, alertLine, ruleLine].filter((line): line is string => line !== undefined)
  const baseRemaining = MAX_ANCHOR_CHARS - fixed.reduce((sum, line) => sum + line.length + 1, 0)
  // 普通短目标维持 640 总上限；长编号目标独立承载并为待办/交接与活动文件保留保底空间。
  const reservedFiles = isLongGoal && input.activeFiles.length > 0 ? MIN_FILES_BUDGET : 0
  const longGoalFloor = (hasTasks ? MIN_TASKS_BUDGET : 0)
    + (earlier.length > 0 ? MIN_EARLIER_BUDGET : 0)
    + reservedFiles
  let remaining = isLongGoal ? Math.max(baseRemaining, longGoalFloor) : baseRemaining

  let tasksLine: string | undefined
  if (input.tasks !== undefined && input.tasks.length > 0) {
    const taskBudget = isLongGoal ? Math.max(0, remaining - reservedFiles) : remaining
    const handoff = input.taskHandoff === true && hasOpenTaskLine(input.tasks)
      ? 'HANDOFF: verify/update TASKS once after model change'
      : ''
    const stale = input.taskStaleSteps !== undefined
      && input.taskStaleSteps >= ANCHOR_TASK_STALE_STEP_THRESHOLD
      && hasOpenTaskLine(input.tasks)
      ? `STALE ${String(input.taskStaleSteps)} steps; handle/update`
      : ''
    const rest = [stale, input.tasks].filter(part => part.length > 0).join(' | ')
    const details = [handoff, rest].filter(part => part.length > 0).join(' | ')
    const full = `TASKS: ${details}`
    if (full.length + 1 <= taskBudget) tasksLine = full
    else if (handoff.length > 0 && `TASKS: ${handoff}`.length + 1 <= taskBudget) {
      // 交接指令不可截断；空间不足时只压缩后续 STALE 与进度详情。
      const required = `TASKS: ${handoff}`
      const detailBudget = taskBudget - 1 - required.length - 3 - 3
      tasksLine = detailBudget >= 8
        ? `${required} | ${truncateUtf16Safe(rest, detailBudget + 3)}`
        : required
    }
    else if (taskBudget - 1 >= 'TASKS: '.length + 8) tasksLine = truncateUtf16Safe(full, taskBudget - 1)
    if (tasksLine !== undefined) remaining -= tasksLine.length + 1
  }

  let earlierLine: string | undefined
  if (earlier.length > 0) {
    const earlierBudget = isLongGoal ? Math.max(0, remaining - reservedFiles) : remaining
    const prefix = 'EARLIER (context only): '
    const full = `${prefix}${earlier}`
    if (full.length + 1 <= earlierBudget) earlierLine = full
    else if (earlierBudget - 1 >= prefix.length + 8) earlierLine = truncateUtf16Safe(full, earlierBudget - 1)
    if (earlierLine !== undefined) remaining -= earlierLine.length + 1
  }

  let filesLine: string | undefined
  const kept: string[] = []
  for (let i = input.activeFiles.length - 1; i >= 0; i -= 1) {
    const candidate = `FILES: ${[input.activeFiles[i]!, ...kept].join(', ')}`
    if (candidate.length + 1 > remaining) break
    kept.unshift(input.activeFiles[i]!)
    filesLine = candidate
  }

  const lines = [header]
  if (goalLine !== undefined) lines.push(goalLine)
  if (input.tailPack !== true) lines.push(...doneWhen)
  if (tasksLine !== undefined) lines.push(tasksLine)
  if (earlierLine !== undefined) lines.push(earlierLine)
  if (filesLine !== undefined) lines.push(filesLine)
  if (alertLine !== undefined) lines.push(alertLine)
  if (input.tailPack === true) lines.push(...doneWhen)
  lines.push(ruleLine)
  return lines.join('\n')
}

function createAnchorMessage(text: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary('DeepSeek V4.1 Flash long-horizon state anchor'),
    },
  })
}

export interface StateAnchorScopeMatch<TData> {
  readonly route: ScopeRoute
  readonly mode?: Exclude<StateAnchorMode, 'off'>
  readonly stepInterval: number
  readonly minPeriodicTokens: number
  readonly watermarks: readonly number[]
  readonly data: TData
}

export interface StateAnchorCoreConfig<TData> extends ModelScaffoldingOptions {
  readonly enabled?: () => boolean
  readonly estimateContextTokens?: (agent: unknown, observedChars: number) => number
  readonly resolveContextWindow?: (agent: unknown, route: ScopeRoute) => number | undefined
  readonly sessionStore?: StateAnchorSessionStore
  readonly goalSummary?: GoalSummaryLookup
  readonly sourceKind: string
  readonly subscribeCompaction?: boolean
  readonly stateAnchorMode?: StateAnchorOption | undefined
  readonly matchScope: (
    agent: unknown,
    modelSelection: unknown,
    contextWindow: number | undefined,
  ) => StateAnchorScopeMatch<TData> | undefined
  readonly sessionIdOnDispose?: (agent: unknown) => string | undefined
  readonly onObservedTokens?: (state: AnchorSessionState, route: ScopeRoute, approxTokens: number, host: RuntimeEventHost | undefined) => void
  readonly renderAnchor: (input: {
    readonly state: AnchorSessionState
    readonly trigger: StateAnchorTrigger
    readonly goal: string
    readonly doneWhen: readonly string[]
    readonly taskStaleSteps: number
    readonly taskHandoff: boolean
    readonly data: TData
  }) => string
  readonly createMessage: (text: string, data: TData) => unknown
}

/** Shared append-only state-anchor loop parameterized by model-family scope and renderer. */
export function installStateAnchorCore<TData>(
  ctx: unknown,
  config: StateAnchorCoreConfig<TData>,
): () => void {
  const host = asRuntimeEventHost(ctx)
  const customEstimator = config.estimateContextTokens
  const ownsStore = config.sessionStore === undefined
  const store = config.sessionStore ?? createStateAnchorSessionStore()
  let disposed = false

  const stateFor = (agent: unknown, sessionId?: string): AnchorSessionState | undefined => {
    if (sessionId !== undefined) {
      let existing = store.statesBySessionId.get(sessionId)
      if (existing === undefined) {
        existing = createSessionState()
        if (store.pendingCompactions.delete(sessionId)) existing.compactionAnchorPending = true
        setBoundedMap(store.statesBySessionId, sessionId, existing, MAX_TRACKED_SESSIONS)
      }
      if (typeof agent === 'object' && agent !== null) store.states.set(agent, existing)
      return existing
    }
    if (typeof agent !== 'object' || agent === null) return undefined
    let existing = store.states.get(agent)
    if (existing === undefined) {
      existing = createSessionState()
      store.states.set(agent, existing)
    }
    return existing
  }

  const contextWindowFor = (agent: unknown, modelSelection: unknown): number | undefined => {
    const route = readScopeRoute(agent, modelSelection)
    const fromOverride = config.resolveContextWindow !== undefined
      ? positiveInt(config.resolveContextWindow(agent, route))
      : undefined
    return fromOverride
      ?? readInlineContextWindow(agent, modelSelection)
      ?? (config.resolveContextWindow ? undefined : resolveCachedModelWindow(host, store, route))
  }

  const approxTokensFor = (agent: unknown, state: AnchorSessionState): number => {
    if (customEstimator !== undefined) return Math.max(0, customEstimator(agent, state.observedChars))
    const dshPressure = readDshContextPressure(agent)
    if (dshPressure?.contextTokens !== undefined) return dshPressure.contextTokens
    if (state.lastReportedPromptTokens !== undefined) {
      const deltaChars = Math.max(0, state.observedChars - state.observedCharsAtReport)
      return state.lastReportedPromptTokens + Math.floor(deltaChars / 3.5)
    }
    return defaultEstimateContextTokens(agent, state.observedChars)
  }

  const onPreStep = async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    if (disposed || decision === undefined || decision.kind === 'reject') return decision
    if (payload?.signal?.aborted === true || !isRuntimeHookEnabled(config.enabled)) return decision

    const effectiveWindow = contextWindowFor(payload?.agent, payload?.modelSelection)
    const matched = config.matchScope(payload?.agent, payload?.modelSelection, effectiveWindow)
    if (matched === undefined) return decision

    const { route, stepInterval, minPeriodicTokens, watermarks: rawWatermarks, data } = matched
    const mode = matched.mode ?? 'full'
    const safeStepInterval = positiveInt(stepInterval) ?? 1
    const safeMinPeriodicTokens = nonNegativeInt(minPeriodicTokens) ?? 0
    const watermarks = sanitizeWatermarks(rawWatermarks)
    const state = stateFor(payload?.agent, route.sessionId)
    if (state === undefined) return decision

    const incoming = Array.isArray(decision.messages)
      ? decision.messages
      : Array.isArray(payload?.messages)
        ? payload.messages
        : []

    for (const msg of incoming) {
      if (isRecord(msg)) state.observedChars += messageText(msg['content']).length
      const notice = modelSwitchNoticeText(msg)
      if (notice !== undefined && notice !== state.lastModelSwitchNotice) {
        state.lastModelSwitchNotice = notice
        state.modelHandoffPending = true
      }
    }

    const approxTokens = approxTokensFor(payload?.agent, state)
    config.onObservedTokens?.(state, route, approxTokens, host)

    // 只有真人或上级代理消息能改写目标；“继续”这类短句保留原目标但开启新回合。
    const currentTurn = typeof payload?.turn === 'number' ? payload.turn : undefined
    if (absorbGoalMessages(state.goals, incoming, currentTurn)) {
      state.stepsInTurn = 0
      state.lastAnchoredStep = 0
      state.periodicAnchorsInEpoch = 0
      state.lastAnchorFingerprint = undefined
      return decision
    }

    state.stepsInTurn += 1

    // 尚未捕获目标时（例如中途接管会话），从历史事件补抓最近一条可作目标的消息。
    if (currentGoal(state.goals).length === 0 && isRecord(payload?.agent) && isRecord(payload.agent.session)) {
      const session = payload.agent.session
      let events: readonly SessionEventLike[] | undefined
      if (Array.isArray(session.events)) events = session.events
      else if (typeof session.snapshotEvents === 'function') {
        try { events = session.snapshotEvents() } catch { events = undefined }
      }
      if (events !== undefined) {
        const parentSession = isRecord(session.header) ? session.header['parentSession'] : undefined
        recoverGoalFromEvents(state.goals, events, currentTurn, { allowAgent: typeof parentSession === 'string' && parentSession.length > 0 })
      }
    }

    const projectedTasks = readSessionTaskLine(host, payload?.agent)
    if (projectedTasks !== undefined && projectedTasks !== state.taskLine) {
      state.taskLine = projectedTasks
      state.taskLineAgeSteps = 0
    } else if (hasOpenTaskLine(state.taskLine)) {
      // 任务行没有变化才计入老化；任何实际更新都会清零。
      state.taskLineAgeSteps += 1
    }
    const hasOpenTasks = hasOpenTaskLine(state.taskLine)

    // 窗口变化（换模型或目录窗口就绪）时按已跨过的最高水位 token 重新对齐序号。
    const watermarksKey = watermarks.join(',')
    if (watermarksKey !== state.lastWatermarksKey) {
      state.lastWatermarksKey = watermarksKey
      let aligned = -1
      for (let i = 0; i < watermarks.length; i += 1) {
        if (watermarks[i]! <= state.lastCrossedWatermarkTokens) aligned = i
      }
      state.crossedWatermarkIndex = aligned
    }

    const goalSource = currentGoalSource(state.goals)
    const summaryService = config.goalSummary && config.scaffoldingMode?.() === 'full' ? config.goalSummary : undefined
    const summary = summaryService?.lookup(goalSource, route)
    const goal = summary ?? currentGoal(state.goals)
    const doneWhen = currentDoneWhen(state.goals)
    const fingerprint = `${goal}\0${doneWhen.join('\x01')}\0${state.taskLine}\0${state.activeFiles.join('\x01')}`
    const taskHandoffDue = state.modelHandoffPending
      && hasOpenTasks
      && state.taskLineAgeSteps >= ANCHOR_TASK_STALE_STEP_THRESHOLD

    // 触发优先级：压缩恢复 > 水位首次跨越 > 步数周期（recovery 模式跳过周期锚）。
    let trigger: StateAnchorTrigger | undefined
    let nextWatermarkIndex = state.crossedWatermarkIndex
    for (let i = state.crossedWatermarkIndex + 1; i < watermarks.length; i += 1) {
      if (approxTokens >= watermarks[i]!) nextWatermarkIndex = i
    }

    const activeStepInterval = taskHandoffDue
      ? safeStepInterval
      : effectivePeriodicInterval(
        safeStepInterval,
        state.periodicAnchorsInEpoch,
        state.lastAnchorFingerprint === fingerprint,
      )
    const stepsSinceAnchor = state.stepsInTurn - state.lastAnchoredStep
    const periodicEligible = approxTokens >= safeMinPeriodicTokens
      || hasOpenTasks
      || stepsSinceAnchor >= activeStepInterval * 2

    if (config.subscribeCompaction && state.compactionAnchorPending) {
      trigger = 'compaction'
      state.compactionAnchorPending = false
      if (nextWatermarkIndex > state.crossedWatermarkIndex) {
        state.crossedWatermarkIndex = nextWatermarkIndex
        state.lastCrossedWatermarkTokens = Math.max(state.lastCrossedWatermarkTokens, watermarks[nextWatermarkIndex]!)
      }
    } else if (nextWatermarkIndex > state.crossedWatermarkIndex) {
      trigger = 'watermark'
      state.crossedWatermarkIndex = nextWatermarkIndex
      state.lastCrossedWatermarkTokens = Math.max(state.lastCrossedWatermarkTokens, watermarks[nextWatermarkIndex]!)
    } else if (
      mode === 'full'
      && state.stepsInTurn >= activeStepInterval
      && stepsSinceAnchor >= activeStepInterval
      && periodicEligible
    ) {
      trigger = 'periodic'
    }

    if (trigger === undefined) return decision
    // 周期锚只是重申；既无目标也无任务时没有可重申的内容。
    if (trigger === 'periodic' && goal.length === 0 && doneWhen.length === 0 && state.taskLine.length === 0) return decision

    if (incoming.some(msg => isRecord(msg) && isRecord(msg['source']) && msg['source']['kind'] === config.sourceKind)) {
      return decision
    }

    // Only a delivered anchor whose deterministic goal lost detail can justify a later summary.
    if (summary === undefined && goalSource.length > goal.length) {
      summaryService?.request(route.sessionId, goalSource, route)
    }

    state.lastAnchoredStep = state.stepsInTurn
    state.lastAnchorFingerprint = fingerprint
    if (trigger === 'periodic') state.periodicAnchorsInEpoch += 1
    const text = config.renderAnchor({
      state,
      trigger,
      goal,
      doneWhen,
      taskStaleSteps: hasOpenTasks ? state.taskLineAgeSteps : 0,
      taskHandoff: taskHandoffDue,
      data,
    })
    // 交接提示只属于换模型后的首个锚点；重复 notice 不会再次触发。
    state.modelHandoffPending = false
    const existingMessages = Array.isArray(decision.messages) ? decision.messages : []
    return {
      ...decision,
      messages: [...existingMessages, config.createMessage(text, data)],
    }
  }

  const onPostExecute = async (
    exec: ToolExecutionLike,
    result: ToolExecutionResultLike,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const decision = await next()
    if (disposed || !isRuntimeHookEnabled(config.enabled)) return decision
    const matched = config.matchScope(exec?.agent, undefined, undefined)
    if (matched === undefined) return decision

    const state = stateFor(exec?.agent, matched.route.sessionId)
    if (state === undefined) return decision

    // Code Mode 中 `todo_write` 以嵌套调用出现，任务进度同样需要采集。
    const failed = result?.isError === true || (isRecord(decision) && decision['kind'] === 'block')
    if (!failed && exec?.name === 'todo_write') {
      const tasks = summarizeTodos(exec.arguments)
      if (tasks !== undefined) {
        if (tasks !== state.taskLine) state.taskLineAgeSteps = 0
        state.taskLine = tasks
      }
    }
    // A program wrapper has no target path. Recover only successful, explicit file operations inside it;
    // arbitrary child arguments (URLs, search roots, MCP payloads) are not working files.
    if (failed || !exec) return decision
    if (exec.name === 'apply_patch' && isRecord(exec.arguments) && typeof exec.arguments.input === 'string') {
      const input = exec.arguments.input
      const prefix = input.slice(0, 65_536)
      const patch = input.length === prefix.length ? prefix : prefix.slice(0, Math.max(0, prefix.lastIndexOf('\n')))
      for (const match of patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) {
        const path = safeFileLabel(match[1])
        if (path) recordActiveFile(state, path)
      }
    } else if (exec.parent === undefined || exec.name === 'read' || exec.name === 'edit' || exec.name === 'write') {
      const targetFile = extractTargetFile(exec.arguments)
      if (targetFile !== undefined) recordActiveFile(state, targetFile)
    }
    return decision
  }

  // 轻量旁路主对话流的真实 prompt token 用量；忽略带 purpose 的辅助请求。
  const onStream = (
    request: { readonly sessionId?: unknown; readonly purpose?: unknown } | undefined,
    next: () => AsyncIterable<{ readonly type?: unknown; readonly usage?: unknown }>,
  ): AsyncIterable<{ readonly type?: unknown; readonly usage?: unknown }> => {
    const stream = next()
    if (disposed || !isRuntimeHookEnabled(config.enabled) || !isRecord(request)) return stream
    if (request.purpose !== undefined) return stream
    const sessionId = typeof request.sessionId === 'string' && request.sessionId.length > 0
      ? request.sessionId
      : undefined
    if (sessionId === undefined || store.observedStreams.has(request)) return stream
    store.observedStreams.add(request)

    async function* observed(): AsyncIterable<{ readonly type?: unknown; readonly usage?: unknown }> {
      for await (const chunk of stream) {
        if (!disposed && isRecord(chunk) && chunk.type === 'usage') {
          const promptTokens = promptTokensFromUsage(chunk.usage)
          if (promptTokens !== undefined) {
            const state = store.statesBySessionId.get(sessionId!)
            if (state !== undefined) {
              state.lastReportedPromptTokens = promptTokens
              state.observedCharsAtReport = state.observedChars
            }
          }
        }
        yield chunk
      }
    }
    return observed()
  }

  const onAdaptersUpdated = (): void => {
    if (!disposed) store.modelWindowCache.clear()
  }

  const onDisposed = (payload: { readonly agent?: unknown } | undefined): void => {
    const sessionId = config.sessionIdOnDispose
      ? config.sessionIdOnDispose(payload?.agent)
      : config.matchScope(payload?.agent, undefined, undefined)?.route.sessionId
    if (sessionId !== undefined) {
      store.statesBySessionId.delete(sessionId)
      store.pendingCompactions.delete(sessionId)
    }
  }

  const offs: (((() => void) | undefined))[] = [
    subscribeRuntimeEvent(host, 'agent/pre-step', onPreStep as never),
    subscribeRuntimeEvent(host, 'tools/post-execute', onPostExecute as never),
    subscribeRuntimeEvent(host, 'llm/stream', onStream as never),
    subscribeRuntimeEvent(host, 'llm/adapters-updated', onAdaptersUpdated as never),
    subscribeRuntimeEvent(host, 'agent/disposed', onDisposed as never),
  ]
  if (config.subscribeCompaction) {
    // 压缩后历史被摘要替换：重置上下文计数与水位，并在下一步立即重申目标与任务状态。
    const onSessionEvent = (session: { readonly id?: unknown } | undefined, event: { readonly type?: unknown } | undefined): void => {
      if (disposed || event?.type !== 'compaction/end') return
      if (isRecord(event)) {
        if (store.compactionEvents.has(event)) return
        store.compactionEvents.add(event)
      }
      const id = session?.id
      if (typeof id !== 'string' || id.length === 0) return
      const state = store.statesBySessionId.get(id)
      // A compaction while reminders are off still resets pressure, but must not queue a later replay.
      const reanchor = readStateAnchorSetting(config.stateAnchorMode) !== 'off'
      if (state !== undefined) resetStateAfterCompaction(state, reanchor)
      else if (reanchor) addBoundedSet(store.pendingCompactions, id, MAX_PENDING_COMPACTIONS)
      else store.pendingCompactions.delete(id)
    }
    offs.push(subscribeRuntimeEvent(host, 'session/event', onSessionEvent as never))
  }

  return () => {
    if (disposed) return
    disposed = true
    disposeRuntimeSubscriptions(offs)
    if (ownsStore) store.clear()
  }
}

/** Scale enabled reminders to the usable pressure budget, preserving per-family ratios. */
export function anchorPressureWindow(
  agent: unknown, route: ScopeRoute, contextWindow: number,
  resolveReserved?: StateAnchorOptions['resolveReservedOutputTokens'],
): number {
  return resolveDshCompactionCeiling({
    contextWindow,
    reservedOutputTokens: resolveReserved?.(agent, route) ?? defaultResolveReservedOutputTokens(agent),
    ...readPressurePolicy(agent, route),
  }) ?? contextWindow
}

/** 安装仅对 V4.1 Flash 生效的状态锚与 Effort 缓存诊断器。 */
export function installDeepSeekV41FlashStateAnchor(
  ctx: unknown,
  options: StateAnchorOptions = {},
): () => void {
  const stepOverride = positiveInt(options.stepInterval)
  const minTokensOverride = nonNegativeInt(options.minPeriodicTokens)
  const watermarksOverride = options.contextWatermarks
  return installStateAnchorCore<undefined>(ctx, {
    enabled: options.enabled,
    estimateContextTokens: options.estimateContextTokens,
    resolveContextWindow: options.resolveContextWindow,
    sessionStore: options.sessionStore,
    goalSummary: options.goalSummary,
    scaffoldingMode: options.scaffoldingMode,
    sourceKind: DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
    subscribeCompaction: true,
    stateAnchorMode: options.mode,
    matchScope: (agent, modelSelection, contextWindow) => {
      const route = readScopeRoute(agent, modelSelection)
      if (!isDeepSeekV41Flash(route.model, route.provider)) return undefined
      if (!allowsModelGuidance(options, agent, route)) return undefined
      const setting = readStateAnchorSetting(options.mode)
      const mode = setting === 'auto' ? 'recovery' : setting
      if (mode === 'off') return undefined
      // A large request reservation can cause compaction before the last raw-window watermark.
      const usePressure = (options.generationOf ?? resolveDeepSeekFlashGeneration)(route) === '1214'
      const basis = usePressure && contextWindow !== undefined
        ? anchorPressureWindow(agent, route, contextWindow, options.resolveReservedOutputTokens)
        : contextWindow
      const schedule = basis !== undefined
        ? deriveAnchorSchedule(basis, ANCHOR_TIER_SPECS['v41-flash'])
        : DEFAULT_V41_SCHEDULE
      return {
        route,
        mode,
        stepInterval: stepOverride ?? schedule.stepInterval,
        minPeriodicTokens: minTokensOverride ?? schedule.minPeriodicTokens,
        watermarks: watermarksOverride ?? schedule.watermarks,
        data: undefined,
      }
    },
    sessionIdOnDispose: (agent) => readScopeRoute(agent).sessionId,
    onObservedTokens: (state, route, approxTokens, host) => {
      // 检测会话中途 reasoningEffort 变动引发的 50x 前缀缓存失效风险（仅告警，不拦截）。
      if (route.reasoningEffort === undefined) return
      if (
        state.lastEffort !== undefined
        && state.lastEffort !== route.reasoningEffort
        && approxTokens >= EFFORT_DRIFT_WARN_MIN_TOKENS
      ) {
        const transition = `${state.lastEffort}->${route.reasoningEffort}`
        if (state.lastEffortWarnedTransition !== transition) {
          state.lastEffortWarnedTransition = transition
          try {
            host?.logger?.warn?.(
              `[dsh-chatgpt-subscription] DeepSeek V4.1 Flash reasoningEffort changed (${transition}) `
              + `at ~${formatApproxTokens(approxTokens)} context tokens`
              + (route.sessionId ? ` (session ${route.sessionId})` : '')
              + '; changing effort mid-session rewrites the leading system prefix and invalidates the 50x KV prefix cache. '
              + 'Keep reasoningEffort static within one long session and route lower/higher effort work to subagents.',
            )
          } catch {
          }
        }
      }
      state.lastEffort = route.reasoningEffort
    },
    renderAnchor: ({ state, trigger, goal, doneWhen, taskStaleSteps, taskHandoff }) => renderStateAnchorText({
      step: state.stepsInTurn,
      reason: trigger,
      goal,
      doneWhen,
      tailPack: true,
      earlierGoal: earlierGoals(state.goals),
      tasks: state.taskLine,
      taskStaleSteps,
      taskHandoff,
      activeFiles: state.activeFiles,
      consecutiveErrors: 0,
    }),
    createMessage: (text) => createAnchorMessage(text),
  })
}
