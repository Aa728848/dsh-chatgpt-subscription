import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-longcat-settings-style'

export function installLongcatStyles(): void {
  installApiKeyLineStyles('longcat', 'dshlc', STYLE_ID)
}
