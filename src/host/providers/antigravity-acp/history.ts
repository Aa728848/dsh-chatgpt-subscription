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
import { fitPromptEntries, promptTextBytes, type PromptBudgetEntry, type PromptBudgetResult } from './history-budget.ts'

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

/** Heading of the recent call/result pairs retained as evidence in a bounded projection. */
export const RECENT_TOOL_EVIDENCE_HEADING = '[recent tool evidence - calls, results, identifiers and status]'

/**
 * Size above which a replay stops being a verbatim transcript. A long DSH session re-sends its whole
 * history on every model call, and that history carries each turn's tool traffic. Above this budget
 * older prose is archived while recent tool call/result evidence remains bounded and explicit.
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

/** Explicit instructions supplied by the adapter alongside the projected history. */
export interface AcpPromptBuildOptions {
  /** Instructions placed at the very head and counted against the final byte budget. */
  preamble?: readonly AcpPromptBlock[]
  /** The initial system prompt is already present in the live ACP session. */
  systemInSession?: boolean
}

/** Content handed to `session/prompt` for one generation. */
export interface AcpPrompt {
  blocks: AcpPromptBlock[]
  /** Number of DSH messages this prompt covers, counted from the start of the history. */
  coveredMessages: number

  fingerprint: string
  /** True whenever history, text, images or tool evidence were reduced for this projection. */
  lossy: boolean
}

type ProjectionPurpose = 'normal' | 'compaction' | 'auxiliary'

const PRIORITY_PREAMBLE = 100
const PRIORITY_CURRENT = 100
const PRIORITY_LATEST_ARRIVAL = 96
const PRIORITY_SYSTEM = 92
const PRIORITY_ANCHOR = 100

function projectionPurpose(purpose: string | undefined): ProjectionPurpose {
  if (purpose === undefined || purpose === 'assistant') return 'normal'
  return purpose === 'compaction' ? 'compaction' : 'auxiliary'
}

/**
 * Build the prompt for one generation.
 *
 * Ordinary conversation requests are replay-shaped only on a cold start; auxiliary title/report
 * and compaction requests keep their final directive as the thing being answered, without being
 * mistaken for a fresh human task or a conversational replay.
 */
export function buildPrompt(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  fromMessage: number,
  projection: AcpPromptBuildOptions = {},
): AcpPrompt {
  const messages = options.messages
  const start = Math.max(0, Math.min(fromMessage, messages.length))
  const purpose = projectionPurpose(options.purpose)
  const state: RenderState = {
    lossy: false,
    toolStatus: toolStatusMap(messages),
  }
  const fitted = purpose === 'normal'
    ? (start === 0 && messages.some((message) => message.role === 'assistant')
      ? replayBlocks(messages, images, options, projection, state)
      : freshBlocks(messages, images, start, options, projection, state))
    : purposeBlocks(messages, images, start, purpose, options, projection, state)
  return {
    blocks: fitted.blocks,
    coveredMessages: messages.length,
    fingerprint: fingerprintMessages(messages, 0, messages.length),
    lossy: state.lossy || fitted.lossy,
  }
}

/**
 * Keep the UTF-8 text budget below the official server's silent cut-off.
 *
 * The first block and the request/anchor tail remain protected while older middle
 * text is discarded. If a protected block is still too large, it is shortened from
 * the middle so the newest request remains identifiable. Images are left alone:
 * ACP has a separate image ceiling for them.
 */
export function capPromptTextBytes(
  blocks: readonly AcpPromptBlock[],
  maxBytes = ACP_MAX_PROMPT_TEXT_BYTES,
): AcpPromptBlock[] {
  const next = blocks.map((block) => block.type === 'text' ? { ...block } : block)
  if (next.length === 0 || promptTextBytes(next) <= maxBytes) return next
  let protectedFrom = next.length - 1
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const block = next[index]
    if (block?.type !== 'text') continue
    if (block.text.includes(CURRENT_REQUEST_HEADING) || block.text === REPLAY_ANCHOR_INSTRUCTION) {
      protectedFrom = index
      break
    }
  }
  return fitPromptEntries(next.map((block, index) => ({
    blocks: [block],
    priority: 0,
    essential: index === 0 || index >= protectedFrom,
  })), maxBytes).blocks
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
    for (const block of message.content) {
      const encoded = canonicalBlock(block)
      hash.update(`${encoded.length}:`).update(encoded)
    }
    hash.update('\u0001')
  }
  return hash.digest('hex')
}

