/** `code_run` 子调用活动概括与客户端会话事件读取，对齐 DSH `ui-tool` 的 `sub-call-activity`。 */

import { useCallback, useSyncExternalStore } from 'react'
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

export interface SessionEventChangeLike {
  readonly kind?: unknown
  readonly entries?: readonly ClientEventEntryLike[]
}

export interface SessionEventWindowLike {
  readonly entries?: readonly ClientEventEntryLike[]
  readonly revision?: number
  readonly change?: SessionEventChangeLike
}

export interface SessionEventSourceLike {
  getSnapshot(): SessionEventWindowLike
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

interface DirectSubCallFact {
  readonly parentCallId: string
  readonly subCallId: string
  readonly name: string
}

function directSubCallFact(event: { readonly type?: unknown; readonly data?: unknown }): DirectSubCallFact | undefined {
  if (event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch') return undefined
  const data = event.data as {
    readonly parentCallId?: unknown
    readonly subCallId?: unknown
    readonly name?: unknown
  } | undefined
  if (data === undefined || data === null || typeof data !== 'object') return undefined
  const name = typeof data.name === 'string' ? data.name : ''
  if (name.length === 0) return undefined
  return {
    parentCallId: typeof data.parentCallId === 'string' ? data.parentCallId : '',
    subCallId: typeof data.subCallId === 'string' ? data.subCallId : '',
    name,
  }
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
    const fact = directSubCallFact(event)
    if (fact === undefined || fact.parentCallId !== parentCallId) continue
    if (fact.subCallId.length > 0) {
      if (seen.has(fact.subCallId)) continue
      seen.add(fact.subCallId)
    }
    names.push(fact.name)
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
      try {
        return readSessionDirectSubCallNames(sessions?.binding?.(sessionId)?.eventSource, callId)
      } catch {
        return EMPTY_NAMES
      }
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
  if (!sessionRunning || !Array.isArray(entries) || entries.length === 0) return EMPTY_RUNNING_ACTIVITIES
  return activeRunningTools(buildRunningToolIndex(entries, toolNames))
}

const EMPTY_RUNNING_ACTIVITIES: readonly PluginIslandActivity[] = Object.freeze([])

interface SubCallIndexState {
  names: readonly string[]
  readonly subIds: Set<string>
}

interface RunningToolIndexState {
  readonly toolNames: ReadonlySet<string>
  readonly started: Map<string, string>
  readonly settled: Set<string>
  active: readonly PluginIslandActivity[] | undefined
}

interface SessionEventIndexState {
  window: SessionEventWindowLike | undefined
  entriesSource: SessionEventWindowLike | undefined
  entriesRef: readonly ClientEventEntryLike[] | undefined
  direct: Map<string, SubCallIndexState>
  readonly running: Map<ReadonlySet<string>, RunningToolIndexState>
}

const EVENT_INDEXES = new WeakMap<SessionEventSourceLike, SessionEventIndexState>()

function buildDirectIndex(
  entries: readonly ClientEventEntryLike[] | undefined,
  previous: Map<string, SubCallIndexState>,
): Map<string, SubCallIndexState> {
  const building = new Map<string, { names: string[]; subIds: Set<string> }>()
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const event = unwrapEvent(entry)
      if (event === undefined) continue
      const fact = directSubCallFact(event)
      if (fact === undefined || fact.parentCallId.length === 0) continue
      let state = building.get(fact.parentCallId)
      if (state === undefined) {
        state = { names: [], subIds: new Set<string>() }
        building.set(fact.parentCallId, state)
      }
      if (fact.subCallId.length > 0) {
        if (state.subIds.has(fact.subCallId)) continue
        state.subIds.add(fact.subCallId)
      }
      state.names.push(fact.name)
    }
  }
  const committed = new Map<string, SubCallIndexState>()
  for (const [parentCallId, state] of building) {
    const prior = previous.get(parentCallId)
    const names = prior !== undefined && sameStringList(prior.names, state.names) ? prior.names : state.names
    committed.set(parentCallId, { names, subIds: state.subIds })
  }
  return committed
}

