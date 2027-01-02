/** Provider logos for reasoning-seed groups; aliases map seed ids onto the hub's official artwork. */
import type { ReactNode } from 'react'
import { BrandMark, BrandTile, type HubProviderId, type ProviderMarkKey } from '../../hub/brand-icons.tsx'

const SEED_PROVIDER_BRANDS: Readonly<Record<string, HubProviderId>> = {
  'cline-pass': 'cline-pass',
  opendesign: 'opendesign',
  'volcengine-ark': 'volcengine-ark',
  'tencent-tokenhub': 'tencent-tokenhub',
  'qianfan-token-plan': 'qianfan-token-plan',
  'alibaba-token-plan': 'alibaba-token-plan',
  'qianwen-token-plan': 'qianwen-token-plan',
  qoder: 'qoder',
  'opencode-zen': 'opencode-zen',
  'opencode-go': 'opencode-go',
  relayone: 'relayone',
  'command-code': 'command-code',
  'minimax-code': 'minimax-code',
  sub2api: 'sub2api',
  codearts: 'codearts',
  'workbuddy-subscription': 'workbuddy',
}

/** Built-in DeepSeek routes have no hub card, so they use the same vendor mark directly. */
const DEEPSEEK_MARK: ProviderMarkKey = 'deepseek'
const DEEPSEEK_COLOR = '#4D6BFE'

export function SeedProviderIcon(props: { provider: string; name: string; size?: number }): ReactNode {
  const { provider, name, size = 36 } = props
  const id = provider.trim().toLowerCase()
  const brand = SEED_PROVIDER_BRANDS[id]
  if (brand !== undefined) return <BrandTile id={brand} size={size} />
  if (id.includes('deepseek')) {
    return (
      <span
        className="dsh-progress-brand-tile"
        aria-hidden="true"
        style={{ width: size, height: size, ['--dsh-progress-brand' as string]: DEEPSEEK_COLOR }}
      >
        <BrandMark mark={DEEPSEEK_MARK} color={DEEPSEEK_COLOR} size={Math.round(size * 0.64)} />
      </span>
    )
  }
  return (
    <span
      className="dsh-progress-brand-tile"
      aria-hidden="true"
      style={{ width: size, height: size, ['--dsh-progress-brand' as string]: '#8f8d84' }}
    >
      <span className="dsh-progress-seed-provider-mark">{name.trim().slice(0, 1).toUpperCase() || '?'}</span>
    </span>
  )
}
