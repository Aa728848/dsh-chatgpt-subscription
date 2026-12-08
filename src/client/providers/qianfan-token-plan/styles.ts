import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-qianfan-token-plan-settings-style'

export function installQianfanStyles(): void {
  installApiKeyLineStyles('qianfan-token-plan', 'dshqfp', STYLE_ID)
}
