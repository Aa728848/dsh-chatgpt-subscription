import { installPluginStyle } from '../../common/plugin-style.ts'
export const STYLE_ID = 'dsh-xiaomi-mimo-settings-style'
export function installXiaomiMimoStyles(): void {
  installPluginStyle('xiaomi-mimo', `
/* 输入行与上方 .dsha-row / .dsha-pref-row 的底部分界线保持间距，避免框线重合 */
.dshmimo-key-row{align-items:stretch;display:grid;gap:8px;grid-template-columns:minmax(0,1fr) auto;margin-top:10px;width:100%}
.dshmimo-vision-row{grid-template-columns:minmax(0,1fr) auto auto}
.dshmimo-key-row input{box-sizing:border-box;display:block;height:32px;max-width:none;min-width:0;width:100%}
.dshmimo-key-row .dsha-btn{align-items:center;display:inline-flex;height:32px;justify-content:center;min-width:80px;white-space:nowrap}
@media(max-width:640px){
.dshmimo-key-row,.dshmimo-vision-row{grid-template-columns:minmax(0,1fr)}
.dshmimo-key-row .dsha-btn{width:100%}
}
.dshmimo-details{border-top:0.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshmimo-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}
.dshmimo-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
.dshmimo-model-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:5px}
`, STYLE_ID)
}
