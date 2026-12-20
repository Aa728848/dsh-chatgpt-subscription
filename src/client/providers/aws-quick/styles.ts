import { installPluginStyle } from '../../common/plugin-style.ts'
export function installAwsQuickStyles():void{installPluginStyle('aws-quick',`
.dshaq-details{border-top:.5px solid var(--dsw-alias-border-l2);padding:10px 0 2px}
.dshaq-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;line-height:1.5}
.dshaq-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}
.dshaq-lead{margin:4px 0 12px;line-height:1.55}
.dshaq-accounts{gap:12px;margin-top:0}
.dshaq-account-card{gap:0;overflow:hidden;padding:16px 18px;border-radius:16px}
.dshaq-account-card.is-ready{border-color:color-mix(in srgb,var(--dsw-alias-label-success,#2fa974) 24%,var(--dsw-alias-border-l2))}
.dshaq-account-card.is-cooldown,.dshaq-account-card.is-error{border-color:color-mix(in srgb,var(--dsw-alias-label-warning,#e49b43) 32%,var(--dsw-alias-border-l2))}
.dshaq-account-head{align-items:flex-start;display:flex;gap:12px;justify-content:space-between;min-width:0}
.dshaq-account-identity{display:flex;flex-direction:column;gap:2px;min-width:0}
.dshaq-account-title-row{align-items:center;display:flex;flex-wrap:wrap;gap:6px 8px;min-width:0}
.dshaq-account-name{color:var(--dsw-alias-label-primary);font-size:22px;font-weight:650;letter-spacing:-.4px;line-height:1.35;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshaq-kind{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#e8895a) 16%,transparent);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1;padding:5px 8px;white-space:nowrap}
.dshaq-account-identity-name{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshaq-account-controls{align-items:center;display:flex;flex:none;gap:8px}
.dshaq-account-controls .dsha-badge{white-space:nowrap}
.dshaq-remove{font-size:12px;min-height:0;padding:5px 11px}
.dshaq-quota-list{display:flex;flex-direction:column;gap:13px;margin-top:16px}
.dshaq-quota-heading{align-items:baseline;display:flex;flex-wrap:wrap;gap:3px 10px;min-width:0}
.dshaq-quota-label{color:var(--dsw-alias-label-primary);font-size:14px}
.dshaq-quota-value{color:var(--dsw-alias-label-primary);font-size:14px;font-variant-numeric:tabular-nums;font-weight:600}
.dshaq-quota-reset{color:var(--dsw-alias-label-tertiary);font-size:12px;font-variant-numeric:tabular-nums;margin-left:auto;white-space:nowrap}
.dshaq-quota-track{background:color-mix(in srgb,var(--dsw-alias-label-primary) 10%,transparent);border-radius:999px;height:8px;margin-top:8px;overflow:hidden}
.dshaq-quota-fill{background:linear-gradient(90deg,var(--dsw-alias-brand-primary,#e8895a),color-mix(in srgb,var(--dsw-alias-brand-primary,#e8895a) 58%,#fff));border-radius:inherit;display:block;height:100%;transition:width .7s cubic-bezier(.22,.61,.36,1)}
.dshaq-quota-track.is-low .dshaq-quota-fill{background:linear-gradient(90deg,#d9534f,#f08a65)}
.dshaq-quota-empty{border:0.5px dashed var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5;margin-top:15px;padding:9px 11px}
.dshaq-account-foot{border-top:0.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);display:flex;flex-wrap:wrap;font-size:11px;font-variant-numeric:tabular-nums;gap:4px 12px;justify-content:space-between;margin-top:15px;padding-top:10px}
.dshaq-account-error{color:var(--dsw-alias-label-danger,#d94b4b);font-size:12px;line-height:1.5;margin:8px 0 0}
.dshaq-add-account{margin-top:14px}
.dshaq-details>.dshaq-add-toggle{align-items:center;background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-primary);cursor:pointer;display:inline-flex;font-size:12.5px;font-weight:550;gap:7px;line-height:1.2;list-style:none;padding:6px 12px;transition:border-color .15s,background-color .15s}
.dshaq-details>.dshaq-add-toggle::-webkit-details-marker{display:none}
.dshaq-details>.dshaq-add-toggle::after{color:var(--dsw-alias-label-tertiary);content:'+';font-size:15px;font-weight:400;line-height:1}
.dshaq-add-account[open] .dshaq-add-toggle::after{content:'−'}
.dshaq-details>.dshaq-add-toggle:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 26%,var(--dsw-alias-border-l2))}
.dshaq-add-body{margin-top:4px}
.dshaq-add-actions{display:flex;justify-content:flex-end;margin-top:8px}
.dshaq-add-note{line-height:1.55;margin:8px 0 0}
.dshaq-tool-state{align-items:center;color:var(--dsw-alias-label-primary);display:inline-flex;font-size:13px;font-weight:550;gap:8px;line-height:1.5;margin:2px 0 3px}
.dshaq-status-dot{background:var(--dsw-alias-label-tertiary);border-radius:50%;box-shadow:0 0 0 3px color-mix(in srgb,currentColor 12%,transparent);display:inline-block;height:7px;width:7px}
.dshaq-status-dot.is-ready{background:#35b985;color:#35b985}
.dshaq-status-dot.is-pending{background:#e6a23c;color:#e6a23c}
.dshaq-status-dot.is-error,.dshaq-status-dot.is-approval_required{background:#e0715d;color:#e0715d}
.dshaq-tool-hint{margin:3px 0 5px;line-height:1.55}
.dshaq-turn-limit{text-align:center;width:72px}
@media(max-width:560px){.dshaq-account-card{padding:14px}.dshaq-account-name{font-size:19px}.dshaq-quota-reset{margin-left:0}.dshaq-account-foot{justify-content:flex-start}}
@media(prefers-reduced-motion:reduce){.dshaq-quota-fill{transition:none}}
`,'dsh-aws-quick-settings-style')}
