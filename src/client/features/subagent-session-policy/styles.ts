import { installPluginStyle } from '../../common/plugin-style.ts'

const STYLE_ID = 'dsh-subagent-session-policy-styles'

/* The row reuses the compact-after-turn row geometry, so both model-menu rows
   share one type scale. The editor is bounded and scrolls inside itself: the
   menu keeps a predictable height whatever the catalog size. */
const CSS = `
.dshsmp-entry{background:transparent;border:0;color:inherit;cursor:pointer;font:inherit;text-align:left}
.dshsmp-entry:disabled{cursor:default;opacity:.55}
.dshsmp-entry:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:-2px}
@media (hover:hover){.dshsmp-entry:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dshsmp-entry .dshcat-label{flex:none}
.dshsmp-entry .dshcat-state{flex:1;min-width:0;overflow:hidden;text-align:right;text-overflow:ellipsis;white-space:nowrap}
.dshsmp-chevron{border-right:1.5px solid currentColor;border-top:1.5px solid currentColor;flex:none;height:6px;margin-right:3px;opacity:.55;transform:rotate(45deg);transition:transform .15s ease;width:6px}
.dshsmp-chevron-open{transform:rotate(135deg)}
.dshsmp-editor{box-sizing:border-box;color:var(--dsw-alias-label-primary);display:grid;font-size:13px;gap:8px;line-height:20px;max-height:236px;overflow-y:auto;padding:4px 8px 8px}
.dshsmp-field{display:grid;gap:4px}
.dshsmp-field>span{color:var(--dsw-alias-label-secondary)}
.dshsmp-field select{background:var(--ds-color-bg-elevated,#222);border:1px solid var(--ds-color-border,#444);border-radius:6px;color:inherit;font:inherit;padding:5px 8px;width:100%}
.dshsmp-routes{display:grid;gap:4px}
.dshsmp-route{align-items:center;display:flex;gap:8px;min-width:0}
.dshsmp-route span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshsmp-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5;margin:0}
@media (prefers-reduced-motion:reduce){.dshsmp-chevron{transition:none}}
`

export function installSubagentSessionPolicyStyles(): () => void {
  return installPluginStyle('subagent-session-policy', CSS, STYLE_ID)
}
