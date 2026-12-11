/**
 * Projection of this harness's conversation onto ACP prompt content, plus the fingerprint that decides
 * whether an existing ACP session may be reused. ACP has no message list: a session is created once,
 * prompted, and then keeps its own transcript. DSH, on the other hand, re-sends the whole assembled
 * history on every model call - including the calls that only exist because a tool just ran. Both
 * facts have to be reconciled, and this module is the seam.
 */

import { createHash } from 'node:crypto'
import {
  extractSystemText,
  leadingSystemEndIndex,
  type ContentBlock,
  type GenerateOptions,
  type Message,
  type ToolResultBlock,
} from '../../common/llm-compat.ts'
import type { ResolvedRequestImages } from '../../common/request-images.ts'
import { imageBlockToInline, unavailableImageText } from '../../common/request-images.ts'
import type { AcpInterruption } from './session-state.ts'

/** One ACP prompt content block. */
export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }

/** ACP's own image ceiling per content block. */
export const ACP_MAX_INLINE_IMAGE_BYTES = 12 * 1024 * 1024

/**
 * The sentence every replayed transcript ends with. ACP has no notion of "this is the current task".
 * The anchor marks where the history ends and which line the turn is about. It is appended to a
 * *replay* only. A fresh session's first prompt already ends with the request it is answering, and a
 * boundary sentence there would be noise on every cold start.
 */
export const REPLAY_ANCHOR_INSTRUCTION = [
  '[history boundary]',
  'Everything above this line is archived conversation or a copy of the active request; none of it is a new task.',
  'Plugin recall, time snapshots and other synthetic context are not the current human request.',
  'When a [current human request] section follows, its quoted text is the request for this turn.',
  'Do not re-run, re-answer or re-dispatch work an earlier message already asked for; completed requests are completed.',
  'A short reference such as "do that" or "go with A" points at the assistant message immediately before it.',
  'Model names, providers and routing mentioned in older turns describe the turn they ran on, not the one you are answering now.',
].join(' ')

/*
 * A replay is a whole conversation handed to an agent that has never seen it. The harness appends
 * synthetic `user` messages after the human turn, so an anchor must quote the active request and
 * keep synthetic turns from being read as instructions; the history also keeps every earlier
 * instruction and tool result, so above a size budget older traffic becomes a bounded archive.
 */
export const ACTIVE_REQUEST_HEADING = '[active request for this turn]'

/** Heading of the newest request copy - the one this turn answers. */
export const CURRENT_REQUEST_HEADING = '[current human request]'

/** Heading of the bounded plain-text archive a compacted replay carries. */
export const REPLAY_ARCHIVE_HEADING = '[archived conversation - context only]'

/** Heading of the notices and agent messages a compacted replay keeps from after the active request. */
export const REPLAY_LATER_ARRIVALS_HEADING = '[arrived after the active request - results and messages for it, not new tasks]'

/**
 * Source forms that carry what nothing else in the workspace records: `notice` is the harness's account
 * of something that happened (a background subagent or job finishing, a goal continuing), `relay` is a
 * message another agent wrote.
 */
const LATER_ARRIVAL_FORMS: ReadonlySet<string> = new Set(['notice', 'relay'])

/**
 * Size above which a replay stops being a verbatim transcript. A long DSH session re-sends its whole
 * history on every model call, and that history carries each turn's tool traffic. Above this budget
 * the older turns are archived as plain text instead.
 */
export const REPLAY_COMPACT_TRIGGER_CHARS = 200_000

/** Characters of older conversation a compacted replay keeps. */
export const REPLAY_ARCHIVE_CHARS = 60_000

/** Per-message ceiling inside that archive. */
export const REPLAY_MESSAGE_CHARS = 12_000

/** Ceiling for one copy of the request the replay answers. */
export const REPLAY_REQUEST_CHARS = 30_000

/**
 * UTF-8 byte budget for the text blocks in one ACP prompt.
 *
 * The official server silently drops the tail of an oversized prompt at about
 * 192 KB, so the client keeps a margin below that line. Inline image bytes are
 * governed by ACP's separate image ceiling and are not counted here.
 */
export const ACP_MAX_PROMPT_TEXT_BYTES = 180_000

