import { installPluginStyle } from '../../common/plugin-style.ts'

export const STYLE_ID = 'dsh-workbuddy-settings-style'

/** WorkBuddy-only additions to the shared settings design system. Two rules hold for everything
 * here, and both are cheap to break by accident: - every selector this line introduces is
 * 'dsh-wb-'-prefixed, so it cannot collide with a sibling line's class of the same name; -
 * nothing here redefines a shared primitive.
 */
export function installWorkBuddyStyles(): void {
  installPluginStyle('workbuddy', `
.dsh-wb-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px}
.dsha-account-add-actions{display:flex;flex-wrap:wrap;gap:8px}
/* The whole-pool state banner. It renders BEFORE the account list on purpose:
   a paused pool means nothing is routable, and a list of green account cards
   above that sentence reads as "available" whatever the banner says. */
.dsh-wb-pool{background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l2);border-radius:8px;display:flex;flex-direction:column;gap:4px;margin:0 0 14px;padding:10px 12px}
.dsh-wb-pool-title{align-items:center;display:flex;font-size:12px;font-weight:600;gap:8px}
.dsh-wb-pool-body{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.dsh-wb-pool-meta{color:var(--dsw-alias-label-tertiary);font-size:11px}
.dsh-wb-pool--paused{border-color:color-mix(in srgb,var(--dsw-alias-label-danger,#d94b4b) 45%,var(--dsw-alias-border-l2))}
.dsh-wb-pool--paused .dsh-wb-pool-title{color:var(--dsw-alias-label-danger,#d94b4b)}
/* One marker per account row, drawn inside the shared detail block: the row
   itself belongs to the shared card, and a second card-level badge would need
   the shared component taught a vocabulary it does not have. */
.dsh-wb-flag{color:var(--dsw-alias-label-danger,#d94b4b)}
.dsh-wb-flag--park{color:var(--dsw-alias-label-warning,#d9913b)}
.dsh-wb-parks{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.dsh-wb-park{border:0.5px solid color-mix(in srgb,var(--dsw-alias-label-warning,#d9913b) 45%,transparent);border-radius:999px;color:var(--dsw-alias-label-warning,#d9913b);font-size:11px;padding:1px 7px}
.dsh-wb-credit-expiry{display:block;margin-top:-6px}
/* Guardrails: one field per line, label left and control right — the same
   rhythm the context-window rows use, without a divider per row. Deliberately
   NOT .dsha-pref-row (a 58px full-width row with a border under it). */
.dsh-wb-fields{display:grid;gap:10px;margin:10px 0 14px}
.dsh-wb-field{align-items:center;display:flex;font-size:12px;gap:12px;justify-content:space-between}
.dsh-wb-control{align-items:center;display:flex;gap:8px}
.dsh-wb-control input{background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l2);border-radius:7px;color:var(--dsw-alias-label-primary);font:inherit;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;padding:7px 9px;width:120px;text-align:right;box-sizing:border-box}
.dsh-wb-control input:disabled{opacity:.5}
.dsh-wb-control small{color:var(--dsw-alias-label-tertiary);font-size:11px;width:52px;text-align:left}
/* One control row: a flexible input with its actions beside it, never wrapped
   into two ragged lines. */
.dsh-wb-inputrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0 14px}
.dsh-wb-inputrow>input{background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l2);border-radius:7px;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;padding:7px 9px;flex:1 1 260px;min-width:220px;max-width:420px;box-sizing:border-box}
.dsh-wb-inputrow>input:disabled{opacity:.5}
/* Optional switches stay folded so the card keeps one heading and one hint line. */
.dsh-wb-details{margin:8px 0 12px}
.dsh-wb-details>summary{cursor:pointer;font-size:12px;font-weight:600;padding:4px 0}
.dsh-wb-task-account{border-top:0.5px solid var(--dsw-alias-border-l2);display:grid;gap:6px;margin-top:8px;padding-top:10px}
.dsh-wb-task-account-head{align-items:baseline;display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between}
.dsh-wb-task-row{display:flex;font-size:12px;gap:12px;justify-content:space-between;padding:5px 0}
.dsh-wb-task-row>div{min-width:0;overflow-wrap:anywhere}
.dsh-wb-rule{align-items:flex-start;border-top:0.5px solid var(--dsw-alias-border-l2);display:flex;gap:12px;justify-content:space-between;margin-top:8px;padding-top:10px}
.dsh-wb-rule>div:first-child{min-width:0;overflow-wrap:anywhere}
.dsh-wb-rule>.dsha-actions{flex-shrink:0;flex-wrap:wrap}
.dsh-wb-rule-editor{border-top:0.5px solid var(--dsw-alias-border-l2);display:grid;gap:10px;margin-top:10px;padding-top:10px}
.dsh-wb-rule-editor .dsha-pref-row{align-items:center;display:flex;gap:12px;justify-content:space-between}
.dsh-wb-rule-editor input:not([type=checkbox]){background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l2);border-radius:7px;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;max-width:280px;padding:7px 9px}

`, STYLE_ID)
}