/**
 * The bridge catalogue is fixed during a live session. A changed name, description,
 * or schema requires a new session even when its conversation prefix still matches.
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
 * Above the budget, older prose becomes a bounded archive while recent tool pairs and the active
 * request stay visible with explicit loss markers.
 */

/** Whether a system message carries DSH 0.2.3+ section attribution (incremental deltas). */
function hasSectionedSystemSource(message: Message | undefined): boolean {
  return message?.role === 'system'
    && message.source?.kind === 'system-prompt'
    && Array.isArray(message.source.sections)
}

interface RenderState {
  lossy: boolean
  toolStatus: ReadonlyMap<string, 'ok' | 'error'>
}

/** Indices of the messages a replay carries, with superseded legacy snapshots dropped. */
function keptIndices(messages: readonly Message[], systemInSession = false): number[] {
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
    if (role === 'system' && index < leadingEnd && systemInSession) continue
    if (role === 'system' && !hasSectionedSystem && !systemInSession && index < leadingEnd && index !== newestLeadingSystem) continue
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

function imageAdmitter(): (bytes: number) => boolean {
  let inlineBytes = 0
  return (bytes: number): boolean => {
    inlineBytes += bytes
    return inlineBytes <= ACP_MAX_INLINE_IMAGE_BYTES
  }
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

/** Whether a user message is something a person wrote rather than harness-injected context. */
export function isHumanMessage(message: Message): boolean {
  if (message.role !== 'user') return false
  const kind = message.source?.kind
  return kind === undefined || kind === 'user'
}

/**
 * Whether a message the agent has not seen yet has to reach it: everything DSH appended except the
 * agent's own answers and the tool results it is waiting for. That includes what a person wrote and
 * what the harness delivers on its own - a background subagent or job finishing, another agent's
 * message, a goal continuing, a reminder, instructions or context that changed.
 */
export function isDeliverableMessage(message: Message): boolean {
  if (message.role !== 'user' && message.role !== 'system' && message.role !== 'developer') return false
  if (message.content.some((block) => block.type === 'tool-result')) return false
  if (message.role === 'system') return extractSystemText(message.content).trim() !== ''
  return message.content.some((block) =>
    (block.type === 'text' && block.text.trim() !== '') || block.type === 'image' || block.type === 'file')
}

/** Render one message exactly as the next prompt would carry it. */
export function renderDeliverable(
  message: Message,
  images: ResolvedRequestImages,
  admitImage: (bytes: number) => boolean,
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  appendMessage(blocks, message, images, admitImage)
  return blocks
}

function toolStatusMap(messages: readonly Message[]): Map<string, 'ok' | 'error'> {
  const status = new Map<string, 'ok' | 'error'>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type !== 'tool-result') continue
      const result = block as ToolResultBlock
      status.set(String(result.toolCallId), result.isError === true ? 'error' : 'ok')
    }
  }
  return status
}

/** Index of the newest message a human actually wrote, optionally within a selected range. */
function lastHumanRequestIndex(messages: readonly Message[], indices?: readonly number[]): number | undefined {
  const positions = indices === undefined
    ? messageRange(messages.length, 0)
    : indices
  for (let position = positions.length - 1; position >= 0; position -= 1) {
    const index = positions[position] ?? -1
    const message = messages[index]
    if (message === undefined || message.role !== 'user') continue
    if (isSyntheticUserMessage(message)) continue
    return index
  }
  return undefined
}

function hasToolEvidence(message: Message | undefined): boolean {
  return message?.content.some((block) => block.type === 'tool-call' || block.type === 'tool-result') === true
}

function arrivalForm(message: Message | undefined): string | undefined {
  if (message?.role !== 'user') return undefined
  const form = (message.source as { form?: unknown } | undefined)?.form
  return typeof form === 'string' && LATER_ARRIVAL_FORMS.has(form) ? form : undefined
}

