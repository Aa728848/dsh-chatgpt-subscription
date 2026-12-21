/** Progress settings card styles copied from the subscription hub; manual sync is required when hub rows change. Injected via installPluginStyle so the document owns the tag, with theme tokens and light fallbacks only. */

import { installPluginStyle } from '../../common/plugin-style.ts'

export const STYLE_NAME = 'progress-updates'

const CSS = `
.dsh-progress-overview{display:flex;flex-direction:column;min-width:0}
.dsh-progress-hint{color:var(--dsw-alias-label-secondary,#5d5c52);font-size:13px;line-height:1.55;margin:0 0 14px}
.dsh-progress-cards{border-top:0.5px solid var(--dsw-alias-border-l2,#eceadf)}
.dsh-progress-card{align-items:center;background:transparent;border:none;border-bottom:0.5px solid var(--dsw-alias-border-l2,#eceadf);color:var(--dsw-alias-label-primary,#141413);display:flex;gap:14px;font:inherit;min-height:68px;padding:12px 6px;text-align:left;width:100%}
.dsh-progress-card[data-enabled=false] .dsh-progress-card-name,.dsh-progress-card[data-enabled=false] .dsh-progress-card-note{opacity:.55}
.dsh-progress-card-copy{display:flex;flex:1;flex-direction:column;gap:3px;min-width:0}
.dsh-progress-card-name{font-size:14px;font-weight:600;line-height:1.3}
.dsh-progress-card-note{color:var(--dsw-alias-label-tertiary,#8f8d84);font-size:12px;line-height:1.4}
.dsh-progress-card-note.dsh-progress-note-danger{color:var(--dsw-alias-label-danger,#d94b4b)}
.dsh-progress-card-side{align-items:center;display:flex;flex:none;gap:10px}
.dsh-progress-chevron{color:var(--dsw-alias-label-caption,#a6a094);display:inline-flex;flex:none}
.dsh-progress-brand-tile{align-items:center;background:color-mix(in srgb,var(--dsh-progress-brand,#888) 10%,transparent);border-radius:10px;color:var(--dsh-progress-brand,#888);display:inline-flex;flex:none;justify-content:center;overflow:hidden}
.dsh-progress-brand-tile>svg{display:block}
.dsh-progress-switch{background:var(--dsw-alias-bg-layer-2,#f2f1ea);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:999px;box-sizing:border-box;cursor:pointer;flex:none;height:24px;padding:2px;position:relative;transition:background .15s ease,border-color .15s ease;width:44px}
.dsh-progress-switch::after{background:var(--dsw-alias-switch-thumb,var(--dsw-alias-bg-layer-1,#fff));border-radius:50%;box-shadow:0 1px 3px rgba(0,0,0,.28);content:"";display:block;height:19px;transition:transform .15s ease;width:19px}
.dsh-progress-switch[aria-checked=true]{background:var(--dsw-alias-button-info-fill,#397ee8);border-color:color-mix(in srgb,var(--dsw-alias-button-info-fill,#397ee8) 70%,var(--dsw-alias-border-selected,transparent))}
.dsh-progress-switch[aria-checked=true]::after{transform:translateX(20px)}
.dsh-progress-switch:disabled{cursor:default;opacity:.5}
.dsh-progress-switch:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:2px}
.dsh-progress-detail-head{border-bottom:0.5px solid var(--dsw-alias-border-l2,#eceadf);display:flex;flex-direction:column;gap:7px;padding:2px 0 14px}
.dsh-progress-detail-head .dsh-progress-hint{margin:0}
.dsh-progress-detail-back{align-items:center;align-self:flex-start;background:transparent;border:none;color:var(--dsw-alias-label-secondary,#5d5c52);cursor:pointer;display:inline-flex;font:inherit;font-size:12px;gap:4px;padding:0;transition:color .15s ease}
.dsh-progress-detail-back:hover{color:var(--dsw-alias-label-primary,#141413);text-decoration:underline}
.dsh-progress-detail-back:focus-visible{outline:2px solid var(--dsw-alias-border-selected,var(--dsw-alias-button-info-fill,#397ee8));outline-offset:3px}
.dsh-progress-detail-back-icon{display:inline-flex;transform:rotate(180deg)}
.dsh-progress-detail-title{font-size:16px;font-weight:650;line-height:1.3;margin:0}
.dsh-progress-seed-status{align-items:center;background:var(--dsw-alias-bg-layer-2,#f2f1ea);border-radius:10px;color:var(--dsw-alias-label-secondary,#5d5c52);display:flex;flex-wrap:wrap;font-size:12px;gap:10px;justify-content:space-between;line-height:1.5;margin:12px 0 0;padding:10px 12px}
.dsh-progress-seed-status-danger{background:color-mix(in srgb,var(--dsw-alias-label-danger,#d94b4b) 10%,var(--dsw-alias-bg-layer-2,#f2f1ea));color:var(--dsw-alias-label-danger,#d94b4b)}
.dsh-progress-seed-provider-mark{font-size:13px;font-weight:650;line-height:1}
.dsh-progress-seed-toolbar{align-items:center;display:flex;gap:10px;justify-content:space-between;padding:14px 2px 0}
.dsh-progress-seed-summary{color:var(--dsw-alias-label-secondary,#5d5c52);font-size:12.5px;line-height:1.4}
.dsh-progress-open:disabled{cursor:default;opacity:.5}
.dsh-progress-seed-groups{display:flex;flex-direction:column;gap:10px;margin-top:14px}
.dsh-progress-seed-group{border:0.5px solid var(--dsw-alias-border-l2,#eceadf);border-radius:12px;overflow:hidden}
.dsh-progress-seed-group-head{align-items:center;display:flex;gap:12px;padding:10px 12px}
.dsh-progress-seed-group:not([data-state=listed]) .dsh-progress-card-name{opacity:.7}
.dsh-progress-seed-group-expand{align-items:center;background:transparent;border:none;border-radius:8px;color:inherit;cursor:pointer;display:flex;flex:1;font:inherit;gap:10px;margin:-4px;min-width:0;padding:4px;text-align:left}
.dsh-progress-seed-group-expand:hover .dsh-progress-seed-group-chevron{color:var(--dsw-alias-label-primary,#141413)}
.dsh-progress-seed-group-expand:focus-visible{outline:2px solid var(--dsw-alias-border-selected,var(--dsw-alias-button-info-fill,#397ee8));outline-offset:0}
.dsh-progress-seed-group-chevron{color:var(--dsw-alias-label-caption,#a6a094);display:inline-flex;flex:none;transition:transform .15s ease}
.dsh-progress-seed-group[data-expanded=true] .dsh-progress-seed-group-chevron{transform:rotate(90deg)}
.dsh-progress-seed-group-title{align-items:center;display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.dsh-progress-seed-badge{background:var(--dsw-alias-bg-layer-2,#f2f1ea);border-radius:999px;color:var(--dsw-alias-label-secondary,#5d5c52);font-size:11px;font-weight:600;line-height:18px;padding:0 7px;white-space:nowrap}
.dsh-progress-seed-badge[data-state=failed]{color:var(--dsw-alias-label-danger,#d94b4b)}
.dsh-progress-seed-routes{border-top:0.5px solid var(--dsw-alias-border-l2,#eceadf);display:flex;flex-direction:column}
.dsh-progress-seed-route{align-items:center;background:transparent;border:none;border-top:0.5px solid var(--dsw-alias-border-l2,#eceadf);box-sizing:border-box;color:var(--dsw-alias-label-primary,#141413);cursor:pointer;display:flex;font:inherit;gap:12px;min-height:44px;padding:8px 12px 8px 82px;text-align:left;transition:background .15s ease;width:100%}
.dsh-progress-seed-route:first-child{border-top:none}
.dsh-progress-seed-route:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.dsh-progress-seed-route:disabled{cursor:default;opacity:.5}
.dsh-progress-seed-route:focus-visible{outline:2px solid var(--dsw-alias-border-selected,var(--dsw-alias-button-info-fill,#397ee8));outline-offset:-2px}
.dsh-progress-seed-route-copy{display:flex;flex:1;flex-direction:column;gap:2px;min-width:0}
.dsh-progress-seed-route-name{font-size:13px;font-weight:550;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-progress-seed-route-detail{color:var(--dsw-alias-label-tertiary,#8f8d84);font-size:11.5px;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-progress-seed-toggle{background:var(--dsw-alias-bg-layer-2,#f2f1ea);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:999px;box-sizing:border-box;flex:none;height:20px;padding:2px;transition:background .15s ease,border-color .15s ease;width:36px}
.dsh-progress-seed-toggle::after{background:var(--dsw-alias-switch-thumb,var(--dsw-alias-bg-layer-1,#fff));border-radius:50%;box-shadow:0 1px 3px rgba(0,0,0,.28);content:"";display:block;height:15px;transition:transform .15s ease;width:15px}
.dsh-progress-seed-route[aria-checked=true] .dsh-progress-seed-toggle{background:var(--dsw-alias-button-info-fill,#397ee8);border-color:color-mix(in srgb,var(--dsw-alias-button-info-fill,#397ee8) 70%,var(--dsw-alias-border-selected,transparent))}
.dsh-progress-seed-route[aria-checked=true] .dsh-progress-seed-toggle::after{transform:translateX(16px)}
.dsh-progress-number{background:var(--dsw-alias-bg-layer-1,#fff);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:8px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#141413);font:inherit;font-size:13px;height:30px;padding:0 8px;text-align:center;width:64px}
.dsh-progress-number-wide{width:96px}
.dsh-progress-number:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:1px}
.dsh-progress-number:disabled{cursor:default;opacity:.5}
.dsh-progress-select{background:var(--dsw-alias-bg-layer-1,#fff);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:8px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#141413);cursor:pointer;font:inherit;font-size:13px;height:30px;padding:0 6px}
.dsh-progress-select:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:1px}
.dsh-progress-select:disabled{cursor:default;opacity:.5}
.dsh-progress-open{align-items:center;background:transparent;border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:8px;color:var(--dsw-alias-label-primary,#141413);cursor:pointer;display:inline-flex;font:inherit;font-size:12px;gap:2px;padding:5px 8px}
.dsh-progress-open:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.dsh-progress-open:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:2px}
.dsh-progress-context-toolbar{align-items:center;display:flex;gap:8px;margin-top:14px}
.dsh-progress-context-session-select{flex:1;min-width:0}
.dsh-progress-context-body{display:flex;flex-direction:column;gap:12px;margin-top:12px}
.dsh-progress-context-panel{border:0.5px solid var(--dsw-alias-border-l2,#eceadf);border-radius:12px;display:flex;flex-direction:column;gap:10px;padding:12px}
.dsh-progress-context-metrics{display:grid;gap:10px;grid-template-columns:repeat(2,minmax(0,1fr))}
.dsh-progress-context-metric{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-progress-context-metric-label{color:var(--dsw-alias-label-tertiary,#8f8d84);font-size:11.5px}
.dsh-progress-context-metric-value{font-size:13.5px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-progress-context-bar{background:var(--dsw-alias-bg-layer-2,#f2f1ea);border-radius:999px;display:flex;gap:2px;height:8px;overflow:hidden;width:100%}
.dsh-progress-context-bar-seg{display:block;height:100%}
.dsh-progress-context-legend{display:grid;gap:6px 12px;grid-template-columns:repeat(2,minmax(0,1fr))}
.dsh-progress-context-legend-item{align-items:center;color:var(--dsw-alias-label-secondary,#5d5c52);display:flex;font-size:12px;gap:6px;min-width:0}
.dsh-progress-context-dot{border-radius:50%;flex:none;height:8px;width:8px}
.dsh-progress-context-legend-val{color:var(--dsw-alias-label-tertiary,#8f8d84);margin-left:auto;white-space:nowrap}
.dsh-progress-context-section-title{font-size:13px;font-weight:600}
.dsh-progress-context-tools{display:flex;flex-direction:column;gap:6px;list-style:none;margin:0;padding:0}
.dsh-progress-context-tool-row{align-items:center;display:flex;gap:10px;justify-content:space-between}
.dsh-progress-context-tool-main{display:flex;flex:1;flex-direction:column;gap:1px;min-width:0}
.dsh-progress-context-tool-name{font-size:12.5px;font-weight:600}
.dsh-progress-context-tool-target{color:var(--dsw-alias-label-tertiary,#8f8d84);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-progress-context-tool-tokens{color:var(--dsw-alias-label-secondary,#5d5c52);flex:none;font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-progress-textarea{background:var(--dsw-alias-bg-layer-1,#fff);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:8px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#141413);font:inherit;font-size:12.5px;line-height:1.45;padding:8px 10px;resize:vertical;width:100%}
.dsh-progress-textarea:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#397ee8);outline-offset:1px}
.dsh-progress-textarea:disabled{cursor:default;opacity:.55}
.dsh-progress-context-actions{align-items:center;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between}
.dsh-progress-context-action-buttons{display:flex;gap:8px}
.dsh-progress-search{display:block;margin:0 0 14px;position:relative}
.dsh-progress-search-icon{color:var(--dsw-alias-label-caption,#a6a094);display:inline-flex;left:10px;pointer-events:none;position:absolute;top:50%;transform:translateY(-50%)}
.dsh-progress-search-input{background:var(--dsw-alias-bg-layer-1,#fff);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:8px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#141413);font:inherit;font-size:13px;height:32px;padding:0 10px 0 30px;width:100%}
.dsh-progress-search-input::placeholder{color:var(--dsw-alias-label-caption,#a6a094)}
.dsh-progress-search-input:focus-visible{border-color:var(--dsw-alias-button-info-fill,#397ee8);outline:none}
.dsh-progress-search-empty{color:var(--dsw-alias-label-tertiary,#8f8d84);font-size:12.5px;margin:18px 0;text-align:center}
.dsh-progress-section{margin-top:18px}
.dsh-progress-section-title{color:var(--dsw-alias-label-tertiary,#8f8d84);font-size:12px;font-weight:600;letter-spacing:.02em;line-height:1.4;margin:0 0 6px;padding:0 4px}
.dsh-progress-cards-grouped{border:0.5px solid var(--dsw-alias-border-l2,#eceadf);border-radius:12px;overflow:hidden}
.dsh-progress-card[data-nav]{cursor:pointer;transition:background .15s ease}
.dsh-progress-card[data-nav]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04))}
.dsh-progress-cards-grouped>.dsh-progress-card,.dsh-progress-cards-detail>.dsh-progress-card{box-sizing:border-box;gap:12px;min-height:58px;padding:10px 12px}
.dsh-progress-cards-grouped>.dsh-progress-card:last-child,.dsh-progress-cards-detail>.dsh-progress-card:last-child{border-bottom:none}
.dsh-progress-cards-grouped>.dsh-progress-card .dsh-progress-brand-tile,.dsh-progress-cards-detail>.dsh-progress-card .dsh-progress-brand-tile{border-radius:8px}
.dsh-progress-cards-grouped>.dsh-progress-card .dsh-progress-brand-tile>svg,.dsh-progress-cards-detail>.dsh-progress-card .dsh-progress-brand-tile>svg{height:18px;width:18px}
.dsh-progress-card[data-nav] .dsh-progress-card-note{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.dsh-progress-card-feature{background:color-mix(in srgb,var(--dsh-progress-feature,#168a9c) 7%,transparent);border:0.5px solid color-mix(in srgb,var(--dsh-progress-feature,#168a9c) 28%,var(--dsw-alias-border-l2,#eceadf));border-radius:12px}
.dsh-progress-card-feature[data-nav]:hover{background:color-mix(in srgb,var(--dsh-progress-feature,#168a9c) 12%,transparent)}
.dsh-progress-card-title{align-items:center;display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.dsh-progress-chip{background:var(--dsw-alias-bg-layer-2,#f2f1ea);border-radius:999px;color:var(--dsw-alias-label-secondary,#5d5c52);flex:none;font-size:11px;font-weight:600;line-height:18px;padding:0 7px;white-space:nowrap}
.dsh-progress-chip[data-tone=on]{background:color-mix(in srgb,#2f9e6e 15%,transparent);color:#2f9e6e}
.dsh-progress-chip[data-tone=warn]{background:color-mix(in srgb,#d08a2a 16%,transparent);color:#c27d1f}
.dsh-progress-chip[data-tone=info]{background:color-mix(in srgb,#4d6bfe 14%,transparent);color:#5b78f5}
.dsh-progress-card[data-enabled=false] .dsh-progress-chip{opacity:.85}
.dsh-progress-card-match{color:var(--dsw-alias-button-info-fill,#397ee8);font-size:11.5px;line-height:1.4}
.dsh-progress-nav{align-items:center;color:var(--dsw-alias-label-caption,#a6a094);display:inline-flex;flex:none;height:24px;justify-content:center;transition:color .15s ease,transform .15s ease;width:24px}
.dsh-progress-card[data-nav]:hover .dsh-progress-nav{color:var(--dsw-alias-label-primary,#141413);transform:translateX(2px)}
.dsh-progress-prompt-panel{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 78%,transparent);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:12px;margin-top:14px;padding:15px 16px 16px}
.dsh-progress-prompt-panel-head{margin-bottom:11px}
.dsh-progress-prompt-panel-title{color:var(--dsw-alias-label-primary,#141413);font-size:14px;font-weight:650;line-height:1.35;margin:0 0 3px}
.dsh-progress-prompt-panel-head .dsh-progress-hint,.dsh-progress-prompt-exclusion-head .dsh-progress-hint,.dsh-progress-prompt-exclusion>.dsh-progress-hint{margin:0}
.dsh-progress-prompt-textarea{background:var(--dsw-alias-bg-layer-1,#fff);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:10px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#141413);display:block;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.55;min-height:13rem;padding:11px 12px;resize:vertical;transition:border-color .15s ease,box-shadow .15s ease;width:100%}
.dsh-progress-prompt-textarea::placeholder{color:var(--dsw-alias-label-caption,#a6a094)}
.dsh-progress-prompt-textarea:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-progress-brand,#b35c7a) 38%,var(--dsw-alias-border-l2,#e3e1d5))}
.dsh-progress-prompt-textarea:focus-visible{border-color:var(--dsw-progress-brand,#b35c7a);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-progress-brand,#b35c7a) 18%,transparent);outline:none}
.dsh-progress-prompt-textarea:disabled{cursor:default;opacity:.55}
.dsh-progress-prompt-sessions{min-height:4.75rem}
.dsh-progress-prompt-toolbar{align-items:center;display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;margin-top:10px}
.dsh-progress-prompt-actions{align-items:center;display:flex;flex-wrap:wrap;gap:8px}
.dsh-progress-prompt-count{color:var(--dsw-alias-label-tertiary,#8f8d84);font-size:12px;font-variant-numeric:tabular-nums;line-height:1.4}
.dsh-progress-prompt-exclusion+.dsh-progress-prompt-exclusion{border-top:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);margin-top:16px;padding-top:16px}
.dsh-progress-prompt-exclusion-head{align-items:flex-start;display:flex;flex-wrap:wrap;gap:10px 16px;justify-content:space-between}
.dsh-progress-prompt-exclusion-title{color:var(--dsw-alias-label-primary,#141413);font-size:13px;font-weight:600;line-height:1.4;margin:0 0 3px}
.dsh-progress-prompt-exclusion-meta{align-items:center;display:flex;flex:none;flex-wrap:wrap;gap:8px}
.dsh-progress-prompt-preset-summary{background:var(--dsw-alias-bg-layer-2,#f2f1ea);border-radius:999px;color:var(--dsw-alias-label-secondary,#5d5c52);font-size:11.5px;font-variant-numeric:tabular-nums;font-weight:600;line-height:20px;padding:0 9px;white-space:nowrap}
.dsh-progress-prompt-preset-list{display:grid;gap:8px;grid-template-columns:repeat(auto-fill,minmax(192px,1fr));margin-top:12px}
.dsh-progress-prompt-preset-option{align-items:flex-start;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 88%,transparent);border:0.5px solid var(--dsw-alias-border-l2,#e3e1d5);border-radius:10px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#141413);cursor:pointer;display:flex;gap:9px;line-height:1.35;min-height:50px;min-width:0;padding:9px 10px;transition:background .15s ease,border-color .15s ease}
.dsh-progress-prompt-preset-option:hover:not([data-disabled=true]){background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.04));border-color:color-mix(in srgb,var(--dsw-progress-brand,#b35c7a) 32%,var(--dsw-alias-border-l2,#e3e1d5))}
.dsh-progress-prompt-preset-option[data-checked=true]{background:color-mix(in srgb,var(--dsw-progress-brand,#b35c7a) 8%,var(--dsw-alias-bg-layer-1,#fff));border-color:color-mix(in srgb,var(--dsw-progress-brand,#b35c7a) 50%,var(--dsw-alias-border-l2,#e3e1d5))}
.dsh-progress-prompt-preset-option:focus-within{outline:2px solid var(--dsw-progress-brand,#b35c7a);outline-offset:1px}
.dsh-progress-prompt-preset-option[data-disabled=true]{cursor:default;opacity:.55}
.dsh-progress-prompt-preset-option input{accent-color:var(--dsw-progress-brand,#b35c7a);cursor:pointer;flex:none;height:15px;margin:1px 0 0;padding:0;width:15px}
.dsh-progress-prompt-preset-option[data-disabled=true] input{cursor:default}
.dsh-progress-prompt-preset-copy{display:flex;flex:1;flex-direction:column;gap:2px;min-width:0}
.dsh-progress-prompt-preset-name{font-size:12.5px;font-weight:600;line-height:1.4;overflow-wrap:anywhere}
.dsh-progress-prompt-preset-id{color:var(--dsw-alias-label-tertiary,#8f8d84);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:1.4;overflow-wrap:anywhere}
.dsh-progress-prompt-catalog-status{align-items:center;background:var(--dsw-alias-bg-layer-2,#f2f1ea);border-radius:10px;color:var(--dsw-alias-label-secondary,#5d5c52);display:flex;flex-wrap:wrap;font-size:12.5px;gap:10px;justify-content:space-between;line-height:1.5;margin-top:12px;padding:11px 12px}
.dsh-progress-prompt-catalog-error{background:color-mix(in srgb,var(--dsw-alias-label-danger,#d94b4b) 10%,var(--dsw-alias-bg-layer-2,#f2f1ea));color:var(--dsw-alias-label-danger,#d94b4b)}
`

/** Idempotent install; the tag belongs to the document and is never removed on teardown. */
export function installProgressUpdatesStyles(): () => void {
  return installPluginStyle(STYLE_NAME, CSS)
}
