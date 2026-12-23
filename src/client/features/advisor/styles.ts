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
.dshadv-off-hint{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;margin:10px 12px;text-align:center}.dshadv-popover-head{align-items:center;border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));display:flex;flex:none;gap:8px;justify-content:space-between;padding:9px 12px}
.dshadv-popover-title{color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;font-weight:500}
.dshadv-popover-foot{border-top:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));flex:none;padding:2px 4px 8px}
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
.dshadv-pane{box-sizing:border-box;flex:1 1 auto;min-height:0;overflow:auto;padding:6px}
.dshadv-model-effort{border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));flex:none;margin:0 2px 6px;padding:0 2px 6px}
.dshadv-search{background:var(--dsw-alias-bg-primary,rgba(0,0,0,.25));border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.28));border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);font:inherit;margin-bottom:6px;padding:7px 9px;width:100%}
/* Row typography belongs to the skin when it is mounted: scoping these to a page
   without it leaves the skin's own padding, size and rhythm untouched. */
body:not([data-dsh-claude-style]) .dshadv-group{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:11px;font-weight:500;margin:8px 8px 4px}
/* The copy wrapper only stacks the row's two lines; the skin owns every glyph
   and every spacing decision, so nothing here restyles its text. */
.dshadv-model-copy{display:grid;flex:1;gap:2px;min-width:0}
/* Our chooser rows are name-only. The skin reserves a two-line floor for a row
   carrying a description (34px against a 27px single line), so pinning the row
   back to one line keeps the list as compact as the skin's own name-only rows.
   Both markers are ours, so the skin's own rows are untouched. */
body[data-dsh-claude-style] .dshadv-choice.dsh-claude-model-described{min-height:27px}
body[data-dsh-claude-style] .dshadv-choice .dsh-claude-model-desc{display:none}
/* Our rows are shorter than the skin's described rows, so the skin's 12px
   between groups reads as a hole here. Halving it keeps the same rhythm at this
   row height. Scoped to our two cards, so the skin's own picker is untouched. */
#dshadv-model-popover .dsh-claude-model-group-section + .dsh-claude-model-group-section,
#dshsmp-popover .dsh-claude-model-group-section + .dsh-claude-model-group-section{margin-top:6px}
/* The native picker has no skin caret art; this is the same 12px chevron the
   skin draws, rotated by the group's own aria-expanded state. */
body:not([data-dsh-claude-style]) .dsh-claude-model-group-caret{display:block;height:0;width:0;margin-left:6px;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid currentColor;opacity:.6;transition:transform .15s ease}
body:not([data-dsh-claude-style]) .dsh-claude-model-group-toggle[aria-expanded=true] .dsh-claude-model-group-caret{transform:rotate(180deg)}
body:not([data-dsh-claude-style]) .dsh-claude-model-group-toggle{align-items:center;background:transparent;border:0;color:inherit;cursor:pointer;display:flex;font:inherit;padding:0;width:100%}
body:not([data-dsh-claude-style]) .dshadv-model-name{font-size:13px;font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body:not([data-dsh-claude-style]) .dshadv-model-desc{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;line-height:1.4;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body:not([data-dsh-claude-style]) .dshadv-choice{align-items:center;background:transparent;border:0;border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);cursor:pointer;display:flex;font:inherit;font-size:13px;gap:8px;justify-content:space-between;line-height:20px;min-height:30px;padding:0 8px;text-align:left;width:100%}
body:not([data-dsh-claude-style]) .dshadv-choice:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
body:not([data-dsh-claude-style]) .dshadv-choice:disabled{cursor:default;opacity:.55}
body:not([data-dsh-claude-style]) .dshadv-choice[aria-checked=true]{color:var(--dsw-alias-brand-primary,#397ee8)}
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
.dshadv-effort[data-apex] .dshadv-effort-track:before{background-color:transparent;background-image:radial-gradient(circle at 2px 2px,color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 85%,transparent) 1.6px,transparent 2px),radial-gradient(circle at 2px 2px,color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 45%,transparent) 1.6px,transparent 2px);background-position:0 0,14px 7px;background-size:14px 13px;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 25%,transparent),0 0 10px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 35%,transparent);animation:dshadv-apex-flow 2.4s linear infinite}
.dshadv-effort[data-apex] .dshadv-effort-knob{background-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 24%,#fff);box-shadow:0 0 12px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 80%,transparent),0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 38%,transparent)}
.dshadv-effort[data-apex] .dshadv-effort-value{color:color-mix(in srgb,var(--dsw-alias-brand-primary,#397ee8) 65%,var(--dsw-alias-label-primary,#e8e8e8))}
@keyframes dshadv-apex-flow{from{background-position:0 0,14px 7px}to{background-position:14px 0,28px 7px}}
@media(prefers-reduced-motion:reduce){.dshadv-effort[data-apex] .dshadv-effort-track:before{animation:none}}
.dshadv-popover-head{align-items:center;border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));display:flex;flex:none;gap:8px;justify-content:space-between;padding:9px 12px}
.dshadv-popover-title{color:var(--dsw-alias-label-primary,#e8e8e8);font-size:13px;font-weight:500}
.dshadv-popover-foot{border-top:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.18));flex:none;padding:2px 4px 8px}
.dshadv-pane{box-sizing:border-box;flex:1 1 auto;min-height:0;overflow:auto;padding:6px}
.dshadv-search{background:var(--dsw-alias-bg-primary,rgba(0,0,0,.25));border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.28));border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);font:inherit;margin-bottom:6px;padding:7px 9px;width:100%}
/* Row typography belongs to the skin when it is mounted: scoping these to a page
   without it leaves the skin's own padding, size and rhythm untouched. */
