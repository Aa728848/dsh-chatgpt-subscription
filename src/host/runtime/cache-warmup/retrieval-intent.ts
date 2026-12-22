// 只有最新真实用户消息明确要求定位、列举或搜索且无编辑审查意图时才投影；不确定一律 false。

import { evaluateSessionState, type SessionStateDefinitionCompat } from '../session-records.ts'

export const CACHE_WARMUP_RETRIEVAL_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'web_fetch',
  'grep',
  'glob',
])

interface SessionEventLike {
  readonly type?: unknown
  readonly data?: unknown
}

interface RetrievalAgentLike {
  readonly session?: unknown
  readonly ctx?: { get?(name: string): unknown }
}

interface RetrievalIntentState {
  readonly planModeActive: boolean
  readonly latestUserIntent: string | undefined
}

const SOURCE_WORK_INTENT = /(?:实现|修改|修复|编辑|重构|审查|评审|审计|检查|核对|验证|测试|诊断|全量|完整检查|fix|implement|edit|refactor|review|audit|verify|test|change|update|write|patch|diagnose)/i

// 只有明确代码审查/审计/逐行核对才强制整段原文；普通“检查/测试/验证/修改”不挡无损成员清单（原文仍在 ref 逐字节保留）。
const EXACT_EVIDENCE_INTENT = /(?:审查|评审|审计|逐行|逐字|代码走查|code review|review|audit|line[- ]by[- ]line)/i

const NAVIGATION_INTENT = /(?:定位|查找|搜索|列出|有哪些|哪里|何处|概览|导航|近期更新|locate|find|list|where|overview|search)/i

function sessionOf(agent: unknown): unknown {
  return typeof agent === 'object' && agent !== null
    ? (agent as RetrievalAgentLike).session
    : undefined
}

function messageText(data: unknown): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) {
    return data.map((entry) => messageText(entry)).filter((entry) => entry !== '').join('\n')
  }
  if (typeof data !== 'object' || data === null) return ''
  const record = data as Record<string, unknown>
  const direct = record.text
  if (typeof direct === 'string') return direct
  const content = record.content
  if (typeof content === 'string' || Array.isArray(content)) return messageText(content)
  const message = record.message
  if (message !== undefined && message !== data) return messageText(message)
  return ''
}

function isSyntheticUserMessage(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) return false
  const record = data as Record<string, unknown>
  const message = typeof record['message'] === 'object' && record['message'] !== null
    ? record['message'] as Record<string, unknown>
    : record
  const source = typeof message['source'] === 'object' && message['source'] !== null
    ? message['source'] as Record<string, unknown>
    : undefined
  if (source === undefined) return false
  const form = source['form']
  if (form === 'snapshot' || form === 'notice') return true
  // 任何显式非 'user' 的 source.kind（agent-instructions、skill-catalog、插件通知、文件上下文等）都不是真人意图；
  // 无 source 的旧事件仍按真人处理，与文件顶部约定一致。
  const kind = source['kind']
  return typeof kind === 'string' && kind !== 'user'
}

const INITIAL_RETRIEVAL_INTENT_STATE: RetrievalIntentState = {
  planModeActive: false,
  latestUserIntent: undefined,
}

const RETRIEVAL_INTENT_STATE: SessionStateDefinitionCompat<
  'dsh-chatgpt-subscription/retrieval-intent',
  RetrievalIntentState
> = {
  key: 'dsh-chatgpt-subscription/retrieval-intent',
  init: () => INITIAL_RETRIEVAL_INTENT_STATE,
  apply(state, rawEvent) {
    if (typeof rawEvent !== 'object' || rawEvent === null) return state
    const event = rawEvent as SessionEventLike
    if (event.type === 'plan/mode') {
      const data = typeof event.data === 'object' && event.data !== null
        ? event.data as Record<string, unknown>
        : undefined
      const active = data?.active === true
      return active === state.planModeActive ? state : { ...state, planModeActive: active }
    }
    if (event.type !== 'user/message' || isSyntheticUserMessage(event.data)) return state
    const rawText = messageText(event.data)
    // DSH 可能在真实用户请求后附系统提醒、运行时上下文、状态锚点与仓库指引；这些不是意图。
    const reminderAt = rawText.search(/<system-reminder\b|Current runtime context\.|Time sampled while preparing|\[V4\.1-Flash State Anchor|\[Open-Model State Anchor/)
    const text = (reminderAt < 0 ? rawText : rawText.slice(0, reminderAt)).trim()
    // DSH 会在真实请求后追加 reminder-only 的 user/message；保留先前的真实意图。
    if (text === '' || text === state.latestUserIntent) return state
    return { ...state, latestUserIntent: text }
  },
}

function retrievalIntentStateOf(agent: unknown): RetrievalIntentState {
  let sessionData: unknown
  try {
    sessionData = typeof agent === 'object' && agent !== null
      ? (agent as RetrievalAgentLike).ctx?.get?.('sessionData')
      : undefined
  } catch {
    sessionData = undefined
  }
  return evaluateSessionState(sessionOf(agent), RETRIEVAL_INTENT_STATE, sessionData)
}

export function cacheWarmupNavigationIntentOf(agent: unknown): boolean {
  const state = retrievalIntentStateOf(agent)
  if (state.planModeActive) return true
  const text = state.latestUserIntent
  if (text === undefined) return false
  if (SOURCE_WORK_INTENT.test(text)) return false
  return NAVIGATION_INTENT.test(text)
}

export function cacheWarmupExactEvidenceIntentOf(agent: unknown): boolean {
  const text = retrievalIntentStateOf(agent).latestUserIntent
  return text !== undefined && EXACT_EVIDENCE_INTENT.test(text)
}
