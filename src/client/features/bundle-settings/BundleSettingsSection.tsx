/** Optional `plugins.bundle.settings` entry rendered on this package's own Plugins detail Settings tab (DSH >=0.4.x). */
import type { ReactNode } from 'react'
import { NS } from '../../providers/codex-chatgpt/locales.ts'

export const SUBSCRIPTION_BUNDLE_NAME = '@eddyskywalker/dsh-chatgpt-subscription'

interface BundleSubjectLike {
  readonly pkg?: { readonly name?: unknown } | undefined
}

export interface BundleSettingsSectionProps {
  readonly subject?: BundleSubjectLike | undefined
  readonly t?: ((key: string) => string) | undefined
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'plugins.bundle.settings': {
      kind: 'list'
      scope: 'root'
      owner: { readonly subject: BundleSubjectLike }
    }
  }
}

const COPY: Record<'zh' | 'en' | 'ru', { title: string; body: string; hint: string }> = {
  zh: {
    title: '多线路订阅中枢',
    body: '本插件集中管理多个订阅线路的登录状态、额度监控、运行时护栏与预设模式。',
    hint: '请在左侧「设置 → 订阅服务」中配置账号、代理、缓存与运行增强选项。',
  },
  en: {
    title: 'Multi-provider Subscription Hub',
    body: 'This bundle manages sign-in sessions, quota tracking, runtime guardrails, and bundled presets across subscription lines.',
    hint: 'Open Settings → Subscriptions to configure accounts, proxies, caching, and runtime enhancements.',
  },
  ru: {
    title: 'Центр подписок',
    body: 'Этот пакет управляет входами, квотами, защитными правилами среды выполнения и встроенными пресетами.',
    hint: 'Откройте Настройки → Подписки для управления аккаунтами, прокси, кэшем и улучшениями среды.',
  },
}

function detectLanguage(t: ((key: string) => string) | undefined): 'zh' | 'en' | 'ru' {
  try {
    const title = t?.('hubTitle') ?? ''
    if (title.includes('Подписк') || title.includes('подписк')) return 'ru'
    if (/[\u4e00-\u9fff]/.test(title)) return 'zh'
    if (title !== '' && title !== 'hubTitle') return 'en'
  } catch {
  }
  const lang = typeof navigator === 'object' ? String(navigator.language ?? '').toLowerCase() : ''
  if (lang.startsWith('zh')) return 'zh'
  if (lang.startsWith('ru')) return 'ru'
  return 'en'
}

export function BundleSettingsSection(props: BundleSettingsSectionProps): ReactNode {
  if (props.subject?.pkg?.name !== SUBSCRIPTION_BUNDLE_NAME) return null
  const copy = COPY[detectLanguage(props.t)]
  return (
    <section
      className="dsh-subscription-bundle-settings"
      data-dsh-part="subscription-bundle-settings"
      data-locale-ns={NS}
      style={{
        display: 'grid',
        gap: '6px',
        padding: '12px 14px',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 'var(--dsw-radius-lg, 12px)',
        background: 'var(--dsw-alias-bg-layer-2)',
      }}
    >
      <strong style={{ fontSize: '13px', fontWeight: 600 }}>{copy.title}</strong>
      <p style={{ margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' }}>{copy.body}</p>
      <p style={{ margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>{copy.hint}</p>
    </section>
  )
}
