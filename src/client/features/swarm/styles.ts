import { installPluginStyle } from '../../common/plugin-style.ts'

const CSS = `
.dsh-swarm-root {
  --dsh-swarm-ink: var(--dsw-alias-label-primary, currentColor);
  --dsh-swarm-muted: var(--dsw-alias-label-secondary, currentColor);
  --dsh-swarm-bg: var(--dsw-alias-bg-layer-1, transparent);
  --dsh-swarm-line: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 10%, transparent));
  --dsh-swarm-border: var(--dsw-alias-border-l2, var(--dsh-swarm-line));
  --dsh-swarm-accent: var(--dsw-alias-brand-primary, currentColor);
  --dsh-swarm-brand: color-mix(in srgb, var(--dsh-swarm-accent) 70%, var(--dsh-swarm-ink));
  --dsh-swarm-ok: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--dsh-swarm-accent)) 63%, var(--dsh-swarm-ink));
  --dsh-swarm-bad: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--dsh-swarm-accent)) 70%, var(--dsh-swarm-ink));
  --dsh-swarm-warn: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsh-swarm-accent)) 64%, var(--dsh-swarm-ink));
  container: dsh-swarm / inline-size;
  min-width: 0;
  background: var(--dsh-swarm-bg);
  color: var(--dsh-swarm-ink);
  border: 1px solid var(--dsh-swarm-border);
  border-radius: 16px;
  overflow: hidden;
  font: 400 13px/1.55 var(--dsw-font-family, sans-serif);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
body[data-dsh-claude-style] .dsh-swarm-root {
  --dsh-swarm-accent: var(--dsh-claude-accent, var(--dsh-claude-tone-orange, var(--dsw-alias-brand-primary)));
  --dsh-swarm-bg: var(--dsh-claude-card-bg, var(--dsw-alias-bg-layer-1));
  --dsh-swarm-border: var(--dsh-claude-border-color, var(--dsw-alias-border-l2));
  --dsh-swarm-ok: color-mix(in srgb, var(--dsh-claude-diff-added, var(--dsw-alias-state-success-primary)) 72%, var(--dsh-swarm-ink));
}
.dsh-swarm-artifact {margin:8px 0}
.dsh-swarm-root,.dsh-swarm-root * {box-sizing:border-box}
.dsh-swarm-root :is(h3,h4,p,ul,li,dl,dd) {margin:0;padding:0}
.dsh-swarm-root svg {display:block;flex:none}
.dsh-swarm-sr {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.dsh-swarm-board {--pad:18px;--stage:var(--dsh-swarm-brand)}
.dsh-swarm-board[data-stage=accepted] {--stage:var(--dsh-swarm-ok)}
.dsh-swarm-board[data-stage=blocked] {--stage:var(--dsh-swarm-bad)}
.dsh-swarm-board[data-stage=review] {--stage:var(--dsh-swarm-warn)}
.dsh-swarm-board:is([data-stage=planned],[data-stage=stopped]) {--stage:var(--dsh-swarm-muted)}

.dsh-swarm-artifact-head {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  padding: 14px var(--pad);
  background: linear-gradient(110deg, color-mix(in srgb, var(--dsh-swarm-accent) 9%, transparent), transparent 68%);
}
.dsh-swarm-pattern {position:absolute;z-index:-1;pointer-events:none;right:0;top:-2px;color:var(--dsh-swarm-accent);opacity:.19;mask-image:linear-gradient(235deg,currentColor,transparent 72%)}
.dsh-swarm-pattern g:nth-child(2) path:nth-child(5),.dsh-swarm-pattern g:nth-child(3) path:last-child {fill:currentColor;fill-opacity:.35}
.dsh-swarm-topline {display:flex;align-items:center;flex-wrap:wrap;gap:8px 10px}
.dsh-swarm-emblem {color:var(--dsh-swarm-accent)}
.dsh-swarm-emblem path:first-child {color:var(--dsw-alias-state-warn-secondary,var(--dsh-swarm-brand))}
.dsh-swarm-emblem path:nth-child(2) {color:var(--dsh-swarm-brand)}
.dsh-swarm-artifact-title {font:600 16px/1.35 var(--dsw-font-family,sans-serif);letter-spacing:.01em}
.dsh-swarm-stage {display:inline-flex;align-items:center;gap:4px;color:color-mix(in srgb,var(--stage) 86%,var(--dsh-swarm-ink));background:color-mix(in srgb,currentColor 10%,transparent);padding:3px 9px;border-radius:20px;font-size:12px;line-height:1.45;font-weight:500}
.dsh-swarm-stage i,.dsh-swarm-task-status::before {width:6px;height:6px;background:currentColor;border-radius:50%;flex:none}
.dsh-swarm-stage svg,.dsh-swarm-check svg {width:14px;height:14px;stroke-width:2.6}
.dsh-swarm-board[data-stage=running] .dsh-swarm-stage i {animation:dsh-swarm-breathe 1.8s ease-in-out infinite}
.dsh-swarm-progress {display:flex;align-items:center;gap:10px;margin-inline-start:auto;font-weight:500}
.dsh-swarm-track {display:flex;gap:3px;width:96px;height:6px;background:var(--dsh-swarm-line);border-radius:8px}
.dsh-swarm-track[data-segmented=true] {background:transparent}
.dsh-swarm-track i {background:var(--dsh-swarm-line);border-radius:8px;transition:width .25s ease,background-color .25s ease}
.dsh-swarm-track[data-segmented=true] i {flex:1}
.dsh-swarm-track i[data-filled=true] {background:var(--dsh-swarm-ok)}
.dsh-swarm-toggle {display:grid;place-items:center;padding:0;width:28px;height:28px;border-radius:8px;color:var(--dsh-swarm-muted);background:none;border:0;cursor:pointer;margin-inline-end:-5px}
.dsh-swarm-toggle[aria-expanded=true] svg {transform:rotate(180deg)}
.dsh-swarm-root .dsh-swarm-goal {margin-top:10px;line-height:1.65;font-size:14px}
.dsh-swarm-artifact-head:has([aria-expanded=false]) .dsh-swarm-goal {white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-swarm-metrics {display:flex;align-items:center;flex-wrap:wrap;gap:4px 16px;margin-top:9px;font-size:12px;color:var(--dsh-swarm-muted)}
.dsh-swarm-metrics [data-status=failed] {color:var(--dsh-swarm-bad);font-weight:600}
.dsh-swarm-metrics [data-status=running] {color:var(--dsh-swarm-brand);font-weight:600}

.dsh-swarm-overview:not([hidden]) {display:grid;gap:18px;padding:15px var(--pad) 17px;border-top:1px solid var(--dsh-swarm-line)}
.dsh-swarm-members,.dsh-swarm-criteria {min-width:0}
.dsh-swarm-section-head {display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:4px 10px;margin-bottom:9px;color:var(--dsh-swarm-muted);font-size:12px}
.dsh-swarm-section-head h4,.dsh-swarm-verdict h4 {display:flex;align-items:center;gap:7px;font-size:13px;line-height:1.55;font-weight:600;color:var(--dsh-swarm-ink)}
.dsh-swarm-section-head h4 svg {color:var(--dsh-swarm-brand);width:17px;height:17px}
.dsh-swarm-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,184px),1fr));gap:8px}
.dsh-swarm-cell {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 10px 11px;
  color: inherit;
  text-align: start;
  font: inherit;
  background: color-mix(in srgb,var(--dsw-alias-bg-layer-2,transparent) 65%,transparent);
  border: 1px solid var(--dsh-swarm-line);
  border-radius: 11px;
}
.dsh-swarm-cell[data-status=running] {border-color:color-mix(in srgb,var(--dsh-swarm-brand) 38%,transparent)}
.dsh-swarm-cell[data-status=failed] {border-color:color-mix(in srgb,var(--dsh-swarm-bad) 44%,transparent)}
button.dsh-swarm-cell {cursor:pointer;transition:background-color .15s ease,border-color .15s ease}
.dsh-swarm-toggle:hover,button.dsh-swarm-cell:hover {background-color:var(--dsw-alias-interactive-bg-hover,var(--dsh-swarm-line))}
button.dsh-swarm-cell[aria-pressed=true] {border-color:var(--dsh-swarm-brand);background:color-mix(in srgb,var(--dsh-swarm-accent) 10%,transparent)}
.dsh-swarm-root button:focus-visible {outline:2px solid var(--dsh-swarm-brand);outline-offset:2px}
.dsh-swarm-hex {display:grid;place-items:center;flex:none;width:31px;height:35px;clip-path:polygon(50% 0,100% 25%,100% 75%,50% 100%,0 75%,0 25%);color:var(--dsh-swarm-brand);background:color-mix(in srgb,currentColor 13%,transparent);font:600 13px/1 ui-monospace,Consolas,monospace}
.dsh-swarm-cell-copy {display:grid;gap:3px;flex:1;min-width:0}
.dsh-swarm-cell-title {display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:1.45;font-weight:600}
.dsh-swarm-cell-meta {display:flex;align-items:center;flex-wrap:wrap;gap:2px 10px;color:var(--dsh-swarm-muted);font-size:12px;line-height:1.45}
.dsh-swarm-task-status,.dsh-swarm-dependency {display:inline-flex;align-items:center;gap:5px}
.dsh-swarm-task-status::before {content:"";width:5px;height:5px}
.dsh-swarm-dependency {font-variant-numeric:tabular-nums;gap:3px;max-width:100%}
.dsh-swarm-dependency svg {width:13px;height:13px}
.dsh-swarm-cell[data-status=queued] .dsh-swarm-hex,.dsh-swarm-cell[data-status=cancelled] .dsh-swarm-hex {color:var(--dsh-swarm-muted)}
.dsh-swarm-cell[data-status=failed] :is(.dsh-swarm-task-status,.dsh-swarm-hex),.dsh-swarm-detail [data-status=failed] {color:var(--dsh-swarm-bad)}
.dsh-swarm-cell[data-status=running] .dsh-swarm-task-status,.dsh-swarm-detail [data-status=running] {color:var(--dsh-swarm-brand)}
.dsh-swarm-cell[data-status=done] .dsh-swarm-task-status,.dsh-swarm-detail [data-status=done] {color:var(--dsh-swarm-ok)}

.dsh-swarm-criteria ul {list-style:none;display:grid;gap:7px}
.dsh-swarm-criteria li {display:flex;align-items:flex-start;gap:9px;line-height:1.6}
.dsh-swarm-check {flex:none;width:16px;height:16px;display:grid;place-items:center;margin-top:2px;border-radius:50%;border:1.5px solid var(--dsh-swarm-border)}
.dsh-swarm-criteria li[data-verified=true] .dsh-swarm-check {color:var(--dsh-swarm-ok);background:color-mix(in srgb,currentColor 14%,transparent);border:0}
.dsh-swarm-criterion-copy {flex:1;min-width:0}
.dsh-swarm-criterion-copy small {display:block;margin:3px 0;color:var(--dsh-swarm-muted);font-size:12px;white-space:pre-wrap}

.dsh-swarm-detail,.dsh-swarm-verdict {font-size:13px;line-height:1.6}
.dsh-swarm-detail {margin-top:14px}
.dsh-swarm-detail-head {display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:8px}
.dsh-swarm-detail-head span {flex:none;max-width:48%;color:var(--dsh-swarm-muted);font-size:12px}
.dsh-swarm-detail dl {display:grid;gap:6px}
.dsh-swarm-detail dl>div {display:grid;grid-template-columns:minmax(0,25%) minmax(0,1fr);gap:8px;font-size:12px}
.dsh-swarm-detail dt,.dsh-swarm-awaiting {color:var(--dsh-swarm-muted)}
.dsh-swarm-summary {margin-top:10px;padding-top:8px;border-top:1px solid var(--dsh-swarm-line)}
.dsh-swarm-root summary {list-style:none;display:flex;justify-content:space-between;align-items:flex-start;gap:6px;cursor:pointer;border-radius:4px}
.dsh-swarm-root summary::-webkit-details-marker {display:none}
.dsh-swarm-root summary svg {color:var(--dsh-swarm-muted);margin-top:2px}
.dsh-swarm-root details[open]>summary svg {transform:rotate(180deg)}
.dsh-swarm-root summary:hover,.dsh-swarm-root summary:hover svg {color:var(--dsh-swarm-brand)}
.dsh-swarm-root summary:focus-visible {outline:2px solid var(--dsh-swarm-brand);outline-offset:2px}
.dsh-swarm-summary summary {font-weight:600;padding-block:3px}
.dsh-swarm-summary p,.dsh-swarm-verdict p,.dsh-swarm-detail p {margin-top:5px;white-space:pre-wrap}
.dsh-swarm-error {color:var(--dsh-swarm-bad)}
.dsh-swarm-verdict {padding:14px var(--pad);border-top:1px solid var(--dsh-swarm-line)}
.dsh-swarm-badge {display:inline-flex;align-items:center;padding:2px 8px;border-radius:16px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--dsh-swarm-muted) 14%,transparent);color:var(--dsh-swarm-muted)}
.dsh-swarm-badge[data-tone=warn] {background:color-mix(in srgb,var(--dsh-swarm-warn) 14%,transparent);color:var(--dsh-swarm-warn)}
.dsh-swarm-badge[data-tone=danger] {background:color-mix(in srgb,var(--dsh-swarm-bad) 14%,transparent);color:var(--dsh-swarm-bad)}
.dsh-swarm-detail-tags {display:flex;align-items:center;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.dsh-swarm-actions {display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.dsh-swarm-action-btn {appearance:none;cursor:pointer;font:500 12px/1.3 var(--dsw-font-family,sans-serif);padding:4px 10px;border-radius:8px;border:1px solid var(--dsh-swarm-border);background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsh-swarm-ink);transition:background-color .15s ease,border-color .15s ease}
.dsh-swarm-action-btn[data-tone=danger] {color:var(--dsh-swarm-bad);border-color:color-mix(in srgb,var(--dsh-swarm-bad) 45%,transparent)}
.dsh-swarm-action-btn:hover:not(:disabled) {background:var(--dsw-alias-interactive-bg-hover,var(--dsh-swarm-line))}
.dsh-swarm-action-btn:disabled {opacity:.55;cursor:not-allowed}
.dsh-swarm-action-feedback {margin-top:6px;font-size:12px;color:var(--dsh-swarm-muted)}
.dsh-swarm-cell[data-prereq-blocked=true] {border-color:color-mix(in srgb,var(--dsh-swarm-bad) 40%,transparent)}
.dsh-swarm-task-status[data-blocked=true] {color:var(--dsh-swarm-bad);font-weight:600}
.dsh-swarm-history-attempts ul,.dsh-swarm-history ul {list-style:none;display:grid;gap:8px;margin-top:8px}
.dsh-swarm-history-attempts li,.dsh-swarm-history li {padding:8px 10px;border-radius:9px;border:1px solid var(--dsh-swarm-line);background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,transparent) 55%,transparent);font-size:12px}
.dsh-swarm-history {padding:12px var(--pad);border-top:1px solid var(--dsh-swarm-line)}
.dsh-swarm-history>summary {font-weight:600;font-size:12px;color:var(--dsh-swarm-muted)}
.dsh-swarm-history-head {display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.dsh-swarm-history-head span {flex:none;color:var(--dsh-swarm-muted)}
.dsh-swarm-history li small {display:block;color:var(--dsh-swarm-muted);margin-top:2px}
.dsh-swarm-history li p {margin-top:4px;white-space:pre-wrap}

@container dsh-swarm (min-width: 900px) {
  .dsh-swarm-board {--pad:22px}
  .dsh-swarm-overview:not([hidden]) {grid-template-columns:minmax(0, 1fr) minmax(0, 1.15fr);gap:24px;padding-block:18px}
  .dsh-swarm-criteria {padding-inline-start:24px;border-inline-start:1px solid var(--dsh-swarm-line)}
  .dsh-swarm-criteria ul {gap:12px}
  .dsh-swarm-grid:not(:has(.dsh-swarm-cell:nth-child(5))) {grid-template-columns:1fr;gap:6px}
  .dsh-swarm-grid:not(:has(.dsh-swarm-cell:nth-child(5))) .dsh-swarm-cell {padding:6px 10px}
  .dsh-swarm-grid:not(:has(.dsh-swarm-cell:nth-child(5))) .dsh-swarm-cell-copy {display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;column-gap:10px}
  .dsh-swarm-hex {width:26px;height:30px;font-size:12px}
}
@container dsh-swarm (max-width: 520px) {
  .dsh-swarm-board {--pad:14px}
  .dsh-swarm-topline {gap:7px}
  .dsh-swarm-emblem {width:26px;height:26px}
  .dsh-swarm-artifact-title {font-size:15px}
  .dsh-swarm-progress {order:1;flex:1 0 100%;font-size:12px}
  .dsh-swarm-track {flex:1;min-width:0}
  .dsh-swarm-session .dsh-swarm-progress {flex:1 0 122px;flex-wrap:wrap}
  .dsh-swarm-session .dsh-swarm-track {min-width:46px}
  .dsh-swarm-toggle {margin-inline-start:auto}
  .dsh-swarm-root .dsh-swarm-goal {font-size:13px;margin-top:8px}
  .dsh-swarm-overview:not([hidden]) {gap:14px;padding-block:13px}
}
@container dsh-swarm (max-width: 300px) {
  .dsh-swarm-board {--pad:10px}
  .dsh-swarm-detail dl>div {grid-template-columns:1fr;gap:1px}
  .dsh-swarm-cell {padding:8px;gap:8px}
}
@keyframes dsh-swarm-breathe {50%{opacity:.45}}
@media (prefers-reduced-motion: reduce) {
  .dsh-swarm-board[data-stage=running] .dsh-swarm-stage i {animation:none}
  .dsh-swarm-track i,button.dsh-swarm-cell {transition:none}
}
`

/** Idempotent install; native DSW tokens and the external Claude skin stay separate. */
export function installSwarmStyles(): void { installPluginStyle('swarm', CSS) }
