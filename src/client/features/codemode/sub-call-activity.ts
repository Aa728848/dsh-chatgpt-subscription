/** `code_run` 子调用活动概括与客户端会话事件读取，对齐 DSH `ui-tool` 的 `sub-call-activity`。 */

import { useCallback, useRef, useSyncExternalStore } from 'react'
import type { LocaleKey } from '../../providers/codex-chatgpt/locales.ts'

export type CodeRunSubCallActivity =
  | 'read'
  | 'search'
  | 'edit'
  | 'commands'
  | 'web'
  | 'agents'
  | 'plan'
  | 'questions'
  | 'tasks'
  | 'media'
  | 'skills'
  | 'deliverables'
  | 'plugins'
  | 'workflows'
  | 'discover'
  | 'messages'

const TOOL_ACTIVITY_MAP: Readonly<Record<string, CodeRunSubCallActivity>> = {
  read: 'read',
  read_image: 'read',
  cache_warmup_result: 'read',
  document_read: 'read',
  document_inspect: 'read',
  grep: 'search',
  glob: 'search',
  lsp: 'search',
  edit: 'edit',
  write: 'edit',
  apply_patch: 'edit',
  str_replace_editor: 'edit',
  document_edit: 'edit',
  document_write: 'edit',
  bash: 'commands',
  pwsh: 'commands',
  exec_command: 'commands',
  write_stdin: 'commands',
  run_code: 'commands',
  cua_run_code: 'commands',
  cua: 'commands',
  web_fetch: 'web',
  web_search: 'web',
  stagehand_act: 'web',
  stagehand_extract: 'web',
  stagehand_navigate: 'web',
  stagehand_observe: 'web',
  stagehand_screenshot: 'web',
  stagehand_tabs: 'web',
  subagent: 'agents',
  subagent_fork: 'agents',
  list_agents: 'agents',
  list_subagent_models: 'agents',
  send_message: 'agents',
  wait_agent: 'agents',
  interrupt_agent: 'agents',
  dispatch_ledger: 'agents',
  consult_advisor: 'agents',
  enter_plan_mode: 'plan',
  leave_plan_mode: 'plan',
  exit_plan_mode: 'plan',
  todo_write: 'plan',
  create_goal: 'plan',
  update_goal: 'plan',
  get_goal: 'plan',
  reverse_board: 'plan',
  team_task_create: 'plan',
  team_task_get: 'plan',
  team_task_update: 'plan',
  team_task_list: 'plan',
  timeline_pull: 'plan',
  timeline_read: 'plan',
  timeline_reply: 'plan',
  timeline_tasks: 'plan',
  timeline_tree: 'plan',
  ask_user_question: 'questions',
  request_user_input: 'questions',
  schedule_create: 'tasks',
  schedule_list: 'tasks',
  schedule_view: 'tasks',
  schedule_edit: 'tasks',
  schedule_delete: 'tasks',
  schedule_update: 'tasks',
  job_list: 'tasks',
  job_output: 'tasks',
  job_stop: 'tasks',
  progress_update: 'tasks',
  skill: 'skills',
  load_skill: 'skills',
  present: 'deliverables',
  workflow_run: 'workflows',
  ralph: 'workflows',
  code_tools_list: 'discover',
  code_tools_search: 'discover',
  code_tools_describe: 'discover',
  code_debug: 'discover',
  plugin_manager: 'plugins',
  plugin_market: 'plugins',
  cordis_define: 'plugins',
  cordis_run: 'plugins',
  cordis_stop: 'plugins',
  cordis_undefine: 'plugins',
  cordis_inspect: 'plugins',
  cordis_inspect_list: 'plugins',
  cordis_inspect_query: 'plugins',
  cordis_inspect_self: 'plugins',
  cordis_package_inspect: 'plugins',
  cordis_runtime_inspect: 'plugins',
  workflow: 'workflows',
  codex_images: 'media',
  kimi_understand_video: 'media',
  grok_generate_image: 'media',
  grok_generate_video: 'media',
  relayone_generate_image: 'media',
  relayone_generate_video: 'media',
  sub2api_generate_image: 'media',
  qwen_generate_image: 'media',
  qwen_generate_video: 'media',
  minimax_generate_image: 'media',
  minimax_search_images: 'media',
  minimax_reverse_image_search: 'media',
  minimax_list_voices: 'media',
  minimax_generate_speech: 'media',
  minimax_generate_music: 'media',
  minimax_understand_audio: 'media',
  minimax_transcribe_audio: 'media',
  minimax_understand_video: 'media',
  minimax_generate_video: 'media',
}

