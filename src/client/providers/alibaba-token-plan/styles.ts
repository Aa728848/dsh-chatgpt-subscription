import { installPluginStyle } from '../../common/plugin-style.ts'
export const STYLE_ID = 'dsh-alibaba-token-plan-settings-style'
export function installAtpStyles(): void {
  installPluginStyle('alibaba-token-plan', `
/* 输入行与上方 .dsha-row / .dsha-pref-row 的底部分界线保持间距，避免框线重合 */
.dshatp-key-row{align-items:stretch;display:grid;gap:8px;grid-template-columns:minmax(0,1fr) auto;margin-top:10px;width:100%}
.dshatp-key-row input{box-sizing:border-box;display:block;height:32px;max-width:none;min-width:0;width:100%}
.dshatp-key-row .dsha-btn{align-items:center;display:inline-flex;height:32px;justify-content:center;min-width:80px;white-space:nowrap}
@media(max-width:640px){
.dshatp-key-row{grid-template-columns:minmax(0,1fr)}
.dshatp-key-row .dsha-btn{width:100%}
}
.dshatp-details{border-top:0.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshatp-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}
.dshatp-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
.dshatp-model-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:5px}
.dshatp-quota{display:grid;gap:6px;margin-top:6px}
.dshatp-quota-row{align-items:baseline;display:grid;gap:10px;grid-template-columns:76px minmax(0,1fr) auto}
.dshatp-quota-bar{background:var(--dsw-alias-bg-layer-2);border-radius:3px;height:6px;overflow:hidden}
.dshatp-quota-fill{background:var(--dsw-alias-brand-primary);height:100%}
.dshatp-quota-fill[data-level='warn']{background:var(--dsw-alias-status-warning)}
.dshatp-quota-fill[data-level='danger']{background:var(--dsw-alias-status-danger)}
.dshatp-quota-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap}
`, STYLE_ID)
}