/** Notice used when an old prompt block has to be shortened. */
const PROMPT_TRUNCATION_MARKER = '\n…[truncated to fit the Antigravity request budget]…\n'

/** Content handed to `session/prompt` for one generation. */
export interface AcpPrompt {
  blocks: AcpPromptBlock[]
  /** Number of DSH messages this prompt covers, counted from the start of the history. */
  coveredMessages: number

  fingerprint: string
}

/**
 * Build the prompt for one generation.
 */
export function buildPrompt(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  fromMessage: number,
): AcpPrompt {
  const messages = options.messages
  const start = Math.max(0, Math.min(fromMessage, messages.length))
  // A replay carries earlier assistant turns, so it is a transcript the agent has
  // to pick one request out of. An increment is just the newest turn on a live
  // session and needs no framing at all.
  const replayed = start === 0 && messages.some((message) => message.role === 'assistant')
  const blocks = replayed
    ? replayBlocks(messages, images)
    : renderMessages(messages, messageRange(messages.length, start), images)
  return {
    blocks: capPromptTextBytes(blocks),
    coveredMessages: messages.length,
    fingerprint: fingerprintMessages(messages, 0, messages.length),
  }
}

/**
 * Keep the UTF-8 text budget below the official server's silent cut-off.
 *
 * The first block and the request tail are protected while older middle blocks
 * are discarded. If a protected block is still too large, it is shortened from
 * the middle so the newest request remains identifiable. Images are left alone:
 * ACP has a separate image ceiling for them.
 */
export function capPromptTextBytes(
  blocks: readonly AcpPromptBlock[],
  maxBytes = ACP_MAX_PROMPT_TEXT_BYTES,
): AcpPromptBlock[] {
  const next = blocks.map((block) => block.type === 'text' ? { ...block } : block)
  let total = promptTextBytes(next)
  if (total <= maxBytes) return next

  let protectedFrom = next.length - 1
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const block = next[index]
    if (block?.type !== 'text') continue
    if (block.text.includes(CURRENT_REQUEST_HEADING) || block.text === REPLAY_ANCHOR_INSTRUCTION) {
      protectedFrom = index
      break
    }
  }

  // Drop old middle text first. The system preamble (index 0) and the current
  // request/anchor tail survive this pass.
  const keep = next.map(() => true)
  for (let index = 1; index < protectedFrom && total > maxBytes; index += 1) {
    const block = next[index]
    if (block?.type !== 'text') continue
    total -= promptBlockBytes(block)
    keep[index] = false
  }
  let result = next.filter((_, index) => keep[index])

  // If a single protected block is still too large, trim the largest text block
  // first. Each iteration must strictly shrink `total` or remove a text block so
  // JSON wrapper/escape overhead can never trap the loop.
  total = promptTextBytes(result)
  while (total > maxBytes) {
    let largestIndex = -1
    let largestBytes = -1
    for (let index = 0; index < result.length; index += 1) {
      const block = result[index]
      if (block?.type !== 'text') continue
      const bytes = promptBlockBytes(block)
      if (bytes > largestBytes) {
        largestBytes = bytes
        largestIndex = index
      }
    }
    if (largestIndex < 0) break
    const block = result[largestIndex]
    if (block?.type !== 'text') break
    if (block.text === '') {
      result.splice(largestIndex, 1)
      total -= largestBytes
      continue
    }
    const rawBytes = Buffer.byteLength(block.text, 'utf8')
    const jsonOverhead = largestBytes - rawBytes
    const target = Math.max(0, largestBytes - (total - maxBytes) - jsonOverhead)
    const shortened = truncateUtf8(block.text, target)
    if (shortened === '' || shortened === block.text) {
      result.splice(largestIndex, 1)
      total -= largestBytes
      continue
    }
    block.text = shortened
    const updatedBytes = promptBlockBytes(block)
    if (updatedBytes >= largestBytes) {
      result.splice(largestIndex, 1)
      total -= largestBytes
      continue
    }
    total -= largestBytes - updatedBytes
  }
  result = result.filter((block) => block.type !== 'text' || block.text !== '')
  return result
}

function promptTextBytes(blocks: readonly AcpPromptBlock[]): number {
  let total = 0
  for (const block of blocks) {
    if (block.type !== 'text') continue
    total += promptBlockBytes(block)
  }
  return total
}

