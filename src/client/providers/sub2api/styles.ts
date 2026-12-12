import { installPluginStyle } from '../../common/plugin-style.ts'

export const STYLE_ID = 'dsh-sub2api-settings-style'

export function installSub2ApiStyles(): void {
  installPluginStyle('sub2api', `
.dshs2-editor{border-top:0.5px solid var(--dsw-alias-border-l2);container:dshs2-editor / inline-size;display:grid;align-items:start;gap:16px;grid-template-columns:repeat(2,minmax(0,1fr));margin-top:12px;padding-top:16px}
.dshs2-field{display:grid;gap:6px;grid-template-columns:minmax(0,1fr);min-width:0}
.dshs2-field label{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px}
.dshs2-field .dsha-select{box-sizing:border-box;height:34px;margin:0;max-width:none;min-width:0;padding:0 10px;width:100%}
.dshs2-field .dsha-muted{font-size:11px;line-height:16px;margin:0;overflow-wrap:anywhere}
.dsha-actions.dshs2-editor-actions{grid-column:1/-1;justify-content:flex-end;padding-top:0}
.dshs2-details{border-top:0.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshs2-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}
.dshs2-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
@container dshs2-editor (max-width:459px){
.dshs2-field{grid-column:1/-1}
.dsha-actions.dshs2-editor-actions{justify-content:stretch}
.dshs2-editor-actions .dsha-btn{flex:1}
}
`, STYLE_ID)
}
