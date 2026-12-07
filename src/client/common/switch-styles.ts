/** Shared on/off switch for settings checkboxes; the native input keeps its checkbox semantics and form behaviour. */
import { installPluginStyle } from './plugin-style.ts'

const CSS = `
.dsha-switch{-webkit-appearance:none;appearance:none;background:var(--dsw-specific-selector,rgba(127,127,127,.28));border:0;border-radius:10px;box-sizing:border-box;cursor:pointer;flex:none;height:20px;margin:0;padding:2px;transition:background-color .15s;vertical-align:middle;width:34px}
.dsha-switch::before{background:#fff;border-radius:50%;box-shadow:0 1px 2px rgba(0,0,0,.25);content:'';display:block;height:16px;transition:transform .15s;width:16px}
.dsha-switch:checked{background:var(--dsw-alias-brand-primary,#397ee8)}
.dsha-switch:checked::before{transform:translateX(14px)}
.dsha-switch:focus-visible{outline:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 55%,transparent);outline-offset:2px}
.dsha-switch:disabled{cursor:default;opacity:.5}
@media(prefers-reduced-motion:reduce){.dsha-switch,.dsha-switch::before{transition:none}}
`

export function installSwitchStyles(): void {
  installPluginStyle('switch', CSS)
}
