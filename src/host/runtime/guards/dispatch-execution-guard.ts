// 执行期拦截子代理越界调用，并在弹窗之前拒绝主控的畸形提问载荷。

export const DEFAULT_DELEGATED_BLOCKED_TOOLS = Object.freeze([
  'ask_user_question',
  'exit_plan_mode',
  'enter_plan_mode',
  'leave_plan_mode',
  'create_goal',
  'update_goal',
  'present',
] as const)

export const DEFAULT_SHELL_TOOLS = Object.freeze([
  'bash',
  'pwsh',
  'win_bash',
] as const)

export interface DispatchExecutionGuardOptions {
  readonly enabled?: () => boolean
  readonly hasRunningChildren?: (agent: unknown) => boolean
}

interface GuardExecution {
  readonly name?: unknown
  readonly agent?: unknown
  readonly arguments?: unknown
}

interface ToolsGuardLike {
  guard?: (guard: (execution: GuardExecution) => string | undefined) => (() => void) | undefined
}

const SLEEP_COMMAND_PATTERN = /^(?:sleep\s+\d+(?:\.\d+)?[smhd]?|Start-Sleep\s+(?:-(?:Seconds|Milliseconds|s|m)\s+)?\d+(?:\.\d+)?|timeout(?:\.exe)?\s+(?:\/t\s+)?\d+(?:\s+\/nobreak)?|ping(?:\.exe)?\s+-(?:n|c)\s+\d+\s+(?:127\.0\.0\.1|localhost)(?:\s+>|\s*$).*)$/i

const NOOP_COMMAND_PATTERN = /^(?:echo\b.*|Write-Host\b.*|Write-Output\b.*|true|:)$/

const COMMENT_COMMAND_PATTERN = /^#/

function injectedHasRunningChildren(ctx: unknown): ((agent: unknown) => boolean) | undefined {
  if (!isRecord(ctx)) return undefined
  let injected: unknown
  try {
    injected = ctx['hasRunningChildren']
  } catch {
    return undefined
  }
  return typeof injected === 'function'
    ? injected as (agent: unknown) => boolean
    : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readService(ctx: unknown, name: string): unknown {
  const reader = (ctx as { get?: (name: string) => unknown } | undefined)?.get
  if (typeof reader !== 'function') return undefined
  try {
    return reader.call(ctx, name)
  } catch {
    return undefined
  }
}

function toolsOf(ctx: unknown): ToolsGuardLike | undefined {
  if (!isRecord(ctx)) return undefined
  let tools: unknown
  try {
    tools = ctx['tools']
  } catch {
    // 这一代上下文没有 inject 这一项：属性直读会当场抛，转走 get()。
    tools = undefined
  }
  if (!isRecord(tools)) tools = readService(ctx, 'tools')
  return isRecord(tools) ? tools as ToolsGuardLike : undefined
}

function idOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const id = value['id']
  return typeof id === 'string' ? id : undefined
}

function sessionIdOf(agent: unknown): string | undefined {
  if (!isRecord(agent)) return undefined
  const session = agent['session']
  if (!isRecord(session)) return undefined
  const header = session['header']
  return idOf(header)
}

export function isDelegatedCaller(agent: unknown, ctx?: unknown): boolean {
  if (!isRecord(agent)) return false

  // 第一级：持久会话血缘。
  const session = agent['session']
  if (isRecord(session)) {
    const header = session['header']
    if (isRecord(header) && header['origin'] === 'subagent') return true
  }

  // 先核对是否为当前登记的存活 agent：已过期或被顶替的对象不按子代理拦。
  const agents = readService(ctx, 'agents')
  if (isRecord(agents)) {
    const id = idOf(agent)
    if (typeof id === 'string' && typeof agents['get'] === 'function') {
      let live: unknown
      try {
        live = (agents['get'] as (id: string) => unknown).call(agents, id)
      } catch {
        live = undefined
      }
      if (live !== agent) return false
    }
  }

  // 第二级（0.2.2-rc.2+）：subagents.rootOf(agent) 树根归属判定。
  const subagents = readService(ctx, 'subagents')
  if (isRecord(subagents) && typeof subagents['rootOf'] === 'function') {
    try {
      const root = (subagents['rootOf'] as (caller: unknown) => unknown).call(subagents, agent)
      if (root !== undefined && root !== agent) return true
    } catch (error: unknown) {
      if (isRecord(error) && error['code'] === 'UNAUTHORIZED') return true
    }
  }

  // 第三级（0.2.0 ~ 0.2.2-rc.1）：宿主存活根集合。
  if (!isRecord(agents)) return false
  const roots = rootsOf(agents)
  if (roots === undefined) return false
  return !roots.includes(agent)
}

