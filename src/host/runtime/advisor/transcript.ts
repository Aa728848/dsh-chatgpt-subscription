import { createToolResultMessage, type ContentBlock, type Message } from '@deepseek-ai/dsh-llm'
import { ADVISOR_SOURCE_SYSTEM_CLOSE, ADVISOR_SOURCE_SYSTEM_OPEN, estimateAdvisorTokens } from './prompt.ts'
/** Persisted by removed progress-update language overrides; never replayed into advice. */
const LEGACY_PROGRESS_LANGUAGE_NOTICE_SOURCE_KIND = 'progress-updates-language'

export interface AdvisorTranscriptProjection {
  imageCount?: number
  messages: Message[]
  sourceSystem: string
  omittedMessages: number
  orphanedToolCalls: number
}

const TRIM_HEAD_CHARS = 4_000
const TRIM_TAIL_CHARS = 2_000

function blockText(block: ContentBlock): string {
  if (block.type === 'text' || block.type === 'reasoning') return block.text
  if (block.type === 'tool-call') return `[tool call ${block.name}] ${block.arguments}`
  if (block.type === 'image') return '[image]'
  if (block.type === 'file') return '[file]'
  return ''
}

function textOf(message: Message): string {
  return message.content.map(blockText).join('\n')
}

function estimate(message: Message): number {
  return Math.max(8, Math.ceil(estimateAdvisorTokens(textOf(message)) * 1.25) + 64
    + message.content.reduce((sum, block) => sum + (block.type === 'image' ? 1024 : 0), 0))
}

/** Conservative input estimate for the projected messages the advisor will receive. */
export function estimateAdvisorTranscript(messages: readonly Message[]): number {
  return messages.reduce((sum, message) => sum + estimate(message), 0)
}

function withoutImages(messages: readonly Message[]): Message[] {
  return messages.map((message) => ({
    ...message,
    content: message.content.map((block): ContentBlock => block.type === 'image'
      ? { type: 'text', text: '[An image appears here; the selected advisor accepts text only.]' }
      : block),
  })) as Message[]
}

/**
 * Collapse a message larger than the whole budget into a head/tail excerpt; otherwise
 * one oversized result evicts all recent evidence or arrives as unexplained truncation.
 */
function trimToBudget(message: Message, characters: number): Message {
  const structural = message.content.filter((block) => block.type !== 'text' && block.type !== 'reasoning')
  const prose = message.content
    .filter((block) => block.type === 'text' || block.type === 'reasoning')
    .map(blockText).join('\n')
  if (prose.length <= characters) return message
  const head = prose.slice(0, Math.min(TRIM_HEAD_CHARS, Math.floor(characters * 0.6)))
  const tail = prose.slice(prose.length - Math.min(TRIM_TAIL_CHARS, Math.floor(characters * 0.3)))
  const dropped = prose.length - head.length - tail.length
  const excerpt = `${head}\n…[${dropped} characters of this ${message.role} message were omitted to fit the advisor context window]…\n${tail}`
  const content: ContentBlock[] = [{ type: 'text', text: excerpt }, ...structural]
  return { ...message, content } as Message
}

export function advisorSourceSystem(input: readonly Message[]): string {
  const source = input.filter((message) => message.role === 'system').map(textOf).filter(Boolean).join('\n\n')
  if (source === '') return ''
  return ADVISOR_SOURCE_SYSTEM_OPEN + '\n' + source + '\n' + ADVISOR_SOURCE_SYSTEM_CLOSE
}

function isProgressLanguageNotice(message: Message): boolean {
  const source = message.source as { kind?: unknown } | undefined
  return message.role === 'user' && source?.kind === LEGACY_PROGRESS_LANGUAGE_NOTICE_SOURCE_KIND
}

/**
 * Fit the original task and recent evidence into the Advisor budget. Calls and
 * results travel as pairs: a `tool-call` is never sent without its result.
 */
