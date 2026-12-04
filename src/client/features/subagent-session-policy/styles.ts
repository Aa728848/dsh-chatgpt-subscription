import { installPluginStyle } from '../../common/plugin-style.ts'

const STYLE_ID = 'dsh-subagent-session-policy-styles'

/* The seat reads the same numbers as the advisor seats beside it: 13px at the
   page's interface scale, the footer's control height, the same hover wash.
   The card is the advisor card too, so the composer's own cluster stays one
   design rather than a second one bolted next to it. */
const CSS = `
.dshsmp-trigger{align-items:center;background:transparent;border:0;border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);cursor:pointer;display:inline-flex;font:inherit;font-family:var(--dsw-font-family,inherit);font-size:calc(13px * var(--dsh-claude-interface-font-scale,1));font-weight:500;gap:6px;height:var(--dsh-claude-footer-control-height,28px);max-width:220px;padding:0 8px}
.dshsmp-trigger:hover{background:var(--dsh-claude-hover-bg,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18)))}
.dshsmp-trigger:disabled{cursor:default;opacity:.5}
.dshsmp-trigger:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:-2px}
.dshsmp-group-start{border-left:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.24));margin-left:2px;padding-left:10px}
.dshsmp-trigger-label{color:var(--dsw-alias-label-secondary,#b8b8b8);flex:none}
.dshsmp-picker{display:grid;gap:1px;max-height:180px;overflow-y:auto}
.dshsmp-group{display:grid;gap:1px;padding-top:4px}
.dshsmp-group-name{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;padding:2px 8px}
.dshsmp-choice{align-items:center;background:transparent;border:0;border-radius:6px;color:inherit;cursor:pointer;display:flex;font:inherit;gap:8px;justify-content:space-between;padding:4px 8px;text-align:left;width:100%}
.dshsmp-choice:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.dshsmp-choice:disabled{cursor:default;opacity:.55}
.dshsmp-choice-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshsmp-check{color:var(--dsw-alias-brand-primary,#397ee8);flex:none}
.dshsmp-trigger-value{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshsmp-popover{background:var(--dsw-alias-bg-overlay,#242422);border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.28));border-radius:10px;box-shadow:0 12px 36px rgba(0,0,0,.32);box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;transform-origin:bottom right;z-index:2147482000;animation:dshsmp-pop-in 160ms cubic-bezier(.22,.61,.36,1)}
@keyframes dshsmp-pop-in{from{opacity:0;transform:scale(.96) translateY(4px)}to{opacity:1;transform:none}}
.dshsmp-popover-head{align-items:center;border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));display:flex;flex:none;justify-content:space-between;padding:9px 12px}
.dshsmp-popover-title{color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;font-weight:500}
.dshsmp-body{box-sizing:border-box;display:grid;flex:1 1 auto;font-size:13px;gap:10px;line-height:20px;min-height:0;overflow-y:auto;padding:10px 12px}
.dshsmp-field{display:grid;gap:4px}
.dshsmp-field>span{color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dshsmp-field select{background:var(--dsw-alias-bg-elevated,#2c2c2a);border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.28));border-radius:6px;color:inherit;font:inherit;padding:5px 8px;width:100%}
.dshsmp-routes{display:grid;gap:4px}
.dshsmp-route{align-items:center;display:flex;gap:8px;min-width:0}
.dshsmp-route span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshsmp-row{align-items:center;display:flex;gap:8px;justify-content:space-between}
.dshsmp-hint{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;line-height:1.5;margin:0}
@media (prefers-reduced-motion:reduce){.dshsmp-popover{animation:none}}
`

export function installSubagentSessionPolicyStyles(): () => void {
  return installPluginStyle('subagent-session-policy', CSS, STYLE_ID)
}
