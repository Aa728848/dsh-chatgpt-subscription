import React from 'react'
import {
  TOKENHUB_DEPLOYMENTS, TOKENHUB_IMAGE_DETAILS, TOKENHUB_REASONING_EFFORTS,
  isTokenHubDeployment, isTokenHubImageDetail, isTokenHubReasoningEffort,
  type TokenHubDeployment, type TokenHubReasoningEffort,
} from '../../../shared/tencent-tokenhub-contracts.ts'
import { ApiKeyLineSection, ApiKeyPrefSelectRow, ApiKeyQuotaCard } from '../../common/ApiKeyLineSection.tsx'
import { useLineDict } from '../../common/line-locale.ts'
import { NS_TOKENHUB, zh, type TokenHubLocaleKey } from './locales.ts'
import { tokenhubCacheHitRatio, useTokenHubSection, type TokenHubSectionProps } from './useTokenHubSection.ts'

const EFFORT_KEYS: Record<TokenHubReasoningEffort, TokenHubLocaleKey> = { none: 'effortNone', high: 'effortHigh' }
const DEPLOYMENT_KEYS: Record<TokenHubDeployment, TokenHubLocaleKey> = { cn: 'deploymentCn', intl: 'deploymentIntl' }

export function TencentTokenHubSection(props: TokenHubSectionProps = {}): React.JSX.Element {
  const t = useLineDict(NS_TOKENHUB, zh)
  const view = useTokenHubSection(props)
  const { status, busy } = view

  return (
    <ApiKeyLineSection
      provider="tencent-tokenhub"
      prefix="dshtkh"
      labels={t}
      view={view}
      afterKeyRow={
        <ApiKeyPrefSelectRow
          label={t.deployment}
          hint={t.deploymentHint}
          value={status?.deployment ?? 'coding'}
          disabled={busy !== null}
          options={TOKENHUB_DEPLOYMENTS.map(d => ({ value: d, label: t[DEPLOYMENT_KEYS[d]] }))}
          onChange={value => { if (isTokenHubDeployment(value)) void view.setDeployment(value) }}
        />
      }
      afterAccount={
        <ApiKeyQuotaCard
          prefix="dshtkh"
          labels={t}
          pairStyle="secretKey"
          busy={busy}
          authenticated={Boolean(status?.authenticated)}
          pairConfigured={status?.secretKeyConfigured}
          quota={view.quota}
          quotaLoading={view.quotaLoading}
          pairId={view.secretId}
          pairSecret={view.secretKey}
          dashboardUrl="https://console.cloud.tencent.com/tokenhub/tokenplan"
          onRefresh={view.refreshQuota}
          onPairIdChange={view.setSecretId}
          onPairSecretChange={view.setSecretKeySecret}
          onSavePair={view.saveSecretKey}
        />
      }
      thinking={{
        options: TOKENHUB_REASONING_EFFORTS.map(effort => ({ value: effort, label: t[EFFORT_KEYS[effort]] })),
        onChange: value => { void view.setDefaultEffort(isTokenHubReasoningEffort(value) ? value : null).catch(() => undefined) },
      }}
      vision={{
        labels: t,
        details: TOKENHUB_IMAGE_DETAILS,
        value: status?.imageDetail ?? 'auto',
        onChange: value => { if (isTokenHubImageDetail(value)) void view.setImageDetail(value).catch(() => undefined) },
      }}
      cacheStats={{ labels: t, hitRatio: tokenhubCacheHitRatio(status?.cacheStats ?? null), onReset: view.resetCache }}
    />
  )
}
