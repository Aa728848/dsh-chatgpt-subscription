/** Styles for the structured list_subagent_models row; host tokens keep it in step with the conversation surface. */

import { installPluginStyle } from '../../common/plugin-style.ts'

export const SUBAGENT_MODELS_STYLE_NAME = 'subagent-models'

export const SUBAGENT_MODELS_CSS = `
.dshc-subagent-models-root {
  margin: 6px 0;
  border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.03));
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  font-size: 12px;
  line-height: 1.5;
}
.dshc-subagent-models-root[data-state='error'] {
  border-color: var(--dsw-alias-border-danger, rgba(255, 99, 99, 0.55));
}
.dshc-subagent-models-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  cursor: pointer;
  text-align: left;
}
.dshc-subagent-models-row[data-expandable='false'] { cursor: default; }
.dshc-subagent-models-caret { flex: none; width: 10px; font-size: 11px; opacity: 0.7; }
.dshc-subagent-models-title { flex: none; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dshc-subagent-models-summary { flex: 1; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dshc-subagent-models-state { flex: none; font-size: 11px; opacity: 0.75; }
.dshc-subagent-models-body { display: flex; flex-direction: column; gap: 10px; padding: 2px 10px 10px; }
.dshc-subagent-models-providers { display: flex; flex-wrap: wrap; gap: 4px 16px; }
.dshc-subagent-models-provider { display: inline-flex; align-items: baseline; gap: 6px; font-size: 12px; }
.dshc-subagent-models-provider code { color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
.dshc-subagent-models-provider span { color: var(--dsw-alias-label-tertiary); }
.dshc-subagent-models-section { border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12)); padding-top: 8px; }
.dshc-subagent-models-section-head { display: flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-weight: 600; letter-spacing: 0.02em; }
.dshc-subagent-models-count { display: inline-flex; align-items: center; padding: 0 5px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2, rgba(255, 255, 255, 0.06)); font-size: 10px; font-variant-numeric: tabular-nums; }
.dshc-subagent-models-route-list, .dshc-subagent-models-role-list { display: flex; flex-direction: column; gap: 3px; margin: 6px 0 0; padding: 0; list-style: none; }
.dshc-subagent-models-route-row { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 4px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2, rgba(255, 255, 255, 0.05)); }
.dshc-subagent-models-role-row { display: grid; grid-template-columns: minmax(72px, 112px) minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 5px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2, rgba(255, 255, 255, 0.05)); }
.dshc-subagent-models-role { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dshc-subagent-models-role-row[data-unavailable='true'] .dshc-subagent-models-route { opacity: 0.55; text-decoration: line-through; }
.dshc-subagent-models-route { min-width: 0; color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.dshc-subagent-models-badge { display: inline-flex; align-items: center; flex: none; padding: 3px 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14)); border-radius: 999px; color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 1; white-space: nowrap; }
.dshc-subagent-models-badge[data-tone='default'] { color: var(--dsw-alias-state-business-primary, var(--dsw-alias-label-secondary)); }
.dshc-subagent-models-badge[data-tone='success'] { color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }
.dshc-subagent-models-badge[data-tone='warning'] { color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary)); }
.dshc-subagent-models-fork-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; margin-top: 6px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dshc-subagent-models-hint { margin: 6px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 1.5; }
.dshc-subagent-models-efforts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.dshc-subagent-models-effort { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14)); border-radius: 999px; font-size: 11px; }
.dshc-subagent-models-effort[data-default='true'] { border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-border-l3)); }
.dshc-subagent-models-effort code { color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.dshc-subagent-models-effort span { color: var(--dsw-alias-label-tertiary); }
.dshc-subagent-models-raw { border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12)); padding-top: 6px; }
.dshc-subagent-models-raw summary { color: var(--dsw-alias-label-tertiary); cursor: pointer; font-size: 11px; }
.dshc-subagent-models-raw-text { margin: 6px 0 0; max-height: 260px; overflow: auto; padding: 6px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2, rgba(255, 255, 255, 0.06)); color: var(--dsw-alias-label-secondary); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.dshc-subagent-models-raw-text[data-error='true'] { color: var(--dsw-alias-label-danger, #ff8b8b); }
`

/** Idempotent style install, matching the host-owned document style lifetime. */
export function installSubagentModelsStyles(): () => void {
  return installPluginStyle(SUBAGENT_MODELS_STYLE_NAME, SUBAGENT_MODELS_CSS)
}