function appendDirectEntries(index: SessionEventIndexState, entries: readonly ClientEventEntryLike[]): void {
  const pending = new Map<string, string[]>()
  for (const entry of entries) {
    const event = unwrapEvent(entry)
    if (event === undefined) continue
    const fact = directSubCallFact(event)
    if (fact === undefined || fact.parentCallId.length === 0) continue
    let state = index.direct.get(fact.parentCallId)
    if (state === undefined) {
      state = { names: EMPTY_NAMES, subIds: new Set<string>() }
      index.direct.set(fact.parentCallId, state)
    }
    if (fact.subCallId.length > 0) {
      if (state.subIds.has(fact.subCallId)) continue
      state.subIds.add(fact.subCallId)
    }
    let names = pending.get(fact.parentCallId)
    if (names === undefined) {
      names = [...state.names]
      pending.set(fact.parentCallId, names)
    }
    names.push(fact.name)
  }
  for (const [parentCallId, names] of pending) {
    const state = index.direct.get(parentCallId)
    if (state !== undefined) state.names = names
  }
}

function createRunningToolIndex(toolNames: ReadonlySet<string>): RunningToolIndexState {
  return {
    toolNames,
    started: new Map<string, string>(),
    settled: new Set<string>(),
    active: EMPTY_RUNNING_ACTIVITIES,
  }
}

function applyRunningEvent(state: RunningToolIndexState, event: { readonly type?: unknown; readonly data?: unknown }): void {
  const raw = event.data
  if (typeof raw !== 'object' || raw === null) return
  const data = raw as Record<string, unknown>
  if (event.type === 'tool/call') {
    const id = typeof data['callId'] === 'string' ? data['callId'] : ''
    const name = typeof data['name'] === 'string' ? data['name'] : ''
    if (id.length > 0 && state.toolNames.has(name)) {
      state.started.set(id, name)
      state.active = undefined
    }
  } else if (event.type === 'tool/result') {
    const msg = data['message'] as { readonly toolCallId?: unknown } | undefined
    const id = typeof data['callId'] === 'string'
      ? data['callId']
      : (typeof msg?.toolCallId === 'string' ? msg.toolCallId : '')
    if (id.length > 0) {
      if (state.started.has(id) && !state.settled.has(id)) state.active = undefined
      state.settled.add(id)
    }
  } else if (event.type === 'tool/ptc-dispatch-start') {
    const id = typeof data['subCallId'] === 'string' ? data['subCallId'] : ''
    const name = typeof data['name'] === 'string' ? data['name'] : ''
    if (id.length > 0 && state.toolNames.has(name)) {
      state.started.set(id, name)
      state.active = undefined
    }
  } else if (event.type === 'tool/ptc-dispatch') {
    const id = typeof data['subCallId'] === 'string' ? data['subCallId'] : ''
    if (id.length > 0) {
      if (state.started.has(id) && !state.settled.has(id)) state.active = undefined
      state.settled.add(id)
    }
  } else if (event.type === 'turn/end') {
    // 回合结束时兜底清空残留未结算条目，避免中止/断连后的幽灵指示。
    if (state.started.size > 0 || state.settled.size > 0) state.active = EMPTY_RUNNING_ACTIVITIES
    state.started.clear()
    state.settled.clear()
  }
}

function buildRunningToolIndex(
  entries: readonly ClientEventEntryLike[] | undefined,
  toolNames: ReadonlySet<string>,
): RunningToolIndexState {
  const state = createRunningToolIndex(toolNames)
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const event = unwrapEvent(entry)
      if (event !== undefined) applyRunningEvent(state, event)
    }
  }
  return state
}

function activeRunningTools(state: RunningToolIndexState): readonly PluginIslandActivity[] {
  if (state.active !== undefined) return state.active
  const active: PluginIslandActivity[] = []
  for (const id of state.started.keys()) {
    if (!state.settled.has(id)) active.push({ id, status: 'running' })
  }
  state.active = active.length === 0 ? EMPTY_RUNNING_ACTIVITIES : active
  return state.active
}