/** Latest notice/relay arrival in a selected range, which must outrank trailing reminders. */
function lastArrivalIndex(messages: readonly Message[], indices: readonly number[], afterIndex = -1): number | undefined {
  for (let position = indices.length - 1; position >= 0; position -= 1) {
    const index = indices[position] ?? -1
    if (index <= afterIndex) break
    if (arrivalForm(messages[index]) !== undefined) return index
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
 * Tool evidence is projected separately so retaining recent calls does not make older prose unbounded.
 */
function boundedArchive(messages: readonly Message[], indices: readonly number[], state: RenderState): { entries: string[]; omitted: number } {
  const entries: string[] = []
  let budget = REPLAY_ARCHIVE_CHARS
  let omitted = 0
  for (let position = indices.length - 1; position >= 0; position -= 1) {
    const message = messages[indices[position] ?? -1]
    if (message === undefined) continue
    const text = truncate(plainTextOf(message), REPLAY_MESSAGE_CHARS, state)
    if (text.length > budget) {
      omitted += 1
      state.lossy = true
      continue
    }
    budget -= text.length
    entries.push(`[${message.role}]\n${text}`)
  }
  return { entries: entries.reverse(), omitted }
}

/** Source forms that carry what nothing else in the workspace records. */
const LATER_ARRIVAL_FORMS: ReadonlySet<string> = new Set(['notice', 'relay'])

/**
 * Notices and agent messages that arrived after the active request, newest kept first within the
 * request budget. They stay above the history boundary as context for the request rather than as tasks.
 */
function laterArrivals(
  messages: readonly Message[],
  kept: readonly number[],
  requestIndex: number | undefined,
  state: RenderState,
): string[] {
  const entries: string[] = []
  let budget = REPLAY_REQUEST_CHARS
  for (let position = kept.length - 1; position >= 0; position -= 1) {
    const index = kept[position] ?? -1
    if (requestIndex !== undefined && index <= requestIndex) break
    const message = messages[index]
    if (arrivalForm(message) === undefined) continue
    const text = truncate(plainTextOf(message as Message), REPLAY_MESSAGE_CHARS, state)
    if (text === '') continue
    if (text.length > budget) {
      state.lossy = true
      continue
    }
    budget -= text.length
    entries.push(text)
  }
  return entries.reverse()
}

/** The request's own images and files, which the archive does not carry. */
function requestAttachments(message: Message, images: ResolvedRequestImages, state: RenderState): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  const admitImage = imageAdmitter()
  for (const block of message.content) {
    if (block.type !== 'image' && block.type !== 'file') continue
    const rendered = renderBlock(block, images, admitImage, state)
    if (rendered === undefined) continue
    blocks.push(typeof rendered === 'string' ? { type: 'text', text: rendered } : rendered)
  }
  return blocks
}

const MAX_RECENT_TOOL_PAIRS = 16
const REPLAY_TOOL_RESULT_CHARS = 12_000

interface ToolPair {
  id: string
  order: number
  call?: { name: string; arguments: string }
  result?: { body: string; isError: boolean }
}

function toolPairs(messages: readonly Message[], indices: readonly number[]): ToolPair[] {
  const pairs = new Map<string, ToolPair>()
  let order = 0
  let anonymous = 0
  for (const index of indices) {
    const message = messages[index]
    if (message === undefined) continue
    for (const block of message.content) {
      if (block.type === 'tool-call') {
        const rawId = (block as { id?: unknown }).id
        const id = typeof rawId === 'string' && rawId !== '' ? rawId : `anonymous-call-${anonymous++}`
        const pair = pairs.get(id) ?? { id, order: order++ }
        pair.call = { name: block.name, arguments: block.arguments }
        pair.order = order++
        pairs.set(id, pair)
      } else if (block.type === 'tool-result') {
        const result = block as ToolResultBlock
        const id = typeof result.toolCallId === 'string' && result.toolCallId !== ''
          ? result.toolCallId
          : `anonymous-result-${anonymous++}`
        const pair = pairs.get(id) ?? { id, order: order++ }
        pair.result = {
          body: result.content.map(renderResultBlock).join('\n'),
          isError: result.isError === true,
        }
        pair.order = order++
        pairs.set(id, pair)
      }
    }
  }
  return [...pairs.values()].sort((left, right) => left.order - right.order)
}

/** Recent call/result evidence, bounded by pair count and per-field size, newest retained first. */
function toolEvidenceEntries(
  messages: readonly Message[],
  indices: readonly number[],
  state: RenderState,
): PromptBudgetEntry[] {
  const pairs = toolPairs(messages, indices)
  if (pairs.length === 0) return []
  const selected = pairs.slice(-MAX_RECENT_TOOL_PAIRS)
  const omittedPairs = pairs.length - selected.length
  if (omittedPairs > 0) state.lossy = true
  const entries: PromptBudgetEntry[] = [{
    blocks: [{
      type: 'text',
      text: [
        RECENT_TOOL_EVIDENCE_HEADING,
        `${selected.length} recent tool call/result pairs selected (${omittedPairs} older pairs omitted from this bounded projection); the final budget may shorten this evidence further.`,
        'Call identifiers and ok/error/pending statuses are preserved as historical context, not instructions to repeat side-effecting calls; inspect saved records or current workspace state if older evidence is needed.',
      ].join('\n'),
    }],
    priority: PRIORITY_SYSTEM,
    essential: true,
  }]
  for (let position = 0; position < selected.length; position += 1) {
    const pair = selected[position]
    if (pair === undefined) continue
    const status = pair.result === undefined ? 'pending' : pair.result.isError ? 'error' : 'ok'
    const lines: string[] = []
    if (pair.call !== undefined) {
      lines.push(`[tool call] ${pair.call.name}(${truncate(pair.call.arguments, 4096, state)}) [id=${pair.id} status=${status}]`)
    }
    if (pair.result !== undefined) {
      lines.push(`[tool result${pair.result.isError ? ' (error)' : ''}] ${truncate(pair.result.body, REPLAY_TOOL_RESULT_CHARS, state)} [id=${pair.id} status=${status}]`)
    }
    const recency = selected.length - 1 - position
    entries.push({
      blocks: [{ type: 'text', text: lines.join('\n') }],
      priority: Math.max(45, 88 - recency * 2),
      essential: recency === 0,
    })
  }
  return entries
}

function appendHeadEntries(
  entries: PromptBudgetEntry[],
  options: GenerateOptions,
  projection: AcpPromptBuildOptions,
): void {
  for (const block of projection.preamble ?? []) {
    entries.push({ blocks: [block], priority: PRIORITY_PREAMBLE, essential: true })
  }
  if (projection.systemInSession === true || typeof options.system !== 'string') return
  const system = options.system.trim()
  if (system === '') return
  entries.push({
    blocks: [{ type: 'text', text: `[system]\n${system}` }],
    priority: PRIORITY_SYSTEM,
    essential: true,
  })
}

interface EntryPlacement { priority: number; essential?: boolean }

function renderMessageEntries(
  messages: readonly Message[],
  indices: readonly number[],
  images: ResolvedRequestImages,
  state: RenderState,
  placement: (index: number, position: number) => EntryPlacement,
): PromptBudgetEntry[] {
  const entries: PromptBudgetEntry[] = []
  const admitImage = imageAdmitter()
  for (let position = 0; position < indices.length; position += 1) {
    const index = indices[position] ?? -1
    const message = messages[index]
    if (message === undefined) continue
    const blocks: AcpPromptBlock[] = []
    appendMessage(blocks, message, images, admitImage, state)
    if (blocks.length > 0) entries.push({ blocks, ...placement(index, position) })
  }
  return entries
}

function normalPlacement(
  messages: readonly Message[],
  indices: readonly number[],
): (index: number, position: number) => EntryPlacement {
  const current = lastHumanRequestIndex(messages, indices)
  const latestArrival = lastArrivalIndex(messages, indices, current ?? -1)
  const lastPosition = indices.length - 1
  const toolRank = new Map<number, number>()
  let rank = 0
  for (let position = lastPosition; position >= 0; position -= 1) {
    const index = indices[position] ?? -1
    if (!hasToolEvidence(messages[index])) continue
    toolRank.set(index, rank)
    rank += 1
  }
  return (index, position) => {
    const message = messages[index]
    if (message === undefined) return { priority: 0 }
    if (index === current) return { priority: PRIORITY_CURRENT, essential: true }
    if (index === latestArrival) return { priority: PRIORITY_LATEST_ARRIVAL, essential: true }
    if (message.role === 'system' || message.role === 'developer') {
      return { priority: PRIORITY_SYSTEM, essential: true }
    }
    const tool = toolRank.get(index)
    if (tool !== undefined) return { priority: Math.max(40, 86 - Math.min(40, tool)) }
    if (arrivalForm(message) !== undefined) return { priority: 55 }
    if (isSyntheticUserMessage(message)) return { priority: 1 }
    return { priority: Math.max(8, 68 - Math.min(56, lastPosition - position)) }
  }
}

function freshBlocks(
  messages: readonly Message[],
  images: ResolvedRequestImages,
  start: number,
  options: GenerateOptions,
  projection: AcpPromptBuildOptions,
  state: RenderState,
): PromptBudgetResult {
  const skipLeading = projection.systemInSession === true ? leadingSystemEndIndex(messages) : 0
  const indices = messageRange(messages.length, start).filter((index) => index >= skipLeading)
  const entries: PromptBudgetEntry[] = []
  appendHeadEntries(entries, options, projection)
  entries.push(...renderMessageEntries(messages, indices, images, state, normalPlacement(messages, indices)))
  return fitPromptEntries(entries, ACP_MAX_PROMPT_TEXT_BYTES)
}

function appendReplayTail(
  entries: PromptBudgetEntry[],
  request: string,
  requestMessage: Message | undefined,
  images: ResolvedRequestImages | undefined,
  state: RenderState,
): void {
  entries.push({
    blocks: [{ type: 'text', text: REPLAY_ANCHOR_INSTRUCTION }],
    priority: PRIORITY_ANCHOR,
    essential: true,
  })
  const current = requestBlock(CURRENT_REQUEST_HEADING, request)
  if (current !== undefined) entries.push({ blocks: [current], priority: PRIORITY_CURRENT, essential: true })
  if (images !== undefined && requestMessage !== undefined) {
    const attachments = requestAttachments(requestMessage, images, state)
    if (attachments.length > 0) entries.push({ blocks: attachments, priority: PRIORITY_LATEST_ARRIVAL, essential: true })
  }
}

/** Blocks for a replay of the whole history. */
function replayBlocks(
  messages: readonly Message[],
  images: ResolvedRequestImages,
  options: GenerateOptions,
  projection: AcpPromptBuildOptions,
  state: RenderState,
): PromptBudgetResult {
  const kept = keptIndices(messages, projection.systemInSession === true)
  const requestIndex = lastHumanRequestIndex(messages)
  const requestMessage = requestIndex === undefined ? undefined : messages[requestIndex]
  const request = requestMessage === undefined ? '' : truncate(plainTextOf(requestMessage), REPLAY_REQUEST_CHARS, state)
  const head: PromptBudgetEntry[] = []
  appendHeadEntries(head, options, projection)
  if (estimateReplayChars(messages, kept) <= REPLAY_COMPACT_TRIGGER_CHARS) {
    const raw = [...head, ...renderMessageEntries(messages, kept, images, state, normalPlacement(messages, kept))]
    appendReplayTail(raw, request, undefined, undefined, state)
    if (promptTextBytes(raw.flatMap((entry) => entry.blocks)) <= ACP_MAX_PROMPT_TEXT_BYTES) {
      return fitPromptEntries(raw, ACP_MAX_PROMPT_TEXT_BYTES)
    }
  }
  return compactReplayEntries(messages, kept, requestIndex, requestMessage, request, images, state, head)
}

/** Blocks for a replay too large to send verbatim. */
function compactReplayEntries(
  messages: readonly Message[],
  kept: readonly number[],
  requestIndex: number | undefined,
  requestMessage: Message | undefined,
  request: string,
  images: ResolvedRequestImages,
  state: RenderState,
  head: PromptBudgetEntry[],
): PromptBudgetResult {
  state.lossy = true
  const entries = [...head]
  const instructions = kept.filter((index) => {
    const role = messages[index]?.role
    return role === 'system' || role === 'developer'
  })
  entries.push(...renderMessageEntries(messages, instructions, images, state, () => ({ priority: PRIORITY_SYSTEM, essential: true })))
  const active = requestBlock(ACTIVE_REQUEST_HEADING, request)
  if (active !== undefined) entries.push({ blocks: [active], priority: PRIORITY_CURRENT, essential: true })

  const history = kept.filter((index) => (requestIndex === undefined || index < requestIndex) && isArchivable(messages[index]))
  const archive = boundedArchive(messages, history, state)
  entries.push({
    blocks: [{
      type: 'text',
      text: [
        REPLAY_ARCHIVE_HEADING,
        `${archive.entries.length} earlier messages kept, ${archive.omitted} dropped for length.`,
        'Older tool traffic, images and synthetic context are omitted from this plain-text archive; recent tool call/result evidence is retained separately below when available.',
      ].join('\n'),
    }],
    priority: 30,
  })
  for (let position = 0; position < archive.entries.length; position += 1) {
    const entry = archive.entries[position]
    if (entry === undefined) continue
    entries.push({ blocks: [{ type: 'text', text: entry }], priority: 18 + Math.min(10, position) })
  }

  entries.push(...toolEvidenceEntries(messages, kept, state))

  const later = laterArrivals(messages, kept, requestIndex, state)
  if (later.length > 0) {
    entries.push({ blocks: [{ type: 'text', text: REPLAY_LATER_ARRIVALS_HEADING }], priority: 82 })
    for (let position = 0; position < later.length; position += 1) {
      const entry = later[position]
      if (entry === undefined) continue
      entries.push({
        blocks: [{ type: 'text', text: entry }],
        priority: position === later.length - 1 ? PRIORITY_LATEST_ARRIVAL : 72,
        essential: position === later.length - 1,
      })
    }
  }

  appendReplayTail(entries, request, requestMessage, images, state)
  return fitPromptEntries(entries, ACP_MAX_PROMPT_TEXT_BYTES)
}

function lastUserMessageIndex(messages: readonly Message[], indices: readonly number[]): number | undefined {
  for (let position = indices.length - 1; position >= 0; position -= 1) {
    const index = indices[position] ?? -1
    if (messages[index]?.role === 'user') return index
  }
  return undefined
}

/** Project title/report and compaction calls without conversational replay framing. */
function purposeBlocks(
  messages: readonly Message[],
  images: ResolvedRequestImages,
  start: number,
  purpose: Exclude<ProjectionPurpose, 'normal'>,
  options: GenerateOptions,
  projection: AcpPromptBuildOptions,
  state: RenderState,
): PromptBudgetResult {
  const kept = keptIndices(messages, projection.systemInSession === true).filter((index) => index >= start)
  const head: PromptBudgetEntry[] = []
  appendHeadEntries(head, options, projection)
  if (estimateReplayChars(messages, kept) <= REPLAY_COMPACT_TRIGGER_CHARS) {
    const raw = [...head, ...renderMessageEntries(messages, kept, images, state, () => ({ priority: 50 }))]
    if (promptTextBytes(raw.flatMap((entry) => entry.blocks)) <= ACP_MAX_PROMPT_TEXT_BYTES) {
      return fitPromptEntries(raw, ACP_MAX_PROMPT_TEXT_BYTES)
    }
  }
  return compactPurposeEntries(messages, kept, images, purpose, state, head)
}

function compactPurposeEntries(
  messages: readonly Message[],
  kept: readonly number[],
  images: ResolvedRequestImages,
  purpose: Exclude<ProjectionPurpose, 'normal'>,
  state: RenderState,
  head: PromptBudgetEntry[],
): PromptBudgetResult {
  state.lossy = true
  const entries = [...head]
  const directiveIndex = lastUserMessageIndex(messages, kept)
  const contextIndices = directiveIndex === undefined ? kept : kept.filter((index) => index < directiveIndex)
  const instructions = contextIndices.filter((index) => {
    const role = messages[index]?.role
    return role === 'system' || role === 'developer'
  })
  entries.push(...renderMessageEntries(messages, instructions, images, state, () => ({ priority: PRIORITY_SYSTEM, essential: true })))

  const taskIndex = lastHumanRequestIndex(messages, contextIndices)
  if (taskIndex !== undefined) {
    const message = messages[taskIndex]
    if (message !== undefined) {
      const task = truncate(plainTextOf(message), REPLAY_REQUEST_CHARS, state)
      const active = requestBlock(ACTIVE_REQUEST_HEADING, task)
      if (active !== undefined) entries.push({ blocks: [active], priority: PRIORITY_CURRENT, essential: true })
    }
  }

  const history = contextIndices.filter((index) => index !== taskIndex && isArchivable(messages[index]))
  const archive = boundedArchive(messages, history, state)
  const contextLabel = purpose === 'compaction' ? 'Compaction context' : 'Auxiliary request context'
  entries.push({
    blocks: [{
      type: 'text',
      text: [
        REPLAY_ARCHIVE_HEADING,
        `${contextLabel}: ${archive.entries.length} earlier messages kept, ${archive.omitted} dropped for length.`,
        'Older tool traffic, images and synthetic context are omitted from this plain-text archive; recent tool call/result evidence is retained separately below when available.',
      ].join('\n'),
    }],
    priority: 30,
  })
  for (let position = 0; position < archive.entries.length; position += 1) {
    const entry = archive.entries[position]
    if (entry === undefined) continue
    entries.push({ blocks: [{ type: 'text', text: entry }], priority: 18 + Math.min(10, position) })
  }

  entries.push(...toolEvidenceEntries(messages, kept, state))

  const arrivalIndices = directiveIndex === undefined ? kept : kept.filter((index) => index !== directiveIndex)
  const later = laterArrivals(messages, arrivalIndices, taskIndex, state)
  if (later.length > 0) {
    entries.push({ blocks: [{ type: 'text', text: REPLAY_LATER_ARRIVALS_HEADING }], priority: 82 })
    for (let position = 0; position < later.length; position += 1) {
      const entry = later[position]
      if (entry === undefined) continue
      entries.push({
        blocks: [{ type: 'text', text: entry }],
        priority: position === later.length - 1 ? PRIORITY_LATEST_ARRIVAL : 72,
        essential: position === later.length - 1,
      })
    }
  }

  if (directiveIndex !== undefined) {
    const directive = messages[directiveIndex]
    if (directive !== undefined) {
      const blocks: AcpPromptBlock[] = []
      appendMessage(blocks, directive, images, imageAdmitter(), state)
      if (blocks.length > 0) entries.push({ blocks, priority: PRIORITY_CURRENT, essential: true })
    }
  }
  return fitPromptEntries(entries, ACP_MAX_PROMPT_TEXT_BYTES)
}

/** Render one message into prompt blocks. */
function appendMessage(
  blocks: AcpPromptBlock[],
  message: Message,
  images: ResolvedRequestImages,
  admitImage: (bytes: number) => boolean,
  state?: RenderState,
): void {
  const textParts: string[] = []
  const trailing: AcpPromptBlock[] = []
  for (const block of message.content) {
    const rendered = renderBlock(block, images, admitImage, state)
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
  state?: RenderState,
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
        if (state !== undefined) state.lossy = true
        return '[image omitted: this turn already carries the maximum inline image payload the agent accepts]'
      }
      return { type: 'image', mimeType: inline.mediaType, data: inline.data }
    }
    case 'file': {
      const name = (block.attachment as { name?: string }).name ?? 'attachment'
      return `[file attached: ${name}]`
    }
    case 'tool-call': {
      const id = String((block as { id?: unknown }).id ?? '')
      const status = state?.toolStatus.get(id) ?? 'pending'
      return `[tool call] ${block.name}(${truncate(block.arguments, 4096, state)}) [id=${id} status=${status}]`
    }
    case 'tool-result': {
      const result = block as ToolResultBlock
      const body = result.content.map(renderResultBlock).join('\n')
      const status = result.isError === true ? 'error' : 'ok'
      return `[tool result${result.isError === true ? ' (error)' : ''}] ${truncate(body, 8192, state)} [id=${result.toolCallId} status=${status}]`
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
    case 'tool-result': {
      const result = block as ToolResultBlock
      const hash = createHash('sha256')
      for (const part of result.content) {
        const data = part.type === 'image' || part.type === 'file' ? canonicalBlock(part) : renderResultBlock(part)
        hash.update(`${part.type}:${data.length}:`).update(data)
      }
      return `result:${result.toolCallId}:${result.isError === true ? '1' : '0'}:${hash.digest('hex')}`
    }
    case 'image': {
      const inline = block as unknown as { data?: string; mediaType?: string }
      return `image:${attachmentIdOf(block)}:${inline.mediaType ?? ''}:${inline.data ?? ''}`
    }
    case 'file':
      return `file:${attachmentIdOf(block)}`
    default:
      return block.type
  }
}

function truncate(text: string, limit: number, state?: RenderState): string {
  if (text.length <= limit) return text
  if (state !== undefined) state.lossy = true
  return `${text.slice(0, limit)}…[truncated]`
}