export const ACTIVITY_LOCALE_KEY: Readonly<Record<CodeRunSubCallActivity, LocaleKey>> = {
  read: 'codeRunActivityRead',
  search: 'codeRunActivitySearch',
  edit: 'codeRunActivityEdit',
  commands: 'codeRunActivityCommands',
  web: 'codeRunActivityWeb',
  agents: 'codeRunActivityAgents',
  plan: 'codeRunActivityPlan',
  questions: 'codeRunActivityQuestions',
  tasks: 'codeRunActivityTasks',
  media: 'codeRunActivityMedia',
  skills: 'codeRunActivitySkills',
  deliverables: 'codeRunActivityDeliverables',
  plugins: 'codeRunActivityPlugins',
  workflows: 'codeRunActivityWorkflows',
  discover: 'codeRunActivityDiscover',
  messages: 'codeRunActivityMessages',
}

export function classifySubCallActivity(toolName: string): CodeRunSubCallActivity | undefined {
  const direct = TOOL_ACTIVITY_MAP[toolName]
  if (direct !== undefined) return direct
  if (toolName.startsWith('subagent_')) return 'agents'
  if (toolName.startsWith('plugin_')) return 'plugins'
  if (toolName.startsWith('cordis_')) return 'plugins'
  if (toolName.startsWith('schedule_') || toolName.startsWith('job_')) return 'tasks'
  if (toolName.startsWith('document_')) return 'read'
  if (toolName.startsWith('terminal_')) return 'commands'
  if (toolName.startsWith('session_') || toolName.startsWith('list_session')) return 'read'
  if (toolName.startsWith('im_')) return 'messages'
  if (toolName.startsWith('stagehand_')) return 'web'
  return undefined
}

export function sharedSubCallActivity(toolNames: readonly string[]): CodeRunSubCallActivity | undefined {
  let shared: CodeRunSubCallActivity | undefined
  for (const name of toolNames) {
    const activity = classifySubCallActivity(name)
    if (activity === undefined) return undefined
    if (shared === undefined) shared = activity
    else if (shared !== activity) return undefined
  }
  return shared
}

export function formatCodeRunActivityTitle(
  subCallNames: readonly string[],
  t: (key: LocaleKey) => string,
): { readonly title: string; readonly activity: CodeRunSubCallActivity | undefined; readonly count: number } {
  const count = subCallNames.length
  if (count === 0) return { title: t('codeRunTitle'), activity: undefined, count: 0 }
  const activity = sharedSubCallActivity(subCallNames)
  const base = activity === undefined ? t('codeRunTitle') : t(ACTIVITY_LOCALE_KEY[activity])
  return {
    title: count > 1 ? `${base} ×${String(count)}` : base,
    activity,
    count,
  }
}

export interface ClientEventEntryLike {
  readonly type?: unknown
  readonly event?: {
    readonly type?: unknown
    readonly data?: unknown
  }
}

export interface SessionEventSourceLike {
  getSnapshot(): { readonly entries?: readonly ClientEventEntryLike[] }
  subscribe(listener: () => void): () => void
}

export interface SessionBindingLike {
  readonly session?: {
    getSnapshot?(): { readonly running?: boolean }
    subscribe?(listener: () => void): () => void
  }
  readonly eventSource?: SessionEventSourceLike
}

export interface SessionsServiceLike {
  binding?(sessionId: unknown): SessionBindingLike | undefined
}

const EMPTY_NAMES: readonly string[] = Object.freeze([])

function unwrapEvent(entry: ClientEventEntryLike): { readonly type?: unknown; readonly data?: unknown } | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  if (entry.type === 'event' && typeof entry.event === 'object' && entry.event !== null) return entry.event
  if (typeof entry.type === 'string' && 'data' in entry) return entry as { readonly type?: unknown; readonly data?: unknown }
  return undefined
}

