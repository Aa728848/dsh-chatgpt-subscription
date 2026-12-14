/**
 * 目标采集：判定一条消息能否改写 GOAL，并维护最近几个回合的目标。使用来源白名单，
 * 因为 DSH 会持续新增自动消息；黑名单漏掉一种，锚点就会把自动文字当成用户目标反复注入。
 * 无来源字段的消息按真人输入处理，以兼容旧代宿主。
 */

const MAX_GOAL_CHARS = 120
const MAX_REQUIRED_GOAL_CHARS = 160
const MAX_NUMBERED_GOAL_CHARS = 2_400
export const MAX_NUMBERED_GOAL_ITEMS = 40
export const MAX_GOAL_TURNS = 3
const MAX_CONTINUATION_CHARS = 24

const REMINDER_START = /<system-reminder\b|Current runtime context\./
const ANCHOR_TEXT = /^\[(?:V4\.1-Flash|Open-Model) State Anchor\b/
const AGENT_MESSAGE_PREFIX = /^Agent\s+\S.*?\s+sent a message:\s*/
const GOAL_OBJECTIVE = /Objective:\s*("(?:[^"\\]|\\.)*")/
/** 明确接续上文的消息补充当前目标，而不是新建一个只剩“继续…”的目标。 */
const CONTINUATION_UPDATE = /^(?:继续|繼續|接着|接著|continue(?:\s|$)|carry\s+on(?:\s|$)|keep\s+going(?:\s|$)|resume(?:\s|$))/i
/** 独立发送的约束属于当前任务；没有现有目标时仍按 reply 新建目标。 */
const CONSTRAINT_UPDATE = /^(?:不要|別|别|请勿|請勿|禁止|严禁|嚴禁|不得|无需|無需|不用|避免|未完成|未通过|未通過|do\s+not\b|don't\b|never\b|avoid\b|without\b|unless\b|until\b)/i
/** 带明确重定向动作的消息是新任务，不是对当前任务的单纯约束。 */
const CONSTRAINT_REDIRECT = /(?:\bswitch\b|\binstead\b|\brefactor\b|\bmigrate\b|改用|切换|換成|换成|改为|改為|重构|重構|迁移|遷移)/i

const MARKDOWN_LINK = /!?\[([^\]]*)\]\((?:\\.|[^\\)])*\)|!?\[([^\]]+)\]\[[^\]]*\]/g
const ANGLED_URL = /<https?:\/\/[^>]*>/gi
const BARE_URL = /\b(?:https?:\/\/|www\.)[^\s<>()\[\]{}"'，。；！？、]+/gi
const NUMBERED_ITEM_BOUNDARY = /(^|\s)((?:（\d{1,3}）|\(\d{1,3}\)|\d{1,3}[.)、）]|[一二三四五六七八九十]+[、.]))/g
const NUMBERED_ITEM_START = /^(?:（\d{1,3}）|\(\d{1,3}\)|\d{1,3}[.)、）]|[一二三四五六七八九十]+[、.])\s*/
/** 用户明确写出的完成/禁止提前交付条件；命中后优先保留。 */
const COMPLETION_CONDITION = /(?:必须|务必|不得|禁止|未完成|完成(?:标准|条件)|验收(?:标准|条件)?|交付条件|完全完成|全部完成|直到|(?:才能|才可|方可|后才能|之后才能).{0,24}(?:交付|完成|收尾|结束|停下)|(?:交付|完成|收尾|结束|停下).{0,12}(?:才能|才可|方可)|不要.{0,24}(?:停下|交付|结束)|acceptance|completion\s+criteri|deliver(?:y)?\s+(?:criteria|condition)|\bmust\b|\buntil\b|do\s+not\s+(?:stop|deliver|finish)|don't\s+(?:stop|deliver|finish)|only\s+(?:deliver|finish|stop)\b|нельзя|не\s+останавливайся|до\s+тех\s+пор|критери)/i
/** 过程性否定约束约束做法，不是可逐项核对的交付结果。 */
const NEGATIVE_CONSTRAINT = /(?:禁止|严禁|嚴禁|不得|不要|別|别|请勿|請勿|勿|must\s+not\b|do\s+not\b|don't\b|never\b|avoid\b)/i
/** 即使以否定词开头，只要明确指向完成/交付，仍属于完成条件。 */
const EXPLICIT_COMPLETION = /(?:未完成|完成(?:标准|条件)|验收(?:标准|条件)?|交付条件|完全完成|全部完成|(?:才能|才可|方可|后才能|之后才能).{0,24}(?:交付|完成|收尾|结束|停下)|(?:交付|完成|收尾|结束|停下).{0,12}(?:才能|才可|方可)|never\s+(?:stop|deliver|finish)|do\s+not\s+(?:stop|deliver|finish)|don't\s+(?:stop|deliver|finish)|\buntil\b|acceptance|completion\s+criteri|deliver(?:y)?\s+(?:criteria|condition))/i

interface GoalClause {
  readonly text: string
  readonly completion: boolean
  readonly itemStart: boolean
}

function isCompletionCondition(text: string): boolean {
  if (!COMPLETION_CONDITION.test(text)) return false
  return !NEGATIVE_CONSTRAINT.test(text) || EXPLICIT_COMPLETION.test(text)
}

/**
 * 只表示“接着做”的词；整条消息由这些词拼出时不替换原目标。刻意不收带方向的
 * “不”“改成”，因为那是新要求。
 */
const CONTINUATION_TOKENS: readonly string[] = [
  '继续', '繼續', '接着', '接著', '往下', '下一步', '然后呢', '开始', '開始', '执行', '執行', '就这样', '就這樣',
  '照做', '照此', '按你的方案', '按方案', '同意', '确认', '確認', '收到', '明白', '了解', '没问题', '沒問題',
  '好的', '好滴', '好', '行', '可以', '嗯', '对', '對', '是的', '是', '请', '請', '麻烦', '吧', '啊', '呀', '哈',
  '做', '干', '改',
  'continue', 'cont', 'keepgoing', 'carryon', 'goahead', 'goon', 'go', 'proceed', 'resume', 'next',
  'okay', 'ok', 'yes', 'yep', 'yeah', 'sure', 'please', 'pls', 'doit', 'lgtm', 'sounds', 'good', 'fine',
  'продолжай', 'продолжи', 'продолжить', 'продолжаем', 'дальше', 'далее', 'давай', 'хорошо', 'да', 'ок',
].slice().sort((a, b) => b.length - a.length)

export type GoalIntake =
  | { readonly kind: 'instruction'; readonly text: string }
  | { readonly kind: 'continue' }
  | { readonly kind: 'reply'; readonly text: string }
  | { readonly kind: 'agent'; readonly text: string }
  | { readonly kind: 'objective'; readonly text: string }
  | { readonly kind: 'ignore' }

const IGNORE: GoalIntake = Object.freeze({ kind: 'ignore' })
const CONTINUE: GoalIntake = Object.freeze({ kind: 'continue' })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') parts.push(block['text'])
  }
  return parts.join('\n')
}

function stripReminders(raw: string): string {
  const at = raw.search(REMINDER_START)
  return (at < 0 ? raw : raw.slice(0, at)).trim()
}

function normalizeGoalText(raw: string): string {
  return stripReminders(raw)
    .replace(MARKDOWN_LINK, (_match, inlineLabel: string | undefined, referenceLabel: string | undefined) => inlineLabel ?? referenceLabel ?? '')
    .replace(ANGLED_URL, '')
    .replace(BARE_URL, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function splitGoalClauses(text: string): GoalClause[] {
  const clauses: GoalClause[] = []
  const items = text.replace(NUMBERED_ITEM_BOUNDARY, '$1\n$2').split('\n')
  for (const item of items) {
    const trimmedItem = item.trim()
    if (trimmedItem.length === 0) continue
    const protectedItem = trimmedItem.replace(NUMBERED_ITEM_START, match => match.replace(/\./g, '\u0001'))
    const sentences = protectedItem.replace(/\.(?=\s+[A-Z0-9"“‘\[])/g, '.\u0000').split('\u0000')
    const rawParts = sentences.flatMap(sentence => sentence.match(/[^。！？；!?;]+[。！？；!?;]?/g) ?? [])
    const parts: string[] = []
    let completionGroup = ''
    for (const rawPart of rawParts) {
      const part = rawPart.replace(/\u0001/g, '.').replace(/\s+/g, ' ').trim()
      if (part.length === 0) continue
      if (completionGroup.length > 0) {
        completionGroup += ` ${part}`
        if (/[。！？.!?]$/.test(part)) {
          parts.push(completionGroup)
          completionGroup = ''
        }
        continue
      }
      if (isCompletionCondition(part) && /[:：]\s*$/.test(part)) {
        completionGroup = part
        continue
      }
      parts.push(part)
    }
    if (completionGroup.length > 0) parts.push(completionGroup)
    let first = true
    for (const part of parts) {
      const clause = part.replace(/\s+/g, ' ').trim()
      if (clause.length === 0) continue
      clauses.push({
        text: clause,
        completion: isCompletionCondition(clause),
        itemStart: first && NUMBERED_ITEM_START.test(trimmedItem),
      })
      first = false
    }
  }
  return clauses
}

export interface NumberedGoalItem {
  readonly id: string
  readonly text: string
}

export function numberedGoalItems(raw: string): NumberedGoalItem[] {
  return normalizeGoalText(raw)
    .replace(NUMBERED_ITEM_BOUNDARY, '$1\n$2')
    .split('\n')
    .map(item => item.trim())
    .filter(item => NUMBERED_ITEM_START.test(item))
    .map(item => ({ id: NUMBERED_ITEM_START.exec(item)?.[0].trim() ?? '', text: item }))
    .filter(item => item.id.length > 0)
}

function numberedItemId(text: string): string | undefined {
  return NUMBERED_ITEM_START.exec(text)?.[0].trim()
}

function joinGoalClauses(clauses: readonly GoalClause[], indices: readonly number[]): string {
  return indices
    .slice()
    .sort((left, right) => left - right)
    .map(index => clauses[index]!.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 按 UTF-16 长度截断，但不拆开代理对。 */
function truncateGoalText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = Math.max(0, maxChars - 3)
  while (end > 0 && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1
  return text.slice(0, end).trimEnd() + '...'
}

function compactGoalText(raw: string, includeCompletion: boolean): string {
  const stripped = normalizeGoalText(raw)
  if (includeCompletion && stripped.length <= MAX_GOAL_CHARS) return stripped

  const clauses = splitGoalClauses(stripped)
  if (clauses.length === 0) return ''
  const eligible = clauses.flatMap((clause, index) => includeCompletion || !clause.completion ? [index] : [])
  const itemStarts = clauses.flatMap((clause, index) => clause.itemStart ? [index] : [])
  if (eligible.length === 0 && itemStarts.length === 0) return ''
  if (!includeCompletion && eligible.length === clauses.length && stripped.length <= MAX_GOAL_CHARS) return stripped
  const required = includeCompletion ? eligible.filter(index => clauses[index]!.completion) : []
  const requiredLength = joinGoalClauses(clauses, required).length
  const budget = Math.min(MAX_REQUIRED_GOAL_CHARS, Math.max(MAX_GOAL_CHARS, requiredLength))
  const parts: string[] = []
  const used = new Set<number>()
  const joinedLength = (): number => parts.join(' ').replace(/\s+/g, ' ').trim().length
  const addFull = (candidates: readonly number[], limit: number): void => {
    for (const index of candidates) {
      if (used.has(index)) continue
      const next = [...parts, clauses[index]!.text].join(' ').replace(/\s+/g, ' ').trim()
      if (next.length <= limit) {
        parts.push(clauses[index]!.text)
        used.add(index)
      }
    }
  }

  addFull(required, budget)
  let effectiveBudget = budget
  if (itemStarts.length > 0) {
    const visible = itemStarts
    const minimum = visible.map(index => {
      const id = numberedItemId(clauses[index]!.text)
      return id === undefined ? '…' : `${id} …`
    })
    const minimumLength = [...parts, ...minimum].join(' ').replace(/\s+/g, ' ').trim().length
    const baseLength = joinedLength()
    const separators = (parts.length > 0 ? 1 : 0) + Math.max(0, visible.length - 1)
    const desiredLength = Math.max(minimumLength, baseLength + separators + visible.length * 24)
    effectiveBudget = Math.max(budget, Math.min(MAX_NUMBERED_GOAL_CHARS, desiredLength))
    const share = Math.max(1, Math.floor((effectiveBudget - baseLength - separators) / visible.length))
    for (const index of visible) {
      const clause = clauses[index]!
      const id = numberedItemId(clause.text)
      if (id === undefined) continue
      const text = !includeCompletion && clause.completion
        ? `${id} …`
        : truncateGoalText(clause.text, Math.max(share, id.length + 1))
      parts.push(text.startsWith(id) ? text : `${id} …`)
      used.add(index)
    }
  }
  addFull(eligible, effectiveBudget)

  let result = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (result.length === 0) {
    result = includeCompletion || !clauses.some(clause => clause.completion)
      ? truncateGoalText(clauses[required[0] ?? 0]?.text ?? stripped, budget)
      : ''
  }
  else if (used.size < eligible.length && result.length + 3 <= effectiveBudget) result += '...'
  return result
}

export function compactGoalSummary(raw: string): string {
  return compactGoalText(raw, true)
}

/** 任务目标；完成条件由 {@link completionConditions} 独立保存。 */
export function compactGoalObjective(raw: string): string {
  return compactGoalText(raw, false)
}

/** 逐条保留任务明确写出的完成/禁止提前交付条件，不做长度截断。 */
export function completionConditions(raw: string): string[] {
  const seen = new Set<string>()
  const conditions: string[] = []
  for (const clause of splitGoalClauses(normalizeGoalText(raw))) {
    if (!clause.completion || seen.has(clause.text)) continue
    seen.add(clause.text)
    conditions.push(clause.text)
  }
  return conditions
}

/**
 * 合并用户补充时保留原目标和最新消息，避免总长度截断吃掉新约束；剩余预算再按
 * 完成条件、原目标开头、原顺序挑选。
 */
function mergeGoalText(current: string, update: string, includeCompletion: boolean): string {
  if (current.length === 0) return compactGoalText(update, includeCompletion)
  const compactedUpdate = compactGoalText(update, includeCompletion)
  if (compactedUpdate.length === 0) return current

  const currentClauses = splitGoalClauses(normalizeGoalText(current))
  const updateClauses = splitGoalClauses(normalizeGoalText(compactedUpdate))
  const updatePart = joinGoalClauses(updateClauses, updateClauses.map((_clause, index) => index))
  if (updatePart.length === 0) return current
  const requiredCurrent = currentClauses.filter((clause, index) => clause.completion || index === 0)
  const requiredLength = updatePart.length + (requiredCurrent.length === 0 ? 0 : 3 + joinGoalClauses(
    currentClauses,
    currentClauses.flatMap((clause, index) => requiredCurrent.includes(clause) ? [index] : []),
  ).length)
  const budget = Math.min(MAX_REQUIRED_GOAL_CHARS, Math.max(MAX_GOAL_CHARS, requiredLength))
  const selected: number[] = []
  const add = (candidates: readonly number[]): void => {
    for (const index of candidates) {
      if (selected.includes(index)) continue
      const next = joinGoalClauses(currentClauses, [...selected, index])
      if (updatePart.length + 3 + next.length <= budget) selected.push(index)
    }
  }
  const indexes = (pick: (clause: GoalClause, index: number) => boolean): number[] => currentClauses.flatMap((clause, index) => pick(clause, index) ? [index] : [])
  add(indexes(clause => clause.completion))
  add(indexes((_clause, index) => index === 0))
  add(indexes(clause => clause.itemStart))
  add(indexes(() => true))

  let currentPart = joinGoalClauses(currentClauses, selected)
  const separator = currentPart.length === 0 ? '' : ' | '
  const omitted = selected.length < currentClauses.length
  if (omitted && !currentPart.endsWith('...') && updatePart.length + separator.length + currentPart.length + 3 <= budget) currentPart += '...'
  return `${currentPart}${separator}${updatePart}`
}

export function mergeGoalUpdate(current: string, update: string): string {
  return mergeGoalText(current, update, true)
}

export function mergeGoalObjective(current: string, update: string): string {
  return mergeGoalText(current, update, false)
}

export function mergeCompletionConditions(current: readonly string[], update: readonly string[]): string[] {
  const seen = new Set(current)
  const merged = [...current]
  for (const condition of update) {
    if (seen.has(condition)) continue
    seen.add(condition)
    merged.push(condition)
  }
  return merged
}

export function isContinuationOnly(text: string): boolean {
  let rest = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  if (rest.length > MAX_CONTINUATION_CHARS) return false
  while (rest.length > 0) {
    const token = CONTINUATION_TOKENS.find(candidate => rest.startsWith(candidate))
    if (token === undefined) return false
    rest = rest.slice(token.length)
  }
  return true
}

function goalObjective(text: string): string | undefined {
  const match = GOAL_OBJECTIVE.exec(text)
  if (match === null) return undefined
  try {
    const objective: unknown = JSON.parse(match[1]!)
    return typeof objective === 'string' && objective.trim().length > 0 ? objective : undefined
  } catch {
    return undefined
  }
}

/** 去掉委派协议头并优先提取 Goal 段；普通代理消息保持原文。 */
function agentGoalBody(body: string): string {
  let rest: string | undefined
  const fenced = /^```dsh-mandate-v2\b[\s\S]*?^```[^\S\n]*(?:\n|$)/m.exec(body)
  if (fenced?.index === 0) {
    rest = body.slice(fenced[0].length)
  } else if (/^dsh-mandate-v2\s*\{/.test(body)) {
    rest = ''
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = body.indexOf('{'); index < body.length; index += 1) {
      const ch = body[index]!
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth += 1
      else if (ch === '}' && (depth -= 1) === 0) {
        rest = body.slice(index + 1)
        break
      }
    }
  }
  if (rest === undefined) return body
  const trimmed = rest.trim()
  const goal = /^##\s*Goal\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(trimmed)
  const picked = goal?.[1]?.trim() ?? ''
  return picked.length > 0 ? picked : trimmed
}

export function classifyGoalIntake(message: unknown): GoalIntake {
  if (!isRecord(message) || message['role'] !== 'user') return IGNORE
  const source = isRecord(message['source']) ? message['source'] : undefined
  if (source?.['form'] === 'notice') return IGNORE
  const text = stripReminders(messageText(message['content']))
  if (text.length === 0 || ANCHOR_TEXT.test(text)) return IGNORE
  const kind = typeof source?.['kind'] === 'string' ? source['kind'] : undefined
  if (kind === undefined || kind === 'user' || kind === 'webhook') {
    if (isContinuationOnly(text)) return CONTINUE
    return CONTINUATION_UPDATE.test(text) || (CONSTRAINT_UPDATE.test(text) && !CONSTRAINT_REDIRECT.test(text))
      ? { kind: 'reply', text }
      : { kind: 'instruction', text }
  }
  if (kind === 'goal') {
    const objective = goalObjective(text)
    return objective === undefined ? IGNORE : { kind: 'objective', text: objective }
  }
  if (kind === 'user-question-reply') {
    return isContinuationOnly(text) ? CONTINUE : { kind: 'reply', text }
  }
  if (kind === 'agent-message') {
    const body = agentGoalBody(text.replace(AGENT_MESSAGE_PREFIX, '').trim())
    return body.length === 0 ? IGNORE : { kind: 'agent', text: body }
  }
  return IGNORE
}

/** 是否为人或上级代理发来的新信息；自动续跑、通知与提醒都不算。 */
export function isRealUserMessage(message: unknown): boolean {
  const kind = classifyGoalIntake(message).kind
  return kind === 'instruction' || kind === 'continue' || kind === 'reply' || kind === 'agent'
}

export interface GoalTurn {
  readonly turn: number
  goal: string
  merged: boolean
  source?: string
  /** 任务明确写出的完成条件；与可变的 GOAL 正文分开保存。 */
  conditions: string[]
  conditionSources: Record<string, string[]>
}

export interface GoalLedger {
  turns: GoalTurn[]
  /** 宿主不提供回合号时，为每批新消息分配的负数回合号。 */
  syntheticTurn: number
}

export function createGoalLedger(): GoalLedger {
  return { turns: [], syntheticTurn: 0 }
}

function contractOf(text: string): { goal: string; conditions: string[] } {
  const conditions = completionConditions(text)
  // 规则没有识别出条件时保留完整摘要，避免信息既不在 GOAL 也不在 DONE-WHEN。
  return { goal: conditions.length === 0 ? compactGoalSummary(text) : compactGoalObjective(text), conditions }
}

function sameConditions(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((condition, index) => condition === right[index])
}

function conditionsOf(turn: GoalTurn | undefined): string[] {
  return Array.isArray(turn?.conditions) ? turn.conditions : []
}

function absorbConditionSources(turn: GoalTurn, conditions: readonly string[], sourceMessageId: string | undefined): void {
  turn.conditionSources ??= {}
  for (const condition of conditions) {
    const sources = turn.conditionSources[condition] ?? []
    if (sourceMessageId !== undefined && !sources.includes(sourceMessageId)) sources.push(sourceMessageId)
    turn.conditionSources[condition] = sources
  }
}

function sourceMessageId(message: unknown): string | undefined {
  if (!isRecord(message) || typeof message['id'] !== 'string') return undefined
  const id = message['id'].trim()
  return id.length === 0 ? undefined : id
}

/** 稳定、非安全用途的条件 ID；读取方仍须核对完整条件文本。 */
export function doneWhenConditionId(condition: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < condition.length; index += 1) {
    hash ^= condition.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `dw-${(hash >>> 0).toString(16).padStart(8, '0')}`
}

export interface DoneWhenEntry {
  readonly id: string
  readonly text: string
  readonly sourceMessageIds: readonly string[]
  readonly sourceTurn: number
}

/** 吸收一批进入本步的消息；返回是否有非 ignore 消息。 */
export function absorbGoalMessages(ledger: GoalLedger, messages: readonly unknown[], turn: number | undefined): boolean {
  const intakes = messages
    .map(message => ({ intake: classifyGoalIntake(message), sourceMessageId: sourceMessageId(message) }))
    .filter((entry): entry is typeof entry & { intake: Exclude<GoalIntake, { kind: 'ignore' }> } => entry.intake.kind !== 'ignore')
  if (intakes.length === 0) return false
  const batchTurn = turn ?? (ledger.syntheticTurn -= 1)
  const appendSource = (target: GoalTurn, text: string): void => {
    target.source = target.source === undefined || target.source.length === 0 ? text : `${target.source}\n${text}`
  }
  for (const { intake, sourceMessageId } of intakes) {
    const latest = ledger.turns[ledger.turns.length - 1]
    switch (intake.kind) {
      case 'instruction': {
        const contract = contractOf(intake.text)
        if (latest !== undefined && latest.turn === batchTurn) {
          latest.goal = mergeGoalObjective(latest.goal, intake.text)
          appendSource(latest, intake.text)
          latest.conditions = mergeCompletionConditions(conditionsOf(latest), contract.conditions)
          absorbConditionSources(latest, contract.conditions, sourceMessageId)
          latest.merged = true
        } else {
          ledger.turns.push({ turn: batchTurn, goal: contract.goal, merged: false, source: intake.text, conditions: contract.conditions, conditionSources: {} })
          absorbConditionSources(ledger.turns[ledger.turns.length - 1]!, contract.conditions, sourceMessageId)
        }
        break
      }
      case 'reply': {
        const contract = contractOf(intake.text)
        if (latest !== undefined) {
          latest.goal = mergeGoalObjective(latest.goal, intake.text)
          appendSource(latest, intake.text)
          latest.conditions = mergeCompletionConditions(conditionsOf(latest), contract.conditions)
          absorbConditionSources(latest, contract.conditions, sourceMessageId)
          latest.merged = true
        } else {
          ledger.turns.push({ turn: batchTurn, goal: contract.goal, merged: false, source: intake.text, conditions: contract.conditions, conditionSources: {} })
          absorbConditionSources(ledger.turns[ledger.turns.length - 1]!, contract.conditions, sourceMessageId)
        }
        break
      }
      case 'agent':
        // 子代理汇报也是这种来源：只有尚无目标时才采用。
        if (latest === undefined) {
          const contract = contractOf(intake.text)
          ledger.turns.push({ turn: batchTurn, goal: contract.goal, merged: false, source: intake.text, conditions: contract.conditions, conditionSources: {} })
          absorbConditionSources(ledger.turns[ledger.turns.length - 1]!, contract.conditions, sourceMessageId)
        }
        break
      case 'objective': {
        const contract = contractOf(intake.text)
        if (latest?.goal !== contract.goal || !sameConditions(conditionsOf(latest), contract.conditions)) {
          ledger.turns.push({ turn: batchTurn, goal: contract.goal, merged: false, source: intake.text, conditions: contract.conditions, conditionSources: {} })
          absorbConditionSources(ledger.turns[ledger.turns.length - 1]!, contract.conditions, sourceMessageId)
        }
        break
      }
      case 'continue':
        break
    }
  }
  if (ledger.turns.length > MAX_GOAL_TURNS) ledger.turns.splice(0, ledger.turns.length - MAX_GOAL_TURNS)
  return true
}

export function currentGoal(ledger: GoalLedger): string {
  return ledger.turns[ledger.turns.length - 1]?.goal ?? ''
}

export function currentGoalSource(ledger: GoalLedger): string {
  const turn = ledger.turns[ledger.turns.length - 1]
  return turn?.source ?? turn?.goal ?? ''
}

/** 当前任务明确写出的完成条件；新回合替换旧契约，同回合补充去重追加。 */
export function currentDoneWhen(ledger: GoalLedger): string[] {
  return [...conditionsOf(ledger.turns[ledger.turns.length - 1])]
}

export function currentDoneWhenEntries(ledger: GoalLedger): DoneWhenEntry[] {
  const turn = ledger.turns[ledger.turns.length - 1]
  if (turn === undefined) return []
  return conditionsOf(turn).map(text => ({
    id: doneWhenConditionId(text),
    text,
    sourceMessageIds: [...(turn.conditionSources?.[text] ?? [])],
    sourceTurn: turn.turn,
  }))
}

export function currentContractKey(ledger: GoalLedger): string {
  return [currentGoal(ledger), ...currentDoneWhen(ledger)].join('\n')
}

export function earlierGoals(ledger: GoalLedger): string {
  return ledger.turns.slice(0, -1).reduce((goal, entry) => mergeGoalObjective(goal, entry.goal), '')
}

export function userMessageFromEventData(data: Record<string, unknown>): Record<string, unknown> {
  const eventSource = {
    ...(isRecord(data['source']) ? { source: data['source'] } : {}),
    ...(typeof data['id'] === 'string' ? { id: data['id'] } : {}),
  }
  const raw = data['message']
  return isRecord(raw)
    ? (isRecord(raw['source']) ? raw : { ...raw, ...eventSource })
    : { role: 'user', content: data['content'] ?? data['text'], ...eventSource }
}

/** 中途接管会话时，从历史事件找回最近一个可作目标的消息。 */
export function recoverGoalFromEvents(
  ledger: GoalLedger,
  events: readonly { readonly type?: unknown; readonly data?: unknown }[],
  turn: number | undefined,
  options: { readonly allowAgent?: boolean } = {},
): void {
  const updates: Array<{ text: string; conditions: string[]; sourceMessageId: string | undefined }> = []
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'user/message' || !isRecord(event.data)) continue
    const message = userMessageFromEventData(event.data)
    const intake = classifyGoalIntake(message)
    if (intake.kind === 'reply') {
      updates.unshift({ text: intake.text, conditions: completionConditions(intake.text), sourceMessageId: sourceMessageId(message) })
      continue
    }
    if (intake.kind === 'instruction' || intake.kind === 'objective' || (intake.kind === 'agent' && options.allowAgent === true)) {
      const contract = contractOf(intake.text)
      let goal = contract.goal
      let conditions = contract.conditions
      for (const update of updates) {
        goal = mergeGoalObjective(goal, update.text)
        conditions = mergeCompletionConditions(conditions, update.conditions)
      }
      const recovered: GoalTurn = {
        turn: turn ?? 0,
        goal,
        merged: updates.length > 0,
        source: [intake.text, ...updates.map(update => update.text)].join('\n'),
        conditions,
        conditionSources: {},
      }
      absorbConditionSources(recovered, contract.conditions, sourceMessageId(message))
      for (const update of updates) absorbConditionSources(recovered, update.conditions, update.sourceMessageId)
      ledger.turns = [recovered]
      return
    }
  }
}
