/** Fallback for deployments without the host or plugin progress section. */
export const CHECKPOINT_GUIDANCE = 'Send the user a 1–2 sentence update before starting and at natural checkpoints so they can follow along. Say what you just found or finished, and what you\'re doing next.'
export const PROGRESS_HEADING = '## Progress updates'

/** Inspect only assembled system text, never the mutable conversation or tool results. */
export function hasProgressGuidance(text: unknown): boolean {
  return typeof text === 'string' && (text.includes(CHECKPOINT_GUIDANCE)
    || (text.includes(PROGRESS_HEADING) && text.includes('`progress_update`')))
}