function promptBlockBytes(block: Extract<AcpPromptBlock, { type: 'text' }>): number {
  return Buffer.byteLength(JSON.stringify(block), 'utf8')
}

/** Shorten one UTF-8 string from the middle without crossing the byte budget. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  const markerBytes = Buffer.byteLength(PROMPT_TRUNCATION_MARKER, 'utf8')
  if (maxBytes <= markerBytes) return ''
  let body = maxBytes - markerBytes
  let result = ''
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const head = Math.floor(body * 0.6)
    const tail = Math.max(0, body - head)
    result = `${bytes.subarray(0, head).toString('utf8')}${PROMPT_TRUNCATION_MARKER}${bytes.subarray(bytes.length - tail).toString('utf8')}`
    const over = Buffer.byteLength(result, 'utf8') - maxBytes
    if (over <= 0) return result
    body = Math.max(0, body - Math.max(16, over))
  }
  return ''
}

/**
 * Digest over a message range. Only the parts the model can see take part: role, block type and
 * payload. Ids and sources are deliberately excluded, because DSH re-stamps them between generations
 * and a fingerprint that changed on every turn would force a cold replay every time.
 */
export function fingerprintMessages(messages: readonly Message[], from: number, to: number): string {
  const hash = createHash('sha256')
  for (let index = from; index < to; index += 1) {
    const message = messages[index]
    if (message === undefined) continue
    hash.update(message.role)
    hash.update('\u0000')
    for (const block of message.content) hash.update(canonicalBlock(block))
    hash.update('\u0001')
  }
  return hash.digest('hex')
}

/**
 * Digest over the tool catalogue an ACP session's bridge exposes. The catalogue is fixed when the
 * session is created: the agent listed it once, and the bridge answers `listChanged: false`, so a
 * agent. The digest is therefore part of "may this session be reused", and a changed catalogue forces
 * a fresh session.
 */
export function fingerprintTools(tools: GenerateOptions['tools']): string {
  const hash = createHash('sha256')
  const entries = (tools ?? [])
    .map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      parameters: JSON.stringify(tool.parameters ?? {}),
    }))
    .sort((left, right) => (left.name === right.name ? 0 : left.name < right.name ? -1 : 1))
  for (const entry of entries) {
    hash.update(entry.name)
    hash.update('\u0000')
    hash.update(entry.description)
    hash.update('\u0000')
    hash.update(entry.parameters)
    hash.update('\u0001')
  }
  return hash.digest('hex')
}

/**
 * Whether `messages` still begins with everything a live ACP session has seen.
 */
export function canContinue(
  messages: readonly Message[],
  covered: number,
  fingerprint: string,
): boolean {
  if (covered <= 0 || covered >= messages.length) return false
  return fingerprintMessages(messages, 0, covered) === fingerprint
}

/**
 * Whether `messages` still begins with everything an interrupted ACP session has seen.
 *
 * Unlike {@link canContinue}, nothing new is required. The retry of an interrupted generation
 * re-sends exactly the history the cancelled turn was answering, and the session continues from
 * where that turn stopped rather than from a new message.
 */
export function canContinueInterrupted(
  messages: readonly Message[],
  covered: number,
  fingerprint: string,
): boolean {
  if (covered <= 0 || covered > messages.length) return false
  return fingerprintMessages(messages, 0, covered) === fingerprint
}

/**
 * Whether one message is something a person wrote in this conversation: a user message that is
 * neither a tool result nor context the harness or a plugin injected. A message with no source is
 * counted as human, like everywhere else in this module.
 */
export function isHumanMessage(message: Message): boolean {
  if (message.role !== 'user') return false
  if (message.content.some((block) => block.type === 'tool-result')) return false
  const kind = message.source?.kind
  return kind === undefined || kind === 'user'
}

/**
 * Whether a message the agent has not seen yet has to reach it: everything DSH appended except the
 * agent's own answers and the tool results it is waiting for. That is what a person wrote, and also
 * what the harness delivers on its own - a background subagent or job finishing, another agent's
 * message, a goal continuing, a reminder, instructions or context that changed. The next prompt carries
 * all of it (see {@link buildPrompt}); a running turn has to receive the same, or it is lost.
 */
