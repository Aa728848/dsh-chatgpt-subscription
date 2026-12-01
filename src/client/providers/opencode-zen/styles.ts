import { installPluginStyle } from '../../common/plugin-style.ts'

// Only what nothing else in the set already provides; every shared primitive stays the set's.
export const STYLE_ID = 'dsh-opencode-zen-settings-style'

export function installZenStyles(): void {
  installPluginStyle('opencode-zen', ZEN_STYLES, STYLE_ID)
}
export const ZEN_STYLES = `
.dshzen-key-row { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
.dshzen-key-row > .dsha-select { flex: 1 1 auto; min-width: 0; }
.dshzen-key-row > .dsha-btn { flex: 0 0 auto; }
.dshzen-free { color: var(--dsw-alias-text-3); }
.dshzen-details { margin-top: 8px; }
`
