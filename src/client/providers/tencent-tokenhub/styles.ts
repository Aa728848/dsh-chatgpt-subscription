import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-tencent-tokenhub-settings-style'

export function installTokenHubStyles(): void {
  installApiKeyLineStyles('tencent-tokenhub', 'dshtkh', STYLE_ID, { quota: true })
}
