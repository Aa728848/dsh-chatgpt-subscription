import { installPluginStyle } from '../../common/plugin-style.ts'

// Only what nothing else in the set already provides; every shared primitive stays the set's.
export const STYLE_ID = 'dsh-opencode-zen-settings-style'

export function installZenStyles(): void {
  installPluginStyle('opencode-zen', ZEN_STYLES, STYLE_ID)
}
export const ZEN_STYLES = `
.dshzen-key-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; align-items: stretch; margin-top: 10px; width: 100%; }
.dshzen-key-row > .dsha-select { box-sizing: border-box; display: block; height: 32px; max-width: none; min-width: 0; width: 100%; }
.dshzen-key-row > .dsha-btn { align-items: center; display: inline-flex; height: 32px; justify-content: center; min-width: 80px; white-space: nowrap; }
@media (max-width: 640px) { .dshzen-key-row { grid-template-columns: minmax(0, 1fr); } .dshzen-key-row > .dsha-btn { width: 100%; } }
.dshzen-free { color: var(--dsw-alias-text-3); }
.dshzen-details { border-top: 0.5px solid var(--dsw-alias-border-l2); margin-top: 8px; padding: 10px 0 2px; }
.dshzen-details > summary { color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 12px; list-style: none; }
.dshzen-details > p { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 1.55; margin: 9px 0 0; }
`