function rootsOf(agents: Record<string, unknown>): unknown[] | undefined {
  const roots = agents['roots']
  if (typeof roots !== 'function') return undefined
  try {
    const listed = (roots as () => unknown).call(agents)
    return Array.isArray(listed) ? listed : undefined
  } catch {
    return undefined
  }
}

export function isDelegatedSession(sessionId: string, ctx?: unknown): boolean {
  const agents = readService(ctx, 'agents')
  if (!isRecord(agents) || typeof agents['get'] !== 'function') return false
  let agent: unknown
  try {
    agent = (agents['get'] as (id: string) => unknown).call(agents, sessionId)
  } catch {
    return false
  }
  return agent !== undefined && isDelegatedCaller(agent, ctx)
}

export function isPureSleepCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false
  const trimmed = command.trim()
  if (trimmed.length === 0) return false
  const statements = trimmed
    .split(/;|&&|\n/)
    .map(statement => statement.trim())
    .filter(statement => statement.length > 0)
  if (statements.length === 0) return false
  let sawWait = false
  for (const statement of statements) {
    if (SLEEP_COMMAND_PATTERN.test(statement)) {
      sawWait = true
      continue
    }
    if (!isNoopStatement(statement)) return false
  }
  return sawWait
}

function isNoopStatement(statement: string): boolean {
  return NOOP_COMMAND_PATTERN.test(statement) || COMMENT_COMMAND_PATTERN.test(statement)
}

export function hasRunningChildSubagent(agent: unknown, ctx?: unknown): boolean {
  if (!isRecord(agent)) return false

  const injected = injectedHasRunningChildren(ctx)
  if (injected !== undefined) {
    try {
      return injected(agent) === true
    } catch {
      return false
    }
  }

  const subagents = readService(ctx, 'subagents')
  if (isRecord(subagents) && typeof subagents['list'] === 'function') {
    const listed = callList(subagents['list'], subagents, agent)
    if (entriesOf(listed).some(entry => entry['status'] === 'running')) return true
  }

  const agents = readService(ctx, 'agents')
  if (isRecord(agents) && typeof agents['list'] === 'function') {
    const listed = callList(agents['list'], agents, agent, false)
    const parentIds = new Set<string>()
    const ownId = idOf(agent)
    if (ownId !== undefined) parentIds.add(ownId)
    const headerId = sessionIdOf(agent)
    if (headerId !== undefined) parentIds.add(headerId)
    const rootOfFn = isRecord(subagents) && typeof subagents['rootOf'] === 'function'
      ? (subagents['rootOf'] as (caller: unknown) => unknown)
      : undefined
    const isOwnedByFn = typeof agents['isOwnedBy'] === 'function'
      ? (agents['isOwnedBy'] as (id: string, owner: unknown) => unknown)
      : undefined
    const running = entriesOf(listed).some((entry) => {
      if (entry === agent || entry['status'] !== 'running') return false
      if (typeof entry['parent'] === 'string' && parentIds.has(entry['parent'])) return true
      const session = entry['session']
      const header = isRecord(session) ? session['header'] : undefined
      if (isRecord(header)
        && typeof header['parentSession'] === 'string'
        && parentIds.has(header['parentSession'])
        && (header['origin'] === 'subagent' || header['isSeeded'] !== true)) {
        return true
      }
      if (rootOfFn !== undefined) {
        try {
          if (rootOfFn.call(subagents, entry) === agent) return true
        } catch {
          // 候选者不在同一棵子代理树或无活动根时忽略。
        }
      }
      if (isOwnedByFn !== undefined) {
        const entryId = idOf(entry)
        if (entryId !== undefined) {
          try {
            if (isOwnedByFn.call(agents, entryId, agent) === true) return true
          } catch {
            // 老代归属查询失败时忽略。
          }
        }
      }
      return false
    })
    if (running) return true
  }

  return false
}

function callList(
  fn: unknown,
  self: unknown,
  agent: unknown,
  scoped = true,
): unknown {
  if (typeof fn !== 'function') return undefined
  const call = fn as (...args: unknown[]) => unknown
  const attempts: unknown[][] = scoped
    ? [[agent, 'children'], [agent], []]
    : [[], [agent], [agent, 'children']]
  for (const args of attempts) {
    try {
      const listed = call.apply(self, args)
      // 宿主可能忽略多余参数并返回全量；返回 undefined 说明这个形态不被认。
      if (listed !== undefined) return listed
    } catch {
      // 老代不认这个形态，退回下一个。
    }
  }
  return undefined
}

