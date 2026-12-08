import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-qianwen-token-plan-settings-style'

export function installQianwenStyles(): void {
  installApiKeyLineStyles('qianwen-token-plan', 'dshqw', STYLE_ID, { visionRow: true })
}
