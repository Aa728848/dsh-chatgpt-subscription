import React from 'react'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import { accountPoolZh } from '../../common/account-pool-labels.ts'
import { ApiKeyLineSection } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import type { ComposioReasoningEffort } from '../../../shared/composio-contracts.ts'
import { NS_COMPOSIO, zh, type ComposioLocaleKey } from './locales.ts'
import { useComposioSection, type ComposioSectionProps } from './useComposioSection.ts'

const EFFORT_KEYS: Record<ComposioReasoningEffort, ComposioLocaleKey> = {
  none: 'effortNone', minimal: 'effortMinimal', low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
}

export function ComposioSection(props: ComposioSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_COMPOSIO, zh)
  const view = useComposioSection(props)
  const poolLabels = { ...accountPoolZh, noAccounts: t.noAccounts, needsRelogin: t.sessionNeedsRelogin }
  return (
    <ApiKeyLineSection
      provider="composio"
      prefix="dshcso"
      labels={t}
      view={view}
      hideRemoveKey
      keyMultiline
      beforeKeyState={
        <AccountPoolSection
          labels={poolLabels}
          accounts={view.status?.accounts ?? []}
          activeAccountId={view.status?.activeAccountId}
          rotationStrategy={view.status?.rotationStrategy ?? 'sequential'}
          busy={view.busy}
          onLogin={() => undefined}
          renderLoginActions={() => null}
          onSetPrimary={id => void view.accountAction('set-primary', id)}
          onDelete={id => { if (window.confirm(t.deleteAccountConfirm)) void view.accountAction('delete', id) }}
          onClearCooldown={id => void view.accountAction('clear-cooldown', id)}
          onSetStrategy={strategy => void view.setRotationStrategy(strategy)}
          showQuota={false}
        />
      }
      sectionOrder="models-first"
      afterAccount={
        <section className="dsha-group dshcso-limits-group">
          <div className="dsha-grouphead"><h3>{t.limitsSection}</h3></div>
          <p className="dsha-muted">{t.limitsText}</p>
        </section>
      }
      thinking={{
        options: (Object.keys(EFFORT_KEYS) as Array<keyof typeof EFFORT_KEYS>).map(value => ({ value, label: t[EFFORT_KEYS[value]] })),
        onChange: value => { if (value in EFFORT_KEYS) void view.setDefaultEffort(value as keyof typeof EFFORT_KEYS).catch(() => undefined) },
      }}
    />
  )
}
