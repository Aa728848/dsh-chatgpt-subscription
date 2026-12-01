/**
 * Bridge to the dsh-claude-style skin's own reasoning-effort card.
 *
 * The skin owns the effort slider's look and its top-rung dot-matrix effect,
 * and publishes that control as an external mount point (`effort-card`) so a
 * plugin can drive it from its own state instead of redrawing a look-alike.
 * The advisor keeps its own slider for a page without the skin (or with a
 * skin older than the control), so both paths read from this one contract.
 */

/** The ladder and the level in force, in the shape the skin's slider reads. */
export interface AdvisorEffortSource {
  reasoning: { defaultEffort?: string, efforts: { id: string, name: string }[] }
  effective: string | undefined
  label: string
}

/** The skin's handle on the mounted card: repaint it, and let the top rung play. */
export interface AdvisorEffortDrive {
  update(): void
  wake(): void
  measure(): void
}

export interface AdvisorEffortMount {
  /** The card element this plugin owns and positions; the skin fills it. */
  card: HTMLElement
  read: () => AdvisorEffortSource | null
  onPick: (levelId: string | undefined) => void
  disabled?: boolean
  onReady?: (drive: AdvisorEffortDrive) => void
  /**
   * Where the rung stands on the skin's accent ramp (0-100), or null to rest.
   * The skin's own picker writes the same two marks on its trigger, and its
   * stylesheet colours the card's level name from them.
   */
  tint?: () => number | null
}

interface SkinControls {
  has(id: string): boolean
  mount(id: string, options: AdvisorEffortMount): () => void
}

const CONTROL_ID = 'effort-card'

/**
 * Write the disabled marks the skin documents for this control: `data-disabled`
 * on the slider root and `aria-disabled` on its track. The skin's slider has no
 * button of its own to disable, so the caller owns both the marks and the guard
 * that actually drops a pick (AdvisorModelOption's onPick).
 */
export function setSkinEffortDisabled(card: HTMLElement, disabled: boolean): void {
  const root = card.querySelector<HTMLElement>('.dsh-claude-effort')
  if (root === null) return
  const track = root.querySelector<HTMLElement>('[role="slider"]')
  if (disabled) {
    root.setAttribute('data-disabled', '')
    track?.setAttribute('aria-disabled', 'true')
    return
  }
  root.removeAttribute('data-disabled')
  track?.removeAttribute('aria-disabled')
}

function controls(): SkinControls | null {
  if (typeof window === 'undefined') return null
  const api = (window as unknown as { __DSH_CLAUDE_STYLE_CONTROLS__?: SkinControls }).__DSH_CLAUDE_STYLE_CONTROLS__
  return api !== undefined && typeof api.has === 'function' && typeof api.mount === 'function' ? api : null
}

/**
 * Whether the page carries a skin that can host this control. Read at render
 * time: the skin and this plugin load in either order, and the seat re-renders
 * when the card opens, so a skin that arrived after the first paint is seen.
 */
export function canMountSkinEffortCard(): boolean {
  const api = controls()
  if (api === null) return false
  try { return api.has(CONTROL_ID) } catch { return false }
}

/**
 * Mount the skin's effort card into a card this plugin holds.
 *
 * The skin paints its own accent tint on the element it builds, so the marks
 * this plugin owns are re-applied after every repaint rather than once at
 * mount: the level changes under an open card whenever a pick lands.
 *
 * @returns the teardown, or null when the page carries no such skin.
 */
export function mountSkinEffortCard(options: AdvisorEffortMount): (() => void) | null {
  const api = controls()
  if (api === null || !canMountSkinEffortCard()) return null
  const tint = (): void => {
    const root = options.card.querySelector<HTMLElement>('.dsh-claude-effort')
    if (root === null) return
    const value = options.tint?.() ?? null
    if (value === null) root.removeAttribute('data-tint')
    else {
      root.setAttribute('data-tint', '')
      root.style.setProperty('--dsh-claude-effort-tint', String(value))
    }
  }
  let mount: () => void
  try {
    mount = api.mount(CONTROL_ID, {
      ...options,
      onReady: (drive) => {
        tint()
        options.onReady?.({
          measure: () => drive.measure(),
          wake: () => drive.wake(),
          update: () => { drive.update(); tint() },
        })
      },
    })
  } catch {
    // A skin whose control cannot build here leaves the card empty: the caller
    // reads null and draws its own slider, so one broken skin never costs the
    // advisor its reasoning seat.
    options.card.replaceChildren()
    return null
  }
  return () => {
    mount()
  }
}
