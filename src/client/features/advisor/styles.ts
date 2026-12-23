import { installPluginStyle } from '../../common/plugin-style.ts'
export const ADVISOR_COMPACT_MAX_WIDTH = 560
const CSS = `
/* One type for the composer's bottom line, shared with the seats beside it:
   13px at the page's own interface scale, weight 500, the primary ink receded
   through the skin's footer strength when a skin supplies one. The advisor's
   two seats are the model seat and the level seat drawn again, so they read
   from the same numbers rather than a look of their own. */
.dshadv-trigger,.dshadv-effort-trigger{align-items:center;background:transparent;border:0;border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);cursor:pointer;display:inline-flex;font:inherit;font-family:var(--dsw-font-family,inherit);font-size:calc(13px * var(--dsh-claude-interface-font-scale,1));font-weight:500;gap:0;height:var(--dsh-claude-footer-control-height,28px);letter-spacing:normal;line-height:20px;max-width:200px;opacity:var(--dsh-claude-footer-ink-opacity,1);padding:0 4px;transition:background 120ms ease,color 120ms ease,opacity 120ms ease;white-space:nowrap}
.dshadv-trigger:hover,.dshadv-effort-trigger:hover{background:var(--dsh-claude-hover-bg,var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18)));color:var(--dsw-alias-label-primary,#e8e8e8);opacity:var(--dsh-claude-footer-ink-hover-opacity,1)}
.dshadv-trigger:disabled,.dshadv-effort-trigger:disabled{cursor:default;opacity:.5}
.dshadv-trigger-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Each seat group on the composer's bottom line opens with a hairline rule, so
   the subagent seat, the advisor seats and the main model read as three groups. */
.dshadv-group-start{border-left:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.24));margin-left:2px;padding-left:10px}
.dshadv-trigger-caption{color:var(--dsw-alias-label-secondary,#b8b8b8);flex:none;margin-right:6px}
/* Advisor off: the seat keeps its shape and recedes to the secondary ink. */
.dshadv-trigger[data-enabled=false]{color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dshadv-trigger[data-enabled=false] .dshadv-trigger-caption{margin-right:0}
/* The composer row is the size container: when it gets narrow, the advisor
   keeps one explicit menu button. Model and reasoning remain available inside
   that menu, so hiding the separate effort seat never removes its function. */
@container (max-width:${ADVISOR_COMPACT_MAX_WIDTH}px){
  .dshadv-effort-trigger{display:none}
  .dshadv-trigger[data-enabled=true] .dshadv-trigger-label{display:none}
  .dshadv-trigger[data-enabled=true] .dshadv-trigger-caption{margin-right:0}
  .dshadv-trigger::after{content:'';display:block;flex:none;width:5px;height:5px;margin-left:5px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;opacity:.65;transform:translateY(-2px) rotate(45deg);transition:transform 120ms ease}
  .dshadv-trigger[aria-expanded=true]::after{transform:translateY(1px) rotate(225deg)}
}
/* The level's rung takes the skin's effort ramp on its own trigger, the same
   two marks the skin writes on the composer's level seat: no skin, no tint. */
body[data-dsh-claude-style][data-dsh-claude-effort-accent] .dshadv-effort-trigger[data-tint]{--dshadv-seat-ramp:color-mix(in oklch,var(--dsh-claude-effort-low,var(--dsw-alias-brand-primary,#397ee8)),var(--dsh-claude-effort-high,var(--dsw-alias-brand-primary,#397ee8)) calc(var(--dshadv-effort-tint,0)*1%));color:hsl(from var(--dshadv-seat-ramp) calc(h + (359 * clamp(0,(h - 180)*1000,1) - h) * var(--dshadv-effort-tint,0) * 0.0025) s l)}
.dshadv-effort-popover{padding:8px 6px 6px}.dshadv-skin-effort{display:block}.dshadv-skin-effort [data-disabled]{opacity:.55;pointer-events:none}.dshadv-popover{background:var(--dsw-alias-bg-overlay,#242422);border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.28));border-radius:10px;box-shadow:0 12px 36px rgba(0,0,0,.32);box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;transform-origin:bottom right;z-index:2147482000;animation:dshadv-pop-in 160ms cubic-bezier(.22,.61,.36,1)}@keyframes dshadv-pop-in{from{opacity:0;transform:scale(.96) translateY(4px)}to{opacity:1;transform:none}}@media(prefers-reduced-motion:reduce){.dshadv-effort-fill,.dshadv-effort-knob{transition:none}.dshadv-popover{animation:none}}
/* Native branch (no Claude style skin ownership): a MenuSurface-style translucent
   material layer on an elevated stroke, never --dsw-alias-bg-overlay (skins remap
   that to a solid tint). Skin-owned markup below carries dsh-claude-* classes and
   leaves all row, group, search and card paint to the skin's own sheet. */
.dshadv-model-popover{--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);background:transparent;border:0;border-radius:var(--dsw-radius-lg,16px);box-shadow:var(--dsw-elevation-prominent,0 12px 32px rgba(0,0,0,.12));color:var(--dsw-alias-label-primary,#e8e8e8);isolation:isolate;padding:4px}
.dshadv-popover-material{border-radius:inherit;inset:0;pointer-events:none;position:absolute;z-index:-1;background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-1,#fff));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%))}
.dshadv-popover-head{align-items:center;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));display:flex;flex:none;gap:8px;justify-content:space-between;margin:0 2px 2px;padding:4px 7px 6px}
.dshadv-popover-title{color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;font-weight:500;line-height:20px}
.dshadv-off-hint{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;line-height:18px;margin:8px 8px}
.dshadv-pane{box-sizing:border-box;display:flex;flex:1 1 auto;flex-direction:column;min-height:0;overflow:hidden}
.dshadv-model-effort{border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));flex:none;margin:2px 4px 4px;padding:0 4px 6px}
/* Bare 12px input on the card material: the page's global :focus-visible ring draws
   directly on the input, matching the native model command popup. */
.dshadv-search-row{flex:none;margin:2px 0 3px;position:relative}
.dshadv-search{box-sizing:border-box;display:block;width:100%;height:auto;margin:0;padding:5px 7px;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-primary,#e8e8e8);font:inherit;font-size:12px;line-height:normal;outline:none}
.dshadv-search-clear-input{padding-right:32px}
.dshadv-model-popover .dshadv-search:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#397ee8));outline-offset:2px}
.dshadv-search::placeholder{color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary,#9a9a9a))}
.dshadv-search-clear{position:absolute;top:50%;right:3px;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:50%;corner-shape:round;background:transparent;color:var(--dsw-alias-label-secondary,#b8b8b8);cursor:pointer}
.dshadv-search-clear:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.dshadv-status{padding:8px;color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;line-height:18px}
.dshadv-list{display:flex;flex-direction:column;min-height:0;overflow-x:hidden;overflow-y:auto}
/* Native MenuGroup heading: non-interactive sticky label that only takes an opaque
   fill once pinned over scrolled rows. Groups never fold here. */
.dshadv-menu-group{position:relative}
.dshadv-menu-group+.dshadv-menu-group{margin-top:3px}
.dshadv-menu-group-start{position:absolute;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none}
.dshadv-menu-group-heading{position:sticky;top:0;z-index:1;padding:4px 7px 2px;background:transparent;color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:11px;line-height:16px;font-weight:500}
.dshadv-menu-group-heading[data-stuck]{background:var(--dsw-alias-menu-group-header-fill,rgba(48,49,54,.94))}
/* Native model-popup row: compact 26px single line. Selected state is the trailing
   14px check in primary ink, not a row fill or brand-colored label. */
.dshadv-choice{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:100%;padding:5px 7px;border:0;border-radius:var(--dsw-radius-md,12px);outline:none;background:transparent;color:var(--dsw-alias-label-primary,#e8e8e8);font:inherit;font-size:12px;line-height:16px;text-align:left;cursor:pointer}
.dshadv-choice:hover:not(:disabled),.dshadv-choice[data-highlighted]:not(:disabled),.dshadv-choice:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
.dshadv-choice:disabled{color:var(--dsw-alias-label-dimmed,rgba(127,127,127,.5));cursor:default}
.dshadv-model-copy{display:flex;flex:1;flex-direction:column;min-width:0}
.dshadv-model-name{overflow:hidden;color:inherit;font-size:12px;line-height:16px;font-weight:400;text-overflow:ellipsis;white-space:nowrap}
.dshadv-check{display:grid;place-items:center;flex:0 0 14px;color:var(--dsw-alias-label-primary,#e8e8e8)}
.dshadv-check svg{width:14px;height:14px}
/* Skin branch chrome only: skin's sheet owns card paint, search field, foldable groups and rows. */
body[data-dsh-claude-style] .dshadv-popover.dsh-claude-popover-card{animation:none}
.dshadv-skin-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}
/* Scoped to our card only: the skin's 12px section margin plus the 3px body gap plus rule padding
   adds a 24px air pocket after every name-only row group, which reads as a blank model row. */
#dshadv-model-popover .dshadv-skin-list{gap:0}
#dshadv-model-popover .dsh-claude-model-group-section+.dsh-claude-model-group-section{margin-top:4px}
.dshadv-pane-skin .dsh-claude-popover-item:disabled{cursor:default;opacity:.55}
/* Off track mixes the theme ink rather than --dsw-specific-selector (a chip fill that sits
   within 1.1:1 of the popover); thumb shadow separates light thumbs from the track, and
   corner-shape:round opts both shapes out of the global superellipse. */
.dshadv-switch{appearance:none;background:color-mix(in srgb,var(--dsw-alias-label-primary,#888) 28%,transparent);border:0;border-radius:999px;box-sizing:border-box;corner-shape:round;cursor:pointer;flex:none;height:20px;margin:0;padding:2px;transition:background-color .15s ease;width:36px}
.dshadv-switch::before{background:var(--dsw-alias-switch-thumb,#fff);border-radius:50%;box-shadow:0 1px 2px rgba(0,0,0,.28);content:'';corner-shape:round;display:block;height:16px;margin:0;transition:transform .15s ease,background-color .15s ease;width:16px}
.dshadv-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary,#397ee8)}
.dshadv-switch[aria-checked=true]::before{background:var(--dsw-alias-label-primary-foreground,#fff);transform:translateX(16px)}
.dshadv-switch:disabled{cursor:default;opacity:.5}
.dshadv-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#397ee8));outline-offset:2px}
@media(prefers-reduced-motion:reduce){.dshadv-switch,.dshadv-switch::before{transition:none}}
.dshadv-effort{margin-top:0;padding:2px 2px 0;--dshadv-effort-tint:0}
.dshadv-effort-tinted{--dshadv-ramp:color-mix(in oklch,var(--dsw-alias-brand-primary,#397ee8),var(--dsw-alias-label-primary,#e8e8e8) calc(var(--dshadv-effort-tint)*1%))}
.dshadv-effort-head{display:flex;align-items:baseline;gap:6px;font-size:11px;margin-bottom:4px}
.dshadv-effort-label{color:var(--dsw-alias-label-secondary,#b8b8b8)}
.dshadv-effort-value{color:var(--dshadv-ramp,var(--dsw-alias-label-primary,#e8e8e8));transition:color 200ms ease}
.dshadv-effort-track{position:relative;height:30px;margin-top:1px;cursor:pointer;touch-action:none}
.dshadv-effort-track:before{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.22));border-radius:8px;bottom:50%;content:'';height:26px;margin-bottom:-13px;left:0;position:absolute;right:0}
.dshadv-effort-fill{background:var(--dshadv-ramp,var(--dsw-alias-brand-primary,#397ee8));border-radius:8px 0 0 8px;bottom:50%;height:26px;left:0;margin-bottom:-13px;position:absolute;transition:width 220ms cubic-bezier(.22,.61,.36,1),background 200ms ease;pointer-events:none}
.dshadv-effort-ticks{inset:0;position:absolute;pointer-events:none}
.dshadv-effort-tick{background:color-mix(in srgb,var(--dsw-alias-label-primary,#e8e8e8) 30%,transparent);border-radius:50%;height:4px;margin-top:-2px;position:absolute;top:50%;transform:translateX(-50%);width:4px}
.dshadv-effort-knob{background:#fff;border-radius:5px;box-shadow:0 1px 3px rgba(0,0,0,.45);height:30px;left:0;position:absolute;top:50%;margin-top:-15px;transition:transform 220ms cubic-bezier(.22,.61,.36,1),background-color 200ms ease,box-shadow 200ms ease;width:16px;will-change:transform}
.dshadv-effort[data-dragging] .dshadv-effort-knob{transition:background-color 200ms ease,box-shadow 200ms ease}
.dshadv-effort[data-dragging] .dshadv-effort-fill{transition:background 200ms ease}
.dshadv-effort[data-apex] .dshadv-effort-fill,.dshadv-effort[data-apex] .dshadv-effort-ticks{opacity:0}
.dshadv-effort[data-apex] .dshadv-effort-track:before{background:linear-gradient(90deg,color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 70%,transparent),color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 30%,transparent),color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 70%,transparent));background-size:220% 100%;animation:dshadv-apex-flow 2.6s linear infinite;box-shadow:0 0 10px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 45%,transparent)}
.dshadv-effort[data-apex] .dshadv-effort-knob{background-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 24%,#fff);box-shadow:0 0 12px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 80%,transparent),0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 38%,transparent)}
.dshadv-effort[data-apex] .dshadv-effort-value{color:color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 70%,var(--dsw-alias-label-primary,#e8e8e8))}
@keyframes dshadv-apex-flow{from{background-position:0% 0}to{background-position:220% 0}}
@media(prefers-reduced-motion:reduce){.dshadv-effort[data-apex] .dshadv-effort-track:before{animation:none}}
.dshadv-effort-ends{color:var(--dsw-alias-label-tertiary,#9a9a9a);display:flex;font-size:10px;justify-content:space-between;margin-top:2px}
.dshadv-effort [role=slider][aria-disabled=true]{opacity:.5;pointer-events:none}
`
export function installAdvisorStyles(): () => void { return installPluginStyle('advisor', CSS, 'dsh-advisor-style') }