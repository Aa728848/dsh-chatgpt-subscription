import { installPluginStyle } from '../../common/plugin-style.ts'
export const STYLE_ID = 'dsh-volcengine-ark-settings-style'
export function installArkStyles(): void {
  installPluginStyle('volcengine-ark', `
/* 输入行与上方 .dsha-row / .dsha-pref-row 的底部分界线保持间距，避免框线重合 */
.dshark-key-row{align-items:stretch;display:grid;gap:8px;grid-template-columns:minmax(0,1fr) auto;margin-top:10px;width:100%}
.dshark-key-row input{box-sizing:border-box;display:block;height:32px;max-width:none;min-width:0;width:100%}
.dshark-key-row .dsha-btn{align-items:center;display:inline-flex;height:32px;justify-content:center;min-width:80px;white-space:nowrap}
@media(max-width:640px){
.dshark-key-row{grid-template-columns:minmax(0,1fr)}
.dshark-key-row .dsha-btn{width:100%}
}
.dshark-details{border-top:0.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshark-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}
.dshark-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
.dshark-model-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:5px}
.dshark-quota{display:grid;gap:6px;margin-top:6px}
.dshark-quota-row{align-items:baseline;display:grid;gap:10px;grid-template-columns:76px minmax(0,1fr) auto}
.dshark-quota-bar{background:var(--dsw-alias-bg-layer-2);border-radius:3px;height:6px;overflow:hidden}
.dshark-quota-fill{background:var(--dsw-alias-brand-primary);height:100%}
.dshark-quota-fill[data-level='warn']{background:var(--dsw-alias-status-warning)}
.dshark-quota-fill[data-level='danger']{background:var(--dsw-alias-status-danger)}
.dshark-quota-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap}
`, STYLE_ID)
}
