import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-alibaba-token-plan-settings-style'

export function installAtpStyles(): void {
  installApiKeyLineStyles('alibaba-token-plan', 'dshatp', STYLE_ID, { quota: true })
}
