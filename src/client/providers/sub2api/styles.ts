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
.dshs2-media-row>.dshs2-model-field{flex:0 1 320px;margin-left:auto;max-width:100%;min-width:0;position:relative;width:320px}
.dshs2-model-field .dsha-select{box-sizing:border-box;height:34px;margin:0;max-width:none;min-width:0;padding:0 30px 0 10px;width:100%}
.dshs2-model-chevron{border-bottom:1.5px solid var(--dsw-alias-label-tertiary);border-right:1.5px solid var(--dsw-alias-label-tertiary);height:6px;pointer-events:none;position:absolute;right:12px;top:50%;transform:translateY(-70%) rotate(45deg);width:6px}
.dshs2-model-options{background:var(--dsw-alias-bg-layer-1,#fff);border:0.5px solid var(--dsw-alias-border-l2);border-radius:8px;box-shadow:0 10px 28px color-mix(in srgb,var(--dsw-alias-label-primary,#000) 18%,transparent);display:flex;flex-direction:column;left:0;list-style:none;margin:0;max-height:220px;overflow:auto;padding:4px;position:absolute;right:0;top:calc(100% + 4px);z-index:10}
.dshs2-model-option{align-items:center;border-radius:5px;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;font-size:12px;gap:8px;justify-content:space-between;padding:7px 8px}
.dshs2-model-option[data-active=true],.dshs2-model-option:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshs2-model-option[aria-selected=true]{color:var(--dsw-alias-label-primary);font-weight:600}
.dshs2-model-option-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshs2-model-option-id{color:var(--dsw-alias-label-tertiary);flex:none;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshs2-model-option[aria-selected=true] .dshs2-model-option-id{color:var(--dsw-alias-label-secondary)}
.dshs2-model-empty{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.5;padding:7px 8px}
.dshs2-account-video{margin-top:8px;width:100%}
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