function entriesOf(listed: unknown): Record<string, unknown>[] {
  // 宿主直接给数组：数组里的一条就是一条条目。
  if (Array.isArray(listed)) {
    return listed.filter(isRecord)
  }
  // 宿主给的是一个包着数组的记录：挑出里面的数组。
  if (!isRecord(listed)) return []
  const entries: Record<string, unknown>[] = []
  for (const key of ['children', 'agents', 'entries', 'list']) {
    const candidate = listed[key]
    if (!Array.isArray(candidate)) continue
    for (const entry of candidate) {
      if (isRecord(entry)) entries.push(entry)
    }
  }
  return entries
}

export function resolveDispatchExecutionGuardEnabled(
  config?: { dispatchExecutionGuard?: { get(): boolean | undefined } | boolean },
): boolean {
  const field = config?.dispatchExecutionGuard
  if (field === undefined || field === null) return true
  if (typeof field === 'object' && typeof (field as { get(): boolean | undefined }).get === 'function') {
    try {
      return (field as { get(): boolean | undefined }).get() !== false
    } catch {
      return true
    }
  }
  return field !== false
}

function delegatedDenial(toolName: string): string {
  return `DELEGATED_CALLER: "${toolName}" is a dispatch-level tool and a delegated subagent must not call it directly. `
    + 'Report back to the dispatcher instead: include status: "hand_back" or status: "blocked" '
    + 'and the unresolved question or decision in your report, and let the dispatcher act on it.'
}

function activeChildSleepDenial(): string {
  return 'ACTIVE_CHILD_SLEEP_FORBIDDEN: a child subagent is still running, so sleeping to wait for it is not allowed. '
    + 'End your turn now and let the built-in subagent completion notification wake you.'
}

const ASK_USER_QUESTION_TOOL = 'ask_user_question'

const ASK_QUESTION_KEYS = Object.freeze([
  'id',
  'question',
  'header',
  'options',
  'multi_select',
  'multiSelect',
  'detail',
  'intent',
  'timeout',
] as const)

const READABLE_ID_PATTERN = /[\p{L}\p{N}]/u

function isOptionsKey(key: string): boolean {
  return key.trim().toLowerCase().startsWith('options')
}

function misplacedQuestionKey(question: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(question)) {
    if (key === 'options') continue
    if (key === 'label' || key === 'description') return key
    if (isOptionsKey(key)) return key
  }
  return undefined
}

function misplacedOptionKey(option: Record<string, unknown>): string | undefined {
  for (const key of Object.keys(option)) {
    if (key === 'question' || isOptionsKey(key)) return key
  }
  return undefined
}

function excerpt(value: string, limit = 60): string {
  const collapsed = value.trim().replace(/\s+/g, ' ')
  return JSON.stringify(collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed)
}

function invalidAskUserQuestion(detail: string): string {
  return `INVALID_USER_QUESTION: ${detail}`
}

