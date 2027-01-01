/** Subagent card styles, mirroring the host's `ui-settings-subagent` class names and variables. */

import { installPluginStyle } from '../../common/plugin-style.ts'

export const STYLE_NAME = 'subagent'

export const SUBAGENT_CSS = `
.dsh-subagent-form {
  display: flex;
  flex-direction: column;
  min-width: 0;
  container-type: inline-size;
}

.dsh-subagent-readonly-notice,
.dsh-subagent-unavailable-notice {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-subagent-section {
  min-width: 0;
  padding: 16px 0;
}

.dsh-subagent-heading {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.dsh-subagent-limits-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr));
  gap: 16px;
}

.dsh-subagent-limit-cell {
  min-width: 0;
}

.dsh-subagent-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 0;
  min-width: 0;
}

.dsh-subagent-field-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dsh-subagent-label-group {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.dsh-subagent-label {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.dsh-subagent-help-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: none;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

.dsh-subagent-help-btn[aria-expanded='true'] {
  background: var(--dsw-alias-bg-layer-4);
  color: var(--dsw-alias-label-secondary);
}

@media (hover: hover) {
  .dsh-subagent-help-btn:hover {
    background: var(--dsw-alias-bg-layer-4);
    color: var(--dsw-alias-label-secondary);
  }
}

.dsh-subagent-help-box {
  padding: 10px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}

.dsh-subagent-help-box > p {
  margin: 0;
}

.dsh-subagent-help-box > p + p {
  margin-top: 8px;
}

.dsh-subagent-depth-table {
  width: 100%;
  margin: 8px 0;
  border-collapse: collapse;
  border-block: 0.5px solid var(--dsw-alias-border-l2);
  font: inherit;
  text-align: left;
}

.dsh-subagent-depth-table th,
.dsh-subagent-depth-table td {
  padding: 6px 0;
  vertical-align: top;
}

.dsh-subagent-depth-table th {
  width: 24px;
  padding-right: 8px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsh-subagent-depth-table tr + tr {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}

.dsh-subagent-badges {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.dsh-subagent-override-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-4);
  font-size: 11px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary);
}

.dsh-subagent-reset-link {
  border: none;
  background: none;
  padding: 0;
  font: inherit;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

@media (hover: hover) {
  .dsh-subagent-reset-link:hover:not(:disabled) {
    color: var(--dsw-alias-label-primary);
  }
}

.dsh-subagent-reset-link:disabled {
  cursor: default;
  opacity: 0.5;
}

.dsh-subagent-input {
  height: 34px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-3);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  box-sizing: border-box;
}

.dsh-subagent-input:focus-visible {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
}

.dsh-subagent-input:disabled {
  color: var(--dsw-alias-label-tertiary);
  cursor: default;
}

.dsh-subagent-input[aria-invalid='true'] {
  border-color: var(--dsw-alias-state-error-primary);
}

/* 一行设置：左侧标题与说明，右侧开关或下拉。 */
.dsh-subagent-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 12px 0;
  min-width: 0;
}

.dsh-subagent-setting-meta {
  display: grid;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.dsh-subagent-setting-select {
  flex: 0 1 340px;
  width: auto;
  min-width: 180px;
  max-width: 55%;
}

.dsh-subagent-modes {
  display: flex; flex-wrap: wrap; gap: 4px;
  margin: 10px 0 8px; padding: 4px;
  border-radius: var(--dsw-radius-lg, 10px);
  background: var(--dsw-alias-bg-layer-2);
}

.dsh-subagent-modes label {
  display: grid; position: relative;
  flex: 1 1 100px; min-width: 0;
  cursor: pointer;
}

.dsh-subagent-modes input {
  position: absolute; inset: 0; margin: 0;
  width: 100%; height: 100%;
  opacity: 0; cursor: inherit;
}

.dsh-subagent-modes span {
  display: grid; place-items: center;
  min-height: 32px; padding: 3px 6px;
  font-size: 13px; line-height: 1.4; text-align: center;
  color: var(--dsw-alias-label-secondary);
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-md, 8px);
}

.dsh-subagent-modes input:hover:not(:disabled) + span { background: var(--dsw-alias-bg-layer-4); }
.dsh-subagent-modes input:checked + span {
  border-color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary)) 13%, transparent);
  color: var(--dsw-alias-label-primary); font-weight: 600;
}

.dsh-subagent-modes input:disabled + span { opacity: .55; }
.dsh-subagent-modes input:focus-visible + span,
.dsh-subagent-fold > summary:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}

.dsh-subagent-fold {
  min-width: 0; border-top: 1px solid var(--dsw-alias-border-l4);
}

.dsh-subagent-fold > summary {
  display: flex; align-items: center; gap: 12px;
  padding: 12px 2px; cursor: pointer; list-style: none;
  color: var(--dsw-alias-label-primary);
  font-size: 13px; line-height: 1.5;
}

.dsh-subagent-fold > summary::-webkit-details-marker { display: none; }
.dsh-subagent-fold > summary small {
  margin-inline-start: auto; color: var(--dsw-alias-label-tertiary);
  font-size: 12px; text-align: end;
}
.dsh-subagent-fold > summary::after {
  content: '';
  width: 6px; height: 6px; flex-shrink: 0;
  border: solid var(--dsw-alias-label-secondary);
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(-45deg); margin-inline-end: 4px;
}
.dsh-subagent-fold[open] > summary::after { transform: rotate(45deg); }
.dsh-subagent-hint + .dsh-subagent-fold { margin-top: 12px; }
.dsh-subagent-nested { margin-inline-start: 12px; }
.dsh-subagent-fold .dsh-subagent-setting-row { padding: 8px 0; }
.dsh-subagent-fold .dsh-subagent-block-title { font-weight: 500; }

@container (max-width: 460px) {
  .dsh-subagent-section .dsh-subagent-setting-row:has(.dsh-subagent-setting-select) {
    flex-direction: column; align-items: stretch; gap: 6px;
  }
  .dsh-subagent-section .dsh-subagent-setting-select { flex: none; min-width: 0; max-width: 100%; }
  .dsh-subagent-modes label { flex-basis: 30%; }
}

.dsh-subagent-warning {
  margin: 0 0 4px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md, 8px);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #d29922) 12%, transparent);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}

.dsh-subagent-switch {
  box-sizing: border-box;
  position: relative;
  flex: 0 0 auto;
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3);
  cursor: pointer;
}

.dsh-subagent-switch[aria-checked='true'] {
  background: var(--dsw-alias-brand-primary, #e06c3b);
}

.dsh-subagent-switch:disabled {
  cursor: default;
  opacity: 0.5;
}

.dsh-subagent-switch:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsh-subagent-switch-thumb {
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--dsw-alias-label-primary-foreground, #fff);
  transition: transform 120ms ease;
}

.dsh-subagent-switch[aria-checked='false'] .dsh-subagent-switch-thumb {
  background: var(--dsw-alias-switch-thumb, #fff);
}

.dsh-subagent-switch[aria-checked='true'] .dsh-subagent-switch-thumb {
  transform: translateX(16px);
}

/* 按主代理配置：选目标、看状态、再改下面两块。 */
.dsh-subagent-scope {
  display: grid;
  gap: 12px;
  min-width: 0;
  margin-top: 8px;
  padding: 14px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-lg, 10px);
}

.dsh-subagent-scope-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-width: 0;
}

.dsh-subagent-select {
  height: 34px;
  width: 100%;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  box-sizing: border-box;
  cursor: pointer;
}

@media (hover: hover) {
  .dsh-subagent-select:hover:not(:disabled) {
    border-color: var(--dsw-alias-border-l4);
    background: var(--dsw-alias-bg-layer-2);
  }
}

.dsh-subagent-select option,
.dsh-subagent-select optgroup {
  background: var(--dsw-alias-bg-layer-2, #1e1e1e);
  color: var(--dsw-alias-label-primary, #e5e5e5);
}

.dsh-subagent-select:focus-visible {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
}

.dsh-subagent-select:disabled {
  color: var(--dsw-alias-label-tertiary);
  cursor: default;
}

.dsh-subagent-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dsh-subagent-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  max-width: 100%;
  padding: 4px 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
}

.dsh-subagent-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-subagent-chip-meta {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}

@media (hover: hover) {
  .dsh-subagent-chip:hover:not(:disabled):not([aria-pressed='true']) {
    background: var(--dsw-alias-bg-layer-4);
    color: var(--dsw-alias-label-primary);
  }
}

.dsh-subagent-chip[aria-pressed='true'] {
  border-color: var(--dsw-alias-brand-primary, #e06c3b);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #e06c3b) 15%, transparent);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}

.dsh-subagent-chip[aria-pressed='true'] .dsh-subagent-chip-meta {
  color: var(--dsw-alias-label-secondary);
  font-weight: 400;
}

.dsh-subagent-chip:disabled {
  cursor: default;
  opacity: 0.5;
}

.dsh-subagent-status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2);
}

.dsh-subagent-reset {
  padding: 2px 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
}

@media (hover: hover) {
  .dsh-subagent-reset:hover:not(:disabled) {
    background: var(--dsw-alias-bg-layer-4);
    color: var(--dsw-alias-label-primary);
  }
}

.dsh-subagent-reset:disabled {
  cursor: default;
  opacity: 0.5;
}

.dsh-subagent-hint,
.dsh-subagent-notice,
.dsh-subagent-invalid {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
}

.dsh-subagent-hint,
.dsh-subagent-notice {
  color: var(--dsw-alias-label-tertiary);
}

.dsh-subagent-invalid {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}

.dsh-subagent-catalog-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary, #e5534b);
}

.dsh-subagent-catalog-error button {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--dsw-alias-brand-primary, #e06c3b);
  font: inherit;
  cursor: pointer;
}

/* 作用于当前主代理的一块设置（冷启动列表 / 同源分叉）。 */
.dsh-subagent-block {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding-top: 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsh-subagent-block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-width: 0;
}

.dsh-subagent-block-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dsh-subagent-block-title {
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.dsh-subagent-count,
.dsh-subagent-follow-tag {
  flex: none;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-4);
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}

.dsh-subagent-fork-card {
  min-width: 0;
}

.dsh-subagent-models {
  display: grid;
  align-content: start;
  gap: 10px;
  min-width: 0;
  max-height: clamp(220px, calc(100dvh - 560px), 420px);
  padding: 8px;
  overflow: auto;
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-2);
}

.dsh-subagent-group {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.dsh-subagent-group + .dsh-subagent-group {
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsh-subagent-group-name {
  padding: 0 6px;
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-subagent-group-rows {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr));
  gap: 2px 8px;
  min-width: 0;
}

.dsh-subagent-model {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px;
  border-radius: var(--dsw-radius-md, 8px);
  cursor: pointer;
}

@media (hover: hover) {
  .dsh-subagent-model:hover {
    background: var(--dsw-alias-bg-layer-4);
  }
}

.dsh-subagent-model-name,
.dsh-subagent-model-route {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-subagent-model-name {
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
}

.dsh-subagent-model-route {
  margin-top: 2px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}

.dsh-subagent-model-tags {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.dsh-subagent-model-tag {
  padding: 0 6px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #e06c3b) 18%, transparent);
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}

.dsh-subagent-model-unavailable {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

.dsh-subagent-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 16px;
}

.dsh-subagent-save {
  appearance: none;
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-md, 8px);
  padding: 5px 14px;
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  cursor: pointer;
  background: var(--dsw-alias-label-primary);
  color: var(--dsw-alias-bg-layer-3);
}

.dsh-subagent-save:disabled {
  opacity: 0.4;
  cursor: default;
}

.dsh-subagent-save:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsh-subagent-discard {
  appearance: none;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md, 8px);
  padding: 5px 12px;
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  cursor: pointer;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}

.dsh-subagent-discard:disabled {
  opacity: 0.4;
  cursor: default;
}

.dsh-subagent-failed {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-error, var(--dsw-alias-state-error-primary, #e5534b));
}


.dsh-subagent-section-head { display: grid; gap: 2px; }
.dsh-subagent-role-models .dsh-subagent-block-title { font-weight: 600; }
`

/** Idempotent style install; the document owns the tag. */
export function installSubagentStyles(): () => void {
  return installPluginStyle(STYLE_NAME, SUBAGENT_CSS)
}