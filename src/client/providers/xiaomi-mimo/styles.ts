import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-xiaomi-mimo-settings-style'

export function installXiaomiMimoStyles(): void {
  installApiKeyLineStyles('xiaomi-mimo', 'dshmimo', STYLE_ID, { visionRow: true })
}
