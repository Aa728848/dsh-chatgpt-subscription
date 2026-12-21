import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-dia-settings-style'

/** DIA-only additions; shared primitives stay owned by the common stylesheet installers. */
export function installDiaStyles(): void {
  installApiKeyLineStyles('dia', 'dshdia', STYLE_ID, {
    extraCss: `
.dshdia-head-actions{padding-top:0}
.dshdia-lead{margin:4px 0 12px}
.dshdia-error{color:var(--dsw-alias-label-danger,#d94b4b)}
.dshdia-success{border-color:color-mix(in srgb,var(--dsw-alias-label-success,#10b981) 40%,var(--dsw-alias-border-l2));color:var(--dsw-alias-label-success,#10b981)}
.dshdia-login{display:grid;gap:10px;padding-top:10px}
.dshdia-field{display:grid;gap:6px;min-width:0}
.dshdia-field>label{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:600}
.dshdia-input{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.12));border:0.5px solid var(--dsw-alias-border-l2);border-radius:7px;box-sizing:border-box;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5;min-width:0;padding:8px 10px;width:100%}
.dshdia-input:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:1px}
.dshdia-input:disabled{cursor:default;opacity:.55}
.dshdia-callback{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;min-height:74px;resize:vertical}
.dshdia-login-step{border:0.5px solid var(--dsw-alias-border-l2);border-radius:10px;display:grid;gap:10px;margin-top:2px;min-width:0;padding:12px}
.dshdia-link-row{align-items:center;display:flex;flex-wrap:wrap;font-size:13px;gap:8px;min-width:0}
.dshdia-link-row>span{color:var(--dsw-alias-label-secondary)}
.dshdia-link-row>a{color:var(--dsw-alias-label-link,#397ee8);font-weight:550;text-decoration:none}
.dshdia-link-row>a:hover{text-decoration:underline}
.dshdia-block{border-top:0.5px solid var(--dsw-alias-border-l2);margin-top:14px;min-width:0;padding-top:12px}
.dshdia-subhead{align-items:baseline;display:flex;flex-wrap:wrap;gap:6px 12px;justify-content:space-between;margin-bottom:8px;min-width:0}
.dshdia-subhead>strong{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:650}
.dshdia-dirty,.dshdia-plan{color:var(--dsw-alias-label-warning,#d58a24);font-size:12px}
.dshdia-meter-list{display:grid;gap:13px}
.dshdia-meter-row{display:grid;gap:6px;min-width:0}
.dshdia-meter-head{align-items:baseline;display:flex;flex-wrap:wrap;font-size:13px;gap:4px 12px;justify-content:space-between;min-width:0}
.dshdia-meter-name{color:var(--dsw-alias-label-primary);min-width:0;overflow-wrap:anywhere}
.dshdia-meter-value{color:var(--dsw-alias-label-primary);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.dshdia-meter-track{background:var(--dsw-alias-bg-layer-2);border-radius:999px;height:8px;overflow:hidden}
.dshdia-meter-fill{background:var(--dsw-alias-button-info-fill,#397ee8);border-radius:inherit;display:block;height:100%;min-width:0;transition:width .25s ease}
.dshdia-meter-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45;margin:0}
.dshdia-connection{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;margin:8px 0 0}
.dshdia-block-actions{padding-top:8px}
@media(prefers-reduced-motion:reduce){.dshdia-meter-fill{transition:none}}
`,
  })
}
