import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-composio-settings-style'

export function installComposioStyles(): void {
  installApiKeyLineStyles('composio', 'dshcso', STYLE_ID)
}
