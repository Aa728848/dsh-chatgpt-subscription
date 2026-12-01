import { installPluginStyle } from '../../common/plugin-style.ts'

export const STYLE_ID = 'dsh-sub2api-settings-style'

export function installSub2ApiStyles(): void {
  installPluginStyle('sub2api', `
.dshs2-editor{border-top:0.5px solid var(--dsw-alias-border-l2);display:grid;gap:12px;grid-template-columns:repeat(2,minmax(0,1fr));margin-top:12px;padding-top:12px}
.dshs2-field{display:grid;gap:6px;min-width:0}
.dshs2-field label{color:var(--dsw-alias-label-secondary);font-size:12px}
.dshs2-field .dsha-select{box-sizing:border-box;height:32px;max-width:none;min-width:0;width:100%}
.dshs2-field .dsha-muted{font-size:11px;line-height:1.45;margin:0}
.dshs2-editor-actions{grid-column:1/-1;justify-content:flex-end}
.dshs2-details{border-top:0.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshs2-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}
.dshs2-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
@media(max-width:640px){
.dshs2-editor{grid-template-columns:minmax(0,1fr)}
.dshs2-editor-actions{justify-content:stretch}
.dshs2-editor-actions .dsha-btn{flex:1}
}
`, STYLE_ID)
}