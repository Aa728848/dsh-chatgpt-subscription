import { createApiKeyLineCss } from '../../common/api-key-line-styles.ts'
import { installPluginStyle } from '../../common/plugin-style.ts'

export const STYLE_ID = 'dsh-opencode-zen-settings-style'

export const ZEN_STYLES = createApiKeyLineCss('dshzen', {
  keyInputSelector: '> .dsha-select',
  keyButtonSelector: '> .dsha-btn',
  includeModelMeta: false,
  detailsMarginTop: '8px',
  extraCss: '.dshzen-free{color:var(--dsw-alias-text-3)}',
})

export function installZenStyles(): void {
  installPluginStyle('opencode-zen', ZEN_STYLES, STYLE_ID)
}
