import { installApiKeyLineStyles } from '../../common/api-key-line-styles.ts'

export const STYLE_ID = 'dsh-vercel-token-pass-settings-style'

export function installVercelTokenPassStyles(): void {
  installApiKeyLineStyles('vercel-token-pass', 'dshvercel', STYLE_ID)
}
