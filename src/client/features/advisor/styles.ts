import { installPluginStyle } from '../../common/plugin-style.ts'
export const ADVISOR_COMPACT_MAX_WIDTH = 560
const CSS = `
.dshadv-trigger,.dshadv-effort-trigger{align-items:center;background:transparent;border:0;border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);cursor:pointer;display:inline-flex;font:inherit;font-family:var(--dsw-font-family,inherit);font-size:calc(13px * var(--dsh-claude-interface-font-scale,1));font-weight:500;gap:0;height:var(--dsh-claude-footer-control-height,28px);letter-spacing:normal;line-height:20px;max-width:200px;opacity:var(--dsh-claude-footer-ink-opacity,1);padding:0 4px;transition:background 120ms ease,color 120ms ease,opacity 120ms ease;white-space:nowrap}
.dshadv-trigger:hover,.dshadv-effort-trigger:hover{background:var(--dsh-claude-hover-bg,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18)));color:var(--dsw-alias-label-primary,#e8e8e8);opacity:var(--dsh-claude-footer-ink-hover-opacity,1)}
.dshadv-trigger:disabled,.dshadv-effort-trigger:disabled{cursor:default;opacity:.5}
.dshadv-trigger-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshadv-group-start{border-left:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.24));margin-left:2px;padding-left:10px}
.dshadv-trigger-caption{color:var(--dsw-alias-label-secondary,#b8b8b8);flex:none;margin-right:6px}
.dshadv-trigger[data-enabled=true] .dshadv-trigger-caption{color:var(--dsw-alias-label-secondary,#b8b8b8)}
@container (max-width:${ADVISOR_COMPACT_MAX_WIDTH}px){
  .dshadv-effort-trigger{display:none}
  .dshadv-trigger[data-enabled=true] .dshadv-trigger-label{display:none}
  .dshadv-trigger[data-enabled=true] .dshadv-trigger-caption{margin-right:0}
  .dshadv-trigger::after{content:"";display:block;flex:none;width:5px;height:5px;margin-left:5px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;opacity:.65;transform:translateY(-2px) rotate(45deg);transition:transform 120ms ease}
  .dshadv-trigger[aria-expanded=true]::after{transform:translateY(1px) rotate(225deg)}
}
body[data-dsh-claude-style][data-dsh-claude-effort-accent] .dshadv-effort-trigger[data-tint]{--dshadv-seat-ramp:color-mix(in oklch,var(--dsh-claude-effort-low,var(--dsw-alias-brand-primary,#397ee8)),var(--dsh-claude-effort-high,var(--dsw-alias-brand-primary,#397ee8)) calc(var(--dshadv-effort-tint,0)*1%));color:hsl(from var(--dshadv-seat-ramp) calc(h + (359 * clamp(0,(h - 180)*1000,1) - h) * var(--dshadv-effort-tint,0) * 0.0025) s l)}

/* Popover frame: native MenuSurface material without the skin, skin popover card with it. */
.dshadv-popover{box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;transform-origin:bottom right;z-index:2147482000;max-width:calc(100vw - 16px)}
body:not([data-dsh-claude-style]) .dshadv-popover{--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);animation:dshadv-pop-in 160ms cubic-bezier(.22,.61,.36,1);background:transparent;border:0;border-radius:var(--dsw-radius-lg,16px);box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.12));color:var(--dsw-alias-label-primary);isolation:isolate;padding:4px}
body:not([data-dsh-claude-style]) .dshadv-popover-material{background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-1,#fff));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px));border-radius:inherit;inset:0;pointer-events:none;position:absolute;z-index:-1}
body:not([data-dsh-claude-style]) .dshadv-popover.dshadv-effort-popover{padding:8px 6px 6px}
body[data-dsh-claude-style] .dshadv-popover.dsh-claude-popover-card{animation:none}
body[data-dsh-claude-style] .dshadv-effort-popover{padding:8px 6px 6px}
@keyframes dshadv-pop-in{from{opacity:0;transform:scale(.97) translateY(3px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){.dshadv-popover{animation:none}}

.dshadv-popover-head{align-items:center;box-sizing:border-box;display:flex;flex:none;gap:8px;justify-content:space-between}
body:not([data-dsh-claude-style]) .dshadv-popover-head{min-height:34px;padding:0 8px}
body[data-dsh-claude-style] .dshadv-popover-head{border-bottom:0.5px solid var(--dsh-claude-divider,rgba(127,127,127,.18));margin-bottom:2px;min-height:32px;padding:0 7px 4px}
.dshadv-popover-title{color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;line-height:20px}
body:not([data-dsh-claude-style]) .dshadv-popover-title{font-weight:400}
body[data-dsh-claude-style] .dshadv-popover-title{font-weight:600}

/* Off track mixes the theme ink rather than --dsw-specific-selector (a chip fill that sits
   within 1.1:1 of the popover); thumb shadow separates light thumbs from the track, and
   corner-shape:round opts both shapes out of the global superellipse. */
.dshadv-switch{appearance:none;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 28%,transparent);border:0;border-radius:999px;box-sizing:border-box;corner-shape:round;cursor:pointer;flex:none;height:20px;margin:0;padding:2px;transition:background-color .15s ease;width:36px}
.dshadv-switch::before{background:var(--dsw-alias-switch-thumb,#fff);border-radius:50%;box-shadow:0 1px 2px rgba(0,0,0,.28);content:"";corner-shape:round;display:block;height:16px;margin:0;transition:transform .15s ease,background-color .15s ease;width:16px}
.dshadv-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary,#397ee8)}
.dshadv-switch[aria-checked=true]::before{background:var(--dsw-alias-label-primary-foreground,#fff);transform:translateX(16px)}
.dshadv-switch:disabled{cursor:default;opacity:.5}
.dshadv-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#397ee8));outline-offset:2px}
@media(prefers-reduced-motion:reduce){.dshadv-switch,.dshadv-switch::before{transition:none}}

/* Shared pane skeleton: search and header stay pinned while only the list scrolls. */
.dshadv-pane{box-sizing:border-box;display:flex;flex:1 1 auto;flex-direction:column;min-height:0;overflow:hidden;padding:0}
.dshadv-search-row{box-sizing:border-box;flex:none;height:30px;margin:2px 0 3px;padding:1px 0;position:relative}
body:not([data-dsh-claude-style]) .dshadv-search-row input.dshadv-search{background:transparent;border:0;border-radius:var(--dsw-radius-md,6px);box-sizing:border-box;color:var(--dsw-alias-label-primary);display:block;font:inherit;font-size:12px;height:28px;line-height:normal;margin:0;outline:none;padding:0 26px 0 7px;width:100%}
body[data-dsh-claude-style] .dshadv-search-row input.dshadv-search{background:var(--dsw-specific-input-major,#fff);border:1px solid var(--dsw-alias-border-l1,#e9e9e9);border-radius:8px;box-sizing:border-box;color:var(--dsw-alias-label-primary);display:block;font:inherit;font-size:13px;height:28px;line-height:20px;margin:0;outline:none;padding:0 26px 0 8px;width:100%}
body[data-dsh-claude-style] .dshadv-search-row input.dshadv-search:focus{border-color:var(--dsw-alias-brand-primary,#d97757)}
.dshadv-search::placeholder{color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary))}
.dshadv-search-clear{align-items:center;background:transparent;border:0;border-radius:50%;corner-shape:round;color:var(--dsw-alias-label-secondary);cursor:pointer;display:inline-flex;height:24px;justify-content:center;padding:0;position:absolute;right:4px;top:50%;transform:translateY(-50%);width:24px}
.dshadv-search-clear:hover,.dshadv-search-clear:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));outline:none}
.dshadv-status{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;margin:0;padding:8px}
.dshadv-off-hint{color:var(--dsw-alias-label-tertiary);flex:none;font-size:12px;line-height:18px;margin:2px 4px 6px;padding:0;text-align:left}
.dshadv-list{flex:1 1 auto;min-height:80px;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
.dshadv-list[hidden]{display:none}
.dshadv-model-copy{display:flex;flex:1;flex-direction:column;min-width:0}

/* Without the skin: native ModelSelect / MenuGroup metrics and tokens. */
body:not([data-dsh-claude-style]) .dshadv-group{position:relative}
body:not([data-dsh-claude-style]) .dshadv-group+.dshadv-group{margin-top:3px}
body:not([data-dsh-claude-style]) .dshadv-group-heading{background:transparent;border-radius:var(--dsw-radius-md,12px);color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:500;line-height:16px;padding:4px 7px 2px;position:sticky;top:0;z-index:1}
body:not([data-dsh-claude-style]) .dshadv-group-heading[data-stuck]{background:var(--dsw-alias-menu-group-header-fill,rgba(248,249,250,.94))}
body:not([data-dsh-claude-style]) .dshadv-choice{align-items:center;background:transparent;border:0;border-radius:var(--dsw-radius-md,6px);box-sizing:border-box;color:var(--dsw-alias-label-primary);cursor:pointer;display:flex;font:inherit;font-size:13px;font-weight:400;gap:6px;line-height:18px;min-height:34px;min-width:100%;outline:none;padding:5px 7px;text-align:left;width:100%}
body:not([data-dsh-claude-style]) .dshadv-choice:hover:not(:disabled),body:not([data-dsh-claude-style]) .dshadv-choice:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
body:not([data-dsh-claude-style]) .dshadv-choice:disabled{color:var(--dsw-alias-label-dimmed,var(--dsw-alias-label-tertiary));cursor:default}
body:not([data-dsh-claude-style]) .dshadv-model-name{color:inherit;display:block;font-size:13px;font-weight:400;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body:not([data-dsh-claude-style]) .dshadv-check{color:var(--dsw-alias-label-primary);display:grid;flex:0 0 14px;height:14px;place-items:center;width:14px}
body:not([data-dsh-claude-style]) .dshadv-check svg{display:block;height:14px;width:14px}

/* Model-menu root entry and keyed pane. */
body:not([data-dsh-claude-style]) .dshadv-menu-entry{align-items:center;background:transparent;border:0;border-radius:var(--dsw-radius-md,6px);box-sizing:border-box;color:var(--dsw-alias-label-primary);cursor:pointer;display:flex;font:inherit;font-size:13px;gap:6px;height:34px;line-height:20px;min-width:100%;outline:none;padding:0 8px;text-align:left;width:100%}
body:not([data-dsh-claude-style]) .dshadv-menu-entry:hover:not(:disabled),body:not([data-dsh-claude-style]) .dshadv-menu-entry:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
body:not([data-dsh-claude-style]) .dshadv-menu-entry:disabled{cursor:default;opacity:.5}
.dshadv-menu-entry-label{flex:0 0 auto;white-space:nowrap}
.dshadv-menu-entry-value{color:var(--dsw-alias-label-tertiary);flex:1 1 auto;min-width:0;overflow:hidden;text-align:right;text-overflow:ellipsis;white-space:nowrap}
body:not([data-dsh-claude-style]) .dshadv-menu-entry-chevron{color:var(--dsw-alias-label-tertiary);flex:0 0 auto;height:12px;width:12px}
.dshadv-menu-pane{box-sizing:border-box;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;font-family:inherit;min-height:0;width:100%}
.dshadv-menu-pane .dshadv-pane{flex:1 1 auto;min-height:0}
body:not([data-dsh-claude-style]) .dshadv-menu-switch-row{align-items:center;background:transparent;border-radius:var(--dsw-radius-md,12px);box-sizing:border-box;color:var(--dsw-alias-label-primary);display:flex;flex:none;gap:8px;justify-content:space-between;min-height:34px;padding:0 7px;font-size:13px;line-height:20px;position:relative}
body:not([data-dsh-claude-style]) .dshadv-menu-switch-row .dshadv-switch::after{content:"";position:absolute;inset:0;border-radius:inherit}
body:not([data-dsh-claude-style]) .dshadv-menu-switch-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
body[data-dsh-claude-style] .dshadv-menu-switch-row{align-items:center;box-sizing:border-box;color:var(--dsw-alias-label-primary);display:flex;flex:none;gap:8px;justify-content:space-between;min-height:30px;padding:1px 7px 4px;font-size:13px;line-height:20px}
.dshadv-menu-effort{border-top:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));flex:none;margin:4px 2px 0;padding:4px 2px 0}
.dshadv-model-effort{border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));flex:none;margin:0 2px 6px;padding:0 2px 6px}
.dshadv-skin-effort{display:block}
.dshadv-skin-effort [data-disabled]{opacity:.55;pointer-events:none}

/* Built-in reasoning slider (fallback when the skin card cannot mount). */
.dshadv-effort{margin-top:0;padding:2px 2px 0;--dshadv-effort-tint:0}
.dshadv-effort-tinted{--dshadv-ramp:color-mix(in oklch,var(--dsw-alias-brand-primary,#397ee8),var(--dsw-alias-label-primary,#e8e8e8) calc(var(--dshadv-effort-tint)*1%))}
.dshadv-effort-head{display:flex;align-items:baseline;gap:6px;font-size:11px;margin-bottom:4px}
.dshadv-effort-label{color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dshadv-effort-value{color:var(--dshadv-ramp,var(--dsw-alias-label-primary,#e8e8e8));transition:color 200ms ease}
.dshadv-effort-track{position:relative;height:30px;margin-top:1px;cursor:pointer;touch-action:none}
.dshadv-effort-track:before{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.22));border-radius:8px;bottom:50%;content:"";height:26px;margin-bottom:-13px;left:0;position:absolute;right:0}
.dshadv-effort-fill{background:var(--dshadv-ramp,var(--dsw-alias-brand-primary,#397ee8));border-radius:8px 0 0 8px;bottom:50%;height:26px;left:0;margin-bottom:-13px;position:absolute;transition:width 220ms cubic-bezier(.22,.61,.36,1),background 200ms ease;pointer-events:none}
.dshadv-effort-ticks{inset:0;position:absolute;pointer-events:none}
.dshadv-effort-tick{background:color-mix(in srgb,var(--dsw-alias-label-primary,#e8e8e8) 30%,transparent);border-radius:50%;height:4px;margin-top:-2px;position:absolute;top:50%;transform:translateX(-50%);width:4px}
.dshadv-effort-knob{background:#fff;border-radius:5px;box-shadow:0 1px 3px rgba(0,0,0,.45);height:30px;left:0;position:absolute;top:50%;margin-top:-15px;transition:transform 220ms cubic-bezier(.22,.61,.36,1),background-color 200ms ease,box-shadow 200ms ease;width:16px;will-change:transform}
.dshadv-effort[data-dragging] .dshadv-effort-knob{transition:background-color 200ms ease,box-shadow 200ms ease}
.dshadv-effort[data-dragging] .dshadv-effort-fill{transition:background 200ms ease}
.dshadv-effort[data-apex] .dshadv-effort-fill,.dshadv-effort[data-apex] .dshadv-effort-ticks{opacity:0}
.dshadv-effort[data-apex] .dshadv-effort-track:before{background-color:transparent;background-image:radial-gradient(circle at 2px 2px,color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 85%,transparent) 1.6px,transparent 2px),radial-gradient(circle at 2px 2px,color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 45%,transparent) 1.6px,transparent 2px);background-position:0 0,14px 7px;background-size:14px 13px;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 25%,transparent),0 0 10px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 35%,transparent);animation:dshadv-apex-flow 2.4s linear infinite}
.dshadv-effort[data-apex] .dshadv-effort-knob{background-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 24%,#fff);box-shadow:0 0 12px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 80%,transparent),0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 38%,transparent)}
.dshadv-effort[data-apex] .dshadv-effort-value{color:color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 65%,var(--dsw-alias-label-primary,#e8e8e8))}
@keyframes dshadv-apex-flow{from{background-position:0 0,14px 7px}to{background-position:14px 0,28px 7px}}
@media(prefers-reduced-motion:reduce){.dshadv-effort[data-apex] .dshadv-effort-track:before,.dshadv-effort-fill,.dshadv-effort-knob{animation:none;transition:none}}
.dshadv-effort-ends{color:var(--dsw-alias-label-tertiary,#9a9a9a);display:flex;font-size:10px;justify-content:space-between;margin-top:2px}
.dshadv-effort [role=slider][aria-disabled=true]{opacity:.5;pointer-events:none}
`
export function installAdvisorStyles(): () => void { return installPluginStyle('advisor', CSS, 'dsh-advisor-style') }