export function projectAdvisorTranscript(
  input: readonly Message[],
  options: { contextTokenBudget: number; maxTokens: number; includeImages: boolean; reservedTokens?: number },
): AdvisorTranscriptProjection {
  const sourceSystem = advisorSourceSystem(input)
  // The advisor already receives the current language directive with its own instructions.
  // Remove only host notices by source kind; matching text in a real user message stays.
  const candidates = input.filter((message) => message.role !== 'system' && !isProgressLanguageNotice(message))
  const projected = options.includeImages ? [...candidates] : withoutImages(candidates)
  const firstTaskIndex = projected.findIndex((message) => message.role === 'user' && textOf(message).trim() !== '')
  if (firstTaskIndex < 0) return { messages: projected, sourceSystem, omittedMessages: 0, orphanedToolCalls: 0 }
  // `reservedTokens` is the caller's system prompt outside `sourceSystem`; deduct it
  // here or a long evidence attachment silently pushes the request past the window.
  const reserved = Math.max(0, options.reservedTokens ?? 0)
  const budget = Math.max(1_000, options.contextTokenBudget - options.maxTokens - Math.ceil(sourceSystem.length / 4) - reserved)
  const first = projected[firstTaskIndex]!
  const latest = projected[projected.length - 1]!
  const selected = new Set<Message>([first, latest])
  let spent = estimate(first) + (latest === first ? 0 : estimate(latest))
  for (let index = projected.length - 2; index > firstTaskIndex; index--) {
    const message = projected[index]!
    const cost = estimate(message)
    if (spent + cost > budget) continue
    selected.add(message)
    spent += cost
  }
  const kept = projected.filter((message) => selected.has(message))
  const repaired = repairToolPairs(kept)
  // Selection already fits the whole set; only a single message larger than the entire
  // budget is excerpted here.
  const budgetCharacters = Math.max(600, Math.floor(budget * 4))
  let messages = repaired.messages.map((message) => trimToBudget(message, budgetCharacters))
  // The original task and newest message are kept whatever they cost, so only that pair
  // can push the set past the budget; only then does it fall back to an equal share.
  if (estimate(first) + (latest === first ? 0 : estimate(latest)) > budget) {
    const share = Math.max(600, Math.floor(budgetCharacters / Math.max(1, messages.length)))
    messages = messages.map((message) => trimToBudget(message, share))
  }
  // Trimming is the only pass that rewrites a body, so re-check the pairing invariant.
  const trimmed = repairToolPairs(messages)
  return {
    messages: trimmed.messages,
    sourceSystem,
    omittedMessages: projected.length - kept.length,
    orphanedToolCalls: repaired.orphaned + trimmed.orphaned,
  }
}

/**
 * Drop orphaned tool results and answer every orphaned call with an explicit
 * placeholder in one forward pass, keeping cost linear.
 */
function repairToolPairs(messages: readonly Message[]): { messages: Message[]; orphaned: number } {
  const callIds = new Set<string>()
  const resultIds = new Set<string>()
  for (const message of messages) {
    for (const block of message.content) if (block.type === 'tool-call') callIds.add(block.id)
    if (message.role === 'tool') resultIds.add(String(message.toolCallId))
  }
  const out: Message[] = []
  let orphaned = 0
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (message.role === 'tool') {
      if (callIds.has(String(message.toolCallId))) out.push(message)
      continue
    }
    out.push(message)
    const calls = message.content.filter((block) => block.type === 'tool-call')
    if (calls.length === 0) continue
    // Placeholders go directly after the call; surviving real results follow on the
    // main loop's next iterations.
    for (const block of calls) {
      if (block.type !== 'tool-call' || resultIds.has(block.id)) continue
      orphaned += 1
      out.push(createToolResultMessage({
        callId: block.id as never,
        content: [{ type: 'text', text: '[This tool result fell outside the advisor context window and is unavailable.]' }],
        isError: true,
      }))
    }
  }
  return { messages: out, orphaned }
}
