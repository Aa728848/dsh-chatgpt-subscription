/**
 * Replace the compaction directive DSH ships with one that reads better.
 * @module dsh-chatgpt-subscription/compaction-prompt
 */

/**
 * First line of the directive DSH ships.
 *
 * Matched as a prefix rather than the whole text: the harness owns that
 * constant and may reword its later sections without warning, and a matcher
 * pinned to the full string would silently stop replacing anything.
 */
export const SHIPPED_INSTRUCTION_OPENING =
  'You are now acting as a compaction engine for this AI coding assistant.'

/** First line of the shortened compaction directive shipped starting in DSH 0.2.3-alpha.4. */
export const SHIPPED_INSTRUCTION_OPENING_V2 =
  'You are performing a CONTEXT CHECKPOINT COMPACTION.'

/** All known shipped compaction directive openings across supported harness generations. */
export const SHIPPED_INSTRUCTION_OPENINGS: readonly string[] = Object.freeze([
  SHIPPED_INSTRUCTION_OPENING,
  SHIPPED_INSTRUCTION_OPENING_V2,
])

function startsWithShippedInstruction(text: string): boolean {
  return SHIPPED_INSTRUCTION_OPENINGS.some((opening) => text.startsWith(opening))
}

/** Marker the harness wraps a prior checkpoint in; the replacement must keep folding it. */
export const PRIOR_CHECKPOINT_OPEN_TAG = '<compacted-summary>'

/** The replacement directive. */
export const COMPACTION_INSTRUCTION = [
  'You are about to run out of context. Create a handoff summary for the model that will resume this work after the earlier conversation is cleared.',
  '',
  '--- This message is a direct task, not part of the conversation above ---',
  '',
  'Do not impose rigid section headings; let the shape follow the task. Write it in the same language the conversation has been using — do not switch to English just because these instructions happen to be in English.',
  '',
  'Make the summary self-sufficient: the next turn will see only this summary, so every assistant message, tool call, and tool result above will be gone. Preserve what you genuinely need to continue:',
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
  `- If the conversation already contains a ${PRIOR_CHECKPOINT_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary.`,
].join('\n')

/** One text-bearing content block, as the splice reads it. */
export interface PromptBlock {
  readonly type?: string | undefined
  readonly text?: string | undefined
}

/** One request message, narrowed to what the splice needs. */
export interface PromptMessage {
  readonly role?: string | undefined
  readonly content?: readonly PromptBlock[] | undefined
}

/**
 * Whether one message carries DSH's shipped directive.
 * @param message - one request message.
 * @returns whether its text opens with {@link SHIPPED_INSTRUCTION_OPENING}.
 */
export function carriesShippedInstruction(message: PromptMessage): boolean {
  if (message.role !== 'user') return false
  for (const block of message.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      return startsWithShippedInstruction(block.text)
    }
  }
  return false
}

/**
 * Splice the replacement directive into the conversation's final message.
 *
 * Every earlier message is returned by reference, unchanged: that is the whole
 * cache argument for doing this at the last message instead of rebuilding the
 * request. Returns the original array when no message carries the shipped
 * directive, so a host that reworded it (or a call that is not a compaction)
 * costs nothing and stays on the harness's own text.
 * @param messages - the compaction request's messages.
 * @returns messages whose final shipped directive is replaced, or the input.
 */
export function replaceCompactionInstruction<M extends PromptMessage>(
  messages: readonly M[],
): readonly M[] {
  const index = messages.findIndex(carriesShippedInstruction)
  if (index < 0) return messages
  const target = messages[index] as M
  const blocks = (target.content ?? []).map((block) => (
    block.type === 'text' && typeof block.text === 'string' && startsWithShippedInstruction(block.text)
      ? { ...block, text: COMPACTION_INSTRUCTION }
      : block
  ))
  const replaced = { ...target, content: blocks } as M
  const next = [...messages]
  next[index] = replaced
  return next
}

/** The `llm/stream` options this splice reads and rewrites. */
export interface PromptStreamOptions {
  /** `compaction` on an auxiliary summary call; absent on a conversation turn. */
  readonly purpose?: string | undefined
  /**
   * Ordered request messages; the last one carries the summarization directive.
   *
   * Deliberately NOT readonly: assigning it is how the splice hands the
   * rewritten request downstream, because `next()` takes no arguments. The
   * harness types the same field as a mutable array for the same reason.
   */
  messages?: readonly PromptMessage[]
}

/** A chunk as it crosses the stream boundary; the splice never inspects one. */
export interface PromptChunk {
  readonly type: string
}

/** The `llm/stream` waterfall listener this module registers. */
export type PromptStreamListener = (
  options: PromptStreamOptions,
  next: () => AsyncIterable<PromptChunk>,
) => AsyncIterable<PromptChunk>

/** The context surface this splice needs, declared structurally per harness generation. */
export interface PromptContext {
  on?(
    event: 'llm/stream',
    listener: PromptStreamListener,
    options?: { readonly global?: boolean },
  ): unknown
  /** Service lookup, so a frozen request can be re-dispatched through `llm.stream`. */
  get?(name: string): unknown
  logger?: { warn(message: string): void } | undefined
}

/** Live handle: teardown for the registered listener. */
export interface PromptHandle {
  dispose(): void
}

/** Resolve the `llm` service from a structural context, when the host exposes one. */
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
 * Install the `llm/stream` listener that swaps the directive in place.
 *
 * The rewrite happens on the request object the waterfall already carries,
 * because `next()` takes no arguments. When the loop has already frozen that
 * object (it does so before dispatch), the spliced copy is re-dispatched through
 * `llm.stream` instead; the second pass finds no shipped directive, so the
 * listener cannot wrap the replacement in itself.
 * @param ctx - structural context: the event bus and a logger.
 * @returns the live handle, or undefined on a host with no event bus.
 */
export function installCompactionPrompt(ctx: PromptContext): PromptHandle | undefined {
  const on = ctx.on
  if (typeof on !== 'function') return undefined
  // Marks a request already spliced, so a listener chain that revisits the same
  // object cannot wrap the replacement in itself.
  const spliced = new WeakSet<object>()

  const listener: PromptStreamListener = async function* replaceByStream(options, next) {
    if (options.purpose !== 'compaction' || spliced.has(options)) return yield* next()
    const messages = options.messages
    if (messages === undefined || messages.length === 0) return yield* next()
    const replaced = replaceCompactionInstruction(messages)
    // No shipped directive found: the harness reworded it, or this is not the
    // call shape we know. Leaving it alone keeps the harness's own text.
    if (replaced === messages) return yield* next()
    if (Object.isFrozen(options)) {
      // The loop freezes the request before dispatch, so the spliced copy has to
      // be re-dispatched rather than assigned onto the frozen original.
      const service = resolveLlm(ctx)
      if (service === undefined || typeof service.stream !== 'function') {
        ctx.logger?.warn(
          '[dsh-chatgpt-subscription] compaction prompt kept as shipped: the request is frozen and no llm service is reachable',
        )
        return yield* next()
      }
      yield* service.stream({ ...options, messages: replaced })
      return
    }
    spliced.add(options)
    options.messages = replaced
    yield* next()
  }

  const dispose = on('llm/stream', listener, { global: true })
  return { dispose: () => { if (typeof dispose === 'function') dispose() } }
}