export function isDeliverableMessage(message: Message): boolean {
  if (message.role !== 'user' && message.role !== 'system' && message.role !== 'developer') return false
  if (message.content.some((block) => block.type === 'tool-result')) return false
  if (message.role === 'system') return extractSystemText(message.content).trim() !== ''
  return message.content.some((block) =>
    (block.type === 'text' && block.text.trim() !== '') || block.type === 'image' || block.type === 'file')
}

/**
 * One message rendered exactly as the next prompt would carry it: its text, then its images. A running
 * turn receives the same rendering, so what arrives mid-turn and what arrives between turns cannot drift
 * apart. `admitImage` is the inline-image budget the caller shares across everything it sends at once.
 */
export function renderDeliverable(
  message: Message,
  images: ResolvedRequestImages,
  admitImage: (bytes: number) => boolean,
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  appendMessage(blocks, message, images, admitImage)
  return blocks
}

/**
 * The note that opens the prompt continuing an interrupted session.
 *
 * ACP has no request that resumes a cancelled turn, so the continuation is a new prompt on the same
 * session. Without this note the agent receives either an empty prompt or the next message with no
 * sign that its previous turn was cut off, and has to guess whether its unfinished work counts.
 */
export function interruptionNotice(reason: AcpInterruption, followedByHumanMessage: boolean): string {
  const lines = [
    '[interrupted turn]',
    reason === 'timeout'
      ? 'Your previous turn in this conversation was cancelled before it finished, because the client received no output from you for too long.'
      : 'Your previous turn in this conversation was stopped before it finished.',
    'Everything before that point, including every tool result you received, is still part of this conversation.',
  ]
  if (followedByHumanMessage) {
    lines.push('The conversation continues with the message below.')
  } else {
    lines.push('Continue the task from where you stopped, without repeating steps that already completed.')
    if (reason === 'timeout') {
      lines.push('If you were composing one very large tool call, such as writing a long document in a single call, split the work into several smaller calls.')
    }
  }
  return lines.join(' ')
}

/**
 * First message a restored ACP session still needs.
 *
 * A completed pointer covers the request DSH sent, while the next harness history
 * also contains the assistant message that ACP produced for it. That answer already
 * lives in the restored server session, so echoing it would duplicate the turn.
 */
export function restoredPromptStart(messages: readonly Message[], covered: number): number {
  let start = Math.max(0, Math.min(covered, messages.length))
  while (messages[start]?.role === 'assistant') start += 1
  return start
}

/*
 * Replay framing: synthetic user messages follow the human turn, so the request is quoted explicitly.
 * Earlier instructions and tool traffic are retained once; above the budget, older tool traffic becomes
 * a bounded plain-text archive so the newest request stays visible.
 */

/** Whether a system message carries DSH 0.2.3+ section attribution (incremental deltas). */
function hasSectionedSystemSource(message: Message | undefined): boolean {
  return message?.role === 'system'
    && message.source?.kind === 'system-prompt'
    && Array.isArray(message.source.sections)
}

/** Indices of the messages a replay carries, with superseded legacy snapshots dropped. */
function keptIndices(messages: readonly Message[]): number[] {
  const leadingEnd = leadingSystemEndIndex(messages)
  let newestDeveloper = -1
  let hasSectionedSystem = false
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role === 'developer') newestDeveloper = index
    if (hasSectionedSystemSource(message)) hasSectionedSystem = true
  }
  // Legacy DSH (<=0.2.2) stacked full system snapshots at the head without
  // section attribution; keep only the newest leading snapshot there while
  // preserving every mid-conversation incremental system delta (DSH 0.2.3+).
  const newestLeadingSystem = leadingEnd - 1
  const kept: number[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const role = messages[index]?.role
    if (role === 'system' && !hasSectionedSystem && index < leadingEnd && index !== newestLeadingSystem) continue
    if (role === 'developer' && index !== newestDeveloper) continue
    kept.push(index)
  }
  return kept
}

/** Ascending indices of one message range. */
function messageRange(length: number, from: number): number[] {
  const indices: number[] = []
  for (let index = from; index < length; index += 1) indices.push(index)
  return indices
}