export function extractDirectSubCallNames(
  entries: readonly ClientEventEntryLike[] | undefined,
  parentCallId: string,
): readonly string[] {
  if (!Array.isArray(entries) || parentCallId.length === 0) return EMPTY_NAMES
  const seen = new Set<string>()
  const names: string[] = []
  for (const entry of entries) {
    const event = unwrapEvent(entry)
    if (event === undefined) continue
    if (event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch') continue
    const data = event.data as {
      readonly parentCallId?: unknown
      readonly subCallId?: unknown
      readonly name?: unknown
    } | undefined
    if (data?.parentCallId !== parentCallId) continue
    const subId = typeof data.subCallId === 'string' ? data.subCallId : ''
    const name = typeof data.name === 'string' ? data.name : ''
    if (name.length === 0) continue
    if (subId.length > 0) {
      if (seen.has(subId)) continue
      seen.add(subId)
    }
    names.push(name)
  }
  return names.length === 0 ? EMPTY_NAMES : names
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/** 零延长会话生命周期；旧代无 `binding()` 时静默返回空列表。 */
export function createUseCodeRunSubCalls(
  sessions: SessionsServiceLike | undefined,
  sessionId: unknown,
): (callId: string | undefined) => readonly string[] {
  return function useCodeRunSubCalls(callId: string | undefined): readonly string[] {
    const cacheRef = useRef<{
      entries: readonly ClientEventEntryLike[] | undefined
      callId: string | undefined
      names: readonly string[]
    }>({ entries: undefined, callId: undefined, names: EMPTY_NAMES })

    const subscribe = useCallback((listener: () => void) => {
      try {
        const source = sessions?.binding?.(sessionId)?.eventSource
        return typeof source?.subscribe === 'function' ? source.subscribe(listener) : () => undefined
      } catch {
        return () => undefined
      }
    }, [])

    const getSnapshot = useCallback((): readonly string[] => {
      if (callId === undefined || callId.length === 0) return EMPTY_NAMES
      let entries: readonly ClientEventEntryLike[] | undefined
      try {
        entries = sessions?.binding?.(sessionId)?.eventSource?.getSnapshot()?.entries
      } catch {
        entries = undefined
      }
      const prev = cacheRef.current
      if (prev.entries === entries && prev.callId === callId) return prev.names
      const next = extractDirectSubCallNames(entries, callId)
      const stable = sameStringList(prev.names, next) ? prev.names : next
      cacheRef.current = { entries, callId, names: stable }
      return stable
    }, [callId])

    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }
}

interface ConfigFormLike {
  getSnapshot?(): { readonly effective?: Record<string, unknown>; readonly value?: Record<string, unknown> }
  subscribe?(listener: () => void): () => void
}

function readTranscriptViewVerbose(ctx: { get?(name: string): unknown }): boolean {
  try {
    const forms = ctx.get?.('configForms') as { get?(namespace: string): ConfigFormLike | undefined } | undefined
    const form = forms?.get?.('ui-chat')
    const snap = form?.getSnapshot?.()
    const raw = snap?.effective?.['transcriptView'] ?? snap?.value?.['transcriptView']
    return raw === 'verbose'
  } catch {
    return false
  }
}

export function createUseProgramCallsOpen(ctx: { get?(name: string): unknown }): () => boolean {
  return function useProgramCallsOpen(): boolean {
    const subscribe = useCallback((listener: () => void) => {
      try {
        const forms = ctx.get?.('configForms') as { get?(namespace: string): ConfigFormLike | undefined } | undefined
        const form = forms?.get?.('ui-chat')
        return typeof form?.subscribe === 'function' ? form.subscribe(listener) : () => undefined
      } catch {
        return () => undefined
      }
    }, [])
    const getSnapshot = useCallback(() => readTranscriptViewVerbose(ctx), [])
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }
}

export interface PluginIslandActivity {
  readonly id: string
  readonly status: 'queued' | 'running' | 'stopping' | 'done' | 'failed'
}

export function extractRunningToolActivities(
  entries: readonly ClientEventEntryLike[] | undefined,
  toolNames: ReadonlySet<string>,
  sessionRunning: boolean,
): readonly PluginIslandActivity[] {
  if (!sessionRunning || !Array.isArray(entries) || entries.length === 0) return []
  const started = new Map<string, string>()
  const settled = new Set<string>()
  for (const entry of entries) {
    const event = unwrapEvent(entry)
    if (event === undefined) continue
    const data = event.data as Record<string, unknown> | undefined
    if (data === undefined || data === null) continue
    if (event.type === 'tool/call') {
      const id = typeof data['callId'] === 'string' ? data['callId'] : ''
      const name = typeof data['name'] === 'string' ? data['name'] : ''
      if (id.length > 0 && toolNames.has(name)) started.set(id, name)
    } else if (event.type === 'tool/result') {
      const msg = data['message'] as { readonly toolCallId?: unknown } | undefined
      const id = typeof data['callId'] === 'string'
        ? data['callId']
        : (typeof msg?.toolCallId === 'string' ? msg.toolCallId : '')
      if (id.length > 0) settled.add(id)
    } else if (event.type === 'tool/ptc-dispatch-start') {
      const id = typeof data['subCallId'] === 'string' ? data['subCallId'] : ''
      const name = typeof data['name'] === 'string' ? data['name'] : ''
      if (id.length > 0 && toolNames.has(name)) started.set(id, name)
    } else if (event.type === 'tool/ptc-dispatch') {
      const id = typeof data['subCallId'] === 'string' ? data['subCallId'] : ''
      if (id.length > 0) settled.add(id)
    } else if (event.type === 'turn/end') {
      // 回合结束时兜底清空残留未结算条目，避免中止/断连后的幽灵指示。
      started.clear()
      settled.clear()
    }
  }
  const active: PluginIslandActivity[] = []
  for (const id of started.keys()) {
    if (!settled.has(id)) active.push({ id, status: 'running' })
  }
  return active
}
