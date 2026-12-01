import { installPluginStyle } from '../../common/plugin-style.ts'
export const STYLE_ID = 'dsh-grok-settings-style'
export function installGrokStyles(): void {
  installPluginStyle('grok', `
.dshg-key-row{align-items:stretch;display:grid;gap:8px;grid-template-columns:minmax(0,1fr) auto;margin-top:10px;width:100%}
.dshg-key-row input{box-sizing:border-box;display:block;height:32px;max-width:none;min-width:0;width:100%}
.dshg-key-row .dsha-btn{align-items:center;display:inline-flex;height:32px;justify-content:center;min-width:80px;white-space:nowrap}
@media(max-width:640px){.dshg-key-row{grid-template-columns:minmax(0,1fr)}.dshg-key-row .dsha-btn{width:100%}}
.dshg-login{border:0.5px solid var(--dsw-alias-border-l2);border-radius:10px;display:grid;gap:10px;margin-top:10px;padding:12px}
.dshg-login-code{align-items:center;display:flex;flex-wrap:wrap;gap:10px}
.dshg-login-code strong{font-family:var(--dsw-alias-font-mono);font-size:20px;letter-spacing:2px}
.dshg-account-tools{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin-top:14px;padding-top:2px}
.dshg-details{border-top:0.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshg-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;line-height:1.55;list-style:none}
.dshg-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
.dshg-notes-row{align-items:center;border-top:0.5px solid var(--dsw-alias-border-l2);display:flex;flex-wrap:wrap;gap:10px 16px;justify-content:space-between;margin-top:12px;padding-top:10px}
.dshg-notes-row .dshg-details{border-top:0;flex:1 1 180px;min-width:0;padding:0}
.dshg-doc-links{align-items:center;display:flex;flex-wrap:wrap;font-size:12px;gap:8px;line-height:1.55;margin-left:auto}
.dshg-doc-links a{color:var(--dsw-alias-label-link,#397ee8);font-size:12px;text-decoration:none}
.dshg-doc-links a:hover{text-decoration:underline}
.dshg-doc-links span{color:var(--dsw-alias-label-tertiary);font-size:12px}
.dshg-model-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:5px}
`, STYLE_ID)
}
