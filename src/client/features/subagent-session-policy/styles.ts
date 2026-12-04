import { installPluginStyle } from '../../common/plugin-style.ts'

const STYLE_ID = 'dsh-subagent-session-policy-styles'

/* The seat takes the advisor seat's own numbers (13px at the page's interface
   scale, the footer control height, the same hover wash) and the card itself is
   the advisor card — same surface, same grouped catalog rows, same check mark.
   Only the two switches and their note are this seat's own. */
const CSS = `
.dshsmp-trigger{align-items:center;background:transparent;border:0;border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);cursor:pointer;display:inline-flex;font:inherit;font-family:var(--dsw-font-family,inherit);font-size:calc(13px * var(--dsh-claude-interface-font-scale,1));font-weight:500;gap:6px;height:var(--dsh-claude-footer-control-height,28px);max-width:220px;padding:0 8px}
.dshsmp-trigger:hover{background:var(--dsh-claude-hover-bg,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18)))}
.dshsmp-trigger:disabled{cursor:default;opacity:.5}
.dshsmp-trigger:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:-2px}
.dshsmp-group-start{border-left:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.24));margin-left:2px;padding-left:10px}
.dshsmp-trigger-label{color:var(--dsw-alias-label-secondary,#b8b8b8);flex:none}
.dshsmp-trigger-value{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Rows and headings are the skin's when it is mounted; these only dress the
   native composer, so both postures read at their own size and rhythm. */
body:not([data-dsh-claude-style]) .dshsmp-model-copy{display:grid;gap:1px;min-width:0}
body:not([data-dsh-claude-style]) .dshsmp-model-line{align-items:baseline;display:flex;gap:4px;min-width:0}
body:not([data-dsh-claude-style]) .dshsmp-model-name{font-size:13px;font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body:not([data-dsh-claude-style]) .dshsmp-model-desc{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;line-height:1.4;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshsmp-foot{border-top:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));display:grid;flex:none;font-size:13px;gap:6px;padding:8px 12px}
.dshsmp-row{align-items:center;display:flex;gap:8px;justify-content:space-between}
.dshsmp-hint{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;line-height:1.5;margin:0}
`

export function installSubagentSessionPolicyStyles(): () => void {
  return installPluginStyle('subagent-session-policy', CSS, STYLE_ID)
}
