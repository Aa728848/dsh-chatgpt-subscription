/**
 * GPT-6.3 Astra's Persistent mode, as the Responses API and Codex expose it.
 *
 * It is a mode, not a thinking level: the official API rejects a reasoning effort
 * in the same request, and the Codex app fixes the picker while Persistent is on.
 * DSH has no separate mode control, so the picker carries it as the last effort
 * level; both wire builders translate it before the request leaves the line.
 */

export const PERSISTENT_REASONING_EFFORT = 'persistent' as const
/** The label the model picker shows in the Chinese UI. */
export const PERSISTENT_REASONING_LABEL = '持续'
export const PERSISTENT_REASONING_MODEL_ID = 'gpt-6.3-astra'
/** The only deadline the Persistent reasoning beta accepts. */
export const PERSISTENT_REASONING_DEADLINE = '24h'

/**
 * Whether a model id names GPT-6.3 Astra. Relay catalogues sometimes prefix the
 * vendor; the final path segment is the model id they select, so accept that form
 * without ever stripping a version or entitlement suffix.
 */
export function isPersistentReasoningModel(model: unknown): boolean {
  if (typeof model !== 'string') return false
  const id = model.trim().toLowerCase()
  if (id === '') return false
  const tail = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  return tail === PERSISTENT_REASONING_MODEL_ID
}

/**
 * Whether this request is the main turn that chose the mode. Auxiliary calls
 * (compaction, titles, reviews) may inherit the effort from session memory but
 * must not start a 24-hour persistent request or carry its instructions.
 */
export function isPersistentReasoningRequest(options: {
  model?: unknown
  reasoningEffort?: unknown
  purpose?: unknown
}): boolean {
  return options.purpose === undefined
    && options.reasoningEffort === PERSISTENT_REASONING_EFFORT
    && isPersistentReasoningModel(options.model)
}

/** Append the mode after the ordinary ladder, never in the middle of it. */
export function withPersistentReasoningEffort(
  model: string,
  efforts: readonly string[],
): readonly string[] {
  if (!isPersistentReasoningModel(model) || efforts.includes(PERSISTENT_REASONING_EFFORT)) return efforts
  return [...efforts, PERSISTENT_REASONING_EFFORT]
}

/** The display name for one selectable level. */
export function reasoningEffortLabel(effort: string): string {
  return effort === PERSISTENT_REASONING_EFFORT ? PERSISTENT_REASONING_LABEL : effort
}

/**
 * The behaviour half of Persistent mode. Codex implements the mode by putting a
 * developer section in front of the model; the API supplies the 24-hour window
 * itself but still needs the completion and reporting rules. Keep the text
 * provider-neutral and name only tools every supported composition mounts.
 */
export const PERSISTENT_MODE_INSTRUCTIONS = [
  '<persistent_mode>',
  'You are now in persistent mode for this session until the user or a later developer message disables it.',
  'Your primary goal is still the user request. The difference is persistence: anticipate, identify and perform useful follow-up work beyond the immediate deliverable instead of stopping at the first plausible result.',
  'Keep the turn open while useful work remains. Use progress_update to deliver a short user-visible update when a stage or finding is ready; do not end the turn just because the next step needs waiting.',
  'For waiting, use job_output({ wait: true }) for background work and wait_agent for delegated work; never poll in a loop or sleep speculatively.',
  'Close open loops and verify that a change took effect. A pending, running, inconclusive or unchanged result is not completion.',
  'Persistence does not broaden the user\'s authorization: stay inside the requested scope, ask before external state changes that were not authorized, and pause dependent work when approval is required.',
  'Finish only when no useful continuation remains, the user stops or replaces the task, or the stopping condition the user gave has been reached.',
  '</persistent_mode>',
].join('\n')
