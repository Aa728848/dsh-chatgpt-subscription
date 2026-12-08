import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-volcengine-ark-settings-style'

export function installArkStyles(): void {
  installApiKeyLineStyles('volcengine-ark', 'dshark', STYLE_ID, { quota: true })
}