/** Render the given messages as prompt blocks, sharing one inline-image budget. */
function renderMessages(
  messages: readonly Message[],
  indices: readonly number[],
  images: ResolvedRequestImages,
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  let inlineBytes = 0
  const admitImage = (bytes: number): boolean => {
    inlineBytes += bytes
    return inlineBytes <= ACP_MAX_INLINE_IMAGE_BYTES
  }
  for (const index of indices) {
    const message = messages[index]
    if (message === undefined) continue
    appendMessage(blocks, message, images, admitImage)
  }
  return blocks
}

/** Source kind the harness stamps on the user message a compaction leaves behind. */
const COMPACT_CHECKPOINT_KIND = 'compact-checkpoint'

/**
 * Whether this `user` message was injected by something other than a human. A compaction checkpoint is
 * the other message that must count: it replaces the span that carried the task, so after an in-turn
 * compaction it is the only message left saying what the turn is about. Filtered as noise, the cold
 * replay carried no request at all and the agent answered that none was given.
 */
function isSyntheticUserMessage(message: Message): boolean {
  if (message.role !== 'user') return false
  const kind = message.source?.kind
  return typeof kind === 'string' && kind !== 'user' && kind !== COMPACT_CHECKPOINT_KIND
}

/** Index of the newest message a human actually wrote. */
function lastHumanRequestIndex(messages: readonly Message[]): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'user') continue
    if (isSyntheticUserMessage(message)) continue
    return index
  }
  return undefined
}

/**
 * Human requests and assistant answers in order, used to prove that a loaded
 * ACP session replayed the conversation its durable pointer names. Tool-only
 * messages and synthetic context contribute no comparable text.
 */
export function recoveryTextSequence(messages: readonly Message[]): string[] {
  const texts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    if (isSyntheticUserMessage(message)) continue
    const text = plainTextOf(message)
    if (text !== '') texts.push(text)
  }
  return texts
}

/** The text one message contributes to a request quote or to the archive. */
function plainTextOf(message: Message): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') {
      if (block.text.trim() !== '') parts.push(block.text)
      continue
    }
    if (block.type === 'file') {
      const name = (block.attachment as { name?: string }).name ?? 'attachment'
      parts.push(`[file attached: ${name}]`)
    }
  }
  return parts.join('\n').trim()
}


function estimateReplayChars(messages: readonly Message[], indices: readonly number[]): number {
  let total = 0
  for (const index of indices) {
    const message = messages[index]
    if (message === undefined) continue
    for (const block of message.content) {
      if (block.type === 'text') total += block.text.length
      else if (block.type === 'tool-call') total += block.name.length + Math.min(block.arguments.length, 4096) + 16
      else if (block.type === 'tool-result') {
        const body = (block as ToolResultBlock).content.map(renderResultBlock).join('\n')
        total += Math.min(body.length, 8192) + 24
      } else if (block.type === 'image') total += 256
      else if (block.type === 'file') total += 64
    }
    total += 8
  }
  return total
}

/** One headed copy of the request, or nothing when the request has no text. */
function requestBlock(heading: string, text: string): AcpPromptBlock | undefined {
  return text === '' ? undefined : { type: 'text', text: `${heading}\n${text}` }
}

/** Whether a message belongs in the compacted archive. */
function isArchivable(message: Message | undefined): boolean {
  if (message === undefined) return false
  if (message.role !== 'user' && message.role !== 'assistant') return false
  if (isSyntheticUserMessage(message)) return false
  return plainTextOf(message) !== ''
}

/**
 * Plain-text archive entries, newest first until the budget is spent.
 *
 * Tool calls, tool results, reasoning and images stay out: they are what made the
 * replay unreadable, and an agent that needs their detail can read the workspace.
 */
function boundedArchive(messages: readonly Message[], indices: readonly number[]): { entries: string[]; omitted: number } {
  const entries: string[] = []
  let budget = REPLAY_ARCHIVE_CHARS
  let omitted = 0
  for (let position = indices.length - 1; position >= 0; position -= 1) {
    const message = messages[indices[position] ?? -1]
    if (message === undefined) continue
    const text = truncate(plainTextOf(message), REPLAY_MESSAGE_CHARS)
    if (text.length > budget) {
      omitted += 1
      continue
    }
    budget -= text.length
    entries.push(`[${message.role}]\n${text}`)
  }
  return { entries: entries.reverse(), omitted }
}