body:not([data-dsh-claude-style]) .dshadv-group{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:11px;font-weight:500;margin:8px 8px 4px}
/* The copy wrapper only stacks the row's two lines; the skin owns every glyph
   and every spacing decision, so nothing here restyles its text. */
.dshadv-model-copy{display:grid;flex:1;gap:2px;min-width:0}
/* Our chooser rows are name-only. The skin reserves a two-line floor for a row
   carrying a description (34px against a 27px single line), so pinning the row
   back to one line keeps the list as compact as the skin's own name-only rows.
   Both markers are ours, so the skin's own rows are untouched. */
body[data-dsh-claude-style] .dshadv-choice.dsh-claude-model-described{min-height:27px}
body[data-dsh-claude-style] .dshadv-choice .dsh-claude-model-desc{display:none}
/* Our rows are shorter than the skin's described rows, so the skin's 12px
   between groups reads as a hole here. Halving it keeps the same rhythm at this
   row height. Scoped to our two cards, so the skin's own picker is untouched. */
#dshadv-model-popover .dsh-claude-model-group-section + .dsh-claude-model-group-section,
#dshsmp-popover .dsh-claude-model-group-section + .dsh-claude-model-group-section{margin-top:6px}
/* The native picker has no skin caret art; this is the same 12px chevron the
   skin draws, rotated by the group's own aria-expanded state. */
body:not([data-dsh-claude-style]) .dsh-claude-model-group-caret{display:block;height:0;width:0;margin-left:6px;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid currentColor;opacity:.6;transition:transform .15s ease}
body:not([data-dsh-claude-style]) .dsh-claude-model-group-toggle[aria-expanded=true] .dsh-claude-model-group-caret{transform:rotate(180deg)}
body:not([data-dsh-claude-style]) .dsh-claude-model-group-toggle{align-items:center;background:transparent;border:0;color:inherit;cursor:pointer;display:flex;font:inherit;padding:0;width:100%}
body:not([data-dsh-claude-style]) .dshadv-model-name{font-size:13px;font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body:not([data-dsh-claude-style]) .dshadv-model-desc{color:var(--dsw-alias-label-tertiary,#9a9a9a);font-size:12px;line-height:1.4;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body:not([data-dsh-claude-style]) .dshadv-choice{align-items:center;background:transparent;border:0;border-radius:6px;box-sizing:border-box;color:var(--dsw-alias-label-primary,#e8e8e8);cursor:pointer;display:flex;font:inherit;font-size:13px;gap:8px;justify-content:space-between;line-height:20px;min-height:30px;padding:0 8px;text-align:left;width:100%}
body:not([data-dsh-claude-style]) .dshadv-choice:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}
body:not([data-dsh-claude-style]) .dshadv-choice:disabled{cursor:default;opacity:.55}
body:not([data-dsh-claude-style]) .dshadv-choice[aria-checked=true]{color:var(--dsw-alias-brand-primary,#397ee8)}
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
