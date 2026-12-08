import { installPluginStyle } from './plugin-style.ts'

export interface ApiKeyLineStyleOptions {
  /** Adds `.${prefix}-quota*` progress bar rules for lines with readable plan windows. */
  quota?: boolean
  /** Adds the three-column `.${prefix}-vision-row` override for lines with `max_pixels`. */
  visionRow?: boolean
  keyInputSelector?: string
  keyButtonSelector?: string
  includeModelMeta?: boolean
  detailsMarginTop?: string
  extraCss?: string
}

/** Generates a provider-scoped stylesheet while keeping each line's own `.${prefix}-*` selectors intact. */
export function createApiKeyLineCss(prefix: string, optionsOrExtra?: ApiKeyLineStyleOptions | string): string {
  const opts: ApiKeyLineStyleOptions = typeof optionsOrExtra === 'string' ? { extraCss: optionsOrExtra } : (optionsOrExtra ?? {})
  const inputSel = opts.keyInputSelector ?? 'input'
  const btnSel = opts.keyButtonSelector ?? '.dsha-btn'
  const mediaRow = opts.visionRow ? `.${prefix}-key-row,.${prefix}-vision-row` : `.${prefix}-key-row`
  const detailsMargin = opts.detailsMarginTop !== undefined ? `margin-top:${opts.detailsMarginTop};` : ''
  const parts = [
    '/* Keep the input row separated from the divider of the preceding .dsha-row / .dsha-pref-row. */',
    `.${prefix}-key-row{align-items:stretch;display:grid;gap:8px;grid-template-columns:minmax(0,1fr) auto;margin-top:10px;width:100%}`,
    opts.visionRow ? `.${prefix}-vision-row{grid-template-columns:minmax(0,1fr) auto auto}` : '',
    `.${prefix}-key-row ${inputSel}{box-sizing:border-box;display:block;height:32px;max-width:none;min-width:0;width:100%}`,
    `.${prefix}-key-row ${btnSel}{align-items:center;display:inline-flex;height:32px;justify-content:center;min-width:80px;white-space:nowrap}`,
    `@media(max-width:640px){\n${mediaRow}{grid-template-columns:minmax(0,1fr)}\n.${prefix}-key-row ${btnSel}{width:100%}\n}`,
    `.${prefix}-details{border-top:0.5px solid var(--dsw-alias-border-l2);${detailsMargin}padding:10px 0 2px}`,
    `.${prefix}-details>summary{color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;list-style:none}`,
    `.${prefix}-details>p{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.55;margin:9px 0 0}`,
    opts.includeModelMeta === false ? '' : `.${prefix}-model-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:5px}`,
    opts.quota ? [
      `.${prefix}-quota{display:grid;gap:6px;margin-top:6px}`,
      `.${prefix}-quota-row{align-items:baseline;display:grid;gap:10px;grid-template-columns:76px minmax(0,1fr) auto}`,
      `.${prefix}-quota-bar{background:var(--dsw-alias-bg-layer-2);border-radius:3px;height:6px;overflow:hidden}`,
      `.${prefix}-quota-fill{background:var(--dsw-alias-brand-primary);height:100%}`,
      `.${prefix}-quota-fill[data-level='warn']{background:var(--dsw-alias-status-warning)}`,
      `.${prefix}-quota-fill[data-level='danger']{background:var(--dsw-alias-status-danger)}`,
      `.${prefix}-quota-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap}`,
    ].join('\n') : '',
    opts.extraCss ?? '',
  ].filter(Boolean)
  return `\n${parts.join('\n')}\n`
}

export function installApiKeyLineStyles(
  name: string,
  prefix: string,
  legacyId: string,
  optionsOrExtra?: ApiKeyLineStyleOptions | string,
): void {
  installPluginStyle(name, createApiKeyLineCss(prefix, optionsOrExtra), legacyId)
}