/**
 * The notices and agent messages that arrived after the active request, newest kept first within the
 * request budget. A compacted replay leaves out everything after the request, which is right for tool
 * traffic the agent can redo from the workspace but not for these: a subagent's result or another
 * agent's message exists nowhere else. They stay above the history boundary, as context for the
 * request rather than requests of their own.
 */
function laterArrivals(messages: readonly Message[], kept: readonly number[], requestIndex: number | undefined): string[] {
  const entries: string[] = []
  let budget = REPLAY_REQUEST_CHARS
  for (let position = kept.length - 1; position >= 0; position -= 1) {
    const index = kept[position] ?? -1
    if (requestIndex !== undefined && index <= requestIndex) break
    const message = messages[index]
    if (message?.role !== 'user') continue
    const form = (message.source as { form?: unknown } | undefined)?.form
    if (typeof form !== 'string' || !LATER_ARRIVAL_FORMS.has(form)) continue
    const text = truncate(plainTextOf(message), REPLAY_MESSAGE_CHARS)
    if (text === '' || text.length > budget) continue
    budget -= text.length
    entries.push(text)
  }
  return entries.reverse()
}

/** The request's own images and files, which the archive does not carry. */
function requestAttachments(message: Message, images: ResolvedRequestImages): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  let inlineBytes = 0
  const admitImage = (bytes: number): boolean => {
    inlineBytes += bytes
    return inlineBytes <= ACP_MAX_INLINE_IMAGE_BYTES
  }
  for (const block of message.content) {
    if (block.type !== 'image' && block.type !== 'file') continue
    const rendered = renderBlock(block, images, admitImage)
    if (rendered === undefined) continue
    blocks.push(typeof rendered === 'string' ? { type: 'text', text: rendered } : rendered)
  }
  return blocks
}

/** Blocks for a replay of the whole history. */
function replayBlocks(messages: readonly Message[], images: ResolvedRequestImages): AcpPromptBlock[] {
  const kept = keptIndices(messages)
  const requestIndex = lastHumanRequestIndex(messages)
  const requestMessage = requestIndex === undefined ? undefined : messages[requestIndex]
  const request = requestMessage === undefined ? '' : truncate(plainTextOf(requestMessage), REPLAY_REQUEST_CHARS)
  if (estimateReplayChars(messages, kept) <= REPLAY_COMPACT_TRIGGER_CHARS) {
    const blocks = renderMessages(messages, kept, images)
    blocks.push({ type: 'text', text: REPLAY_ANCHOR_INSTRUCTION })
    const current = requestBlock(CURRENT_REQUEST_HEADING, request)
    if (current !== undefined) blocks.push(current)
    return blocks
  }
  return compactReplayBlocks(messages, kept, requestIndex, requestMessage, request, images)
}

/** Blocks for a replay too large to send verbatim. */
function compactReplayBlocks(
  messages: readonly Message[],
  kept: readonly number[],
  requestIndex: number | undefined,
  requestMessage: Message | undefined,
  request: string,
  images: ResolvedRequestImages,
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  const instructions = kept.filter((index) => {
    const role = messages[index]?.role
    return role === 'system' || role === 'developer'
  })
  blocks.push(...renderMessages(messages, instructions, images))
  const active = requestBlock(ACTIVE_REQUEST_HEADING, request)
  if (active !== undefined) blocks.push(active)

  const history = kept.filter((index) => (requestIndex === undefined || index < requestIndex) && isArchivable(messages[index]))
  const archive = boundedArchive(messages, history)
  blocks.push({
    type: 'text',
    text: [
      REPLAY_ARCHIVE_HEADING,
      `${archive.entries.length} earlier messages kept, ${archive.omitted} dropped for length.`,
      'Earlier tool calls, tool results, images and synthetic context are not replayed; re-read the workspace if an older turn needs their detail.',
    ].join('\n'),
  })
  for (const entry of archive.entries) blocks.push({ type: 'text', text: entry })

  const later = laterArrivals(messages, kept, requestIndex)
  if (later.length > 0) {
    blocks.push({ type: 'text', text: REPLAY_LATER_ARRIVALS_HEADING })
    for (const entry of later) blocks.push({ type: 'text', text: entry })
  }

  blocks.push({ type: 'text', text: REPLAY_ANCHOR_INSTRUCTION })
  const current = requestBlock(CURRENT_REQUEST_HEADING, request)
  if (current !== undefined) blocks.push(current)
  if (requestMessage !== undefined) blocks.push(...requestAttachments(requestMessage, images))
  return blocks
}

