import { installPluginStyle } from '../../common/plugin-style.ts'

/** Only what nothing else has: the device-code row, the card's details block. */
export const STYLE_ID = 'dsh-copilot-settings-style'
export function installCopilotStyles(): void {
  installPluginStyle('copilot', `
.dshcp-page{display:flex;flex-direction:column;gap:12px}
.dshcp-login{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dshcp-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:15px;letter-spacing:.14em;padding:4px 10px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2)}
.dshcp-details{border-top:0.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshcp-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}
.dshcp-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
`, STYLE_ID)
}
