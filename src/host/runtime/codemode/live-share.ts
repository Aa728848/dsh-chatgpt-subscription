/** LiveShare exposes only the DSH PTC entry name `run_code` to turns its viewer drives. */
export const LIVE_SHARE_RUN_TOOL_NAME = 'run_code'

interface LiveShareTurn {
  readonly turn: number
  viewerDriven: boolean
}

/** A viewer prompt pins its turn to the shared tool surface, including later owner steering. */
export class LiveShareTurnState {
  private readonly turns = new Map<string, LiveShareTurn>()

  note(agent: unknown, turn: unknown, messages: unknown): void {
    if (typeof turn !== 'number' || !Number.isInteger(turn) || !Array.isArray(messages)) return
    const sessionId = sessionIdOf(agent)
    if (sessionId === undefined) return
    const viewerDriven = messages.some(isViewerInput)
    const previous = this.turns.get(sessionId)
    if (previous === undefined || previous.turn !== turn) {
      this.turns.set(sessionId, { turn, viewerDriven })
      return
    }
    // A share viewer entering an already-running owner turn confines that turn from here on.
    if (viewerDriven) previous.viewerDriven = true
  }

  isViewerDriven(context: unknown): boolean {
    const sessionId = sessionIdOf(context)
    return sessionId !== undefined && this.turns.get(sessionId)?.viewerDriven === true
  }

  clear(): void {
    this.turns.clear()
  }
}

/** Read the durable host-written message source; the preset never trusts model text for this. */
function isViewerInput(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const source = (message as { readonly source?: unknown }).source
  if (typeof source !== 'object' || source === null) return false
  const record = source as { readonly kind?: unknown; readonly principal?: unknown }
  if (record.kind !== 'user' || typeof record.principal !== 'object' || record.principal === null) return false
  return (record.principal as { readonly kind?: unknown }).kind === 'share-viewer'
}

/** Agents, sessions and prompt-assembly contexts all carry the same session id. */
function sessionIdOf(context: unknown): string | undefined {
  if (typeof context !== 'object' || context === null) return undefined
  const candidate = context as {
    readonly id?: unknown
    readonly session?: { readonly id?: unknown }
    readonly scope?: { readonly session?: { readonly id?: unknown } }
    readonly toolStep?: { readonly agent?: { readonly session?: { readonly id?: unknown } } }
  }
  const id = candidate.session?.id ?? candidate.toolStep?.agent?.session?.id ?? candidate.scope?.session?.id ?? candidate.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}