/** Render one message into prompt blocks. */
function appendMessage(
  blocks: AcpPromptBlock[],
  message: Message,
  images: ResolvedRequestImages,
  admitImage: (bytes: number) => boolean,
): void {
  const textParts: string[] = []
  const trailing: AcpPromptBlock[] = []
  for (const block of message.content) {
    const rendered = renderBlock(block, images, admitImage)
    if (rendered === undefined) continue
    if (typeof rendered === 'string') textParts.push(rendered)
    else trailing.push(rendered)
  }
  const text = message.role === 'system'
    ? extractSystemText(message.content)
    : textParts.join('\n').trim()
  if (text !== '') blocks.push({ type: 'text', text: decorate(message, text) })
  blocks.push(...trailing)
}

/**
 * Render one block. undefined for a block the prompt must not carry.
 */
function renderBlock(
  block: ContentBlock,
  images: ResolvedRequestImages,
  admitImage: (bytes: number) => boolean,
): string | AcpPromptBlock | undefined {
  switch (block.type) {
    case 'text':
      return block.text
    case 'reasoning':
      // Reasoning stays out of the prompt: the agent produces its own, and
      // replaying another model's trace into this one is content invention.
      return undefined
    case 'image': {
      const inline = imageBlockToInline(block as unknown as Record<string, unknown>, images)
      if (inline === undefined) return unavailableImageText(block as unknown as Record<string, unknown>)
      const bytes = Math.ceil(inline.data.length * 0.75)
      if (!admitImage(bytes)) {
        return '[image omitted: this turn already carries the maximum inline image payload the agent accepts]'
      }
      return { type: 'image', mimeType: inline.mediaType, data: inline.data }
    }
    case 'file': {
      const name = (block.attachment as { name?: string }).name ?? 'attachment'
      return `[file attached: ${name}]`
    }
    case 'tool-call':
      return `[tool call] ${block.name}(${truncate(block.arguments, 4096)})`
    case 'tool-result': {
      const result = block as ToolResultBlock
      const body = result.content.map(renderResultBlock).join('\n')
      return `[tool result${result.isError === true ? ' (error)' : ''}] ${truncate(body, 8192)}`
    }
    case 'tool-addition':
    case 'tool-removal':
      return undefined
    default:
      return undefined
  }
}

function renderResultBlock(block: ContentBlock): string {
  if (block.type === 'text') return block.text
  if (block.type === 'image') return '[image]'
  if (block.type === 'file') return '[file]'
  return ''
}

/** Prefix a message with the role marker the agent needs to tell turns apart. */
function decorate(message: Message, text: string): string {
  if (message.role === 'system') return `[system]\n${text}`
  if (message.role === 'developer') return `[developer]\n${text}`
  if (message.role === 'assistant') return `[assistant]\n${text}`
  return text
}

/** Durable id of the attachment behind one block, or an empty string. */
function attachmentIdOf(block: ContentBlock): string {
  const attachment = (block as { attachment?: { attachmentId?: unknown } }).attachment
  return typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : ''
}

/** Canonical text for one block, used only for the fingerprint. */
function canonicalBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return `text:${block.text}`
    case 'reasoning':
      return `reasoning:${block.text}`
    case 'tool-call':
      return `call:${block.name}:${block.arguments}`
    case 'tool-result':
      return `result:${(block as ToolResultBlock).toolCallId}:${(block as ToolResultBlock).isError === true ? '1' : '0'}`
    case 'image':
      // An inline image may arrive without an attachment reference; a digest that
      // threw on one would fail the whole prompt build for a message it can still
      // send.
      return `image:${attachmentIdOf(block)}`
    case 'file':
      return `file:${attachmentIdOf(block)}`
    default:
      return block.type
  }
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}