export function validateAskUserQuestionArgs(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined
  const questions = args['questions']
  if (!Array.isArray(questions) || questions.length === 0) return undefined

  const seenIds = new Set<string>()
  const seenQuestions = new Set<string>()

  for (let index = 0; index < questions.length; index += 1) {
    const question: unknown = questions[index]
    const at = `questions[${index}]`
    if (!isRecord(question)) {
      return invalidAskUserQuestion(
        `${at} must be a question object. Known question keys: ${ASK_QUESTION_KEYS.join(', ')}.`,
      )
    }

    const misplaced = misplacedQuestionKey(question)
    if (misplaced !== undefined) {
      if (misplaced !== 'options' && misplaced.trim() === 'options') {
        return invalidAskUserQuestion(
          `${at} has an options property whose key contains surrounding whitespace. `
          + 'Do not copy that malformed key or retry with another variant. Rebuild ONE fresh call with the exact, '
          + 'case-sensitive key "options" (no spaces, annotations, or underscores), and nest its choices inside it: '
          + '{"questions":[{"id":"choice","question":"Which choice?","options":[{"label":"A","description":"…"}]}]}. '
          + 'The complete top-level object must contain the questions array.',
        )
      }
      return invalidAskUserQuestion(
        `${at} carries the misplaced key ${JSON.stringify(misplaced)}: option fields collapsed into the `
        + 'question object. Build ONE question object and nest its choices inside it: '
        + '{"id": "palette", "question": "Which palette?", "options": [{"label": "Warm", "description": "…"}]}. '
        + `Known question keys: ${ASK_QUESTION_KEYS.join(', ')}.`,
      )
    }

    const id: unknown = question['id']
    if (typeof id !== 'string' || id.trim().length === 0 || !READABLE_ID_PATTERN.test(id)) {
      return invalidAskUserQuestion(
        `${at} needs "id" to be a non-empty string with at least one letter or digit. `
        + 'A blank string, whitespace, ":" or "---" is not a usable id: the answer is echoed back '
        + 'against that id, so use a stable slug such as "palette-choice".',
      )
    }
    const trimmedId = id.trim()
    if (seenIds.has(trimmedId)) {
      return invalidAskUserQuestion(
        `${at}.id ${JSON.stringify(trimmedId)} is already used by an earlier question in this batch. `
        + 'Every question needs a distinct stable id so each answer maps back to one question.',
      )
    }
    seenIds.add(trimmedId)

    const text: unknown = question['question']
    if (typeof text !== 'string' || text.trim().length === 0) {
      return invalidAskUserQuestion(
        `${at} needs "question" to be a non-empty string with the text the user reads.`,
      )
    }
    const normalizedText = text.trim().replace(/\s+/g, ' ')
    if (seenQuestions.has(normalizedText)) {
      return invalidAskUserQuestion(
        `${at} repeats the question text ${excerpt(text)} already asked earlier in this batch. `
        + 'To offer several candidate choices, put them into ONE question\'s "options" array '
        + 'instead of asking the same question again.',
      )
    }
    seenQuestions.add(normalizedText)

    const options: unknown = question['options']
    // 开放题：缺省 options 与空数组兜底都必须继续放行。
    if (options === undefined) continue
    if (!Array.isArray(options)) {
      return invalidAskUserQuestion(
        `${at}.options must be an array of {"label": "…", "description": "…"} objects. `
        + 'Omit "options" entirely when the question is open-ended.',
      )
    }
    if (options.length === 0) continue

    const seenLabels = new Set<string>()
    for (let optionIndex = 0; optionIndex < options.length; optionIndex += 1) {
      const option: unknown = options[optionIndex]
      const optionAt = `${at}.options[${optionIndex}]`
      if (!isRecord(option)) {
        return invalidAskUserQuestion(
          `${optionAt} must be an object like {"label": "…", "description": "…"}.`,
        )
      }
      const optionMisplaced = misplacedOptionKey(option)
      if (optionMisplaced !== undefined) {
        return invalidAskUserQuestion(
          `${optionAt} carries the misplaced key ${JSON.stringify(optionMisplaced)}: an option object holds only `
          + `"label" and "description", while "question" and "options" belong to the question object.`,
        )
      }
      const label: unknown = option['label']
      if (typeof label !== 'string' || label.trim().length === 0) {
        return invalidAskUserQuestion(
          `${optionAt} needs a non-empty "label" string: the label is what the user clicks.`,
        )
      }
      const trimmedLabel = label.trim()
      if (seenLabels.has(trimmedLabel)) {
        return invalidAskUserQuestion(
          `${optionAt}.label ${JSON.stringify(trimmedLabel)} repeats inside ${at}. `
          + 'Every option of one question needs a distinct label.',
        )
      }
      seenLabels.add(trimmedLabel)
    }
  }

  return undefined
}

export function installDispatchExecutionGuard(
  ctx: unknown,
  options: DispatchExecutionGuardOptions = {},
): () => void {
  const tools = toolsOf(ctx)
  const register = tools?.guard
  if (typeof register !== 'function') return () => undefined

  const enabled = options.enabled ?? (() => true)
  const delegatedBlocked = new Set<string>(DEFAULT_DELEGATED_BLOCKED_TOOLS)
  const shellTools = new Set<string>(DEFAULT_SHELL_TOOLS)
  const hasRunningChildren = options.hasRunningChildren

  const guard = (execution: GuardExecution): string | undefined => {
    if (!isEnabled(enabled)) return undefined
    const toolName = typeof execution?.name === 'string' ? execution.name : undefined
    if (toolName === undefined) return undefined
    const agent = execution?.agent

    if (delegatedBlocked.has(toolName) && isDelegatedCaller(agent, ctx)) {
      return delegatedDenial(toolName)
    }

    // 主控自己的提问载荷：越权判定之后才校验，子代理始终先拿到 DELEGATED_CALLER。
    if (toolName === ASK_USER_QUESTION_TOOL) {
      const malformed = validateAskUserQuestionArgs(execution?.arguments)
      if (malformed !== undefined) return malformed
    }

    if (shellTools.has(toolName)) {
      const args = isRecord(execution?.arguments) ? execution.arguments : undefined
      const background = args?.['run_in_background'] === true
      if (!background && isPureSleepCommand(args?.['command'])) {
        const running = hasRunningChildren !== undefined
          ? hasRunningChildren(agent) === true
          : hasRunningChildSubagent(agent, ctx)
        if (running) return activeChildSleepDenial()
      }
    }

    return undefined
  }

  const dispose = register.call(tools, guard)
  return typeof dispose === 'function' ? dispose : () => undefined
}

function isEnabled(enabled: () => boolean): boolean {
  try {
    return enabled() !== false
  } catch {
    return true
  }
}
