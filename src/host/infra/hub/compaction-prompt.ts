/** Replace DSH's shipped compaction directive with a more concise one. */

/**
 * Matched as a prefix because the harness may reword later sections; a full-text
 * matcher would silently stop replacing anything.
 */
export const SHIPPED_INSTRUCTION_OPENING =
  'You are now acting as a compaction engine for this AI coding assistant.'

export const SHIPPED_INSTRUCTION_OPENING_V2 =
  'You are performing a CONTEXT CHECKPOINT COMPACTION.'

export const SHIPPED_INSTRUCTION_OPENINGS: readonly string[] = Object.freeze([
  SHIPPED_INSTRUCTION_OPENING,
  SHIPPED_INSTRUCTION_OPENING_V2,
])

function startsWithShippedInstruction(text: string): boolean {
  return SHIPPED_INSTRUCTION_OPENINGS.some((opening) => text.startsWith(opening))
}

/** Marker wrapping a prior checkpoint; the replacement must keep folding it. */
export const PRIOR_CHECKPOINT_OPEN_TAG = '<compacted-summary>'

const compactionInstruction = (regionMessages?: number): string => [
  regionMessages === undefined
    ? 'You are about to run out of context. Create a handoff summary for the model that will resume this work after the earlier conversation is cleared.'
    : `Create a handoff for ONLY the last ${regionMessages} conversation messages before this instruction. Earlier messages remain verbatim; use them as background without repeating them.`,
  '',
  '--- This message is a direct task, not part of the conversation above ---',
  '',
  'Do not impose rigid section headings; let the shape follow the task. Write it in the same language the conversation has been using — do not switch to English just because these instructions happen to be in English.',
  '',
  regionMessages === undefined
    ? 'Make the summary self-sufficient: the next turn will see only this summary, so every assistant message, tool call, and tool result above will be gone. Preserve what you genuinely need to continue:'
    : 'Only that region will be replaced. Explicitly state which earlier decisions or assumptions were superseded, and the current correction. Do not revive completed tasks. Preserve pending work and facts needed to continue:',
  '',
  '- What the latest request is actually asking for, and any ambiguity you have already resolved. Do not re-transcribe it: whatever fits is kept verbatim in the messages that survive, though those are size-capped.',
  '- The instructions and constraints currently in force: user preferences, project rules, environment and tooling limits. Keep decisions you have already settled (what you chose and why) separate from questions still open, so the next turn neither reopens a closed choice nor treats an undecided point as decided.',
  '- What has actually been done, at high fidelity: the exact commands run, the exact file paths touched, and whether each succeeded or failed — and the RESULTS themselves, not just the commands. Keep the concrete values returned, the key lines or error text, the schema or signature a lookup revealed: re-running to recover them may be slow or impossible, and the file may have changed since. Keep only the final working version of any code; drop intermediate attempts and already-resolved errors.',
  '- What you still do not know: context the next step depends on that this conversation never established — files or paths referenced but not yet read, schemas or APIs assumed but unseen, questions the user has not answered. Name these gaps so the next turn goes and checks them instead of assuming.',
  '- The forward plan. Right now you hold more context on this task than you ever will again; the next turn resumes with less, so the plan you commit here is the one it will follow. Give the exact next command or tool call, but do not stop at the next step: set out the remaining sequence, the decisions you have already made for those steps, the obstacles you can already foresee and how you mean to handle them, and any work you can commit to now.',
  '',
  'Rules:',
  '- Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments verbatim, even when the surrounding prose is translated.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections: a correction that is lost comes back as the same mistake.',
  '- If the conversation used Code Mode, preserve its executable contract as a standing rule: every `code_run` call must contain a non-empty `code` program; `description` and `timeoutMs` are metadata only. A metadata-only call executed nothing and is not completed work.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the ${regionMessages === undefined ? 'conversation' : 'region being replaced'} already contains a ${PRIOR_CHECKPOINT_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary.`,
].join('\n')

export const COMPACTION_INSTRUCTION = compactionInstruction()

export interface PromptBlock {
  readonly type?: string | undefined
  readonly text?: string | undefined
}

export interface PromptMessage {
  readonly role?: string | undefined
  readonly content?: readonly PromptBlock[] | undefined
}

/** Whether a message opens with DSH's shipped directive. */
export function carriesShippedInstruction(message: PromptMessage): boolean {
  if (message.role !== 'user') return false
  for (const block of message.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      return startsWithShippedInstruction(block.text)
    }
  }
  return false
}

export const MILESTONE_HANDOFF_OPEN_TAG = '<milestone-handoff-notes>'
export const MILESTONE_HANDOFF_CLOSE_TAG = '</milestone-handoff-notes>'

export function buildCompactionInstruction(handoffNotes?: string, regionMessages?: number, targetTokens?: number): string {
  let instruction = regionMessages === undefined ? COMPACTION_INSTRUCTION : compactionInstruction(regionMessages)
  if (targetTokens !== undefined) {
    instruction += `\nAim for at most ${targetTokens} tokens, shorter when possible. Keep current user corrections, live constraints and unresolved failures first. Merge changes into the previous checkpoint; omit duplicate logs and superseded attempts. Treat TODOs and progress reports as hints, not completion evidence. Use observed outcomes and mark unverified claims.`
  }
  const trimmed = typeof handoffNotes === 'string' ? handoffNotes.trim() : ''
  if (trimmed === '') return instruction
  return [
    instruction,
    '',
    'Additionally, preserve the following milestone handoff checklist verbatim (exact file paths, decisions, constraints, and open items):',
    MILESTONE_HANDOFF_OPEN_TAG,
    trimmed,
    MILESTONE_HANDOFF_CLOSE_TAG,
  ].join('\n')
}

