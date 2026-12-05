import { installPluginStyle } from '../../common/plugin-style.ts'

export const STYLE_ID = 'dsh-codearts-settings-style'

export function installCodeartsStyles(): void {
  installPluginStyle('codearts', `
.dshcodearts-flow{border-top:0.5px solid var(--dsw-alias-border-l2);display:flex;flex-direction:column;gap:10px;margin-top:12px;padding-top:12px}
.dshcodearts-flow-url{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.14));border:0.5px solid var(--dsw-alias-border-l2);border-radius:7px;color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;overflow-wrap:anywhere;padding:8px 10px;user-select:all}
.dshcodearts-callback{border-top:0.5px solid var(--dsw-alias-border-l2);padding-top:10px}
.dshcodearts-callback>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}
.dshcodearts-callback-row{align-items:center;display:flex;flex-wrap:wrap;gap:8px}
.dshcodearts-callback-row input{flex:1 1 260px;min-width:200px}
.dshcodearts-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;overflow-wrap:anywhere}
.dshcodearts-model-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:5px}
.dshcodearts-diagnostics{font-size:12px}
`, STYLE_ID)
}