function rebuildEventIndex(index: SessionEventIndexState, snapshot: SessionEventWindowLike, entries: readonly ClientEventEntryLike[] | undefined): void {
  index.direct = buildDirectIndex(entries, index.direct)
  for (const [toolNames, previous] of index.running) {
    const next = buildRunningToolIndex(entries, toolNames)
    if (previous.active !== undefined && sameRunningActivities(previous.active, activeRunningTools(next))) {
      next.active = previous.active
    }
    index.running.set(toolNames, next)
  }
  index.entriesSource = snapshot
  index.entriesRef = entries
}

function sameRunningActivities(left: readonly PluginIslandActivity[], right: readonly PluginIslandActivity[]): boolean {
  return left.length === right.length
    && left.every((item, index) => item.id === right[index]?.id && item.status === right[index]?.status)
}

function eventIndexOf(source: SessionEventSourceLike, snapshot: SessionEventWindowLike): SessionEventIndexState {
  const existing = EVENT_INDEXES.get(source)
  if (existing === undefined) {
    const created: SessionEventIndexState = {
      window: undefined,
      entriesSource: undefined,
      entriesRef: undefined,
      direct: new Map<string, SubCallIndexState>(),
      running: new Map<ReadonlySet<string>, RunningToolIndexState>(),
    }
    rebuildEventIndex(created, snapshot, snapshot.entries)
    created.window = snapshot
    EVENT_INDEXES.set(source, created)
    return created
  }
  if (existing.window === snapshot) return existing
  const previous = existing.window
  if (previous !== undefined && typeof previous.revision === 'number' && typeof snapshot.revision === 'number') {
    if (snapshot.revision === previous.revision) {
      existing.window = snapshot
      return existing
    }
    const change = snapshot.change
    if (snapshot.revision === previous.revision + 1 && change?.kind === 'append' && Array.isArray(change.entries)) {
      appendDirectEntries(existing, change.entries)
      for (const entry of change.entries) {
        const event = unwrapEvent(entry)
        if (event === undefined) continue
        for (const running of existing.running.values()) applyRunningEvent(running, event)
      }
      existing.window = snapshot
      return existing
    }
  } else if (previous !== undefined && previous.revision === undefined && snapshot.revision === undefined && snapshot.change === undefined) {
    const entries = snapshot.entries
    if (entries === existing.entriesRef) {
      existing.entriesSource = snapshot
      existing.window = snapshot
      return existing
    }
    rebuildEventIndex(existing, snapshot, entries)
    existing.window = snapshot
    return existing
  }
  rebuildEventIndex(existing, snapshot, snapshot.entries)
  existing.window = snapshot
  return existing
}

export function readSessionDirectSubCallNames(
  source: SessionEventSourceLike | undefined,
  parentCallId: string,
): readonly string[] {
  if (source === undefined || parentCallId.length === 0) return EMPTY_NAMES
  try {
    const snapshot = source.getSnapshot()
    if (snapshot === null || typeof snapshot !== 'object') return EMPTY_NAMES
    return eventIndexOf(source, snapshot).direct.get(parentCallId)?.names ?? EMPTY_NAMES
  } catch {
    return EMPTY_NAMES
  }
}

export function readSessionRunningToolActivities(
  source: SessionEventSourceLike | undefined,
  toolNames: ReadonlySet<string>,
  sessionRunning: boolean,
): readonly PluginIslandActivity[] {
  if (!sessionRunning || source === undefined) return EMPTY_RUNNING_ACTIVITIES
  try {
    const snapshot = source.getSnapshot()
    if (snapshot === null || typeof snapshot !== 'object') return EMPTY_RUNNING_ACTIVITIES
    const index = eventIndexOf(source, snapshot)
    let state = index.running.get(toolNames)
    if (state === undefined) {
      const entries = index.entriesSource === snapshot ? index.entriesRef : snapshot.entries
      state = buildRunningToolIndex(entries, toolNames)
      index.running.set(toolNames, state)
    }
    return activeRunningTools(state)
  } catch {
    return EMPTY_RUNNING_ACTIVITIES
  }
}
