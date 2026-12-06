/** Bridges to the dsh-claude-style skin's effort card; the advisor's own slider remains the fallback when the skin is absent or older. The skin owns the look, this plugin owns the marks and the pick guard. */

export interface AdvisorEffortSource {
  reasoning: { defaultEffort?: string, efforts: { id: string, name: string }[] }
  effective: string | undefined
  label: string
}

export interface AdvisorEffortDrive {
  update(): void
  wake(): void
  measure(): void
}

export interface AdvisorEffortMount {
  card: HTMLElement
  read: () => AdvisorEffortSource | null
  onPick: (levelId: string | undefined) => void
  disabled?: boolean
  onReady?: (drive: AdvisorEffortDrive) => void
  /** Where the rung stands on the skin's accent ramp (0-100), or null to rest. */
  tint?: () => number | null
}

interface SkinControls {
  has(id: string): boolean
  mount(id: string, options: AdvisorEffortMount): () => void
}

const CONTROL_ID = 'effort-card'

/** Writes the skin's documented disabled marks; the caller also guards the pick itself. */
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

/** Read at render time: the skin and this plugin load in either order. */
export function canMountSkinEffortCard(): boolean {
  const api = controls()
  if (api === null) return false
  try { return api.has(CONTROL_ID) } catch { return false }
}

/** Mounts the skin's card and reapplies the plugin-owned marks after every repaint. */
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
    // A skin that cannot build here returns null, so one broken skin never costs the advisor its reasoning seat.
    options.card.replaceChildren()
    return null
  }
  return () => {
    mount()
  }
}
