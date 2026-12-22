import { installPluginStyle } from '../../common/plugin-style.ts'

const CSS = `
.dsh-swarm-root{--dsh-swarm-accent:var(--dsw-alias-brand-primary,#397ee8);--dsh-swarm-bg:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));--dsh-swarm-border:var(--dsw-alias-border-l2,rgba(127,127,127,.24));--dsh-swarm-ok:#2f9e66;--dsh-swarm-bad:#d65b5b;margin:6px 0;border:1px solid var(--dsh-swarm-border);border-radius:12px;background:linear-gradient(135deg,color-mix(in srgb,var(--dsh-swarm-accent) 7%,var(--dsh-swarm-bg)),var(--dsh-swarm-bg) 45%);color:var(--dsw-alias-label-primary,inherit);overflow:hidden;font-family:var(--dsw-font-family,inherit);box-sizing:border-box}
.dsh-swarm-root *,.dsh-swarm-session *{box-sizing:border-box}
.dsh-swarm-artifact{display:block}
.dsh-swarm-artifact-head{display:flex;align-items:center;gap:10px;padding:10px 12px 9px}
.dsh-swarm-emblem{flex:none;width:34px;height:34px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsh-swarm-accent) 24%,var(--dsh-swarm-border));background:color-mix(in srgb,var(--dsh-swarm-accent) 9%,var(--dsh-swarm-bg));display:grid;grid-template-columns:repeat(2,7px);grid-auto-rows:7px;place-content:center;gap:2px}
.dsh-swarm-emblem i{display:block;width:7px;height:7px;clip-path:polygon(25% 3%,75% 3%,100% 50%,75% 97%,25% 97%,0 50%);background:var(--dsh-swarm-accent);opacity:.9}
.dsh-swarm-emblem i:nth-child(2),.dsh-swarm-emblem i:nth-child(3){opacity:.55}
.dsh-swarm-artifact-copy{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.dsh-swarm-artifact-title{font-size:13px;line-height:1.4;font-weight:600;letter-spacing:.01em}
.dsh-swarm-artifact-meta{font-size:11px;line-height:1.4;opacity:.62}
.dsh-swarm-artifact .dsh-swarm-body{padding-top:0}
.dsh-swarm-artifact .dsh-swarm-board{padding-top:10px}
.dsh-swarm-row{display:flex;align-items:center;gap:10px;width:100%;margin:0;padding:9px 11px;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dsh-swarm-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}
.dsh-swarm-row:focus-visible,.dsh-swarm-cell:focus-visible{outline:2px solid var(--dsh-swarm-accent);outline-offset:-2px}
.dsh-swarm-icon{flex:none;display:inline-block;width:19px;height:19px;background:linear-gradient(145deg,var(--dsh-swarm-accent),color-mix(in srgb,var(--dsh-swarm-accent) 55%,#fff));clip-path:polygon(25% 3%,75% 3%,100% 50%,75% 97%,25% 97%,0 50%);box-shadow:inset 0 0 0 2px rgba(255,255,255,.25)}
.dsh-swarm-icon i{display:none}
.dsh-swarm-row-copy{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.dsh-swarm-title{font-size:12px;font-weight:600;letter-spacing:.02em}
.dsh-swarm-subtitle{font-size:12px;opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-swarm-state-label{flex:none;font-size:11px;opacity:.7}
.dsh-swarm-caret{flex:none;width:12px;font-size:11px;opacity:.65}
.dsh-swarm-body{padding:0 12px 12px;border-top:1px solid color-mix(in srgb,var(--dsh-swarm-border) 65%,transparent)}
.dsh-swarm-board{display:flex;flex-direction:column;gap:11px;padding-top:11px}
.dsh-swarm-headline{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.dsh-swarm-goal-wrap{min-width:0}
.dsh-swarm-eyebrow,.dsh-swarm-members h4,.dsh-swarm-criteria h4,.dsh-swarm-verdict h4{display:block;margin:0 0 4px;font-size:10px;line-height:1.4;font-weight:600;letter-spacing:.09em;text-transform:uppercase;opacity:.58}
.dsh-swarm-goal{margin:0;font-size:13px;line-height:1.5;font-weight:600;overflow-wrap:anywhere}
.dsh-swarm-stage{flex:none;padding:3px 8px;border-radius:999px;background:color-mix(in srgb,var(--dsh-swarm-accent) 15%,transparent);color:var(--dsh-swarm-accent);font-size:11px;font-weight:600;line-height:1.45;border:1px solid color-mix(in srgb,var(--dsh-swarm-accent) 30%,transparent)}
.dsh-swarm-stage[data-stage=accepted]{background:color-mix(in srgb,var(--dsh-swarm-ok) 15%,transparent);color:var(--dsh-swarm-ok);border-color:color-mix(in srgb,var(--dsh-swarm-ok) 34%,transparent)}
.dsh-swarm-stage[data-stage=blocked],.dsh-swarm-stage[data-stage=stopped]{background:color-mix(in srgb,var(--dsh-swarm-bad) 13%,transparent);color:var(--dsh-swarm-bad);border-color:color-mix(in srgb,var(--dsh-swarm-bad) 32%,transparent)}
.dsh-swarm-metrics{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:11px;opacity:.72}
.dsh-swarm-progress{height:4px;border-radius:4px;background:color-mix(in srgb,var(--dsh-swarm-border) 65%,transparent);overflow:hidden}
.dsh-swarm-progress-fill{display:block;height:100%;min-width:0;border-radius:inherit;background:linear-gradient(90deg,var(--dsh-swarm-accent),color-mix(in srgb,var(--dsh-swarm-accent) 55%,var(--dsh-swarm-ok)));transition:width .25s ease}
.dsh-swarm-criteria ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:5px}
.dsh-swarm-criteria li{display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.45}
.dsh-swarm-check{flex:none;width:16px;height:16px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:10px;background:color-mix(in srgb,var(--dsh-swarm-border) 55%,transparent);margin-top:1px}
.dsh-swarm-criteria li[data-verified=true] .dsh-swarm-check{background:color-mix(in srgb,var(--dsh-swarm-ok) 20%,transparent);color:var(--dsh-swarm-ok)}
.dsh-swarm-criterion-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.dsh-swarm-criterion-copy small{font-size:11px;opacity:.68;white-space:pre-wrap;overflow-wrap:anywhere}
.dsh-swarm-criterion-state{flex:none;max-width:46%;font-size:10px;opacity:.58;text-align:right}
.dsh-swarm-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(148px,1fr));gap:7px}
.dsh-swarm-cell{display:flex;align-items:center;gap:8px;min-width:0;padding:8px;border:1px solid var(--dsh-swarm-border);border-radius:10px;background:color-mix(in srgb,var(--dsh-swarm-bg) 80%,transparent);color:inherit;font:inherit;text-align:left;cursor:pointer;transition:border-color .15s ease,background .15s ease}
.dsh-swarm-cell:not(.dsh-swarm-cell-static):hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
.dsh-swarm-cell-static{cursor:default}
.dsh-swarm-cell[aria-pressed=true]{border-color:var(--dsh-swarm-accent);background:color-mix(in srgb,var(--dsh-swarm-accent) 8%,var(--dsh-swarm-bg))}
.dsh-swarm-hex{flex:none;width:28px;height:25px;display:inline-flex;align-items:center;justify-content:center;clip-path:polygon(25% 2%,75% 2%,100% 50%,75% 98%,25% 98%,0 50%);background:color-mix(in srgb,var(--dsh-swarm-border) 70%,transparent);font:600 10px/1 ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:.03em}
.dsh-swarm-cell[data-status=running] .dsh-swarm-hex{background:var(--dsh-swarm-accent);color:#fff;animation:dsh-swarm-breathe 1.7s ease-in-out infinite}
.dsh-swarm-cell[data-status=done] .dsh-swarm-hex{background:color-mix(in srgb,var(--dsh-swarm-ok) 78%,var(--dsh-swarm-bg));color:#fff}
.dsh-swarm-cell[data-status=failed] .dsh-swarm-hex{background:color-mix(in srgb,var(--dsh-swarm-bad) 78%,var(--dsh-swarm-bg));color:#fff}
.dsh-swarm-cell[data-status=cancelled] .dsh-swarm-hex{opacity:.55}
.dsh-swarm-cell-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.dsh-swarm-cell-role{font-size:10px;line-height:1.3;opacity:.55;white-space:nowrap}
.dsh-swarm-cell-title{font-size:12px;line-height:1.35;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-swarm-detail{border:1px solid var(--dsh-swarm-border);border-radius:10px;padding:10px;background:color-mix(in srgb,var(--dsh-swarm-bg) 78%,transparent)}
.dsh-swarm-detail-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:7px}
.dsh-swarm-detail-head strong{font-size:12px;font-weight:600}
.dsh-swarm-detail-head span{font-size:10px;opacity:.65;white-space:nowrap}
.dsh-swarm-detail dl{display:grid;gap:5px;margin:0}
.dsh-swarm-detail dl>div{display:grid;grid-template-columns:66px 1fr;gap:8px;font-size:11px;line-height:1.5}
.dsh-swarm-detail dt{opacity:.55}
.dsh-swarm-detail dd{margin:0;overflow-wrap:anywhere}
.dsh-swarm-summary{margin-top:8px;padding-top:8px;border-top:1px dashed var(--dsh-swarm-border)}
.dsh-swarm-summary span{font-size:10px;opacity:.55;letter-spacing:.04em}
.dsh-swarm-summary p,.dsh-swarm-verdict p,.dsh-swarm-awaiting,.dsh-swarm-error{margin:3px 0 0;font-size:12px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
.dsh-swarm-error{color:var(--dsh-swarm-bad)}
.dsh-swarm-awaiting{opacity:.62;font-style:italic}
.dsh-swarm-verdict{padding-top:9px;border-top:1px solid var(--dsh-swarm-border)}
.dsh-swarm-live-fallback{display:flex;align-items:center;gap:9px;padding:11px 0 2px;font-size:12px}
.dsh-swarm-live-fallback p{margin:0;flex:1;min-width:0;overflow-wrap:anywhere}
.dsh-swarm-pulse{display:inline-flex;align-items:center;gap:2px;flex:none}
.dsh-swarm-pulse i{width:5px;height:5px;border-radius:50%;background:var(--dsh-swarm-accent);animation:dsh-swarm-pulse 1.2s ease-in-out infinite}
.dsh-swarm-pulse i:nth-child(2){animation-delay:.12s}.dsh-swarm-pulse i:nth-child(3){animation-delay:.24s}.dsh-swarm-pulse i:nth-child(4){animation-delay:.36s}.dsh-swarm-pulse i:nth-child(5){animation-delay:.48s}
.dsh-swarm-raw{width:100%;margin:7px 0 0;padding:8px;border-radius:7px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));font:11px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.dsh-swarm-session{border:1px solid var(--dsh-swarm-border,var(--dsw-alias-border-l2,rgba(127,127,127,.22)));border-radius:12px;padding:12px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.05));color:var(--dsw-alias-label-primary,inherit)}
.dsh-swarm-session-head{display:flex;align-items:center;gap:8px;margin-bottom:2px}
.dsh-swarm-session-head h3{margin:0;font-size:12px;font-weight:600}
@keyframes dsh-swarm-pulse{0%,80%,100%{transform:scale(.6);opacity:.35}40%{transform:scale(1);opacity:1}}
@keyframes dsh-swarm-breathe{0%,100%{filter:brightness(1)}50%{filter:brightness(1.22)}}
@media(prefers-reduced-motion:reduce){.dsh-swarm-pulse i,.dsh-swarm-cell[data-status=running] .dsh-swarm-hex{animation:none}.dsh-swarm-progress-fill{transition:none}}
body[data-dsh-claude-style] .dsh-swarm-root,body[data-dsh-claude-style] .dsh-swarm-session{--dsh-swarm-accent:var(--dsh-claude-accent,#c96442);--dsh-swarm-bg:var(--dsh-claude-card-bg,var(--dsw-alias-bg-layer-1,#faf7f1));--dsh-swarm-border:var(--dsh-claude-border-color,var(--dsw-alias-border-l2,rgba(120,100,80,.25)));border-radius:14px;box-shadow:0 1px 0 color-mix(in srgb,var(--dsh-swarm-accent) 12%,transparent)}
body[data-dsh-claude-style] .dsh-swarm-title,body[data-dsh-claude-style] .dsh-swarm-artifact-title,body[data-dsh-claude-style] .dsh-swarm-goal,body[data-dsh-claude-style] .dsh-swarm-detail-head strong,body[data-dsh-claude-style] .dsh-swarm-session-head h3{font-family:var(--dsh-claude-heading-font,Georgia,'Times New Roman',serif);letter-spacing:.01em}
body[data-dsh-claude-style] .dsh-swarm-row{padding-top:10px;padding-bottom:10px}
body[data-dsh-claude-style] .dsh-swarm-hex{border-radius:45%;clip-path:polygon(26% 3%,74% 3%,100% 50%,74% 97%,26% 97%,0 50%)}
body[data-dsh-claude-style] .dsh-swarm-stage{font-family:var(--dsw-font-family,inherit);letter-spacing:.02em}
`

/** Idempotent install; native DSW tokens and the external Claude skin stay separate. */
export function installSwarmStyles(): void { installPluginStyle('swarm', CSS) }