export function replaceCompactionInstruction<M extends PromptMessage>(
  messages: readonly M[],
  handoffNotes?: string,
  prefix?: readonly M[],
  maxTokens?: number,
): readonly M[] {
  // Earlier user messages may quote a directive. Only the appended message is ours to change.
  const target = messages.at(-1)
  if (!target || !carriesShippedInstruction(target)) return messages
  const head = messages[0]?.role === 'system' ? 1 : 0
  const regionMessages = prefix?.length ? messages.length - head - 1 : undefined
  const selected = messages.length - head - 1
  const softLimit = selected <= 12 ? 1500 : selected <= 60 ? 4000 : selected <= 180 ? 8000 : 12000
  const targetTokens = typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens > 0
    ? Math.min(maxTokens, softLimit) : undefined
  const instruction = buildCompactionInstruction(handoffNotes, regionMessages, targetTokens)
  const blocks = (target.content ?? []).map((block) => (
    block.type === 'text' && typeof block.text === 'string' && startsWithShippedInstruction(block.text)
      ? { ...block, text: instruction }
      : block
  ))
  const replaced = { ...target, content: blocks } as M
  const next = prefix?.length
    ? [...messages.slice(0, head), ...prefix, ...messages.slice(head)]
    : [...messages]
  next[next.length - 1] = replaced
  return next
}

export interface PromptStreamOptions {
  readonly maxTokens?: number | undefined
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly purpose?: string | undefined
  readonly sessionId?: string | undefined
  /**
   * Mutable because `next()` takes no arguments: assigning this is how the splice
   * hands the rewritten request downstream.
   */
  messages?: readonly PromptMessage[]
}

export interface CompactionPromptOptions {
  readonly readPrefix?: (request: PromptStreamOptions) => readonly PromptMessage[] | undefined
  readonly readHandoffNotes?: (sessionId?: string) => string | undefined
}

export interface PromptChunk {
  readonly type: string
}

export type PromptStreamListener = (
  options: PromptStreamOptions,
  next: () => AsyncIterable<PromptChunk>,
) => AsyncIterable<PromptChunk>

export interface PromptContext {
  on?(
    event: 'llm/stream',
    listener: PromptStreamListener,
    options?: { readonly global?: boolean },
  ): unknown
  get?(name: string): unknown
  logger?: { warn(message: string): void } | undefined
}

export interface PromptHandle {
  dispose(): void
}

function resolveLlm(ctx: PromptContext): { stream?: (options: unknown) => AsyncIterable<PromptChunk> } | undefined {
  const get = ctx.get
  if (typeof get !== 'function') return undefined
  try {
    const service = get.call(ctx, 'llm')
    return typeof service === 'object' && service !== null
      ? service as { stream?: (options: unknown) => AsyncIterable<PromptChunk> }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Rewrite the request object the waterfall carries. If the loop already froze it,
 * re-dispatch the spliced copy through `llm.stream`; the second pass finds no
 * shipped directive, so the listener cannot wrap itself.
 */
export function installCompactionPrompt(
  ctx: PromptContext,
  options: CompactionPromptOptions = {},
): PromptHandle | undefined {
  const on = ctx.on
  if (typeof on !== 'function') return undefined
  // Marks a request already spliced, so a revisited object is not wrapped again.
  const spliced = new WeakSet<object>()

  const listener: PromptStreamListener = async function* replaceByStream(streamOptions, next) {
    if (streamOptions.purpose !== 'compaction' || spliced.has(streamOptions)) return yield* next()
    const messages = streamOptions.messages
    if (messages === undefined || messages.length === 0) return yield* next()
    let handoffNotes: string | undefined
    try {
      handoffNotes = options.readHandoffNotes?.(streamOptions.sessionId)
    } catch {
      handoffNotes = undefined
    }
    const replaced = replaceCompactionInstruction(messages, handoffNotes, options.readPrefix?.(streamOptions), streamOptions.maxTokens)
    // No directive means the harness reworded it or this is another call shape;
    // leaving it alone preserves the harness's own text.
    if (replaced === messages) return yield* next()
    if (Object.isFrozen(streamOptions)) {
      // The loop freezes requests before dispatch, so re-dispatch rather than assign.
      const service = resolveLlm(ctx)
      if (service === undefined || typeof service.stream !== 'function') {
        ctx.logger?.warn(
          '[dsh-chatgpt-subscription] compaction prompt kept as shipped: the request is frozen and no llm service is reachable',
        )
        return yield* next()
      }
      yield* service.stream({ ...streamOptions, messages: replaced })
      return
    }
    spliced.add(streamOptions)
    streamOptions.messages = replaced
    yield* next()
  }

  const dispose = on('llm/stream', listener, { global: true })
  return { dispose: () => { if (typeof dispose === 'function') dispose() } }
}
